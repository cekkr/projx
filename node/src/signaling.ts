// WebSocket peer handling: connects sockets to the session registry, relays control messages between
// the host and its speakers, answers clock probes, fans host audio frames out to speakers, and runs or
// forwards spatial-alignment planning (docs/PROTOCOL.md §9).

import { randomUUID } from 'node:crypto';
import type { RawData, WebSocket, WebSocketServer } from 'ws';
import { encode, parseClientMessage, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from './protocol.ts';
import type { Session, SessionRegistry } from './sessions.ts';
import {
  AcousticPlanner, sameSpeakerPlanningState, speakerPlanningState,
  type AcousticStatus, type PlannerOptions, type SpeakerPlanningState,
} from './spatial/index.ts';

export interface SignalingOptions {
  registry: SessionRegistry;
  /** Helper monotonic clock in nanoseconds (injected so tests are deterministic). */
  now: () => number;
  heartbeatIntervalMs: number;
  maxBufferedBytes: number;
  /** Plan alignment for sessions that ask the helper to; otherwise the host plans. */
  planner: boolean;
  plannerOptions?: Partial<PlannerOptions>;
}

export interface SignalingStats {
  readonly peerCount: number;
  /** Audio frames not delivered to a speaker because its send buffer was full. */
  readonly droppedFrames: number;
  /** The last `acoustic.status` the helper planner sent a session's host, or null (in-process only). */
  plannerStatus(code: string): AcousticStatus | null;
}

interface PeerSocket {
  socket: WebSocket;
  alive: boolean;
  lastPlanningState?: SpeakerPlanningState;
}

/** Helper-side planning state of one helper-planner session. */
interface Planning {
  planner: AcousticPlanner;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Last `acoustic.status` sent to the host, to skip unchanged ones. */
  sentStatus: string;
  status: AcousticStatus | null;
}

export function attachSignaling(wss: WebSocketServer, options: SignalingOptions): SignalingStats {
  const { registry, now } = options;
  const peers = new Map<string, PeerSocket>();
  const planning = new Map<string, Planning>();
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
    const peer = peers.get(peerId);
    if (peer) delete peer.lastPlanningState;
    const plan = planning.get(outcome.session.code);
    if (outcome.closed) {
      clearTimeout(plan?.timer);
      planning.delete(outcome.session.code);
      for (const memberId of outcome.session.members.keys()) {
        if (memberId !== peerId) {
          const member = peers.get(memberId);
          if (member) delete member.lastPlanningState;
          send(memberId, { type: 'session.closed', sessionCode: outcome.session.code, reason: 'host_left' });
        }
      }
    } else {
      broadcastPeers(outcome.session);
      plan?.planner.removeMember(peerId, now());
      schedulePlanning(outcome.session);
      sendPlanningStatus(outcome.session);
    }
  }

  /** Arms the session's solve timer for the planner's next due time. */
  function schedulePlanning(session: Session): void {
    const plan = planning.get(session.code);
    if (!plan) {
      return;
    }
    clearTimeout(plan.timer);
    const due = plan.planner.dueAt();
    if (due === undefined) {
      plan.timer = undefined;
      return;
    }
    plan.timer = setTimeout(() => {
      plan.timer = undefined;
      for (const [memberId, entry] of plan.planner.solve(now())) {
        send(memberId, { type: 'acoustic.plan', ...entry });
      }
      sendPlanningStatus(session);
    }, Math.max(0, (due - now()) / 1e6));
    plan.timer.unref();
  }

  function sendPlanningStatus(session: Session): void {
    const plan = planning.get(session.code);
    if (!plan) {
      return;
    }
    const status = plan.planner.status();
    const text = JSON.stringify(status);
    if (text !== plan.sentStatus) {
      plan.sentStatus = text;
      plan.status = status;
      send(session.hostPeerId, { type: 'acoustic.status', ...status });
      for (const entry of status.speakers) {
        if (entry.peerId !== session.hostPeerId) sendSpeakerState(entry.peerId, speakerPlanningState(entry));
      }
    }
  }

  function sendSpeakerState(peerId: string, state: SpeakerPlanningState): void {
    const peer = peers.get(peerId);
    if (!peer || sameSpeakerPlanningState(peer.lastPlanningState, state)) return;
    peer.lastPlanningState = state;
    send(peerId, { type: 'acoustic.state', ...state });
  }

  function handleMessage(peerId: string, message: ClientMessage, receivedAt: number): void {
    switch (message.type) {
      case 'session.create': {
        const planner = message.planner === 'helper' && options.planner ? 'helper' : 'host';
        const result = registry.create(peerId, message.name, planner);
        if (!result.ok) {
          send(peerId, { type: 'error', code: result.code, message: result.message });
          return;
        }
        if (planner === 'helper') {
          const acousticPlanner = new AcousticPlanner(options.plannerOptions);
          acousticPlanner.addMember(peerId, 'host');
          planning.set(result.session.code, { planner: acousticPlanner, timer: undefined, sentStatus: '', status: null });
        }
        send(peerId, { type: 'session.created', sessionCode: result.session.code, peerId, planner, speakerState: true, programStream: true, channelLayouts: true });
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
        if (result.session.programStream) send(peerId, { type: 'program.stream', ...result.session.programStream });
        broadcastPeers(result.session);
        planning.get(result.session.code)?.planner.addMember(peerId, 'speaker');
        sendPlanningStatus(result.session);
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
      case 'program.stream': {
        const session = registry.sessionOf(peerId);
        if (!session || session.hostPeerId !== peerId) {
          send(peerId, { type: 'error', code: 'forbidden', message: 'only a session host may announce a program stream' });
          return;
        }
        if (message.epoch <= (session.programStream?.epoch ?? 0)) {
          send(peerId, { type: 'error', code: 'bad_message', message: 'program stream epochs must increase' });
          return;
        }
        const { type: _type, ...stream } = message;
        session.programStream = stream;
        for (const memberId of session.members.keys()) {
          if (memberId !== peerId) send(memberId, message);
        }
        return;
      }
      case 'acoustic.report':
      case 'acoustic.ack':
        acousticFromMember(peerId, message);
        return;
      case 'acoustic.plan':
      case 'acoustic.state':
        alignmentFromHost(peerId, message);
        return;
    }
  }

  /** Reports and acknowledgements go to the helper planner, or to the host when the host plans. */
  function acousticFromMember(
    peerId: string,
    message: Extract<ClientMessage, { type: 'acoustic.report' | 'acoustic.ack' }>,
  ): void {
    const session = registry.sessionOf(peerId);
    if (!session) {
      send(peerId, { type: 'error', code: 'not_in_session', message: 'join or create a session first' });
      return;
    }
    const plan = planning.get(session.code);
    if (!plan) {
      if (peerId === session.hostPeerId) {
        send(peerId, { type: 'error', code: 'forbidden', message: 'the host plans this session itself' });
        return;
      }
      send(session.hostPeerId, { ...message, from: peerId });
      return;
    }
    if (message.type === 'acoustic.report') {
      const { type: _type, ...report } = message;
      plan.planner.report(peerId, report, now());
      schedulePlanning(session);
    } else {
      const { type: _type, ...ack } = message;
      plan.planner.ack(peerId, ack);
      sendPlanningStatus(session);
    }
  }

  /** In a host-planner session, forward only the addressed speaker's plan or state. */
  function alignmentFromHost(peerId: string, message: Extract<ClientMessage, { type: 'acoustic.plan' | 'acoustic.state' }>): void {
    const session = registry.sessionOf(peerId);
    if (!session || session.hostPeerId !== peerId || session.planner !== 'host') {
      send(peerId, { type: 'error', code: 'forbidden', message: 'only the host of a host-planner session sends plans and states' });
      return;
    }
    const { to } = message;
    if (to === peerId || !session.members.has(to)) {
      send(peerId, { type: 'error', code: 'unknown_peer', message: `no speaker ${to} in this session` });
      return;
    }
    if (message.type === 'acoustic.state') {
      const { type: _type, to: _to, ...state } = message;
      sendSpeakerState(to, state);
    } else {
      const { to: _to, ...plan } = message;
      send(to, plan);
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

  wss.on('close', () => {
    for (const plan of planning.values()) {
      clearTimeout(plan.timer);
    }
    planning.clear();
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
    plannerStatus(code) {
      return planning.get(code)?.status ?? null;
    },
  };
}
