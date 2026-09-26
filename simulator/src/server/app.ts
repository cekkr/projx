// The simulator's servers: the embedded helper (for the DJ app and the simulated devices) and an
// HTTP server with the dashboard, the real mobile UI wired to a simulated bridge, and a JSON API.
// Binds loopback only. No process-level side effects: main.ts owns environment, signals and logs.

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'appx-dsp';
import { createHelperServer, WEBSOCKET_PATH } from 'appx-node-helper/app';
import { DEFAULT_CONFIG } from 'appx-node-helper/config';
import type { PlannerOptions } from 'appx-node-helper/spatial';
import { PLAYBACK_MODES, Simulation, type PlaybackMode } from '../party/simulation.ts';
import type { Scene } from '../world/scene.ts';

export interface SimulatorOptions {
  host?: string;
  /** Dashboard and API port; 0 picks a free port. */
  port?: number;
  /** Embedded helper port; 0 picks a free port. */
  helperPort?: number;
  scene?: Scene;
  calibrationDebounceMs?: number;
  /** Tuning of the embedded helper's alignment planner (tests turn off its debounce). */
  plannerOptions?: Partial<PlannerOptions>;
}

export interface Simulator {
  url: string;
  helperUrl: string;
  simulation: Simulation;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const WEB_ROOT = fileURLToPath(new URL('../../web/', import.meta.url));
const PHONE_ROOT = fileURLToPath(new URL('.', import.meta.resolve('appx-mobile-ui/www/index.html')));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function startSimulator(options: SimulatorOptions = {}): Promise<Simulator> {
  const host = options.host ?? '127.0.0.1';
  const helper = createHelperServer({
    ...DEFAULT_CONFIG,
    host,
    port: options.helperPort ?? 8788,
    ...(options.plannerOptions ? { plannerOptions: options.plannerOptions } : {}),
  });
  const helperAddress = await helper.listen();
  const helperUrl = `ws://${host}:${helperAddress.port}${WEBSOCKET_PATH}`;
  const wasm = await readFile(fileURLToPath(import.meta.resolve('appx-dsp/appx-dsp.wasm')));
  const dsp = await Dsp.instantiate(wasm);
  const simulation = new Simulation({
    helperUrl, helper, dsp,
    ...(options.scene ? { scene: options.scene } : {}),
    ...(options.calibrationDebounceMs !== undefined ? { calibrationDebounceMs: options.calibrationDebounceMs } : {}),
  });
  await simulation.start();

  const server = createServer((request, response) => {
    handle(simulation, request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : error instanceof RangeError ? 400 : 500;
      sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8790, host, () => resolvePromise());
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://${host}:${port}/`,
    helperUrl,
    simulation,
    async close() {
      await simulation.stop();
      server.closeAllConnections();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await helper.close();
    },
  };
}

async function handle(simulation: Simulation, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://simulator');
  const path = url.pathname;
  const method = request.method ?? 'GET';

  if (path.startsWith('/api/')) {
    if (method === 'GET' && path === '/api/state') return sendJson(response, 200, simulation.state());
    if (method === 'GET' && path === '/api/terrain') return sendJson(response, 200, simulation.terrainGrid());
    if (method === 'GET' && path === '/api/delivery/compare') return sendJson(response, 200, simulation.compareDelivery());
    if (method === 'GET' && path === '/api/field') {
      const mode = url.searchParams.get('mode') ?? simulation.settings.playback;
      if (!PLAYBACK_MODES.includes(mode as PlaybackMode)) throw new HttpError(400, 'unknown mode');
      return sendJson(response, 200, simulation.field(mode as PlaybackMode));
    }
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const body = await readJson(request);
    switch (path) {
      case '/api/bridge': {
        // Android-style envelope from phone-bridge.js: { id, method, params } → { id, ok, … }.
        const device = url.searchParams.get('device') ?? '';
        const reply = await simulation.bridge(device, body.method, body.params);
        return sendJson(response, 200, { id: body.id, ...reply });
      }
      case '/api/device':
        if (typeof body.id !== 'string') throw new HttpError(400, 'id is required');
        if (typeof body.x === 'number' && typeof body.y === 'number') simulation.moveDevice(body.id, body.x, body.y);
        if (typeof body.locationOff === 'boolean') simulation.setLocationOff(body.id, body.locationOff);
        return sendJson(response, 200, { ok: true });
      case '/api/settings':
        simulation.updateSettings(body);
        return sendJson(response, 200, { ok: true });
      case '/api/calibrate':
        return sendJson(response, 200, simulation.calibrate());
      default:
        throw new HttpError(404, 'not found');
    }
  }

  if (method !== 'GET') throw new HttpError(405, 'method not allowed');
  if (path === '/phone') {
    response.writeHead(302, { location: `/phone/${url.search}` });
    return void response.end();
  }
  if (path === '/phone/' || path === '/phone/index.html') {
    // The real mobile UI, with the simulated native bridge loaded before its module entry.
    const html = await readFile(resolve(PHONE_ROOT, 'index.html'), 'utf8');
    const injected = html.replace('<script type="module" src="js/main.js"></script>',
      '<script src="/web/phone-bridge.js"></script>\n  <script type="module" src="js/main.js"></script>');
    return sendText(response, 200, injected, TYPES['.html']!);
  }
  if (path.startsWith('/phone/')) return sendFile(response, PHONE_ROOT, path.slice('/phone/'.length));
  if (path === '/') return sendFile(response, WEB_ROOT, 'index.html');
  if (path.startsWith('/web/')) return sendFile(response, WEB_ROOT, path.slice('/web/'.length));
  throw new HttpError(404, 'not found');
}

async function sendFile(response: ServerResponse, root: string, relative: string): Promise<void> {
  const file = resolve(root, decodeURIComponent(relative));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) throw new HttpError(404, 'not found');
  const type = TYPES[extname(file)];
  if (!type) throw new HttpError(404, 'not found');
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    throw new HttpError(404, 'not found');
  }
  sendText(response, 200, content, type);
}

function sendText(response: ServerResponse, status: number, body: string | Buffer, type: string): void {
  response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  sendText(response, status, JSON.stringify(body), TYPES['.json']!);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'body must be a JSON object');
  return value as Record<string, unknown>;
}
