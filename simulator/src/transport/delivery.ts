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
// Adaptive bitrate (`network.adaptive`, PROTOCOL §10.6): the DJ app encodes a ladder of rungs with the
// same frames, so any rung of a frame plays in its place and a switch never moves a phone's delay. Each
// phone on a cell steps between rungs once a window from what a receiver can observe (frames missing,
// and its median delay rising over the lowest it has seen, the cell's queue; a long run of missing frames
// is an outage, not congestion): down fast, up one rung after clean windows, and the cell's load follows the rungs its subscribers take. The Bluetooth mesh carries one
// rung, the highest that keeps every radio's offered load under `meshLoad`, so repairs stay
// interchangeable; phones on the mesh take no more than it over their cell.
//
// The booth link (PROTOCOL §10.7, `network.booth`): the DJ laptop's own Wi-Fi (its LAN helper) serves the
// phones nearest the DJ set first, with low-latency encoding (10 ms frames) and datagrams, so the DJ
// zone's delivery bound is a few tens of milliseconds and the DJ set needs only a short look-ahead.
// Phones in its range take it besides their other routes (any copy of a frame plays in its place).
//
// The band-limited program (`network.bandLimited`, PROTOCOL §10.7): the same frames for a subset of the
// bands at a much lower bitrate. A second pass measures every phone's bound for it; where that is
// earlier than its full program's, the phone offers it (`limitedMinDelayS`), and the planner gives it a
// speaker that would otherwise be late.
//
// Internet transport: `tcp` is the helper's WebSocket fan-out today (a lost packet is retransmitted after
// a timeout and holds every frame behind it); `datagram` sends frames unordered (QUIC or WebRTC-style):
// a lost frame is asked for again once, and holds nothing else back. Either way Opus conceals up to
// `CONCEALED_FRAMES` missing frames in a row, so only longer gaps count as freezes.

import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import type { Device, Scene } from '../world/scene.ts';
import { HAVE_MAP_BYTES, interruptedLinks, snapshotLink, type LinkOutage, type SnapshotPolicy } from './have-map.ts';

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
  /**
   * Application throughput one radio gives the mesh, kbit/s, shared by everything it sends (an assumption:
   * BLE 2M PHY between phones carries about 0.7–1.4 Mbit/s of L2CAP data on quiet air, less in a crowd).
   */
  capacityKbps: number;
  /** One-way inventory transit delay. Null selects the event model without inventories. */
  haveMapDelayS?: number | null;
  /** With a finite inventory delay, send and charge periodic control snapshots over each link. */
  haveMapSnapshots?: SnapshotPolicy;
  /** Opt-in disconnection windows [startS, endS), on the program's capture timeline. */
  linkOutages?: readonly LinkOutage[];
}

/** Bytes a Bluetooth packet adds to a frame: L2CAP and ATT headers, a sequence number. */
export const BLUETOOTH_HEADER_BYTES = 12;
/** A radio's offered load is capped here for its queueing delay; beyond 1 the excess is dropped. */
const MAX_QUEUED_LOAD = 0.95;

/** Adaptive bitrate (PROTOCOL §10.6): the ladder, and how each phone's controller and the mesh choose a rung. */
export interface AdaptiveBitrate {
  /** The rungs the DJ app encodes, kbit/s, highest first; every rung has the same frames and timestamps. */
  ladderKbps: number[];
  /** The rung a phone starts at (then climbs as its cell allows), kbit/s. */
  startKbps: number;
  /** How often a phone's controller decides, seconds. */
  windowS: number;
  /**
   * Step down one rung when a window loses this share of its frames (congestion's losses: a weak signal's
   * steady few percent are not helped by a lower rung) ...
   */
  downLoss: number;
  /** ... or its median delay rises this far over the lowest delay the phone has seen (the cell's queue), seconds. */
  downRiseS: number;
  /**
   * Step up one rung after this many clean windows in a row (losses under a quarter, rise under half of the
   * above), up to twice as many, drawn per phone so a cell's phones do not climb together. Twice the
   * losses or the rise steps down two rungs at once.
   */
  upAfterWindows: number;
  /** Missing frames in a row this long are an outage (a handover), not congestion: the window holds its rung, seconds. */
  outageS: number;
  /** The mesh carries the highest rung whose air time keeps every radio's offered load under this. */
  meshLoad: number;
}

