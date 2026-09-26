// Program delivery to the speakers (docs/PROTOCOL.md §10, Planned). The DJ app's stream, cut into Opus
// frames, reaches each phone over the internet (the helper's fan-out through a crowded cell, over TCP)
// and over a Bluetooth mesh between the phones and the DJ laptop. Pure and seeded: the same scene gives
// the same arrivals.
//
// It answers two questions per phone: its delivery bound (the earliest delay it can promise, which
// becomes the minimum of its §9.3 delay window), and, at the delay it then plays at, how often the
// program is not there in time (a freeze).
//
// Modes:
// - `ideal`: instant, lossless delivery (the model before §10: windows start at 0, nothing freezes).
// - `internet`: the helper's fan-out only.
// - `hybrid`: every phone takes the internet stream; Bluetooth repairs what it misses (a neighbour that
//   holds a frame sends it once the phone's have-map still lacks it `repairAfterS` later), and the DJ
//   laptop seeds the booth over Bluetooth, forwarded at once for `seedHops` hops.
// - `offload`: as `hybrid`, but only elected feeders take the internet stream. Every other phone gets it
//   over Bluetooth from feeders (forwarded at once), which takes the crowd's phones off the cell.
//
// Internet transport: `tcp` is the helper's WebSocket fan-out today (a lost packet is retransmitted after
// a timeout and holds every frame behind it); `datagram` sends frames unordered (QUIC or WebRTC-style):
// a lost frame is asked for again once, and holds nothing else back. Either way Opus conceals up to
// `CONCEALED_FRAMES` missing frames in a row, so only longer gaps count as freezes.

import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import type { Device, Scene } from '../world/scene.ts';

export type DeliveryMode = 'ideal' | 'internet' | 'hybrid' | 'offload';
export const DELIVERY_MODES: readonly DeliveryMode[] = ['ideal', 'internet', 'hybrid', 'offload'];
export type Transport = 'tcp' | 'datagram';
export const TRANSPORTS: readonly Transport[] = ['tcp', 'datagram'];
/** Missing frames in a row that Opus packet-loss concealment hides (40 ms). */
export const CONCEALED_FRAMES = 2;
/** A phone that loses more of its frames than this while measuring promises nothing (§10.2). */
export const MAX_LOSS = 0.05;

export interface CellSite {
  id: string;
  name: string;
  x: number;
  y: number;
  /** Downlink capacity of the sector serving the venue, Mbit/s. */
  capacityMbps: number;
  /** One-way latency from the helper to a phone with a good signal on an idle cell, seconds. */
  baseLatencyS: number;
  /** Distance at which the signal is gone, metres. */
  rangeM: number;
  /** Share of the capacity the rest of the crowd uses (0–1). */
  backgroundLoad: number;
  /** Crowd rushes (everyone filming the drop): extra background load for a while. */
  rushes: Array<{ startS: number; durationS: number; load: number }>;
}

export interface BluetoothSpec {
  /** Reliable range in a crowd (bodies absorb 2.4 GHz), metres; the DJ laptop's class 1 radio's. */
  rangeM: number;
  hostRangeM: number;
  /** Mesh degree: each device links to at most this many nearest devices in range (the laptop twice). */
  degree: number;
  /** One hop: connection interval plus the frame's air time, seconds, and its random extra. */
  hopS: number;
  hopJitterS: number;
  /** Chance a hop needs a retransmission (one more hop time). */
  lossPerHop: number;
  /** A neighbour repairs a frame the phone still lacks this long after the neighbour got it, seconds. */
  repairAfterS: number;
  /** Hops from the DJ laptop within which phones forward its frames at once (the booth seed). */
  seedHops: number;
}

