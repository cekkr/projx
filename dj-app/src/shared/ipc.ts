// Contract between the main process, the preload bridge and the renderer. Main validates every
// renderer argument (see parsePartyMode); never trust these types at runtime.

import type { ProgramLayout } from './program-layout.ts';

export const IPC = {
  appInfo: 'app:info',
  clockProbe: 'clock:probe',
  partyStart: 'party:start',
  partyStop: 'party:stop',
  partyStatus: 'party:status',
  partyStatusChanged: 'party:status-changed',
  programStream: 'program:stream',
  programFrame: 'program:frame',
  smokeReport: 'smoke:report',
  smokeListen: 'smoke:listen',
} as const;

/** Who plans spatial alignment (docs/PROTOCOL.md §9.1): the helper (default) or this app (`host`). */
export type PlannerChoice = 'helper' | 'host';

/** The longest look-ahead the DJ set may declare, milliseconds (docs/PROTOCOL.md §10.7). */
export const MAX_DJ_SET_LOOKAHEAD_MS = 500;

/**
 * `lan`: embed the helper in this app, reachable on the local network. `remote`: use a helper URL.
 * `planner` defaults to `helper`. `djSetLookaheadMs` (0 by default): the DJ set plays through this app's
 * output and may wait this long for its nearest speakers' delivery (docs/PROTOCOL.md §10.7); 0: the mixer
 * drives the DJ set, which plays at once. `programLayout` (`stereo` by default): the channels the party
 * hears; speakers lean towards the ones their place asks for (docs/PROTOCOL.md §11).
 */
export type PartyMode =
  | { kind: 'lan'; port: number; planner?: PlannerChoice; djSetLookaheadMs?: number; programLayout?: ProgramLayout }
  | { kind: 'remote'; url: string; planner?: PlannerChoice; djSetLookaheadMs?: number; programLayout?: ProgramLayout };

export type PartyState = 'idle' | 'starting' | 'live' | 'stopping' | 'error';

export interface PartyPeer {
  peerId: string;
  role: 'host' | 'speaker';
  name: string;
}

/** Per-member alignment, as in `acoustic.status` (docs/PROTOCOL.md §6). */
export type AlignmentState =
  | 'waiting'
  | 'unmeasured'
  | 'aligned'
  | 'wavefront'
  | 'relay'
  | 'late'
  | 'excluded'
  | 'incoherent'
  | 'infeasible'
  | 'rejected';

export interface SpeakerAlignment {
  peerId: string;
  state: AlignmentState;
  /** Last planned common delay, or null before the first plan. */
  delayNanos: number | null;
  /** Last plan's six gains; absent before a plan or with an older helper. */
  bandGainDb?: Array<number | null>;
  /** Planner cuts beyond the selected program's supported bands; absent means unknown. */
  equalized?: boolean;
  /** What it plays of a stereo or surround program, per channel; absent means the whole program (§11.3). */
  channelGain?: number[];
  planVersion: number;
  ackedVersion: number;
  reason: string | null;
  /** Planned on its band-limited program (docs/PROTOCOL.md §10.7). */
  bandLimited?: boolean;
}

export interface AlignmentStatus {
  /** The effective planner: the helper, or this app. */
  planner: PlannerChoice;
  planVersion: number;
  coherent: boolean;
  maxArrivalSpreadNanos: number | null;
  speakers: SpeakerAlignment[];
}

export interface PartyStatus {
  state: PartyState;
  mode: PartyMode | null;
  /** URL this app's host connection uses. */
  helperUrl: string | null;
  /** Best recent round trip to the remote helper, or null when unmeasured. */
  helperRoundTripNanos: number | null;
  /** URLs speakers can use to reach the helper (LAN addresses in `lan` mode). */
  joinUrls: string[];
  sessionCode: string | null;
  peers: PartyPeer[];
  /** Spatial alignment of the live party, or null when not live. */
  alignment: AlignmentStatus | null;
  /**
   * The DJ set's delay when it plays through this app (docs/PROTOCOL.md §10.7): its look-ahead, and the
   * delay of the last plan it accepted (null before one); null when the mixer drives it.
   */
  djSet: { lookaheadMs: number; delayMs: number | null } | null;
  /** The live party's program: the chosen layout, or mono with a helper that cannot plan channels. */
  programLayout: ProgramLayout | null;
  error: string | null;
}

export interface AppInfo {
  version: string;
  platform: string;
  electron: string;
  chrome: string;
  smokeTest: boolean;
}

/** Two timestamps on the DJ main-process clock, shared with the embedded LAN helper. */
export interface DjClockReply {
  hostReceive: bigint;
  hostSend: bigint;
}

export interface SmokeListening {
  stream: { epoch: number; firstSequence: string; opusHead: string; paLatencyNanos?: number };
  /** Program datagrams that came by UDP, and how many came over the control connection before the path was live. */
  datagrams: Uint8Array<ArrayBuffer>[];
  overControl: number;
}

export interface SmokeReport {
  ok: boolean;
  details: string[];
}

/** API exposed to the renderer as `window.projxDj` by the preload script. */
export interface DjApi {
  app: {
    info(): Promise<AppInfo>;
  };
  clock: {
    probe(): Promise<DjClockReply>;
  };
  party: {
    start(mode: PartyMode): Promise<PartyStatus>;
    stop(): Promise<PartyStatus>;
    status(): Promise<PartyStatus>;
    /** Subscribes to status pushes; returns the unsubscribe function. */
    onStatus(listener: (status: PartyStatus) => void): () => void;
  };
  program: {
    /** Announces a stream in the live party's layout. Returns the assigned epoch, or null when the helper predates stream announcements. */
    announceStream(hostPeerId: string, firstSequence: string, opusHead: string, paLatencyNanos?: number): Promise<number | null>;
    /** Sends one program datagram of the announced epoch to the party (docs/PROTOCOL.md §10.8). */
    send(hostPeerId: string, datagram: Uint8Array): void;
  };
  smoke: {
    report(report: SmokeReport): void;
    /** Smoke test only: joins the live party as a speaker in the main process and returns what it received. */
    listen(frames: number): Promise<SmokeListening>;
  };
}

export function idleStatus(): PartyStatus {
  return { state: 'idle', mode: null, helperUrl: null, helperRoundTripNanos: null, joinUrls: [], sessionCode: null, peers: [], alignment: null, djSet: null, programLayout: null, error: null };
}