/**
 * The DJ zone's priority link: the DJ laptop's Wi-Fi to the phones nearest it (PROTOCOL §10.7). It is
 * shared like a cell, but by the zone alone, a hop away, with frames sent to it first.
 */
export interface BoothLinkSpec {
  /** Phones within this distance of the DJ laptop can take it, metres (Wi-Fi in a crowd). */
  rangeM: number;
  /** At most this many, nearest first (the access point's clients). */
  maxPhones: number;
  /** Its throughput, Mbit/s, shared by the phones on it. */
  capacityMbps: number;
  /** One way, laptop to phone, idle, seconds, and its random extra (exponential mean). */
  latencyS: number;
  jitterS: number;
  /** Chance a frame's datagram is lost (asked for again once, a round trip later). */
  loss: number;
  /** From a frame's capture to its packet leaving the laptop: low-latency encoding (10 ms frames), seconds. */
  encodeS: number;
}

/** The band-limited program: the bands it carries and its bitrate (PROTOCOL §10.7). */
export interface BandLimitedSpec {
  bands: boolean[];
  kbps: number;
}

/** The booth link the simulator proposes: an 802.11ac access point in the booth, 40 phones, 40 m. */
export const DEFAULT_BOOTH_LINK: BoothLinkSpec = {
  rangeM: 40, maxPhones: 40, capacityMbps: 40, latencyS: 0.003, jitterS: 0.003, loss: 0.01, encodeS: 0.0125,
};

/** The band-limited program the simulator proposes: 40 Hz–2 kHz (§9 bands 0–3) at 24 kbit/s. */
export const DEFAULT_BAND_LIMITED: BandLimitedSpec = { bands: [true, true, true, true, false, false], kbps: 24 };

/** The ladder and controller the simulator proposes: Opus 128 down to 32 kbit/s, deciding every second. */
export const DEFAULT_ADAPTIVE: AdaptiveBitrate = {
  ladderKbps: [128, 96, 64, 48, 32], startKbps: 64, windowS: 1, downLoss: 0.1, downRiseS: 0.05, upAfterWindows: 5, outageS: 0.3, meshLoad: 0.8,
};

export interface NetworkSpec {
  /** The delivery and internet transport the simulation starts with. */
  mode: DeliveryMode;
  transport: Transport;
  /** Opus frame, seconds, and stream bitrate, kbit/s (the top rung with adaptive bitrate). */
  frameS: number;
  bitrateKbps: number;
  /** Adaptive bitrate; absent or null: one stream at `bitrateKbps` for everyone. */
  adaptive?: AdaptiveBitrate | null;
  /** The DJ zone's priority link; absent or null: none. */
  booth?: BoothLinkSpec | null;
  /** The band-limited program phones may offer; absent or null: none. */
  bandLimited?: BandLimitedSpec | null;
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
  /**
   * The same for the band-limited program, when the scene has one and it is at least 10 ms earlier than
   * `minDelayS` (or the full program promises nothing); otherwise null.
   */
  limitedMinDelayS: number | null;
  /** The band-limited program's bound (as `boundS`) where it is offered; otherwise null. */
  limitedBoundS: number | null;
  /** Share of played frames whose first copy came over the booth link. */
  viaBooth: number;
  /** Share of played frames whose first copy came over Bluetooth. */
  viaBluetooth: number;
  /**
   * Its radio's offered load: the air time the frames it would send need, as a share of
   * `capacityKbps` (above 1 it drops the excess); 0 off the mesh.
   */
  bluetoothLoad: number;
  /**
   * The bitrate it received over the played part: the rung most of its arrived frames came at, and their
   * mean, kbit/s (the stream's bitrate without adaptive bitrate).
   */
  kbps: number;
  meanKbps: number;
  /** How often its controller changed rung while playing, a minute (0 without adaptive bitrate or a cell). */
  rungSwitchesPerMinute: number;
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
  /**
   * Frames each mesh node (`host` for the DJ laptop) sent over Bluetooth, over the whole run: an eager
   * node pushes each frame to every neighbour that did not have it yet when it got it; a repairing node
   * sends it only where its repair is the neighbour's first copy. Air time, not latency: the model's hop
   * time grows with the load it offers (`bluetoothLoad`), and an overloaded radio drops what it cannot send.
   * With `haveMapDelayS` present, counts actual admitted payload sends, including duplicates;
   * inventories suppress only receipts known by transmission time.
   */
  bluetoothSends: Map<string, number>;
  /** Control snapshots attempted by each radio, including losses, when scheduled inventory is active. */
  bluetoothControlSends?: Map<string, number>;
  /** Each mesh node's offered load (see `DeliveryDevice.bluetoothLoad`), by id (`host` for the DJ laptop). */
  bluetoothLoad: Map<string, number>;
  /** The rung the mesh carried, kbit/s; null without adaptive bitrate or a mesh. */
  meshKbps: number | null;
  /** Independent network run for the lighter program, sharing the same frame grid. */
  bandLimitedRun?: DeliveryRun;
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
  options: { deviceIds: readonly string[]; mode: DeliveryMode; transport?: Transport; meshKbps?: number },
): DeliveryRun {
  const run = simulateProgram(scene, network, options);
  if (!network.bandLimited || options.mode === 'ideal') return run;
  // The band-limited program: one stream at its bitrate, the same routes.
  const limited = simulateProgram(scene, { ...network, bitrateKbps: network.bandLimited.kbps, adaptive: null }, { ...options, meshKbps: network.bandLimited.kbps });
  const limitedOf = new Map(limited.devices.map((device) => [device.deviceId, device]));
  return {
    ...run,
    bandLimitedRun: limited,
    devices: run.devices.map((device) => {
      const lighter = limitedOf.get(device.deviceId);
      const earlier = lighter?.minDelayS ?? null;
      const offers = earlier !== null && (device.minDelayS === null || earlier <= device.minDelayS - LIMITED_GAIN_S);
      return { ...device, limitedMinDelayS: offers ? earlier : null, limitedBoundS: offers ? lighter!.boundS : null };
    }),
    computeMs: run.computeMs + limited.computeMs,
  };
}

