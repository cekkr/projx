// WebSocket peer handling: connects sockets to the session registry, relays control messages between
// the host and its speakers, answers clock probes, and fans host audio frames out to speakers.

import { randomUUID } from 'node:crypto';
import type { RawData, WebSocket, WebSocketServer } from 'ws';
import { encode, parseClientMessage, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from './protocol.ts';
import type { Session, SessionRegistry } from './sessions.ts';

export interface SignalingOptions {
  registry: SessionRegistry;
  /** Helper monotonic clock in nanoseconds (injected so tests are deterministic). */
  now: () => number;
  heartbeatIntervalMs: number;
  maxBufferedBytes: number;
}

export interface SignalingStats {
  readonly peerCount: number;
  /** Audio frames not delivered to a speaker because its send buffer was full. */
  readonly droppedFrames: number;
}

interface PeerSocket {
  socket: WebSocket;
  alive: boolean;
}

export function attachSignaling(wss: WebSocketServer, options: SignalingOptions): SignalingStats {
  const { registry, now } = options;
  const peers = new Map<string, PeerSocket>();
  let droppedFrames = 0;

  function send(peerId: string, message: ServerMessage): void {
    const peer = peers.get(peerId);
    if (peer && peer.socket.readyState === peer.socket.OPEN) {
      peer.socket.send(encode(message));
    }
  }

  function broadcastPeers(session: Session): void {
    const message: ServerMessage = { type: 'session.peers', sessionCode: session.code, peers: [...session.members.values()] };
    for (const memberId of session.members.keys()) {
      send(memberId, message);
    }
  }

  function leave(peerId: string): void {
    const outcome = registry.leave(peerId);
    if (!outcome) {
      return;
    }
    if (outcome.closed) {
      for (const memberId of outcome.session.members.keys()) {
        if (memberId !== peerId) {
          send(memberId, { type: 'session.closed', sessionCode: outcome.session.code, reason: 'host_left' });
        }
      }
    } else {
      broadcastPeers(outcome.session);
    }
  }

  function handleMessage(peerId: string, message: ClientMessage, receivedAt: number): void {
    switch (message.type) {
      case 'session.create': {
        const result = registry.create(peerId, message.name);
        if (!result.ok) {
          send(peerId, { type: 'error', code: result.code, message: result.message });
          return;
        }
        send(peerId, { type: 'session.created', sessionCode: result.session.code, peerId });
        broadcastPeers(result.session);
        return;
      }
      case 'session.join': {
        const result = registry.join(message.sessionCode, peerId, message.name);
        if (!result.ok) {
          send(peerId, { type: 'error', code: result.code, message: result.message });
          return;
        }
        send(peerId, {
          type: 'session.joined',
          sessionCode: result.session.code,
          peerId,
          hostPeerId: result.session.hostPeerId,
        });
        broadcastPeers(result.session);
        return;
      }
      case 'session.leave': {
        const session = registry.sessionOf(peerId);
        if (!session) {
          send(peerId, { type: 'error', code: 'not_in_session', message: 'not in a session' });
          return;
        }
        leave(peerId);
        send(peerId, { type: 'session.left', sessionCode: session.code });
        return;
      }
      case 'clock.probe':
        send(peerId, { type: 'clock.reply', t0: message.t0, t1: receivedAt, t2: now() });
        return;
      case 'relay':
        relay(peerId, message.to, message.payload);
        return;
    }
  }

  /** Speakers may only address the host; the host may address one speaker or "all" speakers. */
  function relay(fromPeerId: string, to: string, payload: Record<string, unknown>): void {
    const session = registry.sessionOf(fromPeerId);
    if (!session) {
      send(fromPeerId, { type: 'error', code: 'not_in_session', message: 'join or create a session first' });
      return;
    }
    const forwarded: ServerMessage = { type: 'relay', from: fromPeerId, payload };
    const isHost = session.hostPeerId === fromPeerId;

    if (!isHost) {
      if (to !== 'host' && to !== session.hostPeerId) {
        send(fromPeerId, { type: 'error', code: 'forbidden', message: 'speakers may only relay to the host' });
        return;
      }
      send(session.hostPeerId, forwarded);
      return;
    }
    if (to === 'all') {
      for (const memberId of session.members.keys()) {
        if (memberId !== fromPeerId) {
          send(memberId, forwarded);
        }
      }
      return;
    }
    if (to === fromPeerId || !session.members.has(to)) {
      send(fromPeerId, { type: 'error', code: 'unknown_peer', message: `no speaker ${to} in this session` });
      return;
    }
    send(to, forwarded);
  }

  /** Binary frames are audio from the host; they are forwarded unchanged to every speaker. */
  function fanOutAudio(fromPeerId: string, data: RawData): void {
    const session = registry.sessionOf(fromPeerId);
    if (!session || session.hostPeerId !== fromPeerId) {
      send(fromPeerId, { type: 'error', code: 'forbidden', message: 'only a session host may send audio frames' });
      return;
    }
    for (const memberId of session.members.keys()) {
      const peer = peers.get(memberId);
      if (memberId === fromPeerId || !peer || peer.socket.readyState !== peer.socket.OPEN) {
        continue;
      }
      if (peer.socket.bufferedAmount > options.maxBufferedBytes) {
        droppedFrames++;
        continue;
      }
      peer.socket.send(data, { binary: true });
    }
  }

  wss.on('connection', (socket) => {
    const peerId = randomUUID();
    const peer: PeerSocket = { socket, alive: true };
    peers.set(peerId, peer);

    socket.on('pong', () => {
      peer.alive = true;
    });
    socket.on('message', (data, isBinary) => {
      const receivedAt = now();
      if (isBinary) {
        fanOutAudio(peerId, data);
        return;
      }
      const parsed = parseClientMessage(data.toString());
      if (!parsed.ok) {
        send(peerId, { type: 'error', code: parsed.code, message: parsed.message });
        return;
      }
      handleMessage(peerId, parsed.message, receivedAt);
    });
    socket.on('close', () => {
      peers.delete(peerId);
      leave(peerId);
    });
    socket.on('error', () => {
      // A 'close' event always follows; cleanup happens there.
    });

    send(peerId, { type: 'welcome', peerId, protocolVersion: PROTOCOL_VERSION });
  });

  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) {
        peer.socket.terminate();
        continue;
      }
      peer.alive = false;
      peer.socket.ping();
    }
  }, options.heartbeatIntervalMs);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  return {
    get peerCount() {
      return peers.size;
    },
    get droppedFrames() {
      return droppedFrames;
    },
  };
}
