// Joint delay/level/delivery experiments. Simulator only; never changes the default scenes or planner.
import type { Dsp } from 'projx-dsp';
import type { PlannerOptions } from 'projx-node-helper/spatial';
import { oracleCalibration } from '../calibration/oracle.ts';
import type { CalibrationReport } from '../calibration/run.ts';
import { danceLoop } from '../experiments/codec-bench.ts';
import { causalPlan, type CausalOptions } from '../party/causal.ts';
import { planInProcess, type InProcessPlan } from '../transport/compare.ts';
import { DEFAULT_ADAPTIVE, playbackStats, simulateDelivery, type DeliveryMode, type DeliveryRun, type Transport } from '../transport/delivery.ts';
import { bluetoothLoad, encodeProgram, STREAM_PROFILES, type StreamProfile } from '../transport/stream.ts';
import { arrivalsAt, metricsFor, playbackGainDb, type Arrival, type Playback } from '../world/field.ts';
import { festivalScene } from '../world/festival.ts';
import { countrysideScene } from '../world/countryside.ts';
import { plainScene } from '../world/plain.ts';
import { inaudibleAt, sourceOf } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync, type Scene } from '../world/scene.ts';
import type { Vec3 } from '../world/terrain.ts';
import { listeners } from './plain.ts';
import { markdownTable } from './countryside.ts';
import { plannedPlayback } from './report.ts';

/** Fixed samples include the neighbourhood of EVERY phone, even if that phone is silent in a plan. */
export function evenlySpaced<T>(values: readonly T[], count: number): T[] {
  if (!Number.isInteger(count) || count < 1) throw new RangeError('sample count must be positive');
  const n = Math.min(values.length, count);
  return Array.from({ length: n }, (_, i) => values[Math.floor((i + 0.5) * values.length / n)]!);
}

export interface ListeningSummary {
  samples: number;
  coverage: number;
  cleanCoverage: number;
  echoes: number;
  preEchoes: number;
  levelP10: number;
  levelP90: number;
  spreadP90Ms: number;
}
export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! : NaN;
}

/** All shares use the SAME denominator; silence is never counted as clean coverage. Levels at 1 kHz. */
export function listeningSummary(arrivals: readonly (readonly Arrival[])[]): ListeningSummary {
  const points = arrivals.map((copies) => metricsFor([...copies]));
  const share = (test: (m: ReturnType<typeof metricsFor>) => boolean) => points.filter(test).length / Math.max(1, points.length);
  return { samples: points.length,
    coverage: share((m) => m.levelDb >= 60),
    cleanCoverage: share((m) => m.levelDb >= 60 && m.echoDb < -10 && m.preEchoDb < -10),
    echoes: share((m) => m.echoDb >= -10), preEchoes: share((m) => m.preEchoDb >= -10),
    levelP10: quantile(points.map((m) => m.levelDb), 0.1), levelP90: quantile(points.map((m) => m.levelDb), 0.9),
    spreadP90Ms: quantile(points.map((m) => m.spreadMs), 0.9) };
}

/**
 * Cache geometry, not a plan: exactly the same paths as arrivalsAt at neutral gains. Reapply the
 * existing gain-aware audibility bound on every evaluation. Attenuation only; parity tested.
 */
export class ListeningBench {
  readonly scene: Scene;
  readonly points: readonly Vec3[];
  readonly paths: Arrival[][];
  constructor(scene: Scene, points: readonly Vec3[]) {
    this.scene = scene;
    this.points = points;
    const neutral = new Map(scene.devices.filter((d) => d.kind !== 'reference')
      .map((d) => [d.id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]));
    this.paths = points.map((p) => arrivalsAt(scene, neutral, p));
  }
  evaluate(playback: ReadonlyMap<string, Playback>): Arrival[][] {
    const devices = new Map(this.scene.devices.map((d) => [d.id, d]));
    return this.paths.map((paths, i) => {
      const applied = new Map<string, { play: Playback; gain: number }>();
      for (const [id, play] of playback) {
        const gain = playbackGainDb(play, 1000);
        if (gain === null) continue;
        if (!Number.isFinite(gain) || gain > 0) throw new RangeError('listening bench requires attenuation only');
        const device = devices.get(id);
        if (device && !inaudibleAt(this.scene, device, sourceOf(device), this.points[i]!, 1000, gain)) applied.set(id, { play, gain });
      }
      return paths.flatMap((a) => {
        const entry = applied.get(a.deviceId);
        return entry ? [{ ...a, timeS: a.timeS + entry.play.delayS + entry.play.timingErrorS, levelDb: a.levelDb + entry.gain }] : [];
      });
    });
  }
}

