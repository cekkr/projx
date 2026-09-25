// Contract between the main process, the preload bridge and the renderer. Main validates every
// renderer argument (see parsePartyMode); never trust these types at runtime.

export const IPC = {
  appInfo: 'app:info',
  partyStart: 'party:start',
  partyStop: 'party:stop',
  partyStatus: 'party:status',
  partyStatusChanged: 'party:status-changed',
  smokeReport: 'smoke:report',
} as const;

/** `lan`: embed the helper in this app, reachable on the local network. `remote`: use a helper URL. */
export type PartyMode = { kind: 'lan'; port: number } | { kind: 'remote'; url: string };

export type PartyState = 'idle' | 'starting' | 'live' | 'stopping' | 'error';

export interface PartyPeer {
  peerId: string;
  role: 'host' | 'speaker';
  name: string;
}

export interface PartyStatus {
  state: PartyState;
  mode: PartyMode | null;
  /** URL this app's host connection uses. */
  helperUrl: string | null;
  /** URLs speakers can use to reach the helper (LAN addresses in `lan` mode). */
  joinUrls: string[];
  sessionCode: string | null;
  peers: PartyPeer[];
  error: string | null;
}

export interface AppInfo {
  version: string;
  platform: string;
  electron: string;
  chrome: string;
  smokeTest: boolean;
}

export interface SmokeReport {
  ok: boolean;
  details: string[];
}

/** API exposed to the renderer as `window.appxDj` by the preload script. */
export interface DjApi {
  app: {
    info(): Promise<AppInfo>;
  };
  party: {
    start(mode: PartyMode): Promise<PartyStatus>;
    stop(): Promise<PartyStatus>;
    status(): Promise<PartyStatus>;
    /** Subscribes to status pushes; returns the unsubscribe function. */
    onStatus(listener: (status: PartyStatus) => void): () => void;
  };
  smoke: {
    report(report: SmokeReport): void;
  };
}

export function idleStatus(): PartyStatus {
  return { state: 'idle', mode: null, helperUrl: null, joinUrls: [], sessionCode: null, peers: [], error: null };
}
