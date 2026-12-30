// Composes the HTTP server, the WebSocket endpoint, the datagram socket and the session registry. No process-level side
// effects: server.ts owns environment, signals and logging.

import { createSocket, type Socket } from 'node:dgram';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv6, type AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import packageJson from '../package.json' with { type: 'json' };
import { helperNowNanos } from './clock.ts';
import type { HelperConfig } from './config.ts';
import { PROTOCOL_VERSION } from './protocol.ts';
import { SessionRegistry, type SessionSnapshot } from './sessions.ts';
import { attachSignaling } from './signaling.ts';
import type { AcousticStatus } from './spatial/index.ts';

export const WEBSOCKET_PATH = '/ws';
/** Room for a burst of probes, and for one frame to every speaker. */
const DATAGRAM_BUFFER_BYTES = 1 << 20;

export interface HelperServer {
  readonly httpServer: Server;
  /** Starts listening; resolves with the bound address (useful with port 0). */
  listen(): Promise<AddressInfo>;
  /** Disconnects every peer and stops listening. */
  close(): Promise<void>;
  /**
   * In-process snapshot of the live sessions, for an embedding program such as the simulator.
   * Deliberately not served over HTTP: the helper never lists sessions to peers.
   */
  sessions(): SessionSnapshot[];
  /**
   * In-process: the last `acoustic.status` the helper planner sent a session's host (null for a
   * host-planner session or before the first plan). Never served, like `sessions()`.
   */
  plannerStatus(code: string): AcousticStatus | null;
}

export function createHelperServer(config: HelperConfig, now: () => number = helperNowNanos): HelperServer {
  const registry = new SessionRegistry({
    maxSessions: config.maxSessions,
    maxPeersPerSession: config.maxPeersPerSession,
  });
  const startedAt = Date.now();

  const httpServer = createServer((request, response) => {
    handleHttp(request, response);
  });

  let datagrams: Socket | null = null;
  const wss = new WebSocketServer({ server: httpServer, path: WEBSOCKET_PATH, maxPayload: config.maxMessageBytes });
  const stats = attachSignaling(wss, {
    registry,
    now,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    maxBufferedBytes: config.maxBufferedBytes,
    planner: config.planner,
    ...(config.plannerOptions ? { plannerOptions: config.plannerOptions } : {}),
    ...(config.plannerWorker ? { plannerWorker: config.plannerWorker } : {}),
    datagrams: () => datagrams && {
      port: datagrams.address().port,
      // An unreachable speaker loses its datagrams, like any lost one.
      send: (bytes, { address, port }) => datagrams?.send(bytes, port, address, () => {}),
    },
  });

  /** The program's port is the helper's own when it is free. Without any, speakers use their control connection. */
  async function openDatagrams(preferredPort: number): Promise<void> {
    for (const port of [preferredPort, 0]) {
      const socket = createSocket({ type: isIPv6(config.host) ? 'udp6' : 'udp4', recvBufferSize: DATAGRAM_BUFFER_BYTES, sendBufferSize: DATAGRAM_BUFFER_BYTES });
      const bound = await new Promise<boolean>((resolve) => {
        socket.once('error', () => resolve(false));
        socket.bind(port, config.host, () => resolve(true));
      });
      if (bound) {
        socket.on('error', () => {});
        socket.on('message', (bytes, from) => stats.receiveDatagram(bytes, from));
        datagrams = socket;
        return;
      }
      socket.close();
    }
  }

  function handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const path = new URL(request.url ?? '/', 'http://helper').pathname;
    if (request.method === 'GET' && path === '/health') {
      sendJson(response, 200, {
        status: 'ok',
        name: packageJson.name,
        version: packageJson.version,
        protocolVersion: PROTOCOL_VERSION,
        sessions: registry.sessionCount,
        peers: stats.peerCount,
        droppedAudioFrames: stats.droppedFrames,
        datagramPeers: stats.datagramPeers,
        repairedFrames: stats.repairedFrames,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      });
      return;
    }
    sendJson(response, 404, { error: 'not_found' });
  }

  return {
    httpServer,
    sessions: () => registry.list(),
    plannerStatus: (code) => stats.plannerStatus(code),
    async listen() {
      const address = await new Promise<AddressInfo>((resolve, reject) => {
        const listening = () => {
          wss.off('error', failed);
          resolve(httpServer.address() as AddressInfo);
        };
        const failed = (error: Error) => {
          wss.off('listening', listening);
          reject(error);
        };
        // The WebSocket server forwards the underlying HTTP bind error.
        wss.once('listening', listening);
        wss.once('error', failed);
        httpServer.listen(config.port, config.host);
      });
      if (config.datagrams) await openDatagrams(address.port);
      return address;
    },
    async close() {
      datagrams?.close();
      datagrams = null;
      for (const client of wss.clients) {
        client.terminate();
      }
      await stats.close();
      await new Promise<void>((resolve, reject) => {
        wss.close(() => {
          httpServer.close((error: NodeJS.ErrnoException | undefined) => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
          });
        });
      });
    },
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}