/** Duration of whole gaps longer than a fixed concealment duration, not a frame-count assumption. */
export function gapSeconds(missed: readonly boolean[], frameS: number, concealS: number): number {
  if (!(frameS > 0) || !Number.isFinite(frameS) || concealS < 0 || !Number.isFinite(concealS)) throw new RangeError('invalid gap timing');
  let gap = 0, frozen = 0;
  for (let i = 0; i <= missed.length; i++) {
    if (missed[i]) gap++;
    else { if (gap * frameS > concealS + 1e-12) frozen += gap * frameS; gap = 0; }
  }
  return frozen;
}

interface Candidate {
  name: string;
  profile: StreamProfile;
  mode: DeliveryMode;
  transport: Transport;
  planner?: Partial<PlannerOptions>;
  causal?: Partial<CausalOptions>;
  adaptive?: boolean;
  inventory?: number;
}
interface Measured {
  name: string;
  playing: number;
  hostMs: number;
  delayP90Ms: number;
  missed: number;
  frozen40: number;
  frozen2: number;
  meanKbps: number;
  radioKbps: number;
  near: ListeningSummary;
  far: ListeningSummary;
  ground: ListeningSummary;
  medianCutDb: number;
}

/** Score a selected band-limited plan against the stream it actually subscribes to, not the full one. */
export function selectedProgramRuns(scene: Scene, base: InProcessPlan): Map<string, DeliveryRun> {
  const limited = new Set(base.status.speakers.filter((s) => s.bandLimited).map((s) => s.peerId));
  const spec = scene.network.bandLimited;
  const lighter = spec && limited.size ? simulateDelivery(scene,
    { ...scene.network, bitrateKbps: spec.kbps, adaptive: null, bandLimited: null },
    { deviceIds: base.run.devices.map((d) => d.deviceId), mode: base.run.mode, transport: base.run.transport, meshKbps: spec.kbps }) : null;
  return new Map(base.run.devices.map((d) => [d.deviceId, lighter && limited.has(d.deviceId) ? lighter : base.run]));
}

