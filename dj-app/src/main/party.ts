// The "rave party instance": starts or reaches a helper, opens the DJ's host connection, creates a
// session, tracks its members, and takes part in spatial alignment (docs/PROTOCOL.md §9): the helper
// plans by default; in host-planner sessions this service runs the same planner itself. Electron-free
// so it is testable with node --test.

import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';
import { createHelperServer, WEBSOCKET_PATH, type HelperServer } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import { isSessionCode, parseProgramStream, PROTOCOL_VERSION } from 'projx-node-helper/protocol';
import {
  acceptPlan,
  AcousticPlanner,
  parseAcousticAck,
  parseAcousticReport,
  parseAcousticStatus,
  parseSpeakerPlan,
  sameSpeakerPlanningState,
  speakerPlanningState,
  type AcousticAck,
  type AcousticReport,
  type PlannerOptions,
  type SpeakerPlan,
  type SpeakerPlanningState,
} from 'projx-node-helper/spatial';
import {
  idleStatus,
  MAX_DJ_SET_LOOKAHEAD_MS,
  type AlignmentStatus,
  type PartyMode,
  type PartyPeer,
  type PartyStatus,
  type PlannerChoice,
} from '../shared/ipc.ts';
import { isProgramLayout, PROGRAM_FORMATS, type ProgramLayout } from '../shared/program-layout.ts';
import { ClockSyncEstimator } from '../shared/clock-sync.ts';
import { parseProgramDatagram } from '../shared/program-datagram.ts';

export interface PartyServiceOptions {
  /** Display name announced in `session.create`. */
  hostName: string;
  /** Bind address of the embedded helper in `lan` mode: 0.0.0.0 to accept speakers on the network. */
  lanBindAddress: string;
  connectTimeoutMs?: number;
  /** The embedded helper's planner thread, bundled with this app. Without it that helper plans on this thread. */
  plannerWorker?: string;
  /** Planner tuning for this app's planner and the embedded helper's (tests); defaults are the §9.4 values. */
  plannerOptions?: Partial<PlannerOptions>;
}

/**
 * The DJ's own member of the alignment: the PA, the DJ set. When the mixer drives it, its delay cannot
 * change: it plays at once and reproduces every band.
 */
export const PA_REPORT: Readonly<AcousticReport> = {
  delayWindow: { minNanos: 0, maxNanos: 0 },
  bands: [true, true, true, true, true, true],
  maxBandSpreadNanos: 0,
  observations: [],
};

/**
 * The PA's report for a party: when the DJ set plays through this app it may wait up to its look-ahead
 * (docs/PROTOCOL.md §10.7), and the planner chooses how long from its nearest speakers' delivery.
 * A stereo or surround layout asks for the channel field (§11.2).
 */
export function paReport(lookaheadMs: number, layout: ProgramLayout = 'mono'): AcousticReport {
  return { ...PA_REPORT, ...(layout === 'mono' ? {} : { channelLayout: layout }), delayWindow: { minNanos: 0, maxNanos: Math.round(lookaheadMs * 1e6) } };
}

/** Program frames wait for a slow remote helper this long, then are dropped: late ones would only delay the rest. */
const MAX_BUFFERED_PROGRAM_BYTES = 64 * 1024;

const clockOrigin = process.hrtime.bigint();
const CLOCK_PROBE_INTERVAL_MS = 2_000;
const CLOCK_PROBE_INTERVAL_NANOS = BigInt(CLOCK_PROBE_INTERVAL_MS) * 1_000_000n;
const CLOCK_MEASUREMENT_MAX_AGE = 3n * CLOCK_PROBE_INTERVAL_NANOS;

/** The DJ main-process clock and the reference for its embedded LAN helper. */
export function djNowNanos(): bigint {
  return process.hrtime.bigint() - clockOrigin;
}

/** The existing planner and helper v0 wire use numeric nanoseconds. */
function nowNanos(): number {
  return Number(djNowNanos());
}

