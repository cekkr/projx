// The load half of the transport experiment (TRANSPORT_EXPERIMENTS.md): one helper carries a program to a whole party
// while its planner solves again and again. The helper runs on the caller's thread, the party on another, so what the
// frames wait for is the helper. Both read the same monotonic clock.
import { createSocket, type Socket } from 'node:dgram';
import { performance } from 'node:perf_hooks';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createHelperServer } from 'projx-node-helper/app';
import { DEFAULT_CONFIG } from 'projx-node-helper/config';
import { programFrame, programFrames } from 'projx-node-helper/program';
import { mulberry32 } from '../world/random.ts';

const SETTLE_FRAMES = 100, FRAME_BYTES = 160, NEIGHBOURS = 8;
const HEAD = '4f707573486561640101380180bb0000000000';

export interface Load {
  /** From when each datagram's last frame was due to when each speaker had it. */
  latenessMs: number[];
  /** Program frames the speakers had, all together. */
  frames: number;
  /** To all speakers together, with IP and UDP headers. */
  datagramsPerSecond: number;
  mbps: number;
  /** The share of its time the helper's thread worked while it sent the program. */
  busy: number;
  /** Plan versions the DJ saw. */
  solves: number;
  datagramPeers: number;
}

export async function loadHelper(speakers: number, plannerThread: boolean, frames = 600, framesPerDatagram = 1): Promise<Load> {
  const helper = createHelperServer({
    ...DEFAULT_CONFIG, port: 0, maxPeersPerSession: speakers + 1,
    ...(plannerThread ? { plannerWorker: new URL(import.meta.resolve('projx-node-helper/planner-worker')) } : {}),
  });
  const { port } = await helper.listen();
  const party = new Worker(new URL(import.meta.url), { workerData: { port, speakers, frames, framesPerDatagram } });
  try {
    return await new Promise<Load>((resolve, reject) => {
      let start = performance.eventLoopUtilization(), busy = 0;
      party.on('message', (message: 'start' | 'stop' | Omit<Load, 'busy'>) => {
        if (message === 'start') start = performance.eventLoopUtilization();
        else if (message === 'stop') busy = performance.eventLoopUtilization(start).utilization;
        else resolve({ ...message, busy });
      });
      party.on('error', reject);
    });
  } finally {
    await party.terminate();
    await helper.close();
  }
}

type Message = { type: string; [field: string]: unknown };

async function connect(port: number, onMessage: (message: Message, send: (message: Message) => void) => void): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  socket.binaryType = 'arraybuffer';
  const send = (message: Message) => socket.send(JSON.stringify({ v: 0, ...message }));
  socket.addEventListener('message', ({ data }) => { if (typeof data === 'string') onMessage(JSON.parse(data) as Message, send); });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () => reject(new Error('no helper')));
  });
  return socket;
}