function measure(scene: Scene, report: CalibrationReport, candidate: Candidate, kbps: number,
  benches: readonly ListeningBench[]): Measured {
  const network = { ...scene.network, bitrateKbps: kbps, frameS: candidate.profile.frameS, encodeS: candidate.profile.encodeS,
    adaptive: candidate.adaptive ? DEFAULT_ADAPTIVE : null,
    bluetooth: { ...scene.network.bluetooth, ...(candidate.inventory === undefined ? {} : { haveMapDelayS: candidate.inventory }) } };
  const configured = { ...scene, network };
  const phoneIds = scene.devices.filter((d) => d.kind === 'phone').map((d) => d.id);
  const base = planInProcess(configured, report, phoneIds, candidate.mode, candidate.transport, candidate.planner);
  let { delays, gains } = base;
  if (candidate.causal) {
    const limited = new Set(base.status.speakers.filter((s) => s.bandLimited).map((s) => s.peerId));
    const minima = new Map(base.run.devices.flatMap((d) => {
      const min = limited.has(d.deviceId) ? d.limitedMinDelayS : d.minDelayS;
      return min === null ? [] : [[d.deviceId, min] as const];
    }));
    ({ delays, gains } = causalPlan({ scene: configured, report, delays, gains, windowMinS: minima }, candidate.causal));
  }
  checkPlan(configured, base, delays, gains);
  const playback = plannedPlayback(configured, report, delays, gains);
  const pa = scene.devices.find((d) => d.kind === 'pa')!;
  const playing = scene.devices.filter((d) => d.kind === 'phone' && delays.has(d.id));
  const programRuns = selectedProgramRuns(configured, base);
  let missed = 0, frozen40 = 0, frozen2 = 0;
  for (const device of playing) {
    const delay = delays.get(device.id)!;
    const run = programRuns.get(device.id)!;
    const stats = playbackStats(run, network, device, delay, pa.outputLatencyS);
    missed += stats.stalledFraction;
    frozen2 += stats.frozenFraction * 60;
    const deadline = delay + pa.outputLatencyS - device.outputLatencyS - (device.external?.latencyS ?? 0) - network.decodeS;
    const frames = [...run.availability.get(device.id)!.subarray(run.measureFrames)].map((t) => t > deadline);
    frozen40 += gapSeconds(frames, network.frameS, 0.04) * 60 / (run.playFrames * network.frameS);
  }
  const n = Math.max(1, playing.length);
  const [near, far, ground] = benches.map((bench) => listeningSummary(bench.evaluate(playback))) as [ListeningSummary, ListeningSummary, ListeningSummary];
  return { name: candidate.name, playing: playing.length, hostMs: (delays.get(pa.id) ?? 0) * 1000,
    delayP90Ms: quantile(playing.map((d) => delays.get(d.id)! * 1000), 0.9), missed: missed / n,
    frozen40: frozen40 / n, frozen2: frozen2 / n,
    meanKbps: playing.reduce((sum, d) => sum + programRuns.get(d.id)!.devices.find((entry) => entry.deviceId === d.id)!.meanKbps, 0) / n,
    radioKbps: bluetoothLoad(base.run, { meanBytes: (base.run.meshKbps ?? kbps) * network.frameS * 1000 / 8 }).maxKbps,
    near, far, ground,
    medianCutDb: quantile(playing.map((d) => {
      const active = gains.get(d.id)!.filter((g): g is number => g !== null);
      return active.reduce((sum, g) => sum + g, 0) / active.length;
    }), 0.5) };
}

/** Runtime experiment guard: every candidate must retain delivery windows and attenuation-only gains. */
export function checkPlan(scene: Scene, base: InProcessPlan, delays: ReadonlyMap<string, number>, gains: ReadonlyMap<string, readonly (number | null)[]>): void {
  const limited = new Set(base.status.speakers.filter((s) => s.bandLimited).map((s) => s.peerId));
  for (const [id, delay] of delays) {
    const bands = gains.get(id);
    if (!bands || bands.length !== 6 || bands.every((g) => g === null) || bands.some((g) => g !== null && (!Number.isFinite(g) || g > 0 || g < -24))) throw new Error(`unsafe bands: ${id}`);
    const delivery = base.run.devices.find((d) => d.deviceId === id);
    const min = delivery ? (limited.has(id) ? delivery.limitedMinDelayS : delivery.minDelayS) : 0;
    const max = delivery ? scene.network.maxDelayS : scene.paLookaheadS;
    if (!Number.isFinite(delay) || min === null || delay < min - 1e-8 || delay > max + 1e-8) throw new Error(`out of window: ${id} ${delay} [${min}, ${max}]`);
  }
}

const f = (n: number, digits = 1) => Number.isFinite(n) ? n.toFixed(digits) : '—';
const pct = (n: number) => f(n * 100);
function table(rows: readonly Measured[]): string {
  return markdownTable(['Candidate', 'Playing', 'DJ ms', 'Delay p90 ms', 'Missed %', 'Frozen 40ms / 2fr s/min', 'Received kbit/s', 'Max radio kbit/s', '5m coverage / clean %', '30m coverage / clean %', 'Ground clean %', '5m level p10–p90 dB', '5m echo / pre %', 'Mean band gain, median dB'], rows.map((r) => [r.name, String(r.playing), f(r.hostMs, 0), f(r.delayP90Ms, 0), pct(r.missed), `${f(r.frozen40, 2)} / ${f(r.frozen2, 2)}`, f(r.meanKbps), f(r.radioKbps, 0), `${pct(r.near.coverage)} / ${pct(r.near.cleanCoverage)}`, `${pct(r.far.coverage)} / ${pct(r.far.cleanCoverage)}`, pct(r.ground.cleanCoverage), `${f(r.near.levelP10)}–${f(r.near.levelP90)}`, `${pct(r.near.echoes)} / ${pct(r.near.preEchoes)}`, f(r.medianCutDb)]));
}

