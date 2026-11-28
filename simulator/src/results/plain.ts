// The plain (world/plain.ts): 500 speakers scattered within 1 km of a centre stage, calibrated by the
// oracle per band (with band levels), and planned in process with and without level regulation (PROTOCOL
// §9.4 step 10, P2P §19–§23). What regulation does is measured where people are: on the party ground, on
// rings of listeners around every speaker, and at each speaker's own zone edge, per §9 band. Pure and
// deterministic.

import { DEFAULT_PLANNER_OPTIONS, type PlannerOptions } from 'projx-node-helper/spatial';
import { ORACLE_BAND_HZ, oracleCalibration } from '../calibration/oracle.ts';
import type { CalibrationReport } from '../calibration/run.ts';
import { capabilitiesOf } from '../party/alignment.ts';
import { distanceFromPa } from '../transport/compare.ts';
import { arrivalsAt, metricsFor, type Playback } from '../world/field.ts';
import { PLAIN_PHONES, PLAIN_RANGE_M, plainScene } from '../world/plain.ts';
import { sourceOf } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, LISTENER_HEIGHT_M, scaleClockSync, sumDb, type Device, type Scene } from '../world/scene.ts';
import { onGround, type Vec3 } from '../world/terrain.ts';
import { atClamps, PARTY_GROUND_M, planCountryside, quantile, type CountrysidePlan } from './countryside.ts';

/** Without and with level regulation (the helper's defaults otherwise). */
export const PLAIN_PLANNERS: ReadonlyArray<readonly [string, Partial<PlannerOptions>]> = [
  ['No level regulation', { regulate: false }],
  ['Level regulation', {}],
];
/** Listener rings around every speaker's loudspeaker, metres. */
export const RING_RADII_M: readonly number[] = [5, 15, 30];
/** Distance bands from the stage, metres. */
const BANDS: ReadonlyArray<[number, number]> = [[0, 100], [100, 300], [300, 600], [600, Infinity]];
/** A zone reaches half-way to the nearest playing speaker more than a group (8 m) away, 4–40 m (as the planner's default). */
const GROUP_M = 8;
const ZONE_MAX_M = 40;

export interface PlainRound {
  scene: Scene;
  report: CalibrationReport;
}

/** The seeded plain at the default clock sync, calibrated by the oracle. */
export function plainRound(): PlainRound {
  const scene = scaleClockSync(plainScene(), DEFAULT_CLOCK_SYNC_SCALE);
  return { scene, report: oracleCalibration(scene) };
}

/** What a listener at a point hears, per §9 band (direct sound and the ground), and its echo and pre-echo at 1 kHz. */
interface Heard {
  bandsDb: number[];
  echoDb: number;
  preEchoDb: number;
}

function hear(scene: Scene, playback: ReadonlyMap<string, Playback>, point: Vec3): Heard {
  const { echoDb, preEchoDb } = metricsFor(arrivalsAt(scene, playback, point));
  return {
    bandsDb: ORACLE_BAND_HZ.map((hz) => sumDb(arrivalsAt(scene, playback, point, hz, {}).map((arrival) => arrival.levelDb))),
    echoDb,
    preEchoDb,
  };
}

const midDb = (bands: readonly number[]) => sumDb([bands[2]!, bands[3]!]) - 10 * Math.log10(2);
/** The spread of a listener's band levels over bands 1–5 (phones play no band 0), dB: 0 is the program's own balance. */
const toneDb = (bands: readonly number[]) => {
  const heard = bands.slice(1).filter(Number.isFinite);
  return heard.length ? Math.max(...heard) - Math.min(...heard) : NaN;
};

