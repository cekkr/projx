// The countryside's relay field (P2P §57), generated for RESULTS.md and the reference maps: 200 devices
// over 3 km, calibrated by the oracle per band and planned in process twice, with the PA's wavefront
// followed to the end of the budget (the first §10 slice) and with the relay field (the helper's
// defaults), then listened to over the party ground. Pure and deterministic.

import type { PlannerOptions } from 'appx-node-helper/spatial';
import { oracleCalibration } from '../calibration/oracle.ts';
import type { CalibrationReport } from '../calibration/run.ts';
import { capabilitiesOf } from '../party/alignment.ts';
import { distanceFromPa, planInProcess, type InProcessPlan } from '../transport/compare.ts';
import { COUNTRYSIDE_PHONES, COUNTRYSIDE_RANGE_M, COUNTRYSIDE_SPEAKERS, countrysideScene } from '../world/countryside.ts';
import { arrivalsAt, metricsFor, type Playback } from '../world/field.ts';
import { isPrimary, sourceOf, type Path } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, LISTENER_HEIGHT_M, scaleClockSync, type Scene } from '../world/scene.ts';
import { onGround } from '../world/terrain.ts';
import { plannedPlayback } from './report.ts';

/** The planners compared: the PA's wavefront to the end of the budget, and the relay field. */
export const COUNTRYSIDE_PLANNERS: ReadonlyArray<readonly [string, Partial<PlannerOptions>]> = [
  ['PA wavefront (before)', { relay: false, thinByLevel: false }],
  ['Relay field', {}],
];
/** The party ground: listeners within this of a phone, metres. */
export const PARTY_GROUND_M = 150;
/** Distance bands from the PA, metres. */
const BANDS: ReadonlyArray<[number, number]> = [[0, 100], [100, 300], [300, 600], [600, 1_000], [1_000, 1_500], [1_500, 2_000], [2_000, 2_500], [2_500, Infinity]];
/** Where the relay zone starts for the summary figures: beyond the ridge's foot, metres from the PA. */
const FAR_M = 1_000;

export interface CountrysidePlan {
  label: string;
  scene: Scene;
  report: CalibrationReport;
  plan: InProcessPlan;
  playback: Map<string, Playback>;
  states: Map<string, string>;
}

