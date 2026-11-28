// The countryside's relay field (P2P §57), generated for RESULTS.md, the reference maps, and the
// capture experiment: 400 devices over 1.5 km around a centre stage, 200 of them playing through guests'
// loudspeakers, calibrated by the oracle per band (and, with a program, with every microphone timing the
// PA from its own rendered capture, calibration/capture.ts), planned in process twice, with the PA's
// wavefront followed to the end of the budget (the first §10 slice) and with the relay field (the
// helper's defaults), then listened to over the party ground and at every microphone. Pure and
// deterministic for a scene and a program.

import type { Dsp } from 'projx-dsp';
import { DEFAULT_PLANNER_OPTIONS, type PlannerOptions } from 'projx-node-helper/spatial';
import { CHUNK, HOST_CHUNKS, LISTEN_CHUNKS, ProgramCapture, type HostCapture, type ListenCapture } from '../calibration/capture.ts';
import { oracleCalibration } from '../calibration/oracle.ts';
import { coarseLocation, type CalibrationReport } from '../calibration/run.ts';
import { capabilitiesOf } from '../party/alignment.ts';
import { distanceFromPa, planInProcess, type InProcessPlan } from '../transport/compare.ts';
import { COUNTRYSIDE_PHONES, COUNTRYSIDE_RANGE_M, COUNTRYSIDE_SPEAKERS, countrysideScene } from '../world/countryside.ts';
import { arrivalsAt, metricsFor, type Playback } from '../world/field.ts';
import { isPrimary, sourceOf, type Path } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, LISTENER_HEIGHT_M, scaleClockSync, type Scene } from '../world/scene.ts';
import { onGround } from '../world/terrain.ts';
import { plannedPlayback } from './report.ts';

/** The planners compared: the PA's wavefront to the end of the budget (no relay field, lowering, or level regulation), and the relay field with the helper's defaults. */
export const COUNTRYSIDE_PLANNERS: ReadonlyArray<readonly [string, Partial<PlannerOptions>]> = [
  ['PA wavefront (before)', { relay: false, thinByLevel: false, regulate: false }],
  ['Relay field', {}],
];
/** The party ground: listeners within this of a phone, metres. */
export const PARTY_GROUND_M = 150;
/** Distance bands from the PA, metres. */
export const DISTANCE_BANDS: ReadonlyArray<[number, number]> = [[0, 100], [100, 300], [300, 600], [600, 900], [900, 1_200], [1_200, Infinity]];
const BANDS = DISTANCE_BANDS;
/** Where the far party starts for the summary figures, metres from the PA. */
export const FAR_M = 900;

export interface CountrysidePlan {
  label: string;
  scene: Scene;
  report: CalibrationReport;
  plan: InProcessPlan;
  playback: Map<string, Playback>;
  states: Map<string, string>;
}

/** The program every loudspeaker plays, for the rendered captures: mono PCM at 48 kHz and its name. */
export interface Program {
  dsp: Dsp;
  pcm: Float32Array;
  title: string;
}

export interface CountrysideRound {
  scene: Scene;
  report: CalibrationReport;
  /** With a program: the renderer, and what every microphone measured of the PA. */
  capture?: ProgramCapture;
  hosts?: HostCapture[];
  program?: string;
}

/**
 * The seeded countryside at the default clock sync, calibrated by the oracle; with a `program`, every
 * microphone (phones, those on guests' loudspeakers included, and the floor reference) times the PA from
 * its rendered capture of it instead of the oracle's assumption, and reports it inaudible where it finds
 * it in no band.
 */
export function countrysideRound(program?: Program): CountrysideRound {
  const scene = scaleClockSync(countrysideScene(), DEFAULT_CLOCK_SYNC_SCALE);
  if (!program) return { scene, report: oracleCalibration(scene) };
  const capture = new ProgramCapture(scene, program.dsp, program.pcm);
  const { gps } = coarseLocation(scene, scene.devices);
  const gpsOf = (id: string) => gps[scene.devices.findIndex((device) => device.id === id)]!;
  const hosts = capture.timeHostEverywhere(gpsOf);
  const report = oracleCalibration(scene, {
    host: new Map(hosts.map((entry) => [entry.id, entry.bands])),
    hostLabel: `Oracle phone pairs and guests' loudspeakers; the PA timed by every microphone's capture of ${program.title}`,
  });
  return { scene, report, capture, hosts, program: program.title };
}

