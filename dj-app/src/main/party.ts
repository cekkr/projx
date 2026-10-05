// The "rave party instance": starts or reaches a helper, opens the DJ's host connection, creates a
// session, tracks its members, and takes part in spatial alignment (docs/PROTOCOL.md §9): the helper
// plans by default; in host-planner sessions this service runs the same planner itself. Electron-free
// so it is testable with node --test.

import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';
import { createHelperServer, WEBSOCKET_PATH, type HelperServer } from 'appx-node-helper/app';
import { DEFAULT_CONFIG } from 'appx-node-helper/config';
import { PROTOCOL_VERSION } from 'appx-node-helper/protocol';
import {
  acceptPlan,
  AcousticPlanner,
  parseAcousticAck,
  parseAcousticReport,
  parseAcousticStatus,
  parseSpeakerPlan,
  type AcousticAck,
  type AcousticReport,
  type PlannerOptions,
  type SpeakerPlan,
} from 'appx-node-helper/spatial';
import {
  idleStatus,
  MAX_DJ_SET_LOOKAHEAD_MS,
  type AlignmentStatus,
  type PartyMode,
  type PartyPeer,
  type PartyStatus,
  type PlannerChoice,
} from '../shared/ipc.ts';

export interface PartyServiceOptions {
  /** Display name announced in `session.create`. */
  hostName: string;
  /** Bind address of the embedded helper in `lan` mode: 0.0.0.0 to accept speakers on the network. */
  lanBindAddress: string;
  connectTimeoutMs?: number;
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
 */
export function paReport(lookaheadMs: number): AcousticReport {
  return { ...PA_REPORT, delayWindow: { minNanos: 0, maxNanos: Math.round(lookaheadMs * 1e6) } };
}

const clockOrigin = process.hrtime.bigint();

/** Monotonic nanoseconds for the planner (never wall-clock time). */
function nowNanos(): number {
  return Number(process.hrtime.bigint() - clockOrigin);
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
    return { kind: 'lan', port, planner: parsePlanner(mode.planner), djSetLookaheadMs: parseLookahead(mode.djSetLookaheadMs) };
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
    return { kind: 'remote', url: parsed.toString(), planner: parsePlanner(mode.planner), djSetLookaheadMs: parseLookahead(mode.djSetLookaheadMs) };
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
  /** This app's peer id in the session. */
  #selfId: string | undefined;
  /** Host-planner sessions only. */
  #planner: AcousticPlanner | undefined;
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

  async start(mode: PartyMode): Promise<PartyStatus> {
    if (this.#status.state !== 'idle' && this.#status.state !== 'error') {
      throw new Error(`cannot start a party while ${this.#status.state}`);
    }
    const lookaheadMs = mode.djSetLookaheadMs ?? 0;
    this.#paReport = paReport(lookaheadMs);
    this.#update({ ...idleStatus(), state: 'starting', mode, djSet: lookaheadMs > 0 ? { lookaheadMs, delayMs: null } : null });
    try {
      let helperUrl: string;
      let joinUrls: string[];
      if (mode.kind === 'lan') {
        const bind = this.#options.lanBindAddress;
        const plannerOptions = this.#options.plannerOptions;
        this.#helper = createHelperServer({ ...DEFAULT_CONFIG, host: bind, port: mode.port, ...(plannerOptions ? { plannerOptions } : {}) });
        const { port } = await this.#helper.listen();
        helperUrl = `ws://127.0.0.1:${port}${WEBSOCKET_PATH}`;
        const hosts = bind === '0.0.0.0' ? lanIPv4Addresses() : [bind];
        joinUrls = hosts.map((host) => `ws://${host}:${port}${WEBSOCKET_PATH}`);
      } else {
        helperUrl = mode.url;
        joinUrls = [mode.url];
      }
      const sessionCode = await this.#openHostConnection(helperUrl, mode.planner ?? 'helper');
      this.#update({ ...this.#status, state: 'live', helperUrl, joinUrls, sessionCode });
    } catch (error) {
      await this.#teardown();
      this.#update({ ...idleStatus(), state: 'error', mode, error: error instanceof Error ? error.message : String(error) });
    }
    return this.#status;
  }

  async stop(): Promise<PartyStatus> {
    if (this.#status.state === 'idle') {
      return this.#status;
    }
    this.#update({ ...this.#status, state: 'stopping' });
    await this.#teardown();
    this.#update(idleStatus());
    return this.#status;
  }

  /** Connects as host, creates the session, and keeps listening for membership and alignment. */
  #openHostConnection(url: string, planner: PlannerChoice): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.#socket = socket;
      let created = false;
      const timer = setTimeout(() => {
        reject(new Error(`no answer from helper at ${url}`));
        socket.terminate();
      }, this.#options.connectTimeoutMs);

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          return;
        }
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(data.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (message.type) {
          case 'welcome':
            socket.send(encode({ type: 'session.create', name: this.#options.hostName, planner }));
            break;
          case 'session.created':
            created = true;
            clearTimeout(timer);
            // A helper that predates planning, or has it turned off, leaves the planning to the host.
            this.#startAlignment(socket, String(message.peerId), message.planner === 'helper' ? 'helper' : 'host');
            resolve(String(message.sessionCode));
            break;
          case 'session.peers':
            if (Array.isArray(message.peers)) {
              const peers = message.peers.filter(isPeer);
              this.#update({ ...this.#status, peers });
              this.#syncPlannerMembers(socket, peers);
            }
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
              this.#setAlignment({ planner: 'host', ...this.#planner.status() });
            }
            break;
          }
          case 'error':
            if (!created) {
              clearTimeout(timer);
              reject(new Error(`helper refused the session: ${String(message.message)}`));
            }
            break;
        }
      });
      socket.on('error', (error) => {
        if (!created) {
          clearTimeout(timer);
          reject(error);
        }
      });
      socket.on('close', () => {
        if (created && this.#socket === socket && this.#status.state === 'live') {
          this.#stopPlanning();
          this.#update({ ...this.#status, state: 'error', peers: [], alignment: null, error: 'connection to the helper was lost' });
        }
      });
    });
  }

  /** The PA joins the alignment: reported to the helper planner, or to this app's own planner. */
  #startAlignment(socket: WebSocket, selfId: string, planner: PlannerChoice): void {
    this.#selfId = selfId;
    this.#acceptedVersion = 0;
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
    this.#setAlignment({ planner: 'host', ...planner.status() });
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
      this.#setAlignment({ planner: 'host', ...planner.status() });
    }, Math.max(0, (due - nowNanos()) / 1e6));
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
  }

  async #teardown(): Promise<void> {
    this.#stopPlanning();
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
    const helper = this.#helper;
    this.#helper = undefined;
    await helper?.close();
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