/** The seeded countryside at the default clock sync, calibrated by the oracle. */
export function countrysideRound(): { scene: Scene; report: CalibrationReport } {
  const scene = scaleClockSync(countrysideScene(), DEFAULT_CLOCK_SYNC_SCALE);
  return { scene, report: oracleCalibration(scene) };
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
      points.push({ x, y, distanceM: Math.hypot(x - pa.x, y - pa.y), nowS: now.nowS, paS: now.paS, levelDb: metrics.levelDb, echoDb: metrics.echoDb });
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
 * share with a strong echo (a copy over 50 ms late within 10 dB) and the share with the music at 60 dB
 * or more, at 1 kHz.
 */
export function aroundPhones(scene: Scene, playback: ReadonlyMap<string, Playback>, radiusM: number): { strongEchoes: number; heard: number } {
  let echoes = 0;
  let heard = 0;
  let total = 0;
  for (const phone of scene.devices.filter((device) => device.kind === 'phone')) {
    const source = sourceOf(phone);
    for (let k = 0; k < 8; k++) {
      const point = onGround(scene.terrain, source.x + radiusM * Math.cos((k * Math.PI) / 4), source.y + radiusM * Math.sin((k * Math.PI) / 4), LISTENER_HEIGHT_M);
      const metrics = metricsFor(arrivalsAt(scene, playback, point));
      total++;
      if (metrics.echoDb >= -10) echoes++;
      if (metrics.levelDb >= 60) heard++;
    }
  }
  return { strongEchoes: echoes / Math.max(1, total), heard: heard / Math.max(1, total) };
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
    return [to === Infinity ? `over ${from} m` : `${from}–${to} m`, String(ids.length), ...cells.flat(), nows.length ? `${s(quantile(nows, 0.1))} – ${s(quantile(nows, 0.9))}` : '—'];
  });
  const sweep = (label: string, options: Partial<PlannerOptions>) => {
    const p = planCountryside(scene, report, label, options);
    const summary = groundSummary(p, partyGround(scene, p.playback, 50));
    return [label, String(summary.full), String(summary.lowered), String(summary.silent), s(summary.longestS),
      `${s(summary.farNow.median)} (${s(summary.farNow.p10)} – ${s(summary.farNow.p90)})`, pct(summary.strongEchoes), pct(summary.partyLevel)];
  };
  const speakersOf = (p: CountrysidePlan) => {
    const external = scene.devices.filter((device) => device.external).map((device) => device.id);
    const { full, lowered, silent } = tally(p, external);
    return `${full.length} + ${lowered.length} of ${external.length}${silent.size ? ` (${[...silent].map(([state, n]) => `${state} ${n}`).join(', ')})` : ''}`;
  };
  return [
    '## Countryside',
    '',
    `\`--scene countryside\`: a stage PA at the south end of a valley, with hills on both sides, a ridge across it at 1.4 km, two hamlets of stone houses and a farm, and ${COUNTRYSIDE_PHONES} phones in groups of friends out to ${COUNTRYSIDE_RANGE_M / 1000} km, ${COUNTRYSIDE_SPEAKERS} of them playing through guests' loudspeakers (${scene.devices.length} devices with the PA and the floor reference). Oracle calibration per band (the PA timed by program correlation down to 20 dB under the noise; \`hostInaudible\` where it is not found at all), delivery \`${scene.network.mode}\` over \`${scene.network.transport}\` through three masts. The PA's wavefront would reach the far end after ${s(COUNTRYSIDE_RANGE_M / 343)}. Planned twice: following the PA's wavefront to the end of the 3 s budget (\`relay: false, thinByLevel: false\`, as before P2P §57), and with the relay field (the helper's defaults: plateau 600 ms, at most 1.5 s, the PA faint under −40 dB).`,
    '',
    '### Who plays, by distance from the PA',
    '',
    '"Playing" counts phones at full level + phones lowered in some band (a cut, or a supported band muted). "Silent" lists the planner states of the others. Delays are the smallest / median / largest planned. "Local now" is the 10th–90th percentile, over the party ground in that band of distance, of when the program reaches a listener with the relay field (the energy-weighted first arrival, P2P §56.2).',
    '',
    table(['Distance', 'Phones', ...plans.flatMap((p) => [`${p.label}: playing`, 'silent', 'delays']), 'Local now (relay field)'], byDistance),
    '',
    '### Over the party ground',
    '',
    `Listeners on a 25 m grid within ${PARTY_GROUND_M} m of a phone, at 1 kHz. "Strong echoes": a copy over 50 ms late within 10 dB of the loudest arrival. "Party level": the music at 65 dB or more. "On the PA's cone": the local now within 5 ms of the PA's own arrival (the DJ zone). "Local now beyond ${FAR_M / 1000} km": median (10th – 90th percentile). "Its group": listeners 3 m from each phone's loudspeaker (8 around each), with a strong echo, and hearing the music at 60 dB or more.`,
    '',
    table(['Planner', 'Phones at full level', 'Lowered', 'Silent', "Guests' loudspeakers playing", 'Longest delay', `Local now beyond ${FAR_M / 1000} km`, 'On the PA\'s cone', 'Strong echoes', 'Echoes within 20 dB', 'Median level', 'Party level', 'Its group: strong echoes', 'Its group: 60 dB'],
      plans.map((p, index) => {
        const summary = summaries[index]!;
        return [p.label, String(summary.full), String(summary.lowered), `${summary.silent} (${[...summary.silentStates].sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => `${state} ${n}`).join(', ')})`,
          speakersOf(p), s(summary.longestS), `${s(summary.farNow.median)} (${s(summary.farNow.p10)} – ${s(summary.farNow.p90)})`,
          pct(summary.onCone), pct(summary.strongEchoes), pct(summary.echoes), `${summary.medianLevelDb.toFixed(0)} dB`, pct(summary.partyLevel),
          pct(listeners[index]!.strongEchoes), pct(listeners[index]!.heard)];
      })),
    '',
    '### The plateau and the faint threshold',
    '',
    'The relay field with other settings (a 50 m grid of the party ground). The plateau is `relayDelayNanos` (it still rises to the relayed phones\' delivery, up to `relayMaxDelayNanos`); the faint threshold is `relayFaintRelevance`, relative to a listener 1 m from a phone.',
    '',
    table(['Relay field', 'Full level', 'Lowered', 'Silent', 'Longest delay', `Local now beyond ${FAR_M / 1000} km`, 'Strong echoes', 'Party level'], [
      sweep('plateau 0.5 s', { relayDelayNanos: 500_000_000 }),
      sweep('plateau 0.6 s (default)', {}),
      sweep('plateau 0.75 s', { relayDelayNanos: 750_000_000 }),
      sweep('plateau 1 s', { relayDelayNanos: 1_000_000_000 }),
      sweep('plateau 1.5 s, at most 3 s', { relayDelayNanos: 1_500_000_000, relayMaxDelayNanos: 3_000_000_000 }),
      sweep('faint under −30 dB', { relayFaintRelevance: 10 ** (-30 / 20) }),
      sweep('faint under −50 dB', { relayFaintRelevance: 10 ** (-50 / 20) }),
      sweep('exclude instead of lowering', { thinByLevel: false }),
    ]),
    '',
  ];
}

export { quantile };
