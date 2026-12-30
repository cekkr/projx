// Runtime configuration from environment variables. Every variable is optional; see node/AGENTS.md.

import type { PlannerOptions } from './spatial/index.ts';

export interface HelperConfig {
  /** Interface to bind. Loopback by default; set PROJX_HOST=0.0.0.0 to serve a LAN or a cloud container. */
  host: string;
  /** TCP port; 0 picks a free port (tests). */
  port: number;
  maxSessions: number;
  maxPeersPerSession: number;
  /** Largest accepted WebSocket frame, text or binary. */
  maxMessageBytes: number;
  /** Interval between WebSocket pings; peers that miss one interval are dropped. */
  heartbeatIntervalMs: number;
  /** Per-speaker send-buffer ceiling; audio frames are dropped for a speaker above it. */
  maxBufferedBytes: number;
  /** Whether this helper plans spatial alignment for sessions that ask it to (docs/PROTOCOL.md §9.1). */
  planner: boolean;
  /** Planner tuning for embedding programs and tests; the defaults are the §9.4 values. */
  plannerOptions?: Partial<PlannerOptions>;
  /**
   * The planner thread's script (`src/planner-worker.ts`, or an embedding program's bundle of it). Without one
   * the helper plans on its own thread, and a large party's solve holds back the program.
   */
  plannerWorker?: URL | string;
  /** Offer speakers the program by UDP on the helper's port (docs/PROTOCOL.md §10.8). */
  datagrams: boolean;
}

export const DEFAULT_CONFIG: Readonly<HelperConfig> = {
  host: '127.0.0.1',
  port: 8787,
  maxSessions: 1_000,
  maxPeersPerSession: 256,
  maxMessageBytes: 64 * 1024,
  heartbeatIntervalMs: 30_000,
  maxBufferedBytes: 1024 * 1024,
  planner: true,
  datagrams: true,
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv): HelperConfig {
  return {
    ...DEFAULT_CONFIG,
    host: env.PROJX_HOST?.trim() || DEFAULT_CONFIG.host,
    port: integer(env, 'PROJX_PORT', DEFAULT_CONFIG.port, 0, 65_535),
    maxSessions: integer(env, 'PROJX_MAX_SESSIONS', DEFAULT_CONFIG.maxSessions, 1, 100_000),
    maxPeersPerSession: integer(env, 'PROJX_MAX_PEERS_PER_SESSION', DEFAULT_CONFIG.maxPeersPerSession, 2, 1_000),
    planner: onOff(env, 'PROJX_PLANNER', DEFAULT_CONFIG.planner),
    datagrams: onOff(env, 'PROJX_DATAGRAMS', DEFAULT_CONFIG.datagrams),
  };
}

function onOff(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (raw !== 'on' && raw !== 'off') {
    throw new ConfigError(`${name} must be "on" or "off", got "${raw}"`);
  }
  return raw === 'on';
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${name} must be an integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}