/** Validates an untrusted IPC argument. Throws with a user-readable message. */
export function parsePartyMode(value: unknown): PartyMode {
  if (typeof value !== 'object' || value === null) {
    throw new Error('party mode must be an object');
  }
  const mode = value as Record<string, unknown>;
  if (mode.kind === 'lan') {
    const port = mode.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error('port must be an integer between 0 and 65535');
    }
    return { kind: 'lan', port, planner: parsePlanner(mode.planner), djSetLookaheadMs: parseLookahead(mode.djSetLookaheadMs), programLayout: parseLayout(mode.programLayout) };
  }
  if (mode.kind === 'remote') {
    const url = typeof mode.url === 'string' ? mode.url.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('helper URL is not a valid URL');
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error('helper URL must start with ws:// or wss://');
    }
    return { kind: 'remote', url: parsed.toString(), planner: parsePlanner(mode.planner), djSetLookaheadMs: parseLookahead(mode.djSetLookaheadMs), programLayout: parseLayout(mode.programLayout) };
  }
  throw new Error('party mode kind must be "lan" or "remote"');
}

function parseLookahead(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_DJ_SET_LOOKAHEAD_MS) {
    throw new Error(`DJ set look-ahead must be an integer from 0 to ${MAX_DJ_SET_LOOKAHEAD_MS} ms`);
  }
  return value;
}

function parseLayout(value: unknown): ProgramLayout {
  if (value === undefined || isProgramLayout(value)) {
    return value ?? 'stereo';
  }
  throw new Error('program layout must be "mono", "stereo" or "surround"');
}

function parsePlanner(value: unknown): PlannerChoice {
  if (value === undefined || value === 'helper' || value === 'host') {
    return value ?? 'helper';
  }
  throw new Error('planner must be "helper" or "host"');
}

/** Non-internal IPv4 addresses of this machine, for speaker join URLs. */
export function lanIPv4Addresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((address) => address !== undefined && address.family === 'IPv4' && !address.internal)
    .map((address) => address!.address);
}

export class PartyService {
  readonly #options: PartyServiceOptions & { connectTimeoutMs: number };
  readonly #listeners = new Set<(status: PartyStatus) => void>();
  #status: PartyStatus = idleStatus();
  #helper: HelperServer | undefined;
  #socket: WebSocket | undefined;
  #startAbort: AbortController | undefined;
  #startTask: Promise<void> | undefined;
  #stopTask: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #stopClockProbes: (() => void) | undefined;
  #receiveClockReply: ((reply: Record<string, unknown>, received: bigint) => void) | undefined;
  /** This app's peer id in the session. */
  #selfId: string | undefined;
  #supportsProgramStream = false;
  #programEpoch = 0;
  /** Host-planner sessions only. */
  #planner: AcousticPlanner | undefined;
  #forwardsSpeakerState = false;
  #sentSpeakerStates = new Map<string, SpeakerPlanningState>();
  #planTimer: ReturnType<typeof setTimeout> | undefined;
  /** Last plan version the PA accepted. */
  #acceptedVersion = 0;
  /** What the PA can execute this party: its window from the DJ set's look-ahead. */
  #paReport: AcousticReport = PA_REPORT;

  constructor(options: PartyServiceOptions) {
    this.#options = { connectTimeoutMs: 5_000, ...options };
  }

  get status(): PartyStatus {
    return this.#status;
  }