export function planCountryside(scene: Scene, report: CalibrationReport, label: string, options: Partial<PlannerOptions>): CountrysidePlan {
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const plan = planInProcess(scene, report, phones, scene.network.mode, scene.network.transport, options);
  return {
    label, scene, report, plan, playback: plannedPlayback(scene, report, plan.delays, plan.gains),
    states: new Map(plan.status.speakers.map((speaker) => [speaker.peerId, speaker.state])),
  };
}

/** A listener on the party ground: when the program reaches them, how loud, and whether it echoes. */
export interface GroundPoint {
  x: number;
  y: number;
  /** From the PA, horizontally, metres. */
  distanceM: number;
  /** The local "now": the energy-weighted mean of the first arrivals within 20 dB of the loudest, s (P2P §56.2). */
  nowS: number;
  /** The PA's own first arrival there, s. */
  paS: number;
  levelDb: number;
  echoDb: number;
  /** The loudest copy more than 20 ms before the loudest arrival, against it, dB (a pre-echo, P2P §59). */
  preEchoDb: number;
}

/** Points on a `stepM` grid within `PARTY_GROUND_M` of a phone, listened to under `playback` at 1 kHz. */
export function partyGround(scene: Scene, playback: ReadonlyMap<string, Playback>, stepM: number): GroundPoint[] {
  const { bounds } = scene.terrain;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const points: GroundPoint[] = [];
  for (let y = bounds.minY + stepM / 2; y < bounds.maxY; y += stepM) {
    for (let x = bounds.minX + stepM / 2; x < bounds.maxX; x += stepM) {
      if (!phones.some((phone) => Math.hypot(phone.x - x, phone.y - y) <= PARTY_GROUND_M)) continue;
      const point = onGround(scene.terrain, x, y, LISTENER_HEIGHT_M);
      const arrivals = arrivalsAt(scene, playback, point);
      const metrics = metricsFor(arrivals);
      const now = localNow(arrivals, pa.id, playback.get(pa.id)?.timingErrorS ?? 0);
      if (!now) continue;
      points.push({ x, y, distanceM: Math.hypot(x - pa.x, y - pa.y), nowS: now.nowS, paS: now.paS, levelDb: metrics.levelDb, echoDb: metrics.echoDb, preEchoDb: metrics.preEchoDb });
    }
  }
  return points;
}

/**
 * The local "now" from a point's arrivals: each speaker's first primary arrival, weighted by its power,
 * within 20 dB of the loudest (as the appointment map draws it), and the PA's own first arrival.
 */
export function localNow(arrivals: ReturnType<typeof arrivalsAt>, paId: string, paTimingErrorS: number): { nowS: number; paS: number } | undefined {
  const first = new Map<string, { timeS: number; levelDb: number }>();
  for (const arrival of arrivals) {
    if (!isPrimary(arrival.kind as Path['kind'])) continue;
    const current = first.get(arrival.deviceId);
    if (!current || arrival.timeS < current.timeS) first.set(arrival.deviceId, { timeS: arrival.timeS, levelDb: Math.max(arrival.levelDb, current?.levelDb ?? -Infinity) });
  }
  const pa = first.get(paId);
  if (!pa || first.size === 0) return undefined;
  const loudest = Math.max(...[...first.values()].map((entry) => entry.levelDb));
  let weight = 0;
  let sum = 0;
  for (const entry of first.values()) {
    if (entry.levelDb < loudest - 20) continue;
    const power = 10 ** ((entry.levelDb - loudest) / 10);
    weight += power;
    sum += power * entry.timeS;
  }
  return { nowS: sum / weight, paS: pa.timeS - paTimingErrorS };
}