export interface NetworkSpec {
  /** The delivery and internet transport the simulation starts with. */
  mode: DeliveryMode;
  transport: Transport;
  /** Opus frame, seconds, and stream bitrate, kbit/s. */
  frameS: number;
  bitrateKbps: number;
  /** From the start of a frame's capture to its packet leaving the DJ app (frame + encoder look-ahead). */
  encodeS: number;
  decodeS: number;
  /** DJ app to the helper, seconds. */
  uplinkS: number;
  /** Added to the measured quantile before a phone promises a delay, seconds. */
  marginS: number;
  /** Quantile of a phone's measured availability that its delivery bound covers. */
  boundQuantile: number;
  /** Longest delay (and buffer) any speaker plays at: the §10.1 budget, seconds. */
  maxDelayS: number;
  cells: CellSite[];
  /** Handovers and dropouts per phone: rate per minute and duration range, seconds. */
  dropouts: { perMinute: number; minS: number; maxS: number };
  bluetooth: BluetoothSpec;
  /** Seconds measured before planning, then seconds played at the planned delays. */
  measureS: number;
  playS: number;
}

export type Route = 'internet' | 'feeder' | 'relay' | 'offline';

export interface DeliveryDevice {
  deviceId: string;
  /** `feeder` takes the internet stream and shares it; `relay` gets it over Bluetooth only (offload). */
  route: Route;
  cellId: string | null;
  /** 0 (none) to 1 (full): the cellular signal where the phone is. */
  signal: number;
  bluetoothNeighbours: number;
  /** Bluetooth hops from the DJ laptop, or null when out of its mesh. */
  hopsFromHost: number | null;
  /**
   * The bound quantile of availability (capture start to the phone's buffer) over the frames that
   * arrived while measuring, s; null when more than `MAX_LOSS` of them never did.
   */
  boundS: number | null;
  /** Share of frames lost while measuring (concealed while few and short). */
  lossFraction: number;
  /** The earliest delay the phone promises: bound + margin + its output latency + decode − the PA's. */
  minDelayS: number | null;
  /** Share of played frames whose first copy came over Bluetooth. */
  viaBluetooth: number;
}

export interface CellLoad {
  id: string;
  name: string;
  /** Phones taking the internet stream through this cell. */
  subscribers: number;
  meanLoad: number;
  peakLoad: number;
  peakQueueMs: number;
}

export interface DeliveryRun {
  mode: DeliveryMode;
  transport: Transport;
  frameS: number;
  measureFrames: number;
  playFrames: number;
  devices: DeliveryDevice[];
  /** Per phone, each frame's availability (seconds after its capture started); Infinity when lost. */
  availability: Map<string, Float64Array>;
  cells: CellLoad[];
  /** Bluetooth links, by device id (`host` for the DJ laptop). */
  links: Array<[string, string]>;
  computeMs: number;
}

export interface PlaybackStats {
  /** Share of played frames that were not there in time (concealed or not). */
  stalledFraction: number;
  /** Share of played time inside freezes: runs of missing frames longer than concealment hides. */
  frozenFraction: number;
  /** Freezes, and the longest, seconds. */
  freezes: number;
  longestFreezeS: number;
}

/** A phone's own network, as the scene fixes it: its cell, the signal there, and Bluetooth. */
interface PhoneLink {
  device: Device;
  cell: CellSite | null;
  signal: number;
  bluetooth: boolean;
}

/** Idle-cell service time per unit of queue growth: queue = SERVICE_S · ρ / (1 − ρ). */
const SERVICE_S = 0.004;
/** Protocol overhead on the stream (WebSocket, TCP, IP, radio framing). */
const OVERHEAD = 1.3;
const MAX_RETRANSMISSIONS = 4;
/** The DJ laptop's Bluetooth stack, from an encoded frame to its first hop. */
const HOST_BLUETOOTH_S = 0.005;
export const HOST_NODE = 'host';

