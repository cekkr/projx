// WebSocket peer handling: connects sockets to the session registry, relays control messages between
// the host and its speakers, answers clock probes, fans host audio frames out to speakers, and runs or
// forwards spatial-alignment planning (docs/PROTOCOL.md §9). Speakers with a datagram path (§10.8) receive the
// program there instead.

import { randomUUID } from 'node:crypto';
import type { RawData, WebSocket, WebSocketServer } from 'ws';
import { encode, parseClientMessage, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from './protocol.ts';
import type { Session, SessionRegistry } from './sessions.ts';
import { DatagramRelay, HeldFrames, type DatagramAddress } from './datagrams.ts';
import { programFrame } from './program.ts';
import { inlinePlanners, workerPlanners, type PlannerCommand, type PlannerRunner, type PlannerUpdate } from './planning.ts';
import {
  sameSpeakerPlanningState, speakerPlanningState,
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
  /** Script of the planner thread; without it sessions are planned on this one. */
  plannerWorker?: URL | string;
  /** The datagram socket, or null while there is none. */
  datagrams: () => { port: number; send: (bytes: Uint8Array, to: DatagramAddress) => void } | null;
}

export interface SignalingStats {
  readonly peerCount: number;
  /** Audio frames not delivered to a speaker because its send buffer was full. */
  readonly droppedFrames: number;
  /** The last `acoustic.status` the helper planner sent a session's host, or null (in-process only). */
  plannerStatus(code: string): AcousticStatus | null;
  /** Speakers the program currently reaches by datagram, and frames sent again on request. */
  readonly datagramPeers: number;
  readonly repairedFrames: number;
  receiveDatagram(bytes: Uint8Array, from: DatagramAddress): void;
  /** Ends the planner thread. */
  close(): Promise<void>;
}

interface PeerSocket {
  socket: WebSocket;
  alive: boolean;
  lastPlanningState?: SpeakerPlanningState;
  /** The planner command that added it to its session. */
  plannedFrom: number;
}

/** Helper-side planning state of one helper-planner session. */
interface Planning {
  /** Commands given to its planner so far. */
  commands: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Last `acoustic.status` sent to the host, to skip unchanged ones. */
  sentStatus: string;
  status: AcousticStatus | null;
}

export function attachSignaling(wss: WebSocketServer, options: SignalingOptions): SignalingStats {
  const { registry, now } = options;
  const peers = new Map<string, PeerSocket>();
  const planning = new Map<string, Planning>();
  /** Recent program frames by session code. */
  const heldFrames = new Map<string, HeldFrames>();
  let droppedFrames = 0;

  const relayed = new DatagramRelay({
    now,
    send: (bytes, to) => options.datagrams()?.send(bytes, to),
    heldFor: (peerId) => {
      const session = registry.sessionOf(peerId);
      return session && heldFrames.get(session.code);
    },
  });

  let planners: PlannerRunner = startPlanners();

  function startPlanners(): PlannerRunner {
    if (!options.plannerWorker) return inlinePlanners(options.plannerOptions, applyPlanning);
    return workerPlanners(options.plannerWorker, options.plannerOptions, applyPlanning, () => {
      // Members keep playing their plans. Their next reports refill the new planner.
      planners = startPlanners();
      for (const code of planning.keys()) {
        plan(code, { kind: 'open' });
        for (const { peerId, role } of registry.session(code)?.members.values() ?? []) plan(code, { kind: 'add', peerId, role });
      }
    });
  }

  function plan(code: string, command: PlannerCommand): void {
    const state = planning.get(code);
    if (state) planners.run(code, ++state.commands, command);
  }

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
    relayed.unregister(peerId);
    if (outcome.closed) {
      clearTimeout(planning.get(outcome.session.code)?.timer);
      plan(outcome.session.code, { kind: 'close' });
      planning.delete(outcome.session.code);
      heldFrames.delete(outcome.session.code);
      for (const memberId of outcome.session.members.keys()) {
        if (memberId !== peerId) {
          const member = peers.get(memberId);
          if (member) delete member.lastPlanningState;
          relayed.unregister(memberId);
          send(memberId, { type: 'session.closed', sessionCode: outcome.session.code, reason: 'host_left' });
        }
      }
    } else {
      broadcastPeers(outcome.session);
      plan(outcome.session.code, { kind: 'remove', peerId, at: now() });
    }
  }

  function addToPlan(code: string, peerId: string, role: 'host' | 'speaker'): void {
    peers.get(peerId)!.plannedFrom = (planning.get(code)?.commands ?? 0) + 1;
    plan(code, { kind: 'add', peerId, role });
  }

  /** Sends what a planner decided, and arms the session's timer for its next solve. */
  function applyPlanning({ session: code, through, plans, status, due }: PlannerUpdate): void {
    const state = planning.get(code), session = registry.session(code);
    if (!state || !session) return;
    // A planner thread can still be answering for a member that has left, or left and joined again.
    const isCurrent = (peerId: string) => registry.sessionOf(peerId)?.code === code && peers.get(peerId)!.plannedFrom <= through;
    for (const [memberId, entry] of plans) {
      if (isCurrent(memberId)) send(memberId, { type: 'acoustic.plan', ...entry });
    }
    const text = status && JSON.stringify(status);
    if (text && text !== state.sentStatus) {
      state.sentStatus = text;
      state.status = status;
      send(session.hostPeerId, { type: 'acoustic.status', ...status! });
      for (const entry of status!.speakers) {
        if (entry.peerId !== session.hostPeerId && isCurrent(entry.peerId)) sendSpeakerState(entry.peerId, speakerPlanningState(entry));
      }
    }
    clearTimeout(state.timer);
    state.timer = due === null ? undefined : setTimeout(() => {
      state.timer = undefined;
      plan(code, { kind: 'solve', at: now() });
    }, Math.max(0, (due - now()) / 1e6)).unref();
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
          planning.set(result.session.code, { commands: 0, timer: undefined, sentStatus: '', status: null });
        }
        send(peerId, { type: 'session.created', sessionCode: result.session.code, peerId, planner, speakerState: true, programStream: true, channelLayouts: true });
        broadcastPeers(result.session);
        plan(result.session.code, { kind: 'open' });
        addToPlan(result.session.code, peerId, 'host');
        return;
      }
      case 'session.join': {
        const result = registry.join(message.sessionCode, peerId, message.name);
        if (!result.ok) {
          send(peerId, { type: 'error', code: result.code, message: result.message });
          return;
        }
        const datagrams = options.datagrams();
        send(peerId, {
          type: 'session.joined',
          sessionCode: result.session.code,
          peerId,
          hostPeerId: result.session.hostPeerId,
          ...(datagrams ? { datagrams: { port: datagrams.port, token: relayed.register(peerId), bundles: true } } : {}),
        });
        if (result.session.programStream) send(peerId, { type: 'program.stream', ...result.session.programStream });
        broadcastPeers(result.session);
        addToPlan(result.session.code, peerId, 'speaker');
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
        heldFrames.set(session.code, new HeldFrames(stream.epoch));
        for (const memberId of session.members.keys()) {
          if (memberId !== peerId) send(memberId, message);
        }
        return;
      }
      case 'program.fallback': {
        // Only a live path has anything to resume, so repeating this message costs nothing.
        const session = registry.sessionOf(peerId);
        if (!session || !relayed.close(peerId) || message.from === undefined) return;
        const held = heldFrames.get(session.code);
        for (const bytes of held ? relayed.resume(peerId, held, BigInt(message.from)) : []) sendAudio(peerId, bytes);
        return;
      }
      case 'program.delivery': {
        const { type: _type, ...delivery } = message;
        relayed.deliver(peerId, delivery);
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
    if (!planning.has(session.code)) {
      if (peerId === session.hostPeerId) {
        send(peerId, { type: 'error', code: 'forbidden', message: 'the host plans this session itself' });
        return;
      }
      send(session.hostPeerId, { ...message, from: peerId });
      return;
    }
    if (message.type === 'acoustic.report') {
      const { type: _type, ...report } = message;
      plan(session.code, { kind: 'report', peerId, report, at: now() });
    } else {
      const { type: _type, ...ack } = message;
      plan(session.code, { kind: 'ack', peerId, ack });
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

  /**
   * Binary frames are audio from the host, forwarded unchanged to every speaker. A frame of the announced program
   * goes by datagram to the speakers that have a live path, and is kept for their repairs.
   */
  function fanOutAudio(fromPeerId: string, data: RawData): void {
    const session = registry.sessionOf(fromPeerId);
    if (!session || session.hostPeerId !== fromPeerId) {
      send(fromPeerId, { type: 'error', code: 'forbidden', message: 'only a session host may send audio frames' });
      return;
    }
    const bytes = toBytes(data);
    const frame = programFrame(bytes), held = heldFrames.get(session.code);
    const isProgram = frame !== undefined && frame.epoch === held?.epoch;
    if (isProgram) held!.hold(frame.sequence, bytes);
    const speakers = [...session.members.keys()].filter((memberId) => memberId !== fromPeerId);
    if (!isProgram) {
      for (const memberId of speakers) sendAudio(memberId, bytes);
      return;
    }
    // A late or repeated frame is held for repairs only.
    if (frame.sequence !== held!.newest) return;
    // Those who asked for single frames have the least time.
    speakers.sort((a, b) => relayed.framesPerDatagram(a) - relayed.framesPerDatagram(b));
    const datagrams = options.datagrams(), made = new Map<string, Uint8Array[]>();
    for (const memberId of speakers) {
      const path = datagrams && relayed.pathOf(memberId);
      for (const due of relayed.due(memberId, held!, made)) {
        if (path) datagrams!.send(due, path);
        else sendAudio(memberId, due);
      }
    }
  }

  function sendAudio(peerId: string, bytes: Uint8Array): void {
    const peer = peers.get(peerId);
    if (!peer || peer.socket.readyState !== peer.socket.OPEN) return;
    if (peer.socket.bufferedAmount > options.maxBufferedBytes) {
      droppedFrames++;
      return;
    }
    peer.socket.send(bytes, { binary: true });
  }

  wss.on('connection', (socket) => {
    const peerId = randomUUID();
    const peer: PeerSocket = { socket, alive: true, plannedFrom: 0 };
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
    for (const { timer } of planning.values()) {
      clearTimeout(timer);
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
    get datagramPeers() {
      return relayed.activePaths;
    },
    get repairedFrames() {
      return relayed.repairedFrames;
    },
    receiveDatagram: (bytes, from) => relayed.receive(bytes, from, now()),
    close: () => planners.close(),
  };
}

/** One message's own bytes, whichever way the socket delivered them. */
function toBytes(data: RawData): Uint8Array {
  return Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(Buffer.isBuffer(data) ? data : Buffer.from(data));
}