/**
 * The listeners of each group: 8 points on a ring `radiusM` around every phone's loudspeaker. Returns the
 * share with a strong echo (a copy over 50 ms late within 10 dB), with a strong pre-echo (a copy within
 * 10 dB more than 20 ms before the loudest), and with the music at 60 dB or more, at 1 kHz.
 */
export function aroundPhones(scene: Scene, playback: ReadonlyMap<string, Playback>, radiusM: number): { strongEchoes: number; strongPreEchoes: number; heard: number } {
  let echoes = 0;
  let preEchoes = 0;
  let heard = 0;
  let total = 0;
  for (const phone of scene.devices.filter((device) => device.kind === 'phone')) {
    const source = sourceOf(phone);
    for (let k = 0; k < 8; k++) {
      const point = onGround(scene.terrain, source.x + radiusM * Math.cos((k * Math.PI) / 4), source.y + radiusM * Math.sin((k * Math.PI) / 4), LISTENER_HEIGHT_M);
      const metrics = metricsFor(arrivalsAt(scene, playback, point));
      total++;
      if (metrics.echoDb >= -10) echoes++;
      if (metrics.preEchoDb >= -10) preEchoes++;
      if (metrics.levelDb >= 60) heard++;
    }
  }
  return { strongEchoes: echoes / Math.max(1, total), strongPreEchoes: preEchoes / Math.max(1, total), heard: heard / Math.max(1, total) };
}

/** Who plays and how, among the phones in `ids`. */
function tally(p: CountrysidePlan, ids: readonly string[]) {
  const full: string[] = [];
  const lowered: string[] = [];
  const silent = new Map<string, number>();
  for (const id of ids) {
    const gains = p.plan.gains.get(id);
    if (!gains) {
      const state = p.states.get(id) ?? 'waiting';
      silent.set(state, (silent.get(state) ?? 0) + 1);
      continue;
    }
    const bands = capabilitiesOf(p.scene.devices.find((device) => device.id === id)!, 0).bands;
    const cut = gains.some((gain, band) => (gain === null ? bands[band] : gain < 0));
    (cut ? lowered : full).push(id);
  }
  return { full, lowered, silent };
}

/**
 * Playing speakers among `delays` held at the relay field's ceiling and at its plateau (within 5 ms of
 * the helper's defaults): the clamps that put far speakers at one instant, whatever their place.
 */
export function atClamps(delays: readonly number[]): { ceiling: number; plateau: number } {
  const near = (value: number, nanos: number) => Math.abs(value - nanos / 1e9) <= 0.005;
  return {
    ceiling: delays.filter((delay) => near(delay, DEFAULT_PLANNER_OPTIONS.relayMaxDelayNanos)).length,
    plateau: delays.filter((delay) => near(delay, DEFAULT_PLANNER_OPTIONS.relayDelayNanos)).length,
  };
}