/** Listener points: the party ground (a `stepM` grid within PARTY_GROUND_M of a phone) and rings around every phone's loudspeaker. */
export function listeners(scene: Scene, stepM: number): { ground: Vec3[]; rings: Vec3[][] } {
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const { bounds } = scene.terrain;
  const ground: Vec3[] = [];
  for (let y = bounds.minY + stepM / 2; y < bounds.maxY; y += stepM) {
    for (let x = bounds.minX + stepM / 2; x < bounds.maxX; x += stepM) {
      if (phones.some((phone) => Math.hypot(phone.x - x, phone.y - y) <= PARTY_GROUND_M)) ground.push(onGround(scene.terrain, x, y, LISTENER_HEIGHT_M));
    }
  }
  const rings = RING_RADII_M.map((r) => phones.flatMap((phone) => {
    const source = sourceOf(phone);
    return [0, 1, 2, 3].map((k) => onGround(scene.terrain, source.x + r * Math.cos(k * Math.PI / 2 + 0.4), source.y + r * Math.sin(k * Math.PI / 2 + 0.4), LISTENER_HEIGHT_M));
  }));
  return { ground, rings };
}

/**
 * Each playing speaker's own level at its zone's edge, alone, per band (the mean power on 4 points of the
 * circle). Its level, heard or not: the ambient noise does not leave a quiet speaker out here.
 */
export function zoneEdges(scene: Scene, playback: ReadonlyMap<string, Playback>): Map<string, number[]> {
  const everyLevel: Scene = { ...scene, skipInaudiblePhones: false };
  const playing = scene.devices.filter((device) => device.kind === 'phone' && playback.has(device.id));
  const edges = new Map<string, number[]>();
  for (const device of playing) {
    const source = sourceOf(device);
    let nearest = Infinity;
    for (const other of playing) {
      if (other === device) continue;
      const at = sourceOf(other);
      const d = Math.hypot(at.x - source.x, at.y - source.y);
      if (d > GROUP_M) nearest = Math.min(nearest, d);
    }
    const r = Math.min(ZONE_MAX_M, Math.max(GROUP_M / 2, nearest / 2));
    const alone = new Map([[device.id, playback.get(device.id)!]]);
    const points = [0, 1, 2, 3].map((k) => onGround(scene.terrain, source.x + r * Math.cos(k * Math.PI / 2), source.y + r * Math.sin(k * Math.PI / 2), LISTENER_HEIGHT_M));
    edges.set(device.id, ORACLE_BAND_HZ.map((hz) => sumDb(points.map((point) => sumDb(arrivalsAt(everyLevel, alone, point, hz, {}).map((arrival) => arrival.levelDb)))) - 10 * Math.log10(points.length)));
  }
  return edges;
}

export interface LevelSurvey {
  partyLevelDb: number | null;
  ground: Heard[];
  rings: Heard[][];
  edges: Map<string, number[]>;
}

export function surveyLevels(scene: Scene, p: CountrysidePlan, points: ReturnType<typeof listeners>): LevelSurvey {
  return {
    partyLevelDb: p.plan.partyLevelDb,
    ground: points.ground.map((point) => hear(scene, p.playback, point)),
    rings: points.rings.map((ring) => ring.map((point) => hear(scene, p.playback, point))),
    edges: zoneEdges(scene, p.playback),
  };
}

/** A plan's volume (P2P §23: the mean of its active band gains) and EQ range (max − min), dB; muted bands counted apart. */
function volumeOf(gains: ReadonlyArray<number | null>, bands: readonly boolean[]): { volumeDb: number; eqDb: number; muted: number } {
  const active = gains.filter((gain, band) => bands[band] && gain !== null) as number[];
  return {
    volumeDb: active.length ? active.reduce((sum, gain) => sum + gain, 0) / active.length : NaN,
    eqDb: active.length ? Math.max(...active) - Math.min(...active) : NaN,
    muted: gains.filter((gain, band) => bands[band] && gain === null).length,
  };
}

const KINDS: ReadonlyArray<readonly [string, string]> = [
  ['phone', 'Phones (own loudspeaker)'], ['bt-mini', 'Mini'], ['bt-360', '360°'], ['bt-party', 'Boombox'], ['pa-top', 'PA top'], ['column', 'Column'], ['subwoofer', 'Subwoofer'],
];
const kindOf = (device: Device) => device.external?.model ?? 'phone';