export function simulateDelivery(
  scene: Scene,
  network: NetworkSpec,
  options: { deviceIds: readonly string[]; mode: DeliveryMode; transport?: Transport },
): DeliveryRun {
  const started = performance.now();
  const { mode } = options;
  const transport = options.transport ?? network.transport;
  const f = network.frameS;
  const measureFrames = Math.round(network.measureS / f);
  const playFrames = Math.round(network.playS / f);
  const frames = measureFrames + playFrames;
  const phones = options.deviceIds
    .map((id) => scene.devices.find((device) => device.id === id))
    .filter((device): device is Device => device?.kind === 'phone');
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const links = phones.map((device) => phoneLink(scene, network, device));

  // The Bluetooth mesh: node 0 is the DJ laptop (at the DJ's microphone, by the PA).
  const nodes = [{ id: HOST_NODE, x: (pa?.x ?? 0) + (pa?.mic?.dx ?? 0), y: (pa?.y ?? 0) + (pa?.mic?.dy ?? 0), bluetooth: true },
    ...links.map((link) => ({ id: link.device.id, x: link.device.x, y: link.device.y, bluetooth: link.bluetooth }))];
  const neighbours = mesh(nodes, network.bluetooth);
  const hopsFromHost = bfs(neighbours, 0);

  // Who takes the internet stream.
  const subscribes = links.map((link) => link.cell !== null);
  const feeder = new Array<boolean>(links.length).fill(false);
  if (mode === 'offload') {
    electFeeders(links, neighbours).forEach((value, index) => { feeder[index] = value; subscribes[index] = value && links[index]!.cell !== null; });
  }

  // Per cell: its subscribers and load over time.
  const cellLoad = new Map<string, CellLoad>();
  const subscribersOf = new Map<string, number>();
  links.forEach((link, index) => {
    if (link.cell && subscribes[index] && mode !== 'ideal') subscribersOf.set(link.cell.id, (subscribersOf.get(link.cell.id) ?? 0) + 1);
  });
  const loadAt = (cell: CellSite, t: number): number => {
    let load = cell.backgroundLoad + 0.03 * Math.sin((2 * Math.PI * t) / 37 + hashSeed(cell.id, 1) % 7);
    for (const rush of cell.rushes) if (t >= rush.startS && t < rush.startS + rush.durationS) load += rush.load;
    load += ((subscribersOf.get(cell.id) ?? 0) * network.bitrateKbps * OVERHEAD) / (cell.capacityMbps * 1000);
    return Math.min(0.995, Math.max(0, load));
  };
  for (const cell of network.cells) {
    let sum = 0;
    let peak = 0;
    for (let n = 0; n < frames; n += 5) {
      const load = loadAt(cell, n * f);
      sum += load;
      peak = Math.max(peak, load);
    }
    cellLoad.set(cell.id, {
      id: cell.id, name: cell.name, subscribers: subscribersOf.get(cell.id) ?? 0,
      meanLoad: round(sum / Math.ceil(frames / 5), 3), peakLoad: round(peak, 3), peakQueueMs: round((SERVICE_S * peak) / (1 - peak) * 1000, 1),
    });
  }

  // Internet arrivals, per phone, relative to each frame's capture start.
  const internet = links.map((link, index) => {
    const arrivals = new Float64Array(frames).fill(Infinity);
    if (mode === 'ideal' || !link.cell || !subscribes[index]) return arrivals;
    const random = mulberry32(hashSeed(`internet:${link.device.id}`, scene.seed));
    const cell = link.cell;
    const dropouts = dropoutsFor(scene, network, link.device.id, frames * f);
    const extra = (1 - link.signal) * 0.08;
    let previous = -Infinity;
    for (let n = 0; n < frames; n++) {
      const sent = n * f + network.encodeS + network.uplinkS;
      const load = loadAt(cell, sent);
      const queue = (SERVICE_S * load) / (1 - load);
      const rtt = 2 * (cell.baseLatencyS + extra) + queue;
      let latency = cell.baseLatencyS + extra + queue - Math.log(1 - random()) * (0.004 + 0.02 * load);
      const loss = Math.min(0.3, (1 - link.signal) * 0.03 + Math.max(0, load - 0.92) * 4);
      let lost = false;
      if (transport === 'tcp') {
        for (let retry = 0; retry < MAX_RETRANSMISSIONS && random() < loss; retry++) latency += Math.max(0.2, 2 * rtt);
      } else if (random() < loss) {
        // A gap in the sequence numbers asks for the frame again, once, a round trip later.
        latency += rtt;
        lost = random() < loss;
      }
      let arrival = lost ? Infinity : sent + latency;
      for (const [start, end] of dropouts) {
        if (arrival >= start && arrival < end) arrival = transport === 'tcp' ? end + cell.baseLatencyS : Infinity;
      }
      if (transport === 'tcp') {
        // TCP delivers in order: a late frame holds every frame behind it.
        arrival = Math.max(arrival, previous);
        previous = arrival;
      }
      arrivals[n] = arrival - n * f;
    }
    return arrivals;
  });

  // Earliest copy over any route, per frame: Dijkstra over the mesh from every internet arrival and
  // the laptop's seed. An eager node forwards a frame at once; any other repairs it later.
  const eager = nodes.map((_, node) => {
    if (mode === 'ideal' || mode === 'internet') return false;
    if (node === 0) return true;
    const hops = hopsFromHost[node];
    if (hops !== undefined && hops !== null && hops < network.bluetooth.seedHops) return true;
    return mode === 'offload';
  });
  const availability = new Map<string, Float64Array>();
  const viaBluetooth = new Array<number>(links.length).fill(0);
  const best = links.map(() => new Float64Array(frames).fill(Infinity));
  if (mode === 'ideal') {
    for (const series of best) series.fill(network.encodeS);
  } else if (mode === 'internet') {
    links.forEach((_, index) => best[index]!.set(internet[index]!));
  } else {
    const random = mulberry32(hashSeed('bluetooth', scene.seed));
    const time = new Float64Array(nodes.length);
    const bluetooth = new Uint8Array(nodes.length);
    const heap = new MinHeap();
    const bt = network.bluetooth;
    for (let n = 0; n < frames; n++) {
      time.fill(Infinity);
      bluetooth.fill(0);
      time[0] = network.encodeS + HOST_BLUETOOTH_S;
      heap.push(time[0], 0);
      links.forEach((_, index) => {
        const arrival = internet[index]![n]!;
        if (arrival < time[index + 1]!) {
          time[index + 1] = arrival;
          heap.push(arrival, index + 1);
        }
      });
      while (heap.size > 0) {
        const [t, node] = heap.pop();
        if (t > time[node]!) continue;
        for (const next of neighbours[node]!) {
          let hop = bt.hopS + bt.hopJitterS * random();
          if (random() < bt.lossPerHop) hop += bt.hopS;
          const arrival = t + (eager[node] ? 0 : bt.repairAfterS) + hop;
          if (arrival < time[next]!) {
            time[next] = arrival;
            bluetooth[next] = 1;
            heap.push(arrival, next);
          }
        }
      }
      links.forEach((_, index) => {
        best[index]![n] = time[index + 1]!;
        if (n >= measureFrames && bluetooth[index + 1] && Number.isFinite(time[index + 1]!)) viaBluetooth[index]! += 1;
      });
    }
  }

  const devices: DeliveryDevice[] = links.map((link, index) => {
    const series = best[index]!;
    availability.set(link.device.id, series);
    const measured = series.subarray(0, measureFrames);
    const arrived = measured.filter((value) => Number.isFinite(value));
    const lossFraction = measureFrames > 0 ? 1 - arrived.length / measureFrames : 0;
    const bound = lossFraction > MAX_LOSS ? null : quantile(arrived, network.boundQuantile);
    const paLatency = pa?.outputLatencyS ?? 0;
    const minDelay = bound === null ? null
      : Math.max(0, bound + network.marginS + link.device.outputLatencyS + (link.device.external?.latencyS ?? 0) + network.decodeS - paLatency);
    const route: Route = mode === 'offload' ? (feeder[index] ? 'feeder' : 'relay') : link.cell || mode === 'ideal' ? 'internet' : 'offline';
    return {
      deviceId: link.device.id,
      route,
      cellId: link.cell?.id ?? null,
      signal: round(link.signal, 2),
      bluetoothNeighbours: neighbours[index + 1]!.length,
      hopsFromHost: hopsFromHost[index + 1] ?? null,
      boundS: bound === null ? null : round(bound, 4),
      lossFraction: round(lossFraction, 4),
      minDelayS: minDelay === null ? null : round(minDelay, 4),
      viaBluetooth: playFrames > 0 ? round(viaBluetooth[index]! / playFrames, 3) : 0,
    };
  });
  const edges: Array<[string, string]> = [];
  neighbours.forEach((list, node) => {
    for (const next of list) if (next > node) edges.push([nodes[node]!.id, nodes[next]!.id]);
  });
  return {
    mode, transport, frameS: f, measureFrames, playFrames, devices, availability, cells: [...cellLoad.values()], links: edges,
    computeMs: Math.round(performance.now() - started),
  };
}