const quantile = (sorted: readonly number[], q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! : NaN;

/** Summary figures of one plan over the party ground. */
export function groundSummary(p: CountrysidePlan, ground: readonly GroundPoint[]) {
  const phones = p.scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const { full, lowered, silent } = tally(p, phones);
  const far = ground.filter((point) => point.distanceM >= FAR_M).map((point) => point.nowS).sort((a, b) => a - b);
  const delays = [...p.plan.delays].filter(([id]) => phones.includes(id)).map(([, delay]) => delay);
  const levels = ground.map((point) => point.levelDb).sort((a, b) => a - b);
  return {
    full: full.length, lowered: lowered.length, silent: [...silent.values()].reduce((a, b) => a + b, 0), silentStates: silent,
    longestS: delays.length ? Math.max(...delays) : NaN,
    strongEchoes: ground.filter((point) => point.echoDb >= -10).length / Math.max(1, ground.length),
    echoes: ground.filter((point) => point.echoDb >= -20).length / Math.max(1, ground.length),
    strongPreEchoes: ground.filter((point) => point.preEchoDb >= -10).length / Math.max(1, ground.length),
    medianLevelDb: quantile(levels, 0.5),
    partyLevel: ground.filter((point) => point.levelDb >= 65).length / Math.max(1, ground.length),
    onCone: ground.filter((point) => Math.abs(point.nowS - point.paS) <= 0.005).length / Math.max(1, ground.length),
    farNow: { p10: quantile(far, 0.1), median: quantile(far, 0.5), p90: quantile(far, 0.9) },
  };
}

type Table = (head: readonly string[], rows: ReadonlyArray<readonly string[]>) => string;

const s = (seconds: number) => (Number.isNaN(seconds) ? '—' : `${seconds.toFixed(2)} s`);
const pct = (value: number) => `${Math.round(value * 100)} %`;

export function countrysideSection(table: Table): string[] {
  const { scene, report } = countrysideRound();
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const plans = COUNTRYSIDE_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));
  const grounds = plans.map((p) => partyGround(scene, p.playback, 25));
  const summaries = plans.map((p, index) => groundSummary(p, grounds[index]!));
  const listeners = plans.map((p) => aroundPhones(scene, p.playback, 3));
  const relay = plans[1]!;
  const relayGround = grounds[1]!;
  const byDistance = BANDS.map(([from, to]) => {
    const ids = phones.filter((id) => distanceFromPa(scene, id) >= from && distanceFromPa(scene, id) < to);
    const cells = plans.map((p) => {
      const { full, lowered, silent } = tally(p, ids);
      const quiet = [...silent].sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => `${state} ${n}`).join(', ');
      const delays = [...full, ...lowered].map((id) => p.plan.delays.get(id)!).sort((a, b) => a - b);
      return [`${full.length} + ${lowered.length}`, quiet || '—', delays.length ? `${s(delays[0]!)} / ${s(quantile(delays, 0.5))} / ${s(delays.at(-1)!)}` : '—'];
    });
    const nows = relayGround.filter((point) => point.distanceM >= from && point.distanceM < to).map((point) => point.nowS).sort((a, b) => a - b);
    const clamped = atClamps(ids.flatMap((id) => (relay.plan.gains.has(id) ? [relay.plan.delays.get(id)!] : [])));
    return [to === Infinity ? `over ${from} m` : `${from}–${to} m`, String(ids.length), ...cells.flat(), `${clamped.ceiling} / ${clamped.plateau}`, nows.length ? `${s(quantile(nows, 0.1))} – ${s(quantile(nows, 0.9))}` : '—'];
  });
  const sweep = (label: string, options: Partial<PlannerOptions>) => {
    const p = planCountryside(scene, report, label, options);
    const summary = groundSummary(p, partyGround(scene, p.playback, 50));
    return [label, String(summary.full), String(summary.lowered), String(summary.silent), s(summary.longestS),
      `${s(summary.farNow.median)} (${s(summary.farNow.p10)} – ${s(summary.farNow.p90)})`, pct(summary.strongEchoes), pct(summary.strongPreEchoes), pct(summary.partyLevel)];
  };
  const speakersOf = (p: CountrysidePlan) => {
    const external = scene.devices.filter((device) => device.external).map((device) => device.id);
    const { full, lowered, silent } = tally(p, external);
    return `${full.length} + ${lowered.length} of ${external.length}${silent.size ? ` (${[...silent].map(([state, n]) => `${state} ${n}`).join(', ')})` : ''}`;
  };
  return [
    '## Countryside',
    '',
    `\`--scene countryside\`: a centre stage (a PA sounding all around) in rolling farmland with a ridge, a wooded hill, two hamlets of stone houses and a farm, and ${COUNTRYSIDE_PHONES} phones scattered at random out to ${COUNTRYSIDE_RANGE_M / 1000} km (a dance floor, a bar, a camp, the hamlets, and groups of one to three everywhere else), ${COUNTRYSIDE_SPEAKERS} of them playing through guests' loudspeakers of every kind drawn at random (${scene.devices.length} devices with the PA and the floor reference). Oracle calibration per band (the PA timed by program correlation down to 20 dB under the noise; \`hostInaudible\` where it is not found at all; [\`COUNTRYSIDE_EXPERIMENTS.md\`](COUNTRYSIDE_EXPERIMENTS.md) times it from every microphone's rendered capture of a real track instead), delivery \`${scene.network.mode}\` over \`${scene.network.transport}\` through three masts. The PA's wavefront would reach the edge after ${s(COUNTRYSIDE_RANGE_M / 343)}. Planned twice: following the PA's wavefront to the end of the 3 s budget (\`relay: false, thinByLevel: false\`, as before P2P §57), and with the relay field (the helper's defaults: plateau 600 ms, at most 1.5 s, the PA faint under −40 dB).`,
    '',
    '### Who plays, by distance from the PA',
    '',
    '"Playing" counts phones at full level + phones lowered in some band (a cut, or a supported band muted). "Silent" lists the planner states of the others. Delays are the smallest / median / largest planned. "At 1.5 s / 0.6 s": playing phones the relay field holds at its ceiling / its plateau (within 5 ms), whatever their place. "Local now" is the 10th–90th percentile, over the party ground in that band of distance, of when the program reaches a listener with the relay field (the energy-weighted first arrival, P2P §56.2).',
    '',
    table(['Distance', 'Phones', ...plans.flatMap((p) => [`${p.label}: playing`, 'silent', 'delays']), 'At 1.5 s / 0.6 s (relay field)', 'Local now (relay field)'], byDistance),
    '',
    '### Over the party ground',
    '',
    `Listeners on a 25 m grid within ${PARTY_GROUND_M} m of a phone, at 1 kHz. "Strong echoes": a copy over 50 ms late within 10 dB of the loudest arrival. "Strong pre-echoes": a copy within 10 dB of the loudest arrival that comes more than 20 ms before it, so the louder sound comes second (P2P §59; most are strong echoes too, counted from the earlier copy). "Party level": the music at 65 dB or more. "On the PA's cone": the local now within 5 ms of the PA's own arrival (the DJ zone). "Local now beyond ${FAR_M / 1000} km": median (10th – 90th percentile). "Its group": listeners 3 m from each phone's loudspeaker (8 around each), with a strong echo, with a strong pre-echo, and hearing the music at 60 dB or more.`,
    '',
    table(['Planner', 'Phones at full level', 'Lowered', 'Silent', "Guests' loudspeakers playing", 'Longest delay', `Local now beyond ${FAR_M / 1000} km`, 'On the PA\'s cone', 'Strong echoes', 'Echoes within 20 dB', 'Strong pre-echoes', 'Median level', 'Party level', 'Its group: strong echoes', 'Its group: strong pre-echoes', 'Its group: 60 dB'],
      plans.map((p, index) => {
        const summary = summaries[index]!;
        return [p.label, String(summary.full), String(summary.lowered), `${summary.silent} (${[...summary.silentStates].sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => `${state} ${n}`).join(', ')})`,
          speakersOf(p), s(summary.longestS), `${s(summary.farNow.median)} (${s(summary.farNow.p10)} – ${s(summary.farNow.p90)})`,
          pct(summary.onCone), pct(summary.strongEchoes), pct(summary.echoes), pct(summary.strongPreEchoes), `${summary.medianLevelDb.toFixed(0)} dB`, pct(summary.partyLevel),
          pct(listeners[index]!.strongEchoes), pct(listeners[index]!.strongPreEchoes), pct(listeners[index]!.heard)];
      })),
    '',
    '### The plateau and the faint threshold',
    '',
    'The relay field with other settings (a 50 m grid of the party ground). The plateau is `relayDelayNanos` (it still rises to the relayed phones\' delivery, up to `relayMaxDelayNanos`); the faint threshold is `relayFaintRelevance`, relative to a listener 1 m from a phone.',
    '',
    table(['Relay field', 'Full level', 'Lowered', 'Silent', 'Longest delay', `Local now beyond ${FAR_M / 1000} km`, 'Strong echoes', 'Strong pre-echoes', 'Party level'], [
      sweep('plateau 0.6 s (default)', {}),
      sweep('plateau 1 s', { relayDelayNanos: 1_000_000_000 }),
      sweep('plateau 1.5 s, at most 3 s', { relayDelayNanos: 1_500_000_000, relayMaxDelayNanos: 3_000_000_000 }),
      sweep('faint under −30 dB', { relayFaintRelevance: 10 ** (-30 / 20) }),
      sweep('exclude instead of lowering', { thinByLevel: false }),
    ]),
    '',
  ];
}