type Table = (head: readonly string[], rows: ReadonlyArray<readonly string[]>) => string;

const pct = (value: number) => (Number.isNaN(value) ? '—' : `${Math.round(value * 100)} %`);
const db = (value: number) => (Number.isFinite(value) ? `${value.toFixed(1)} dB` : '—');
const s = (seconds: number) => (Number.isNaN(seconds) ? '—' : `${seconds.toFixed(2)} s`);
const sorted = (values: readonly number[]) => values.filter(Number.isFinite).sort((a, b) => a - b);
const share = (values: readonly Heard[], test: (heard: Heard) => boolean) => values.filter(test).length / Math.max(1, values.length);

/** The summary row of one plan's survey. */
function surveyRow(survey: LevelSurvey): string[] {
  const edges = sorted([...survey.edges.values()].map(midDb));
  const spread = sorted([...survey.edges.values()].map(toneDb));
  const [near, , far] = survey.rings as [Heard[], Heard[], Heard[]];
  const nearMid = sorted(near.map((heard) => midDb(heard.bandsDb)));
  return [
    survey.partyLevelDb === null ? '—' : db(survey.partyLevelDb),
    `${db(quantile(edges, 0.5))} / ${db(quantile(edges, 0.9))}`,
    `${db(quantile(spread, 0.5))} / ${db(quantile(spread, 0.9))}`,
    `${db(quantile(nearMid, 0.5))} / ${db(quantile(nearMid, 0.9))}`,
    pct(share(near, (heard) => midDb(heard.bandsDb) > 85)),
    db(quantile(sorted(near.map((heard) => toneDb(heard.bandsDb))), 0.5)),
    pct(share(near, (heard) => heard.echoDb >= -10)),
    pct(share(near, (heard) => heard.preEchoDb >= -10)),
    pct(share(far, (heard) => heard.echoDb >= -10)),
    pct(share(far, (heard) => heard.preEchoDb >= -10)),
    pct(share(survey.ground, (heard) => heard.echoDb >= -10)),
    pct(share(survey.ground, (heard) => heard.preEchoDb >= -10)),
    db(quantile(sorted(survey.ground.map((heard) => midDb(heard.bandsDb))), 0.5)),
  ];
}

const SURVEY_HEAD = ['Party level', 'Zone edge: median / 90th', 'Edge band spread: median / 90th', '5 m: level median / 90th', '5 m: over 85 dB', '5 m: band spread', '5 m: strong echoes', '5 m: strong pre-echoes', '30 m: strong echoes', '30 m: strong pre-echoes', 'Ground: strong echoes', 'Ground: strong pre-echoes', 'Ground: median level'];