/**
 * Freezes while playing at `delayS` (the phone's common delay, relative to the PA): frame n must be in
 * the buffer by n·frame + PA latency + delay − the phone's output latency − decode.
 */
export function playbackStats(run: DeliveryRun, network: NetworkSpec, device: Device, delayS: number, paLatencyS: number): PlaybackStats {
  const series = run.availability.get(device.id);
  // Ideal delivery: the program is always there ahead of time.
  if (!series || run.playFrames === 0 || run.mode === 'ideal') return { stalledFraction: 0, frozenFraction: 0, freezes: 0, longestFreezeS: 0 };
  const deadline = delayS + paLatencyS - device.outputLatencyS - (device.external?.latencyS ?? 0) - network.decodeS;
  let stalled = 0;
  let frozen = 0;
  let freezes = 0;
  let gap = 0;
  let longest = 0;
  const endGap = () => {
    if (gap > CONCEALED_FRAMES) {
      freezes++;
      frozen += gap;
      longest = Math.max(longest, gap);
    }
    gap = 0;
  };
  for (let n = run.measureFrames; n < run.measureFrames + run.playFrames; n++) {
    if (series[n]! > deadline) {
      stalled++;
      gap++;
    } else {
      endGap();
    }
  }
  endGap();
  return {
    stalledFraction: round(stalled / run.playFrames, 4),
    frozenFraction: round(frozen / run.playFrames, 4),
    freezes,
    longestFreezeS: round(longest * run.frameS, 3),
  };
}