export { quantile };

/** A markdown table, as report.ts writes them. */
export function markdownTable(head: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)].join('\n');
}

const ms = (seconds: number) => (Number.isFinite(seconds) ? `${(seconds * 1000).toFixed(2)} ms` : '—');

/**
 * The capture experiment (COUNTRYSIDE_EXPERIMENTS.md): how every microphone timed the PA from its own
 * recording of the program against the truth, the plans made from those measurements against the
 * oracle's, and what every microphone heard once each plan played against what the model predicts there.
 */
export function captureSection(round: CountrysideRound, oracle: CountrysideRound, plans: readonly CountrysidePlan[], oraclePlans: readonly CountrysidePlan[], listens: ReadonlyArray<ReadonlyMap<string, ListenCaptureLike>>, table: Table = markdownTable): string[] {
  const { scene } = round;
  const hosts = round.hosts ?? [];
  const external = new Set(scene.devices.filter((device) => device.external).map((device) => device.id));
  const byDistance = DISTANCE_BANDS.map(([from, to]) => {
    const here = hosts.filter((entry) => entry.distanceM >= from && entry.distanceM < to);
    const errors = here.flatMap((entry) => entry.bands.flatMap((band, k) => band && entry.truth[k] ? [Math.abs(band.propagationS - entry.truth[k]!.propagationS)] : [])).sort((a, b) => a - b);
    const within = here.flatMap((entry) => entry.bands.flatMap((band, k) => band && entry.truth[k] ? [Math.abs(band.propagationS - entry.truth[k]!.propagationS) <= 2 * band.sigmaS] : []));
    const controls = here.filter((entry) => entry.falseDetection !== null);
    return [
      to === Infinity ? `over ${from} m` : `${from}–${to} m`, String(here.length), String(here.filter((entry) => external.has(entry.id)).length),
      String(here.filter((entry) => !entry.inaudible).length), String(errors.length),
      ms(quantile(errors, 0.5)), ms(quantile(errors, 0.95)), String(errors.filter((error) => error > 0.001).length),
      within.length ? pct(within.filter(Boolean).length / within.length) : '—',
      `${controls.filter((entry) => entry.falseDetection).length} of ${controls.length}`,
    ];
  });
  const perBand = Array.from({ length: 6 }, (_, band) => {
    const found = hosts.filter((entry) => entry.bands[band]);
    const oracleFound = Object.entries(oracle.report.observations).filter(([id, list]) => id !== 'pa' && list.some((entry) => entry.emitterId === 'pa' && entry.band === band)).length;
    const snr = hosts.filter((entry) => entry.truth[band] && entry.truth[band]!.levelDb - entry.truth[band]!.noiseDb >= -20).length;
    return [String(band), String(found.length), String(snr), String(oracleFound)];
  });
  const tallyOf = (p: CountrysidePlan) => {
    const tally = new Map<string, number>();
    for (const state of p.states.values()) tally.set(state, (tally.get(state) ?? 0) + 1);
    return [...tally].sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => `${state} ${n}`).join(', ');
  };
  const speakersPlaying = (p: CountrysidePlan) => `${scene.devices.filter((device) => device.external && p.plan.delays.has(device.id)).length} of ${external.size}`;
  const listenRows = plans.flatMap((p, m) => DISTANCE_BANDS.map(([from, to]) => {
    const here = [...listens[m]!.values()].filter((entry) => entry.distanceM >= from && entry.distanceM < to);
    const both = here.filter((entry) => entry.measured && entry.predicted);
    const first = both.map((entry) => Math.abs(entry.measured!.firstS - entry.predicted!.firstS)).sort((a, b) => a - b);
    const now = both.map((entry) => entry.measured!.nowS).sort((a, b) => a - b);
    const strong = (echoDb: number) => echoDb >= -10;
    const agree = both.filter((entry) => strong(entry.measured!.echoDb) === strong(entry.predicted!.echoDb)).length;
    return [
      p.label, to === Infinity ? `over ${from} m` : `${from}–${to} m`, String(here.length), String(here.filter((entry) => entry.measured).length),
      ms(quantile(first, 0.5)), ms(quantile(first, 0.95)), now.length ? `${s(quantile(now, 0.1))} – ${s(quantile(now, 0.9))}` : '—',
      both.length ? pct(both.filter((entry) => strong(entry.measured!.echoDb)).length / both.length) : '—',
      both.length ? pct(both.filter((entry) => strong(entry.predicted!.echoDb)).length / both.length) : '—',
      both.length ? pct(agree / both.length) : '—',
    ];
  }));
  const all = hosts.flatMap((entry) => entry.bands.flatMap((band, k) => band && entry.truth[k] ? [Math.abs(band.propagationS - entry.truth[k]!.propagationS)] : [])).sort((a, b) => a - b);
  return [
    '### Timing the PA from every microphone',
    '',
    `Every microphone other than the PA's (${hosts.length}: ${hosts.filter((entry) => external.has(entry.id)).length} of them on phones playing through guests' loudspeakers, and the floor reference) records the PA alone playing ${round.program} (${(HOST_CHUNKS * CHUNK / 48_000).toFixed(1)} s) and correlates it per §9 band with the program it knows, in a window its coarse location predicts, whitened (GCC-PHAT) for time and matched for level. A band counts where its averaged envelope clears its noise-derived threshold and agrees within 5 ms with the other bands. "Error": against the model's first arrival in that band, on the phone's clock. "Within 2σ": the error inside twice the σ the phone reports. "Control": the same correlation with the PA silent, on every 8th microphone. In all, ${all.length} band timings, median error ${ms(quantile(all, 0.5))}, 95th percentile ${ms(quantile(all, 0.95))}; ${hosts.filter((entry) => entry.inaudible).length} microphones found the PA in no band and report it inaudible.`,
    '',
    table(['From the PA', 'Microphones', 'On guests\' loudspeakers', 'PA found', 'Band timings', 'Median error', '95th percentile', 'Over 1 ms', 'Within 2σ', 'Control: false'], byDistance),
    '',
    'Per band: microphones that timed the PA from the capture, those where the model puts the PA within 20 dB of the noise (the oracle\'s assumed reach), and those the oracle credits with a PA observation.',
    '',
    table(['§9 band', 'Timed from the capture', 'Within 20 dB of the noise', 'Oracle'], perBand),
    '',
    '### Plans from the measurements',
    '',
    table(['Calibration', 'Planner', 'States', "Guests' loudspeakers playing"], [
      ...oraclePlans.map((p) => ['Oracle (assumed program correlation)', p.label, tallyOf(p), speakersPlaying(p)]),
      ...plans.map((p) => ['Every microphone\'s capture', p.label, tallyOf(p), speakersPlaying(p)]),
    ]),
    '',
    '### What every microphone heard',
    '',
    `Each plan plays (the measured calibration's), and every microphone records ${(LISTEN_CHUNKS * CHUNK / 48_000).toFixed(1)} s of the party and correlates it with the program (300 Hz–5 kHz, matched so copies weigh by their energy; peaks a stronger peak's own program sidelobes explain are discounted): its first arrival (the earliest within 10 dB of the strongest), its local now (the peaks' energy-weighted time), and its strongest copy more than 50 ms after the first. "Predicted": the model's arrivals at the same microphone (bands 2–4, each copy's power summed, reflections included). "Strong echo": within 10 dB. "Agree": both say strong echo, or both say none.`,
    '',
    table(['Planner', 'From the PA', 'Microphones', 'Heard', 'First arrival vs model: median', '95th percentile', 'Local now (10th – 90th)', 'Strong echo measured', 'Predicted', 'Agree'], listenRows),
    '',
  ];
}

/** What `captureSection` reads of a microphone's listening. */
type ListenCaptureLike = Pick<ListenCapture, 'distanceM' | 'measured' | 'predicted'>;