export function buildOptimizationExperiments(dsp: Dsp, progress: (message: string) => void = () => {}): string {
  const opus128 = STREAM_PROFILES[0]!;
  const opus64 = STREAM_PROFILES[1]!;
  const opus48 = { ...opus64, name: 'Opus 48/10', opusKbps: 48 };
  const opus96 = { ...opus64, name: 'Opus 96/10', opusKbps: 96 };
  const swc = STREAM_PROFILES[2]!;
  const encoded = encodeProgram(dsp, danceLoop(4), swc);
  const parts = ['# Joint sound and delivery experiments', '',
    'Generated by `npm run experiment:optimization -w projx-simulator`. Simulator only; defaults and product contracts are unchanged. All candidates use the real helper planner in process; causal variants apply the existing experimental post-planner. Every result is checked for finite delays inside delivery windows and six safe band gains.', '',
    'Fixed listener panels: 64 evenly spaced samples of the existing four-point rings 5 m and 30 m around every phone, including silent phones; 64 samples of the party-ground grid (25 m festival, 50 m elsewhere, within 150 m of any phone). Geometry and calibration are held fixed within each scene. Paths include ground and first reflections at 1 kHz. Coverage means at least 60 dB; clean coverage additionally has neither a strong echo (50 ms, within 10 dB) nor pre-echo (20 ms, within 10 dB). Silence stays in the denominator. Levels are unweighted single-band values, not hearing-safety certification or codec quality. These sparse panels compare candidates, not the full maps in RESULTS.md.', '',
    'Delivery measures 30 s and plays 60 s through each scene’s rush. Frozen time counts whole missing runs with two thresholds: a fixed 40 ms assumption (fair across frame sizes), and the existing two-frame rule. Neither measures actual Opus concealment quality. Band-limited fallback and the booth link remain enabled. The transport model uses nominal CBR sizes for Opus, measured mean size for SWC; it does not simulate variable-packet queueing. Selected band-limited plans are scored against their separately simulated lighter stream, not the full program. Received bitrate is averaged over playing phones; max radio is the full-program run only, without simultaneous fallback traffic. Bluetooth capacities and its frozen two-pass load model remain approximations; inventory control traffic is absent. No net-capacity claim follows from payload figures.', '',
    `SWC 16 kHz/white 30 dB is encoded in Wasm from the seeded 4 s dance loop: ${f(encoded.kbps)} kbit/s, mean ${f(encoded.meanBytes)} bytes, maximum ${encoded.maxBytes} bytes per 10 ms packet. Its 11.1 ms frame-plus-encoder delay is modelled; Opus 10 ms uses 16.5 ms, 20 ms uses 26.5 ms. Lower size alone does not establish equivalent sound quality.`, ''];
  for (const [name, create] of [['Festival', festivalScene], ['Countryside', countrysideScene], ['Plain', plainScene]] as const) {
    progress(`${name}: calibrating and caching fixed listener paths`);
    const scene = scaleClockSync(create(), DEFAULT_CLOCK_SYNC_SCALE);
    const report = oracleCalibration(scene);
    const points = listeners(scene, name === 'Festival' ? 25 : 50);
    const benches = [points.rings[0]!, points.rings[2]!, points.ground].map((panel) => new ListeningBench(scene, evenlySpaced(panel, 64)));
    const common = { profile: opus64, mode: 'offload' as const, transport: 'datagram' as const };
    const acoustic: Candidate[] = [
      { ...common, name: 'Current 128/20', profile: opus128 },
      { ...common, name: '64/10 reference' },
      { ...common, name: '64/10 no regulation', planner: { regulate: false } },
      { ...common, name: '64/10 target quantile 0.75', planner: { levelTargetQuantile: 0.75 } },
      { ...common, name: '64/10 edge echo guard', planner: { levelEchoGuard: true } },
      { ...common, name: '64/10 causal 25ms', causal: {} },
      { ...common, name: '64/10 causal 15ms', causal: { compressionS: 0.015 } },
      { ...common, name: '64/10 causal softer mask', causal: { maskingFloorDb: -13 } },
    ];
    const run = (c: Candidate, s = scene) => {
      progress(`${name}: ${c.name}`);
      return measure(s, report, c, c.profile.swc ? encoded.kbps : c.profile.opusKbps!, benches);
    };
    parts.push(`## ${name}: delay and level choices`, '', table(acoustic.map((c) => run(c))), '');
    if (name !== 'Festival') continue;
    const transport: Candidate[] = [opus128, opus96, opus64, opus48, swc].flatMap((profile) =>
      ([['internet', 'tcp'], ['internet', 'datagram'], ['offload', 'datagram']] as const).map(([mode, wire]) => ({ profile, mode, transport: wire,
        name: `${profile.swc ? 'SWC16/10' : `${profile.opusKbps}/${profile.frameS * 1000}`} ${mode}/${wire}` })));
    transport.push({ ...common, name: 'Adaptive/10 offload', adaptive: true },
      { ...common, name: '64/10 inventory20ms', inventory: 0.02 });
    parts.push('## Festival: stream and transport choices', '', 'Rates/frames are kbit/s/ms. Adaptive uses the existing 128/96/64/48/32 ladder in 10 ms frames. Inventory20ms uses the opt-in event model and is not an isolated inventory comparison against legacy rows; PHONE_EXPERIMENTS.md §4 contains the paired baseline.', '', table(transport.map((c) => run(c))), '');
    const robust: Measured[] = [];
    for (const offset of [1, 2]) {
      const seeded = { ...scene, seed: scene.seed + offset };
      for (const c of transport.filter((c) => c.mode === 'offload' && !c.inventory && (c.profile === opus128 || c.profile === opus64 || c.profile === opus48))) robust.push(run({ ...c, name: `${c.name}, seed +${offset}` }, seeded));
    }
    parts.push('## Festival: network-seed checks', '', 'Only the network seed changes; placements, reported acoustic measurements and listener panels stay fixed. These are sensitivity checks on one venue, not independent venue trials or confidence intervals.', '', table(robust), '');
  }
  return parts.join('\n') + '\n';
}

