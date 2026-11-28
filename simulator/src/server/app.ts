// The simulator's servers: the embedded helper (for the DJ app and the simulated devices) and an
// HTTP server with the dashboard, the real mobile UI wired to a simulated bridge, and a JSON API.
// Binds loopback only. No process-level side effects: main.ts owns environment, signals and logs.

import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { createHelperServer, WEBSOCKET_PATH } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import type { PlannerOptions } from 'projx-node-helper/spatial';
import { LISTEN_MODES, PLAYBACK_MODES, Simulation, type ListenMode, type PlaybackMode, type SimulationOptions } from '../party/simulation.ts';
import { byteRange, LOCAL_TRACK_ID, localTrackInfo, type LocalTrack, type MusicSource } from './music.ts';
import type { Scene } from '../world/scene.ts';

export interface SimulatorOptions {
  calibrationOptions?: SimulationOptions['calibrationOptions'];
  outputCheck?: boolean;
  host?: string;
  /** Dashboard and API port; 0 picks a free port. */
  port?: number;
  /** Embedded helper port; 0 picks a free port. */
  helperPort?: number;
  scene?: Scene;
  calibrationDebounceMs?: number;
  /** Tuning of the embedded helper's alignment planner (tests turn off its debounce). */
  plannerOptions?: Partial<PlannerOptions>;
  /** Where the listening panel's tracks come from (main.ts: Apple Music previews); none by default. */
  music?: MusicSource;
  /** A local track the operator named at start, streamed to the listening panel. */
  localTrack?: LocalTrack;
}

export interface Simulator {
  url: string;
  helperUrl: string;
  simulation: Simulation;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const WEB_ROOT = fileURLToPath(new URL('../../web/', import.meta.url));
const PHONE_ROOT = fileURLToPath(new URL('.', import.meta.resolve('projx-mobile-ui/www/index.html')));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const NO_MUSIC = 'no music source: start the simulator with `npm start -w projx-simulator`, or open a file';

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
    // Every scene device (and the DJ app, and a virtual DJ or two) fits in one session: the countryside's
    // 400 pass the default of 256, which cut its party at 255 speakers.
    maxPeersPerSession: Math.max(DEFAULT_CONFIG.maxPeersPerSession, (options.scene?.devices.length ?? 0) + 8),
    host,
    port: options.helperPort ?? 8788,
    ...(options.plannerOptions ? { plannerOptions: options.plannerOptions } : {}),
  });
  const helperAddress = await helper.listen();
  const helperUrl = `ws://${host}:${helperAddress.port}${WEBSOCKET_PATH}`;
  const wasm = await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm')));
  const dsp = await Dsp.instantiate(wasm);
  const simulation = new Simulation({
    helperUrl, helper, dsp,
    ...(options.scene ? { scene: options.scene } : {}),
    ...(options.calibrationOptions ? { calibrationOptions: options.calibrationOptions } : {}),
    ...(options.outputCheck !== undefined ? { outputCheck: options.outputCheck } : {}),
    ...(options.calibrationDebounceMs !== undefined ? { calibrationDebounceMs: options.calibrationDebounceMs } : {}),
  });
  await simulation.start();

  const server = createServer((request, response) => {
    handle(simulation, { music: options.music ?? null, local: options.localTrack ?? null }, request, response).catch((error: unknown) => {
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

interface Tracks {
  music: MusicSource | null;
  local: LocalTrack | null;
}

async function handle(simulation: Simulation, { music, local }: Tracks, request: IncomingMessage, response: ServerResponse): Promise<void> {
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
    if (method === 'GET' && path === '/api/listen') {
      const mode = url.searchParams.get('mode') ?? 'planned';
      if (!LISTEN_MODES.includes(mode as ListenMode)) throw new HttpError(400, 'unknown mode');
      const x = Number(url.searchParams.get('x') ?? NaN);
      const y = Number(url.searchParams.get('y') ?? NaN);
      return sendJson(response, 200, simulation.listen(x, y, mode as ListenMode));
    }
    if (method === 'GET' && path === '/api/music/local') {
      if (!local) throw new HttpError(404, 'no local track: start the simulator with --music <file>');
      return sendJson(response, 200, localTrackInfo(local));
    }
    if (method === 'GET' && path === '/api/music/audio' && url.searchParams.get('id') === LOCAL_TRACK_ID) {
      if (!local) throw new HttpError(404, 'no such track');
      return sendRange(request, response, local);
    }
    if (method === 'GET' && path === '/api/music/audio') {
      const audio = music?.audio(url.searchParams.get('id') ?? '');
      if (!audio) throw new HttpError(404, 'no such track');
      return sendText(response, 200, Buffer.from(audio.data), audio.contentType);
    }
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    if (path === '/api/music/random') {
      if (!music) throw new HttpError(503, NO_MUSIC);
      try {
        return sendJson(response, 200, await music.random());
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
    }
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

/** Streams a local track, whole or the one byte range asked for, so the browser can seek in it. */
function sendRange(request: IncomingMessage, response: ServerResponse, track: LocalTrack): void {
  const header = request.headers.range;
  const headers = { 'content-type': track.contentType, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  if (header === undefined) {
    response.writeHead(200, { ...headers, 'content-length': track.size });
    createReadStream(track.file).pipe(response);
    return;
  }
  const range = byteRange(header, track.size);
  if (!range) {
    response.writeHead(416, { 'content-range': `bytes */${track.size}` });
    response.end();
    return;
  }
  response.writeHead(206, { ...headers, 'content-length': range.end - range.start + 1, 'content-range': `bytes ${range.start}-${range.end}/${track.size}` });
  createReadStream(track.file, { start: range.start, end: range.end }).pipe(response);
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