/**
 * When a phone playing at `delayS` is frozen during the played part of a run: runs of frames that
 * missed its deadline for longer than concealment hides (as `playbackStats` counts them), as
 * [start, end) seconds from the start of play. Ideal delivery never freezes.
 */
export function freezeIntervals(run: DeliveryRun, network: NetworkSpec, device: Device, delayS: number, paLatencyS: number): Array<[number, number]> {
  const series = run.availability.get(device.id);
  if (!series || run.playFrames === 0 || run.mode === 'ideal') return [];
  const deadline = delayS + paLatencyS - device.outputLatencyS - (device.external?.latencyS ?? 0) - network.decodeS;
  const intervals: Array<[number, number]> = [];
  let gapStart = -1;
  const end = run.measureFrames + run.playFrames;
  for (let n = run.measureFrames; n <= end; n++) {
    const missed = n < end && series[n]! > deadline;
    if (missed && gapStart < 0) gapStart = n;
    if (!missed && gapStart >= 0) {
      if (n - gapStart > CONCEALED_FRAMES) intervals.push([round((gapStart - run.measureFrames) * run.frameS, 3), round((n - run.measureFrames) * run.frameS, 3)]);
      gapStart = -1;
    }
  }
  return intervals;
}

function phoneLink(scene: Scene, network: NetworkSpec, device: Device): PhoneLink {
  const normal = gaussian(mulberry32(hashSeed(`signal:${device.id}`, scene.seed)));
  let cell: CellSite | null = null;
  let signal = 0;
  for (const site of network.cells) {
    const d = Math.hypot(device.x - site.x, device.y - site.y);
    const s = Math.min(1, Math.max(0, 1 - (d / site.rangeM) ** 2 + 0.12 * normal()));
    if (s > signal) {
      signal = s;
      cell = site;
    }
  }
  if (signal < 0.05) cell = null;
  return { device, cell, signal, bluetooth: device.bluetooth !== false };
}

/** Each node links to its `degree` nearest in range (the laptop to twice that); links are mutual. */
function mesh(nodes: ReadonlyArray<{ x: number; y: number; bluetooth: boolean }>, spec: BluetoothSpec): number[][] {
  const neighbours = nodes.map(() => new Set<number>());
  nodes.forEach((node, index) => {
    if (!node.bluetooth) return;
    const inRange = nodes
      .map((other, j) => ({ j, d: Math.hypot(other.x - node.x, other.y - node.y), on: other.bluetooth }))
      .filter(({ j, d, on }) => j !== index && on && d <= (index === 0 || j === 0 ? spec.hostRangeM : spec.rangeM))
      .sort((a, b) => a.d - b.d || a.j - b.j)
      .slice(0, index === 0 ? 2 * spec.degree : spec.degree);
    for (const { j } of inRange) {
      neighbours[index]!.add(j);
      neighbours[j]!.add(index);
    }
  });
  return neighbours.map((set) => [...set].sort((a, b) => a - b));
}