async function party(port: number, count: number, frames: number, framesPerDatagram: number): Promise<Omit<Load, 'busy'>> {
  const random = mulberry32(count);
  const bands = [true, true, true, true, true, true];
  const versions = new Set<number>();
  let sessionCode = '', hostId = '';
  const host = await connect(port, (message, send) => {
    if (message.type === 'welcome') send({ type: 'session.create' });
    if (message.type === 'acoustic.status') versions.add(message.planVersion as number);
    if (message.type === 'session.created') {
      ({ sessionCode, peerId: hostId } = message as unknown as { sessionCode: string; peerId: string });
      send({ type: 'acoustic.report', delayWindow: { minNanos: 0, maxNanos: 0 }, bands, maxBandSpreadNanos: 0, observations: [] });
      send({ type: 'program.stream', epoch: 1, firstSequence: '0', opusHead: HEAD });
    }
  });
  while (!sessionCode) await wait(5);

  const now = () => Number(process.hrtime.bigint() / 1_000n) / 1_000;
  const latenessMs: number[] = [];
  let datagrams = 0, bytesSent = 0, framesHeard = 0;
  // Speakers 12 m apart on a square, its middle 150 m from the PA, hear the PA and their nearest neighbours.
  const side = Math.ceil(Math.sqrt(count));
  const places = Array.from({ length: count }, (_, i) => [150 + ((i % side) - side / 2) * 12 + 4 * random(), (Math.floor(i / side) - side / 2) * 12 + 4 * random()] as const);
  const ids: string[] = [], sockets: Socket[] = [];
  let firstAt = Infinity;
  const report = (i: number) => {
    const nanos = (a: readonly [number, number], b: readonly [number, number]) => Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) / 343 * 1e9);
    const seen = (peerId: string, propagationNanos: number, relevance: number) => ({ peerId, band: 3, propagationNanos, sigmaNanos: 100_000, ageNanos: 0, relevance });
    const near = places.map((place, j) => ({ j, away: nanos(places[i]!, place) })).filter(({ j }) => j !== i && ids[j]).sort((a, b) => a.away - b.away).slice(0, NEIGHBOURS);
    return {
      type: 'acoustic.report', delayWindow: { minNanos: Math.round(120e6 + 20e6 * random()), maxNanos: 3e9 }, bands, maxBandSpreadNanos: 0,
      observations: [seen(hostId, nanos(places[i]!, [0, 0]) + Math.round(2e6 * (random() - 0.5)), 0.5), seen(ids[i]!, 0, 1), ...near.map(({ j, away }) => seen(ids[j]!, away, 0.5))],
    };
  };
  // macOS queues at most 128 new connections.
  const speakers = await Promise.all(places.map(async (_, i) => wait(2 * i).then(() => connect(port, (message, send) => {
    if (message.type === 'welcome') send({ type: 'session.join', sessionCode });
    if (message.type === 'acoustic.plan') {
      send({ type: 'acoustic.ack', version: message.version, accepted: true });
    }
    if (message.type !== 'session.joined') return;
    ids[i] = message.peerId as string;
    if (framesPerDatagram > 1) send({ type: 'program.delivery', framesPerDatagram });
    const { port: datagramPort, token } = message.datagrams as { port: number; token: string };
    const socket = createSocket({ type: 'udp4', recvBufferSize: 1 << 20 });
    sockets.push(socket);
    const probe = (cookie: bigint) => {
      const bytes = Buffer.alloc(36);
      bytes.writeUInt32BE(0x50585001);
      bytes.write(token, 4, 'hex');
      bytes.writeBigUInt64BE(cookie, 28);
      socket.send(bytes, datagramPort, '127.0.0.1');
    };
    let cookie = 0n;
    socket.on('message', (bytes) => {
      if (bytes.readUInt32BE(0) === 0x50585101) {
        const next = bytes.readBigUInt64BE(28);
        if (next !== cookie) probe(cookie = next);
      } else if (bytes.length > 36) {
        const packed = programFrames(bytes), sequence = Number(programFrame(packed.at(-1)!)!.sequence);
        if (sequence < SETTLE_FRAMES) return;
        latenessMs.push(now() - firstAt - 10 * sequence);
        framesHeard += packed.length;
        datagrams++;
        bytesSent += bytes.length + 28;
      }
    });
    probe(0n);
    setInterval(() => probe(cookie), 1_000);
  }))));
  while (ids.filter(Boolean).length < count) await wait(5);
  for (const [i, socket] of speakers.entries()) socket.send(JSON.stringify({ v: 0, ...report(i) }));
  await wait(300);

  parentPort!.postMessage('start');
  firstAt = now();
  for (let sequence = 0; sequence < frames; sequence++) {
    while (now() < firstAt + 10 * sequence) await wait(1);
    const frame = Buffer.alloc(FRAME_BYTES);
    frame.writeUInt32BE(0x50584101);
    frame.writeUInt32BE(1, 4);
    frame.writeBigInt64BE(BigInt(sequence), 8);
    frame.writeBigInt64BE(BigInt(10_000_000 * sequence), 16);
    frame.writeBigInt64BE(BigInt(10_000_000 * sequence), 24);
    host.send(frame);
    // Every 200 ms another speaker measures the PA again, up to 1 ms off, so the planner keeps solving.
    if (sequence % 20 === 0) speakers[(sequence / 20) % count]!.send(JSON.stringify({ v: 0, ...report((sequence / 20) % count) }));
  }
  parentPort!.postMessage('stop');
  // A held-back frame may still be on its way.
  await wait(3_000);
  const { datagramPeers } = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { datagramPeers: number };
  const seconds = (frames - SETTLE_FRAMES) / 100;
  return { latenessMs, frames: framesHeard, datagramsPerSecond: datagrams / seconds, mbps: bytesSent * 8e-6 / seconds, solves: versions.size, datagramPeers };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

if (!isMainThread && workerData && typeof workerData === 'object' && 'speakers' in workerData) {
  const { port, speakers, frames, framesPerDatagram } = workerData as { port: number; speakers: number; frames: number; framesPerDatagram: number };
  parentPort!.postMessage(await party(port, speakers, frames, framesPerDatagram));
}