  onStatus(listener: (status: PartyStatus) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Queues a decoder configuration on the current host connection and returns its new epoch. */
  announceProgramStream(hostPeerId: unknown, firstSequence: unknown, opusHead: unknown, paLatencyNanos?: unknown): number | null {
    const socket = this.#liveSocket(hostPeerId);
    if (!socket) throw new Error('The program announcement does not belong to the live party');
    const layout = this.#status.programLayout ?? 'mono';
    const stream = parseProgramStream({
      epoch: this.#programEpoch + 1, firstSequence, opusHead, ...(layout === 'surround' ? { layout } : {}), ...(paLatencyNanos === undefined ? {} : { paLatencyNanos }),
    });
    if (!stream) throw new Error('Invalid program stream configuration or exhausted epochs');
    // Byte 9 of the header is its channel count.
    if (Number.parseInt(stream.opusHead.slice(18, 20), 16) !== PROGRAM_FORMATS[layout].channelsPerStream) {
      throw new Error("The program stream does not match the party's channel layout");
    }
    if (!this.#supportsProgramStream) return null;
    socket.send(encode({ type: 'program.stream', ...stream }));
    this.#programEpoch = stream.epoch;
    return stream.epoch;
  }

  /** Hands one datagram of the current epoch to the helper. False when it was dropped. */
  sendProgramFrame(hostPeerId: unknown, datagram: unknown): boolean {
    const socket = this.#liveSocket(hostPeerId);
    if (!socket || !(datagram instanceof Uint8Array) || socket.bufferedAmount > MAX_BUFFERED_PROGRAM_BYTES) return false;
    if (this.#programEpoch === 0 || parseProgramDatagram(datagram)?.epoch !== this.#programEpoch) return false;
    socket.send(datagram, { binary: true });
    return true;
  }

  #liveSocket(hostPeerId: unknown): WebSocket | undefined {
    const socket = this.#socket;
    return this.#status.state === 'live' && this.#selfId && hostPeerId === this.#selfId && socket?.readyState === WebSocket.OPEN ? socket : undefined;
  }

  async start(mode: PartyMode): Promise<PartyStatus> {
    if (this.#startTask || this.#stopTask || (this.#status.state !== 'idle' && this.#status.state !== 'error')) {
      throw new Error(`cannot start a party while ${this.#status.state}`);
    }
    const controller = new AbortController();
    this.#startAbort = controller;
    // Register startup before notifying listeners, which can call stop immediately.
    this.#startTask = Promise.resolve().then(() => this.#start(mode, controller.signal));
    const lookaheadMs = mode.djSetLookaheadMs ?? 0;
    this.#paReport = paReport(lookaheadMs);
    this.#update({ ...idleStatus(), state: 'starting', mode, djSet: lookaheadMs > 0 ? { lookaheadMs, delayMs: null } : null, programLayout: 'mono' });
    try {
      await this.#startTask;
    } finally {
      this.#startTask = undefined;
      this.#startAbort = undefined;
    }
    return this.#status;
  }

  async #start(mode: PartyMode, signal: AbortSignal): Promise<void> {
    try {
      await this.#closing;
      signal.throwIfAborted();
      let helperUrl: string;
      let joinUrls: string[];
      if (mode.kind === 'lan') {
        const bind = this.#options.lanBindAddress;
        const { plannerOptions, plannerWorker } = this.#options;
        this.#helper = createHelperServer({
          ...DEFAULT_CONFIG, host: bind, port: mode.port, ...(plannerOptions ? { plannerOptions } : {}), ...(plannerWorker ? { plannerWorker } : {}),
        }, nowNanos);
        const { port } = await this.#helper.listen();
        signal.throwIfAborted();
        helperUrl = `ws://127.0.0.1:${port}${WEBSOCKET_PATH}`;
        const hosts = bind === '0.0.0.0' ? lanIPv4Addresses() : [bind];
        joinUrls = hosts.map((host) => `ws://${host}:${port}${WEBSOCKET_PATH}`);
      } else {
        helperUrl = mode.url;
        joinUrls = [mode.url];
      }
      const { sessionCode, socket } = await this.#openHostConnection(helperUrl, mode.planner ?? 'helper', signal);
      signal.throwIfAborted();
      if (socket.readyState !== WebSocket.OPEN) throw new Error('the helper closed the connection during startup');
      this.#update({ ...this.#status, state: 'live', helperUrl, joinUrls, sessionCode });
      if (mode.kind === 'remote' && !signal.aborted) this.#startClockProbes(socket);
    } catch (error) {
      if (!signal.aborted) {
        await this.#teardown();
        if (!signal.aborted) this.#update({ ...idleStatus(), state: 'error', mode, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async stop(): Promise<PartyStatus> {
    if (this.#status.state === 'idle') {
      return this.#status;
    }
    if (!this.#stopTask) {
      this.#stopTask = Promise.resolve().then(async () => {
        try {
          await this.#startTask;
          await this.#teardown();
        } finally {
          this.#stopTask = undefined;
          this.#update(idleStatus());
        }
      });
      this.#startAbort?.abort();
      this.#update({ ...this.#status, state: 'stopping', helperRoundTripNanos: null });
    }
    await this.#stopTask;
    return this.#status;
  }

  /** Connects as host, creates the session, and keeps listening for membership and alignment. */
  #openHostConnection(url: string, planner: PlannerChoice, signal: AbortSignal): Promise<{ sessionCode: string; socket: WebSocket }> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.#socket = socket;
      let peerId: string | undefined;
      let sessionCode: string | undefined;
      const cleanHandshake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => {
        cleanHandshake();
        reject(error);
        socket.terminate();
      };
      const abort = () => fail(new Error('party start was cancelled'));
      const timer = setTimeout(() => fail(new Error('the helper did not answer')), this.#options.connectTimeoutMs);
      signal.addEventListener('abort', abort, { once: true });

      socket.on('message', (data, isBinary) => {
        if (isBinary || this.#socket !== socket || this.#status.state === 'stopping') return;
        const received = this.#receiveClockReply && djNowNanos();
        const message = parseFrame(data.toString());
        if (!message) return;
        if (message.type === 'welcome' && !peerId && (message.v !== PROTOCOL_VERSION || message.protocolVersion !== PROTOCOL_VERSION)) {
          fail(new Error('the helper uses an incompatible protocol version'));
          return;
        }
        if (message.v !== PROTOCOL_VERSION) return;
        if (!sessionCode && message.type !== 'welcome' && message.type !== 'session.created' && message.type !== 'error') return;
        switch (message.type) {
          case 'welcome':
            if (!peerId && typeof message.peerId === 'string' && message.peerId) {
              peerId = message.peerId;
              socket.send(encode({ type: 'session.create', name: this.#options.hostName, planner }));
            }
            break;
          case 'session.created':
            if (sessionCode || !peerId || message.peerId !== peerId || typeof message.sessionCode !== 'string' || !isSessionCode(message.sessionCode)) return;
            sessionCode = message.sessionCode;
            this.#supportsProgramStream = message.programStream === true;
            cleanHandshake();
            if (message.channelLayouts === true) {
              const layout = this.#status.mode?.programLayout ?? 'stereo';
              this.#paReport = paReport(this.#status.djSet?.lookaheadMs ?? 0, layout);
              this.#update({ ...this.#status, programLayout: layout });
            }
            // A helper that predates planning, or has it turned off, leaves the planning to the host.
            this.#startAlignment(socket, peerId, message.planner === 'helper' ? 'helper' : 'host', message.speakerState === true);
            resolve({ sessionCode, socket });
            break;
          case 'session.peers':
            if (message.sessionCode === sessionCode && Array.isArray(message.peers)) {
              const peers = message.peers.filter(isPeer);
              this.#update({ ...this.#status, peers });
              this.#syncPlannerMembers(socket, peers);
            }
            break;
          case 'clock.reply':
            if (received !== undefined) this.#receiveClockReply?.(message, received);
            break;
          case 'acoustic.plan': {
            const plan = parseSpeakerPlan(message);
            if (plan.ok && !this.#planner) {
              this.#applyOwnPlan(plan.value, (ack) => socket.send(encode({ type: 'acoustic.ack', ...ack })));
            }
            break;
          }
          case 'acoustic.status': {
            const status = parseAcousticStatus(message);
            if (status.ok && !this.#planner) {
              this.#setAlignment({ planner: 'helper', ...status.value });
            }
            break;
          }
          case 'acoustic.report': {
            const report = parseAcousticReport(message);
            if (report.ok && this.#planner && typeof message.from === 'string') {
              this.#planner.report(message.from, report.value, nowNanos());
              this.#schedulePlanning(socket);
            }
            break;
          }
          case 'acoustic.ack': {
            const ack = parseAcousticAck(message);
            if (ack.ok && this.#planner && typeof message.from === 'string' && this.#planner.ack(message.from, ack.value)) {
              this.#publishHostAlignment(socket, this.#planner);
            }
            break;
          }
          case 'error':
            if (!sessionCode && typeof message.message === 'string') {
              fail(new Error(`helper refused the session: ${message.message}`));
            }
            break;
        }
      });
      socket.on('error', (error) => {
        if (!sessionCode) fail(error);
      });
      socket.on('close', () => {
        if (!sessionCode) {
          cleanHandshake();
          reject(new Error('the helper closed the connection before creating a session'));
        } else if (this.#socket === socket && this.#status.state === 'live') {
          void this.#teardown();
          this.#update({ ...idleStatus(), mode: this.#status.mode, state: 'error', error: 'connection to the helper was lost' });
        }
      });
    });
  }

  /** Remote helper diagnostics. Only the embedded LAN clock is a timing reference. */
  #startClockProbes(socket: WebSocket): void {
    const estimator = new ClockSyncEstimator();
    let pending: bigint | undefined;
    let lastAccepted: bigint | undefined;

    const publish = (helperRoundTripNanos: number | null) => {
      if (this.#socket === socket && this.#status.state === 'live' && this.#status.helperRoundTripNanos !== helperRoundTripNanos) {
        this.#update({ ...this.#status, helperRoundTripNanos });
      }
    };

    this.#receiveClockReply = (reply, received) => {
      if (pending === undefined || reply.t0 !== Number(pending) || received - pending >= CLOCK_PROBE_INTERVAL_NANOS) return;
      if (typeof reply.t1 !== 'number' || typeof reply.t2 !== 'number' || !Number.isSafeInteger(reply.t1) || !Number.isSafeInteger(reply.t2)) return;
      if (!estimator.add({ clientSend: pending, hostReceive: BigInt(reply.t1), hostSend: BigInt(reply.t2), clientReceive: received })) return;
      pending = undefined;
      lastAccepted = received;
      const estimate = estimator.estimate;
      if (estimate) publish(Number(estimate.roundTripNanos));
    };

    const probe = () => {
      const sent = djNowNanos();
      if (lastAccepted !== undefined && sent - lastAccepted >= CLOCK_MEASUREMENT_MAX_AGE) {
        estimator.clear();
        lastAccepted = undefined;
        publish(null);
      }
      if (socket.readyState !== WebSocket.OPEN || !Number.isSafeInteger(Number(sent))) return;
      pending = sent;
      socket.send(encode({ type: 'clock.probe', t0: Number(sent) }));
    };

    const timer = setInterval(probe, CLOCK_PROBE_INTERVAL_MS).unref();
    this.#stopClockProbes = () => clearInterval(timer);
    probe();
  }

  /** The PA joins the alignment: reported to the helper planner, or to this app's own planner. */
  #startAlignment(socket: WebSocket, selfId: string, planner: PlannerChoice, forwardsSpeakerState: boolean): void {
    this.#selfId = selfId;
    this.#acceptedVersion = 0;
    this.#forwardsSpeakerState = forwardsSpeakerState;
    if (planner === 'host') {
      this.#planner = new AcousticPlanner(this.#options.plannerOptions);
      this.#planner.addMember(selfId, 'host');
      this.#planner.report(selfId, this.#paReport, nowNanos());
      this.#setAlignment({ planner, ...this.#planner.status() });
      this.#schedulePlanning(socket);
    } else {
      this.#setAlignment({ planner, planVersion: 0, coherent: false, maxArrivalSpreadNanos: null, speakers: [] });
      socket.send(encode({ type: 'acoustic.report', ...this.#paReport }));
    }
  }

  /** Host-planner sessions follow the helper's member list. */
  #syncPlannerMembers(socket: WebSocket, peers: readonly PartyPeer[]): void {
    const planner = this.#planner;
    if (!planner) {
      return;
    }
    const current = new Set(peers.map((peer) => peer.peerId));
    for (const member of planner.status().speakers) {
      if (!current.has(member.peerId)) {
        planner.removeMember(member.peerId, nowNanos());
      }
    }
    for (const peer of peers) {
      planner.addMember(peer.peerId, peer.role);
    }
    this.#publishHostAlignment(socket, planner);
    this.#schedulePlanning(socket);
  }

  #schedulePlanning(socket: WebSocket): void {
    clearTimeout(this.#planTimer);
    this.#planTimer = undefined;
    const due = this.#planner?.dueAt();
    if (due === undefined) {
      return;
    }
    this.#planTimer = setTimeout(() => {
      this.#planTimer = undefined;
      const planner = this.#planner;
      if (!planner || this.#socket !== socket) {
        return;
      }
      for (const [peerId, plan] of planner.solve(nowNanos())) {
        if (peerId === this.#selfId) {
          this.#applyOwnPlan(plan, (ack) => planner.ack(peerId, ack));
        } else {
          socket.send(encode({ type: 'acoustic.plan', to: peerId, ...plan }));
        }
      }
      this.#publishHostAlignment(socket, planner);
    }, Math.max(0, (due - nowNanos()) / 1e6));
  }

  #publishHostAlignment(socket: WebSocket, planner: AcousticPlanner): void {
    const status = planner.status();
    if (this.#forwardsSpeakerState) {
      const current = new Map<string, SpeakerPlanningState>();
      for (const entry of status.speakers) {
        if (entry.peerId === this.#selfId) continue;
        const state = speakerPlanningState(entry);
        if (!sameSpeakerPlanningState(this.#sentSpeakerStates.get(entry.peerId), state)) {
          socket.send(encode({ type: 'acoustic.state', to: entry.peerId, ...state }));
        }
        current.set(entry.peerId, state);
      }
      this.#sentSpeakerStates = current;
    }
    this.#setAlignment({ planner: 'host', ...status });
  }

  /** Verifies the PA's plan entry against what the PA can do (§9.5) and acknowledges it. */
  #applyOwnPlan(plan: SpeakerPlan, acknowledge: (ack: AcousticAck) => void): void {
    const rejection = acceptPlan(plan, this.#acceptedVersion, this.#paReport);
    if (rejection) {
      acknowledge({ version: plan.version, accepted: false, reason: rejection });
      return;
    }
    this.#acceptedVersion = plan.version;
    acknowledge({ version: plan.version, accepted: true });
    // The renderer moves the DJ set's output delay to it along the §9.6 ramp.
    if (this.#status.djSet) {
      this.#update({ ...this.#status, djSet: { ...this.#status.djSet, delayMs: plan.delayNanos / 1e6 } });
    }
  }

  #setAlignment(alignment: AlignmentStatus): void {
    this.#update({ ...this.#status, alignment });
  }

  #stopPlanning(): void {
    clearTimeout(this.#planTimer);
    this.#planTimer = undefined;
    this.#planner = undefined;
    this.#selfId = undefined;
    this.#forwardsSpeakerState = false;
    this.#sentSpeakerStates.clear();
  }

  #teardown(): Promise<void> | undefined {
    this.#stopClockProbes?.();
    this.#stopClockProbes = undefined;
    this.#receiveClockReply = undefined;
    this.#stopPlanning();
    this.#supportsProgramStream = false;
    this.#programEpoch = 0;
    const socket = this.#socket;
    this.#socket = undefined;
    const helper = this.#helper;
    this.#helper = undefined;
    let disconnected: Promise<void> | undefined;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      disconnected = new Promise<void>((resolve) => socket.once('close', resolve));
      socket.terminate();
    }
    if (disconnected || helper) {
      this.#closing = Promise.all([disconnected, helper?.close()])
        .then(() => undefined)
        .finally(() => { this.#closing = undefined; });
    }
    return this.#closing;
  }

  #update(status: PartyStatus): void {
    this.#status = status;
    for (const listener of this.#listeners) {
      listener(status);
    }
  }
}

function encode(message: Record<string, unknown>): string {
  return JSON.stringify({ v: PROTOCOL_VERSION, ...message });
}

function parseFrame(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Invalid helper frame.
  }
  return undefined;
}

function isPeer(value: unknown): value is PartyPeer {
  const peer = value as Partial<PartyPeer> | null;
  return (
    typeof peer === 'object' &&
    peer !== null &&
    typeof peer.peerId === 'string' &&
    (peer.role === 'host' || peer.role === 'speaker') &&
    typeof peer.name === 'string'
  );
}
