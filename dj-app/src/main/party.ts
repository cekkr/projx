// The "rave party instance": starts or reaches a helper, opens the DJ's host connection, creates a
// session and tracks its members. Electron-free so it is testable with node --test.

import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';
import { createHelperServer, WEBSOCKET_PATH, type HelperServer } from 'appx-node-helper/app';
import { DEFAULT_CONFIG } from 'appx-node-helper/config';
import { PROTOCOL_VERSION } from 'appx-node-helper/protocol';
import { idleStatus, type PartyMode, type PartyPeer, type PartyStatus } from '../shared/ipc.ts';

export interface PartyServiceOptions {
  /** Display name announced in `session.create`. */
  hostName: string;
  /** Bind address of the embedded helper in `lan` mode: 0.0.0.0 to accept speakers on the network. */
  lanBindAddress: string;
  connectTimeoutMs?: number;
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
    return { kind: 'lan', port };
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
    return { kind: 'remote', url: parsed.toString() };
  }
  throw new Error('party mode kind must be "lan" or "remote"');
}

/** Non-internal IPv4 addresses of this machine, for speaker join URLs. */
export function lanIPv4Addresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((address) => address !== undefined && address.family === 'IPv4' && !address.internal)
    .map((address) => address!.address);
}

export class PartyService {
  readonly #options: Required<PartyServiceOptions>;
  readonly #listeners = new Set<(status: PartyStatus) => void>();
  #status: PartyStatus = idleStatus();
  #helper: HelperServer | undefined;
  #socket: WebSocket | undefined;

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
    this.#update({ ...idleStatus(), state: 'starting', mode });
    try {
      let helperUrl: string;
      let joinUrls: string[];
      if (mode.kind === 'lan') {
        const bind = this.#options.lanBindAddress;
        this.#helper = createHelperServer({ ...DEFAULT_CONFIG, host: bind, port: mode.port });
        const { port } = await this.#helper.listen();
        helperUrl = `ws://127.0.0.1:${port}${WEBSOCKET_PATH}`;
        const hosts = bind === '0.0.0.0' ? lanIPv4Addresses() : [bind];
        joinUrls = hosts.map((host) => `ws://${host}:${port}${WEBSOCKET_PATH}`);
      } else {
        helperUrl = mode.url;
        joinUrls = [mode.url];
      }
      const sessionCode = await this.#openHostConnection(helperUrl);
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

  /** Connects as host, creates the session, and keeps listening for membership changes. */
  #openHostConnection(url: string): Promise<string> {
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
            socket.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'session.create', name: this.#options.hostName }));
            break;
          case 'session.created':
            created = true;
            clearTimeout(timer);
            resolve(String(message.sessionCode));
            break;
          case 'session.peers':
            if (Array.isArray(message.peers)) {
              this.#update({ ...this.#status, peers: message.peers.filter(isPeer) });
            }
            break;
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
          this.#update({ ...this.#status, state: 'error', peers: [], error: 'connection to the helper was lost' });
        }
      });
    });
  }

  async #teardown(): Promise<void> {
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