/** Dense follow-up for the promising festival candidates: all ring and grid points, same venue. */
export function buildFestivalValidation(progress: (message: string) => void = () => {}): string {
  const scene = scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE);
  const report = oracleCalibration(scene);
  const points = listeners(scene, 25);
  progress('Festival validation: caching all listener paths');
  const panels = [points.rings[0]!, points.rings[2]!, points.ground];
  const benches = panels.map((panel) => new ListeningBench(scene, panel));
  const common = { profile: STREAM_PROFILES[1]!, mode: 'offload' as const, transport: 'datagram' as const };
  const candidates: Candidate[] = [
    { ...common, name: 'Current 128/20', profile: STREAM_PROFILES[0]! },
    { ...common, name: '64/10 reference' },
    { ...common, name: '64/10 causal 25ms', causal: {} },
    { ...common, name: '64/10 causal softer mask', causal: { maskingFloorDb: -13 } },
  ];
  const rows = candidates.map((c) => {
    progress(`Festival validation: ${c.name}`);
    return measure(scene, report, c, c.profile.opusKbps!, benches);
  });
  return ['# Festival optimization: all listener points', '',
    'Generated with the joint optimization command; `--validation-only` reruns just this check. Same seeded venue and oracle as OPTIMIZATION_EXPERIMENTS.md, with no listener subsampling. This is a denser spatial check, not an independent venue trial.', '',
    `All ${panels[0]!.length} points on the 5 m rings, ${panels[1]!.length} on the 30 m rings, and ${panels[2]!.length} on the 25 m party-ground grid. Definitions and model limits are the same as the joint report. The softer causal mask means a −13 dB floor instead of −20 dB, with the existing 25 ms compression, 1.5 s budget and 0.6 s reset.`, '',
    table(rows), ''].join('\n');
}