export function plainSection(table: Table): string[] {
  const { scene, report } = plainRound();
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  const plans = PLAIN_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));
  const points = listeners(scene, 50);
  const surveys = plans.map((p) => surveyLevels(scene, p, points));
  const [none, regulated] = plans as [CountrysidePlan, CountrysidePlan];
  const [noneSurvey, regulatedSurvey] = surveys as [LevelSurvey, LevelSurvey];

  const limitedIds = new Set(regulated.plan.status.speakers.filter((speaker) => speaker.bandLimited).map((speaker) => speaker.peerId));
  const djDelay = regulated.plan.delays.get(scene.devices.find((device) => device.kind === 'pa')!.id) ?? 0;
  const booth = scene.network.booth;
  const byDistance = BANDS.map(([from, to]) => {
    const ids = phones.filter((phone) => distanceFromPa(scene, phone.id) >= from && distanceFromPa(scene, phone.id) < to);
    const playing = ids.filter((phone) => regulated.plan.delays.has(phone.id));
    const silent = new Map<string, number>();
    for (const phone of ids) {
      if (regulated.plan.delays.has(phone.id)) continue;
      const state = regulated.states.get(phone.id) ?? 'waiting';
      silent.set(state, (silent.get(state) ?? 0) + 1);
    }
    const delays = sorted(playing.map((phone) => regulated.plan.delays.get(phone.id)!));
    const cut = playing.filter((phone) => {
      const before = none.plan.gains.get(phone.id)!;
      return regulated.plan.gains.get(phone.id)!.some((gain, band) => before[band] !== null && (gain === null || gain < before[band]! - 0.95));
    });
    return [to === Infinity ? `over ${from} m` : `${from}–${to} m`, String(ids.length), String(playing.length),
      [...silent].sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => `${state} ${n}`).join(', ') || '—',
      delays.length ? `${s(delays[0]!)} / ${s(quantile(delays, 0.5))} / ${s(delays.at(-1)!)}` : '—',
      `${atClamps(delays).ceiling} / ${atClamps(delays).plateau}`, String(cut.length),
      String(playing.filter((phone) => limitedIds.has(phone.id)).length)];
  });

  const byKind = KINDS.map(([kind, label]) => {
    const devices = phones.filter((device) => kindOf(device) === kind);
    const playing = devices.filter((device) => regulated.plan.gains.has(device.id));
    const volumes = (p: CountrysidePlan) => playing.map((device) => volumeOf(p.plan.gains.get(device.id)!, capabilitiesOf(device, 0).bands));
    const [before, after] = [volumes(none), volumes(regulated)];
    const edge = (survey: LevelSurvey) => sorted(playing.map((device) => midDb(survey.edges.get(device.id) ?? [])));
    return [label, String(devices.length), String(playing.length),
      `${db(quantile(sorted(before.map((v) => v.volumeDb)), 0.5))} → ${db(quantile(sorted(after.map((v) => v.volumeDb)), 0.5))}`,
      `${db(quantile(sorted(after.map((v) => v.volumeDb)), 0.1))}`,
      `${db(quantile(sorted(before.map((v) => v.eqDb)), 0.5))} → ${db(quantile(sorted(after.map((v) => v.eqDb)), 0.5))}`,
      `${before.reduce((sum, v) => sum + v.muted, 0)} → ${after.reduce((sum, v) => sum + v.muted, 0)}`,
      `${db(quantile(edge(noneSurvey), 0.5))} → ${db(quantile(edge(regulatedSurvey), 0.5))}`,
      `${db(edge(noneSurvey).at(-1) ?? NaN)} → ${db(edge(regulatedSurvey).at(-1) ?? NaN)}`];
  });

  const sweep = (label: string, options: Partial<PlannerOptions>) => [label, ...surveyRow(surveyLevels(scene, planCountryside(scene, report, label, options), points))];
  const external = phones.filter((device) => device.external).length;
  const paLevel = scene.devices.find((device) => device.kind === 'pa')!.programLevelDb;
  return [
    '## Plain',
    '',
    `\`--scene plain\`: ${PLAIN_PHONES} speakers scattered at random within ${PLAIN_RANGE_M / 1000} km of the DJ set (${paLevel} dB booth monitors sounding all around: the reference point of propagation, not the loudest speaker) over open farmland with low swells and a farmstead: a small dance floor, then everyone alone, in pairs or in threes. ${external} of them play through guests' loudspeakers of every kind at their owner's volume (0 to 12 dB under full), and the phones are turned 0 to 9 dB down by their owners, so the plain has every power and every volume at once (${scene.devices.length} devices with the PA and the floor reference). Oracle calibration per band, with each microphone's band levels (\`bandLevelDb\`, PROTOCOL §9.3); delivery \`${scene.network.mode}\` over \`${scene.network.transport}\` through two masts. Planned with the helper's defaults (the relay field) twice: without level regulation, and with it (PROTOCOL §9.4 step 10, P2P §19–§23: per band, every speaker brought down towards the party level at its zone's edge, never above the hearing ceiling of ${DEFAULT_PLANNER_OPTIONS.levelCeilingDb} dB per band at a microphone, never unmasking an arrival timing left masked). Regulation moves no delay and no state.`,
    '',
    '### Who plays, by distance from the stage',
    '',
    `The DJ set may wait up to ${scene.paLookaheadS} s for its nearest speakers' delivery (PROTOCOL §10.7) and waits ${s(djDelay)}${booth ? `; the DJ laptop's Wi-Fi serves the ${booth.maxPhones} phones nearest it within ${booth.rangeM} m first (the booth link)` : ''}. "Playing" counts speakers with a plan (identical with and without regulation); "silent" lists the others\' planner states; delays are the smallest / median / largest planned, after the DJ's beat (the DJ set's own delay included); "at 1.5 s / 0.6 s": playing speakers held at the relay field's ceiling / plateau (within 5 ms); "regulated" counts playing speakers that regulation took at least 1 dB further down in some band; "band-limited" those playing the lighter program (${scene.network.bandLimited ? `§9 bands ${scene.network.bandLimited.bands.flatMap((band, b) => (band ? [b] : [])).join(', ')} at ${scene.network.bandLimited.kbps} kbit/s` : 'none'}) because the full one would arrive too late.`,
    '',
    table(['Distance', 'Speakers', 'Playing', 'Silent', 'Delays', 'At 1.5 s / 0.6 s', 'Regulated', 'Band-limited'], byDistance),
    '',
    '### Level regulation, where people are',
    '',
    `"Party level": what the planner regulated to (the median speaker's own level at its zone's edge, in bands 2–3, from its report). "Zone edge": each playing speaker alone at its zone's edge (half-way to its nearest playing neighbour beyond 8 m, 4–40 m), mid bands, from the model; "edge band spread": the spread of its band levels there over bands 1–5 (0 is the program's own balance). Listener rings: 4 listeners 5 m and 30 m from each of the ${phones.length} loudspeakers; "over 85 dB": mid bands; "band spread": as at the edges, everything heard; "strong echo": a copy over 50 ms late within 10 dB of the loudest arrival (1 kHz, with reflections); "strong pre-echo": a copy within 10 dB of the loudest arrival that comes more than 20 ms before it (P2P §59). "Ground": a 50 m grid within ${PARTY_GROUND_M} m of a phone.`,
    '',
    table(['Planner', ...SURVEY_HEAD], [
      [none.label, ...surveyRow(noneSurvey)],
      [regulated.label, ...surveyRow(regulatedSurvey)],
    ]),
    '',
    '### Volume and EQ by kind',
    '',
    'Playing speakers of each kind, without → with level regulation: the median volume (P2P §23: the mean of a plan\'s active band gains, dB) and the 10th percentile with regulation, the median EQ range (largest − smallest active band gain), muted bands (masking, the relay guard, and regulation\'s echo guard when on), and each speaker\'s own mid-band level at its zone\'s edge (median, and the loudest).',
    '',
    table(['Kind', 'Speakers', 'Playing', 'Volume', 'Volume, 10th percentile', 'EQ range', 'Muted bands', 'Zone edge', 'Loudest zone edge'], byKind),
    '',
    '### Settings',
    '',
    'Level regulation with other settings: `levelTargetQuantile` (which speaker sets the party level), `levelCoverageWeight` (how much a zone\'s edge under the party level holds a speaker up), and the echo guard at zone edges (`levelEchoGuard`: an arrival that may land 50 ms off the loudest at a speaker\'s zone edge comes 10 dB under it).',
    '',
    table(['Level regulation', ...SURVEY_HEAD], [
      ['default (median, coverage 1)', ...surveyRow(regulatedSurvey)],
      sweep('party level from the 75th percentile', { levelTargetQuantile: 0.75 }),
      sweep('coverage weight 0.3', { levelCoverageWeight: 0.3 }),
      sweep('with the echo guard', { levelEchoGuard: true }),
    ]),
    '',
  ];
}