function bfs(neighbours: readonly number[][], start: number): Array<number | null> {
  const hops = new Array<number | null>(neighbours.length).fill(null);
  hops[start] = 0;
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head]!;
    for (const next of neighbours[node]!) {
      if (hops[next] === null) {
        hops[next] = hops[node]! + 1;
        queue.push(next);
      }
    }
  }
  return hops;
}

/**
 * Offload feeders: phones in order of their expected internet latency (best signal first) become
 * feeders until every phone with Bluetooth has two feeders within two hops (or is one). A phone with no
 * neighbour must feed itself. Phones without internet never feed.
 */
function electFeeders(links: readonly PhoneLink[], neighbours: readonly number[][]): boolean[] {
  const feeder = links.map((link, index) => link.cell !== null && neighbours[index + 1]!.every((next) => next === 0));
  const within2 = links.map((_, index) => {
    const near = new Set<number>();
    for (const a of neighbours[index + 1]!) {
      if (a === 0) continue;
      near.add(a - 1);
      for (const b of neighbours[a]!) if (b !== 0 && b !== index + 1) near.add(b - 1);
    }
    return [...near];
  });
  const covered = (index: number) => feeder[index] || within2[index]!.filter((other) => feeder[other]).length >= 2;
  const order = links.map((_, index) => index).filter((index) => links[index]!.cell !== null)
    .sort((a, b) => links[b]!.signal - links[a]!.signal || a - b);
  for (const index of order) {
    if (!feeder[index] && (!covered(index) || within2[index]!.some((other) => !covered(other)))) feeder[index] = true;
  }
  // Anyone still uncovered takes the stream itself if it can.
  links.forEach((link, index) => { if (!covered(index) && link.cell) feeder[index] = true; });
  return feeder;
}

/** Handovers and dropouts for one phone: intervals of time with nothing delivered. */
function dropoutsFor(scene: Scene, network: NetworkSpec, deviceId: string, durationS: number): Array<[number, number]> {
  const random = mulberry32(hashSeed(`dropouts:${deviceId}`, scene.seed));
  const intervals: Array<[number, number]> = [];
  const rate = network.dropouts.perMinute / 60;
  if (rate <= 0) return intervals;
  let t = -Math.log(1 - random()) / rate;
  while (t < durationS) {
    const length = network.dropouts.minS + random() * (network.dropouts.maxS - network.dropouts.minS);
    intervals.push([t, t + length]);
    t += length - Math.log(1 - random()) / rate;
  }
  return intervals;
}

function quantile(values: Float64Array, q: number): number | null {
  const sorted = Float64Array.from(values).sort();
  if (sorted.length === 0) return null;
  const value = sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return Number.isFinite(value) ? value : null;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Binary min-heap of (time, node). */
class MinHeap {
  readonly #times: number[] = [];
  readonly #nodes: number[] = [];

  get size(): number {
    return this.#times.length;
  }

  push(time: number, node: number): void {
    const times = this.#times;
    const nodes = this.#nodes;
    let i = times.length;
    times.push(time);
    nodes.push(node);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (times[parent]! <= time) break;
      times[i] = times[parent]!;
      nodes[i] = nodes[parent]!;
      i = parent;
    }
    times[i] = time;
    nodes[i] = node;
  }

  pop(): [number, number] {
    const times = this.#times;
    const nodes = this.#nodes;
    const top: [number, number] = [times[0]!, nodes[0]!];
    const lastTime = times.pop()!;
    const lastNode = nodes.pop()!;
    if (times.length > 0) {
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        if (left >= times.length) break;
        const child = left + 1 < times.length && times[left + 1]! < times[left]! ? left + 1 : left;
        if (times[child]! >= lastTime) break;
        times[i] = times[child]!;
        nodes[i] = nodes[child]!;
        i = child;
      }
      times[i] = lastTime;
      nodes[i] = lastNode;
    }
    return top;
  }
}
