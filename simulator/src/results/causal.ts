// The causal field's planner (P2P §59.7), prototyped in party/causal.ts, against the relay field it starts
// from, on the festival, the countryside and the plain: who plays, how late, and what listeners hear
// (echoes and pre-echoes on the party ground and next to every phone). Pure and deterministic.

import { oracleCalibration } from '../calibration/oracle.ts';
import type { CalibrationReport } from '../calibration/run.ts';
import { causalPlan, DEFAULT_CAUSAL_OPTIONS, type CausalPlan } from '../party/causal.ts';
import { festivalScene } from '../world/festival.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync, type Scene } from '../world/scene.ts';
import { aroundPhones, atClamps, countrysideRound, PARTY_GROUND_M, partyGround, planCountryside, type CountrysidePlan } from './countryside.ts';
import { plainRound } from './plain.ts';
import { plannedPlayback } from './report.ts';

type Table = (head: readonly string[], rows: ReadonlyArray<readonly string[]>) => string;

/** Each playing phone's window minimum in a plan: its delivery bound, or its band-limited program's. */
export function windowMinimums(p: CountrysidePlan): Map<string, number> {
  const limited = new Set(p.plan.status.speakers.filter((speaker) => speaker.bandLimited).map((speaker) => speaker.peerId));
  const minimums = new Map<string, number>();
  for (const device of p.plan.run.devices) {
    const minimum = limited.has(device.deviceId) ? device.limitedMinDelayS : device.minDelayS;
    if (minimum !== null) minimums.set(device.deviceId, minimum);
  }
  return minimums;
}

/** The causal plan built on a relay-field plan's players, DJ set and band gains. */
export function causalFrom(scene: Scene, report: CalibrationReport, base: CountrysidePlan): CausalPlan {
  return causalPlan({ scene, report, delays: base.plan.delays, gains: base.plan.gains, windowMinS: windowMinimums(base) });
}

const pct = (value: number) => `${Math.round(value * 100)} %`;

function row(scene: Scene, report: CalibrationReport, label: string, delays: ReadonlyMap<string, number>, gains: ReadonlyMap<string, ReadonlyArray<number | null>>, stepM: number, muted: string): string[] {
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const playing = phones.filter((id) => gains.has(id));
  const played = playing.map((id) => delays.get(id)!);
  const playback = plannedPlayback(scene, report, delays, gains);
  const ground = partyGround(scene, playback, stepM);
  const near = aroundPhones(scene, playback, 3);
  const share = (test: (point: (typeof ground)[number]) => boolean) => pct(ground.filter(test).length / Math.max(1, ground.length));
  const clamps = atClamps(played);
  return [label, `${playing.length} of ${phones.length}`, muted, `${Math.max(...played).toFixed(2)} s`, `${clamps.ceiling} / ${clamps.plateau}`,
    share((point) => point.echoDb >= -10), share((point) => point.preEchoDb >= -10),
    pct(near.strongEchoes), pct(near.strongPreEchoes), pct(near.heard)];
}

export function causalSection(table: Table): string[] {
  const festival = (() => {
    const scene = scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE);
    return { scene, report: oracleCalibration(scene) };
  })();
  const scenes: ReadonlyArray<readonly [string, { scene: Scene; report: CalibrationReport }, number]> = [
    ['Festival', festival, 25],
    ['Countryside', countrysideRound(), 50],
    ['Plain', plainRound(), 50],
  ];
  const rows = scenes.flatMap(([name, { scene, report }, stepM]) => {
    const base = planCountryside(scene, report, 'relay', {});
    const causal = causalFrom(scene, report, base);
    const count = (state: string) => [...causal.states].filter(([id, s]) => s === state && base.plan.gains.has(id)).length;
    return [
      row(scene, report, `${name}: relay field`, base.plan.delays, base.plan.gains, stepM, '—'),
      row(scene, report, `${name}: causal field`, causal.delays, causal.gains, stepM, `${count('muted')} muted, ${count('late')} late`),
    ];
  });
  const o = DEFAULT_CAUSAL_OPTIONS;
  return [
    '## The causal field (prototype)',
    '',
    `P2P §59.7 prototyped in [\`party/causal.ts\`](src/party/causal.ts), on top of the relay field's plan (its players, the DJ set's delay and its band gains, with level regulation): every speaker timed in the order the host's sound reaches it through the speakers that hear each other, at most ${o.compressionS * 1000} ms ahead of the last audible copy its listeners hear or of the host's front where the host is heard at all (precedence compression), never more than ${o.leadS * 1000} ms after the first (no pre-echo), and never so early that it reaches a timed neighbour's listeners before that neighbour plays; where the flow passes the ${o.budgetS} s budget the clock steps down by whole steps of ${(o.budgetS - o.resetS).toFixed(1)} s (a horizon), keeping the flow's shape; then every copy louder against the loudest arrival than the masking kernel allows at its lateness (P2P §59.6, floor ${o.maskingFloorDb} dB) is cut, per band (the host never: a speaker ahead of the host's sound is muted in that band). Audibility is judged at each microphone's zone edge (P2P §58.2), timing at the microphone. "Muted": playing in the relay field, every band cut here; "late": its delivery cannot meet the flow. Party ground as in the scenes' sections (festival 25 m grid, countryside and plain 50 m, within ${PARTY_GROUND_M} m of a phone), at 1 kHz with reflections; "3 m": 8 listeners around every phone's loudspeaker.`,
    '',
    table(['Plan', 'Phones playing', 'Silenced', 'Longest delay', 'At 1.5 s / 0.6 s', 'Ground: strong echoes', 'Ground: strong pre-echoes', '3 m: strong echoes', '3 m: strong pre-echoes', '3 m: at 60 dB'], rows),
    '',
  ];
}