/** The arrivals to score for a phone whose plan selected a program. */
export function programRun(run: DeliveryRun, bandLimited: boolean | undefined): DeliveryRun {
  return bandLimited ? run.bandLimitedRun ?? run : run;
}

/** A phone offers its band-limited program only when it is at least this much earlier, seconds. */
const LIMITED_GAIN_S = 0.01;

function simulateProgram(
  scene: Scene,
  network: NetworkSpec,
  options: { deviceIds: readonly string[]; mode: DeliveryMode; transport?: Transport; meshKbps?: number },
): DeliveryRun {
  const started = performance.now();
  const haveMapDelayS = network.bluetooth.haveMapDelayS;
  if (haveMapDelayS !== undefined && haveMapDelayS !== null && (!Number.isFinite(haveMapDelayS) || haveMapDelayS < 0)) {
    throw new RangeError('haveMapDelayS must be a finite non-negative delay, null, or absent');
  }
  const snapshots = network.bluetooth.haveMapSnapshots;
  if (snapshots && (haveMapDelayS == null || !Number.isFinite(snapshots.intervalS) || snapshots.intervalS < 0.01
    || !(snapshots.lossFraction >= 0 && snapshots.lossFraction <= 1))) {
    throw new RangeError('have-map snapshots require a transit delay, an interval of at least 10 ms and a loss fraction in [0, 1]');
  }
  const adaptive = options.mode === 'ideal' ? null : network.adaptive ?? null;
  const usesMesh = options.mode === 'hybrid' || options.mode === 'offload';
  if (adaptive && usesMesh && options.meshKbps === undefined) {
    // The mesh's rung: from every radio's offered load at the top rung, which scales with its packets.
    const ladder = adaptive.ladderKbps;
    const top = simulateProgram(scene, network, { ...options, meshKbps: ladder[0]! });
    const fits = ladder.find((kbps) => [...top.bluetoothLoad].every(([id, load]) => {
      const durationS = (top.measureFrames + top.playFrames) * top.frameS;
      const control = snapshotLoad(top.bluetoothControlSends?.get(id) ?? 0, durationS, network.bluetooth.capacityKbps);
      return control + Math.max(0, load - control) * packetBytes(kbps, network.frameS)
        / packetBytes(ladder[0]!, network.frameS) <= adaptive.meshLoad;
    }));
    const meshKbps = fits ?? ladder.at(-1)!;
    if (meshKbps === ladder[0]) return top;
    const run = simulateProgram(scene, network, { ...options, meshKbps });
    return { ...run, computeMs: run.computeMs + top.computeMs };
  }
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
  const outages = network.bluetooth.linkOutages;
  const interrupted = outages?.length ? interruptedLinks(nodes, outages) : undefined;
  const snapshotLinks = usesMesh && snapshots ? neighbours.map((peers, from) => new Map(peers.map((to) =>
    [to, snapshotLink(snapshots, hashSeed(`have-map:${nodes[from]!.id}:${nodes[to]!.id}`, scene.seed), frames * f, interrupted?.(from, to))]))) : null;
  const controlSends = snapshotLinks?.map((peers) => [...peers.values()].reduce((sum, link) => sum + link.attempts, 0));
  const controlLoad = nodes.map((_, node) => snapshotLoad(controlSends?.[node] ?? 0, frames * f, network.bluetooth.capacityKbps));

  // Who takes the internet stream.
  const subscribes = links.map((link) => link.cell !== null);
  const feeder = new Array<boolean>(links.length).fill(false);
  if (mode === 'offload') {
    electFeeders(links, neighbours).forEach((value, index) => { feeder[index] = value; subscribes[index] = value && links[index]!.cell !== null; });
  }

  // The rungs: one stream without adaptive bitrate. A phone on the mesh takes no more than its rung.
  const ladder = adaptive ? adaptive.ladderKbps : [network.bitrateKbps];
  const meshKbps = usesMesh ? options.meshKbps ?? ladder[0]! : null;
  const capOf = (index: number) => (meshKbps !== null && neighbours[index + 1]!.length > 0 ? meshKbps : Infinity);
  const startKbps = adaptive?.startKbps ?? ladder[0]!;
  const rung = links.map((_, index) => Math.max(0, ladder.findIndex((kbps) => kbps <= Math.min(startKbps, capOf(index)))));
  const rungAt = links.map(() => new Float64Array(frames).fill(ladder[0]!));
  const switches = new Array<number>(links.length).fill(0);

  // Per cell: its subscribers, and its load over time from the rungs they take, window by window (one
  // window for the whole run without adaptive bitrate).
  const windowFrames = adaptive ? Math.max(1, Math.round(adaptive.windowS / f)) : frames;
  const windows = Math.max(1, Math.ceil(frames / windowFrames));
  const cellLoad = new Map<string, CellLoad>();
  const subscribersOf = new Map<string, number>();
  const cellKbps = new Map(network.cells.map((cell) => [cell.id, new Float64Array(windows)]));
  links.forEach((link, index) => {
    if (link.cell && subscribes[index] && mode !== 'ideal') subscribersOf.set(link.cell.id, (subscribersOf.get(link.cell.id) ?? 0) + 1);
  });
  /** The load on `cell` at time `t`, for a frame `n` (its window sets the stream's share). */
  const loadAt = (cell: CellSite, t: number, n: number): number => {
    let load = cell.backgroundLoad + 0.03 * Math.sin((2 * Math.PI * t) / 37 + hashSeed(cell.id, 1) % 7);
    for (const rush of cell.rushes) if (t >= rush.startS && t < rush.startS + rush.durationS) load += rush.load;
    load += (cellKbps.get(cell.id)![Math.min(windows - 1, Math.floor(n / windowFrames))]! * OVERHEAD) / (cell.capacityMbps * 1000);
    return Math.min(0.995, Math.max(0, load));
  };

  // Internet arrivals, per phone, relative to each frame's capture start, window by window: every
  // phone's controller decides its next window's rung from this one's arrivals.
  const internet = links.map(() => new Float64Array(frames).fill(Infinity));
  const states = links.map((link, index) => (mode === 'ideal' || !link.cell || !subscribes[index] ? null : {
    random: mulberry32(hashSeed(`internet:${link.device.id}`, scene.seed)),
    cell: link.cell,
    dropouts: dropoutsFor(scene, network, link.device.id, frames * f),
    extra: (1 - link.signal) * 0.08,
    previous: -Infinity,
    floor: Infinity,
    clean: 0,
    // Phones on one cell must not climb together, or they congest it together: each waits its own
    // number of clean windows, from `upAfterWindows` to twice it.
    upAfter: adaptive ? adaptive.upAfterWindows + (hashSeed(`abr:${link.device.id}`, scene.seed) % (adaptive.upAfterWindows + 1)) : 0,
  }));
  for (let w = 0; w < windows; w++) {
    const first = w * windowFrames;
    const last = Math.min(frames, first + windowFrames);
    for (const kbps of cellKbps.values()) kbps[w] = 0;
    states.forEach((state, index) => {
      if (state) cellKbps.get(state.cell.id)![w]! += ladder[rung[index]!]!;
    });
    states.forEach((state, index) => {
      rungAt[index]!.fill(ladder[rung[index]!]!, first, last);
      if (!state) return;
      internetFrames(index, state, first, last);
      if (adaptive) adapt(index, state, first, last, adaptive);
    });
  }
  // The booth link: the phones nearest the DJ laptop, frames sent to them first over its own Wi-Fi.
  const booth = links.map(() => null as Float64Array | null);
  if (network.booth && mode !== 'ideal') {
    const spec = network.booth;
    const laptop = nodes[0]!;
    const served = links
      .map((link, index) => ({ index, d: Math.hypot(link.device.x - laptop.x, link.device.y - laptop.y) }))
      .filter(({ d }) => d <= spec.rangeM)
      .sort((a, b) => a.d - b.d || a.index - b.index)
      .slice(0, spec.maxPhones);
    const load = Math.min(0.95, (served.length * network.bitrateKbps * OVERHEAD) / (spec.capacityMbps * 1000));
    const queue = (SERVICE_S * load) / (1 - load);
    for (const { index } of served) {
      const random = mulberry32(hashSeed(`booth:${links[index]!.device.id}`, scene.seed));
      const series = new Float64Array(frames);
      for (let n = 0; n < frames; n++) {
        let latency = spec.latencyS + queue - Math.log(1 - random()) * spec.jitterS;
        let lost = false;
        if (random() < spec.loss) {
          latency += 2 * spec.latencyS + queue;
          lost = random() < spec.loss;
        }
        series[n] = lost ? Infinity : spec.encodeS + latency;
      }
      booth[index] = series;
    }
  }
  // A frame's first copy into the phone, before the mesh: the cell's or the booth link's (separate
  // routes: the cell's TCP order does not hold back the booth link's datagrams).
  const direct = links.map((_, index) => {
    const series = booth[index];
    if (!series) return internet[index]!;
    const first = Float64Array.from(internet[index]!);
    for (let n = 0; n < frames; n++) first[n] = Math.min(first[n]!, series[n]!);
    return first;
  });
  for (const cell of network.cells) {
    let sum = 0;
    let peak = 0;
    for (let n = 0; n < frames; n += 5) {
      const load = loadAt(cell, n * f, n);
      sum += load;
      peak = Math.max(peak, load);
    }
    cellLoad.set(cell.id, {
      id: cell.id, name: cell.name, subscribers: subscribersOf.get(cell.id) ?? 0,
      meanLoad: round(sum / Math.ceil(frames / 5), 3), peakLoad: round(peak, 3), peakQueueMs: round((SERVICE_S * peak) / (1 - peak) * 1000, 1),
    });
  }

  type InternetState = NonNullable<(typeof states)[number]>;
  /** A receiver's controller: down a rung on losses or a rising delay, up after clean windows, held through an outage. */
  function adapt(index: number, state: InternetState, first: number, last: number, abr: AdaptiveBitrate): void {
    const arrivals = internet[index]!.subarray(first, last);
    let missing = 0;
    let run = 0;
    let longest = 0;
    const delays: number[] = [];
    for (const value of arrivals) {
      if (Number.isFinite(value)) {
        delays.push(value);
        state.floor = Math.min(state.floor, value);
        run = 0;
      } else {
        missing++;
        longest = Math.max(longest, ++run);
      }
    }
    if (longest * f >= abr.outageS || delays.length === 0) return;
    delays.sort((a, b) => a - b);
    const rise = delays[Math.floor(delays.length / 2)]! - state.floor;
    const loss = missing / arrivals.length;
    const before = rung[index]!;
    if (loss >= abr.downLoss || rise >= abr.downRiseS) {
      const steps = loss >= 2 * abr.downLoss || rise >= 2 * abr.downRiseS ? 2 : 1;
      rung[index] = Math.min(ladder.length - 1, before + steps);
      state.clean = 0;
    } else if (loss < abr.downLoss / 4 && rise < abr.downRiseS / 2) {
      if (++state.clean >= state.upAfter && before > 0 && ladder[before - 1]! <= capOf(index)) {
        rung[index] = before - 1;
        state.clean = 0;
      }
    } else {
      state.clean = 0;
    }
    if (rung[index] !== before && first >= measureFrames) switches[index]! += 1;
  }

  function internetFrames(index: number, state: InternetState, firstFrame: number, lastFrame: number): void {
    const arrivals = internet[index]!;
    const { random, cell, dropouts, extra } = state;
    const link = links[index]!;
    for (let n = firstFrame; n < lastFrame; n++) {
      const sent = n * f + network.encodeS + network.uplinkS;
      const load = loadAt(cell, sent, n);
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
        arrival = Math.max(arrival, state.previous);
        state.previous = arrival;
      }
      arrivals[n] = arrival - n * f;
    }
  }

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
  let viaBluetooth = new Array<number>(links.length).fill(0);
  let best = links.map(() => new Float64Array(frames).fill(Infinity));
  let sends = new Float64Array(nodes.length);
  const offered = new Float64Array(nodes.length);
  // The rung each phone's first copy of each frame came at.
  let received = rungAt;
  if (mode === 'ideal') {
    for (const series of best) series.fill(network.encodeS);
  } else if (mode === 'internet') {
    links.forEach((_, index) => best[index]!.set(direct[index]!));
  } else {
    // Air time: every frame a radio sends occupies it for its packet's bits at the radio's capacity.
    // A first pass counts what each node would send with idle radios; its offered load then sets a
    // queueing wait (M/D/1) on every send it makes in the second pass, and above 1 it drops the excess.
    const bt = network.bluetooth;
    const airS = (packetBytes(meshKbps ?? network.bitrateKbps, f) * 8) / (bt.capacityKbps * 1000);
    const idle = meshPass(null);
    idle.sends.forEach((count, node) => { offered[node] = controlLoad[node]! + (count * airS) / (frames * f); });
    const loaded = meshPass(offered);
    ({ best, viaBluetooth, sends } = loaded);
    received = loaded.received;
    function meshPass(load: Float64Array | null) {
      const random = mulberry32(hashSeed('bluetooth', scene.seed));
      const dropping = mulberry32(hashSeed('bluetooth-drops', scene.seed));
      const wait = nodes.map((_, node) => {
        const rho = Math.min(MAX_QUEUED_LOAD, load?.[node] ?? 0);
        return (airS * rho) / (2 * (1 - rho));
      });
      const drop = nodes.map((_, node) => {
        const total = load?.[node] ?? 0;
        if (total <= 1) return 0;
        const control = controlLoad[node]!;
        return control >= 1 ? 1 : 1 - (1 - control) / (total - control);
      });
      const controlAdmission = controlLoad.map((control) => load && control > 1 ? 1 / control : 1);
      const via = new Array<number>(links.length).fill(0);
      const first = links.map(() => new Float64Array(frames).fill(Infinity));
      const copies = links.map(() => new Float64Array(frames));
      const copyKbps = new Float64Array(nodes.length);
      const sent = new Float64Array(nodes.length);
      const time = new Float64Array(nodes.length);
      const bluetooth = new Uint8Array(nodes.length);
      const from = new Int32Array(nodes.length);
      const heap = new MinHeap();
      for (let n = 0; n < frames; n++) {
        time.fill(Infinity);
        bluetooth.fill(0);
        from.fill(-1);
        time[0] = network.encodeS + HOST_BLUETOOTH_S;
        copyKbps[0] = meshKbps ?? network.bitrateKbps;
        heap.push(time[0], 0);
        links.forEach((_, index) => {
          const arrival = direct[index]![n]!;
          if (arrival < time[index + 1]!) {
            time[index + 1] = arrival;
            copyKbps[index + 1] = arrival < internet[index]![n]! ? network.bitrateKbps : rungAt[index]![n]!;
            heap.push(arrival, index + 1);
          }
        });
        if (haveMapDelayS !== undefined || interrupted) {
          const captureS = n * f;
          const connected = interrupted && ((from: number, to: number, startS: number, endS: number) =>
            interrupted(from, to)?.(captureS + startS, captureS + endS) ?? true);
          const inventory = snapshotLinks && haveMapDelayS != null
            ? (holder: number, observer: number, receivedS: number, sendS: number) => snapshotLinks[holder]!.get(observer)!
              .knows(captureS + receivedS, captureS + sendS, haveMapDelayS, controlAdmission[holder]!)
            : connected && haveMapDelayS != null
              ? (holder: number, observer: number, receivedS: number, sendS: number) =>
                receivedS + haveMapDelayS <= sendS && connected(holder, observer, receivedS, sendS)
              : haveMapDelayS ?? null;
          // The same edge/frame draw in both event-model policies makes the comparison paired.
          const frame = forwardMeshFrame(neighbours, time, copyKbps, eager.map((push, node) =>
            (push ? 0 : bt.repairAfterS) + wait[node]!), inventory, (node, next) => {
            const draw = mulberry32(hashSeed(`mesh:${n}:${node}:${next}`, scene.seed));
            let hop = bt.hopS + bt.hopJitterS * draw();
            if (draw() < bt.lossPerHop) hop += bt.hopS;
            return draw() < drop[node]! ? null : hop;
          }, connected);
          for (let node = 0; node < nodes.length; node++) sent[node]! += frame.sends[node]!;
          links.forEach((_, index) => {
            first[index]![n] = frame.time[index + 1]!;
            copies[index]![n] = frame.kbps[index + 1]!;
            if (n >= measureFrames && frame.from[index + 1]! >= 0) via[index]! += 1;
          });
          // The legacy heap was seeded above but is not used by the experiment.
          while (heap.size > 0) heap.pop();
          continue;
        }
        while (heap.size > 0) {
          const [t, node] = heap.pop();
          if (t > time[node]!) continue;
          for (const next of neighbours[node]!) {
            let hop = bt.hopS + bt.hopJitterS * random();
            if (random() < bt.lossPerHop) hop += bt.hopS;
            if (drop[node]! > 0 && dropping() < drop[node]!) continue;
            const arrival = t + (eager[node] ? 0 : bt.repairAfterS) + wait[node]! + hop;
            if (arrival < time[next]!) {
              time[next] = arrival;
              bluetooth[next] = 1;
              from[next] = node;
              copyKbps[next] = copyKbps[node]!;
              heap.push(arrival, next);
            }
          }
        }
        for (let node = 0; node < nodes.length; node++) {
          if (!Number.isFinite(time[node]!)) continue;
          for (const next of neighbours[node]!) {
            if (eager[node] ? time[next]! > time[node]! : from[next] === node) sent[node]! += 1;
          }
        }
        links.forEach((_, index) => {
          first[index]![n] = time[index + 1]!;
          copies[index]![n] = copyKbps[index + 1]!;
          if (n >= measureFrames && bluetooth[index + 1] && Number.isFinite(time[index + 1]!)) via[index]! += 1;
        });
      }
      return { best: first, viaBluetooth: via, sends: sent, received: copies };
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
      limitedMinDelayS: null,
      limitedBoundS: null,
      viaBooth: playFrames > 0 ? round(viaBoothOf(series, booth[index]!, measureFrames), 3) : 0,
      viaBluetooth: playFrames > 0 ? round(viaBluetooth[index]! / playFrames, 3) : 0,
      bluetoothLoad: round(offered[index + 1]!, 3),
      ...receivedKbps(series, received[index]!, measureFrames),
      rungSwitchesPerMinute: playFrames > 0 ? round(switches[index]! / ((playFrames * f) / 60), 2) : 0,
    };
  });
  const edges: Array<[string, string]> = [];
  neighbours.forEach((list, node) => {
    for (const next of list) if (next > node) edges.push([nodes[node]!.id, nodes[next]!.id]);
  });
  return {
    mode, transport, frameS: f, measureFrames, playFrames, devices, availability, cells: [...cellLoad.values()], links: edges,
    bluetoothSends: new Map(nodes.map((node, index) => [node.id, sends[index]!])),
    ...(controlSends ? { bluetoothControlSends: new Map(nodes.map((node, index) => [node.id, controlSends[index]!])) } : {}),
    bluetoothLoad: new Map(nodes.map((node, index) => [node.id, round(offered[index]!, 3)])),
    meshKbps: adaptive ? meshKbps : null,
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

/** Share of the played frames whose first copy is the booth link's. */
function viaBoothOf(series: Float64Array, booth: Float64Array | null, from: number): number {
  if (!booth) return 0;
  let first = 0;
  for (let n = from; n < series.length; n++) if (Number.isFinite(series[n]!) && booth[n]! <= series[n]!) first++;
  return first / Math.max(1, series.length - from);
}

/** A frame's Bluetooth packet at a bitrate: its share of the stream plus headers, bytes. */
function packetBytes(kbps: number, frameS: number): number {
  return (kbps * 1000 * frameS) / 8 + BLUETOOTH_HEADER_BYTES;
}

/** The rung most of a phone's played frames that arrived came at, and their mean, kbit/s. */
function receivedKbps(series: Float64Array, kbps: Float64Array, from: number): { kbps: number; meanKbps: number } {
  const counts = new Map<number, number>();
  let sum = 0;
  let arrived = 0;
  for (let n = from; n < series.length; n++) {
    if (!Number.isFinite(series[n]!)) continue;
    const rate = kbps[n]!;
    counts.set(rate, (counts.get(rate) ?? 0) + 1);
    sum += rate;
    arrived++;
  }
  if (arrived === 0) return { kbps: kbps[from] ?? 0, meanKbps: 0 };
  const most = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
  return { kbps: most, meanKbps: round(sum / arrived, 1) };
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

function snapshotLoad(count: number, durationS: number, capacityKbps: number): number {
  return count === 0 ? 0 : (count * (HAVE_MAP_BYTES + BLUETOOTH_HEADER_BYTES) * 8) / (durationS * capacityKbps * 1000);
}

/**
 * One experimental mesh frame, in event order. Receipt schedules one forwarding event after its
 * queue/repair wait; a have-map may cancel only after the neighbour received the frame plus the
 * inventory delay. Copies still in flight never suppress a send. Null means no inventories.
 * Node 0 is the origin and never needs a copy back. The immediate sender is also known to hold it.
 * `hop` returns null for a capacity drop before transmission; admitted duplicates count as sends.
 * A disconnected link takes no send. An interruption after a send uses airtime and loses the copy.
 * Times are relative seconds in this deterministic network model, not device clock instants.
 */
export function forwardMeshFrame(
  neighbours: readonly (readonly number[])[], direct: Float64Array, directKbps: Float64Array,
  waitS: readonly number[], inventory: number | null | ((holder: number, observer: number, receivedS: number, sendS: number) => boolean),
  hop: (from: number, to: number) => number | null,
  connected?: (from: number, to: number, startS: number, endS: number) => boolean,
): { time: Float64Array; kbps: Float64Array; from: Int32Array; sends: Float64Array } {
  const count = neighbours.length;
  const time = direct.slice();
  const kbps = directKbps.slice();
  const from = new Int32Array(count).fill(-1);
  const sends = new Float64Array(count);
  const heap = new MinHeap();
  for (let node = 0; node < count; node++) if (Number.isFinite(time[node]!)) heap.push(time[node]!, node);
  while (heap.size) {
    const [t, event] = heap.pop();
    if (event < count) {
      if (t !== time[event]) continue;
      heap.push(t + waitS[event]!, event + count);
      continue;
    }
    const node = event - count;
    for (const next of neighbours[node]!) {
      if (next === 0 || next === from[node]) continue;
      if (connected && !connected(node, next, t, t)) continue;
      if (typeof inventory === 'function' ? inventory(next, node, time[next]!, t)
        : inventory !== null && time[next]! + inventory <= t) continue;
      const duration = hop(node, next);
      if (duration === null) continue;
      sends[node]!++;
      const arrival = t + duration;
      if (arrival >= time[next]! || (connected && !connected(node, next, t, arrival))) continue;
      time[next] = arrival;
      kbps[next] = kbps[node]!;
      from[next] = node;
      heap.push(arrival, next);
    }
  }
  return { time, kbps, from, sends };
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
