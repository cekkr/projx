import assert from 'node:assert/strict';
import { DEFAULT_PLANNER_OPTIONS, MINIMUM_BAND_GAIN_DB } from 'projx-node-helper/spatial';
import { oracleCalibration } from '../calibration/oracle.ts';
import type { CalibrationReport } from '../calibration/run.ts';
import { relayDominance } from '../party/relay-dominance.ts';
import { aroundPhones, countrysideRound, markdownTable, planCountryside } from '../results/countryside.ts';
import { listeners, plainRound } from '../results/plain.ts';
import { plannedPlayback } from '../results/report.ts';
import { festivalScene } from '../world/festival.ts';
import { arrivalsAt, metricsFor, type Playback } from '../world/field.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync, type Scene } from '../world/scene.ts';
import type { Vec3 } from '../world/terrain.ts';

const festival = scaleClockSync(festivalScene(), DEFAULT_CLOCK_SYNC_SCALE);
const cases = [
  { name: 'Festival', scene: festival, report: oracleCalibration(festival), stepM: 25 },
  { name: 'Countryside', ...countrysideRound(), stepM: 50 },
  { name: 'Plain', ...plainRound(), stepM: 50 },
];

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
type Gains = ReadonlyMap<string, ReadonlyArray<number | null>>;

/** Check the planned gain limits and masking invariant at the actual reporting microphones. */
function verifyCuts(hostId: string, report: CalibrationReport, baseline: Gains, proposed: Gains) {
  assert.deepEqual([...proposed.keys()], [...baseline.keys()]);
  for (const [id, before] of baseline) {
    const after = proposed.get(id)!;
    assert.equal(after.length, before.length);
    for (const [band, gain] of before.entries()) {
      const next = after[band];
      if (id === hostId || gain === null) assert.equal(next, gain);
      else assert.ok(next != null && next >= MINIMUM_BAND_GAIN_DB && next <= gain);
    }
  }

  const amplitude = (gains: Gains, id: string, band: number) => {
    const bands = gains.get(id);
    const gainDb = bands ? bands[band] : id === hostId ? 0 : undefined;
    return gainDb == null ? 0 : 10 ** (gainDb / 20);
  };
  const { minRelevance } = DEFAULT_PLANNER_OPTIONS;
  for (const observations of Object.values(report.observations)) {
    const peaksBefore: number[] = [];
    const peaksAfter: number[] = [];
    const levels = observations.map(({ emitterId, band, relevance }) => {
      const before = relevance * amplitude(baseline, emitterId, band);
      const after = relevance * amplitude(proposed, emitterId, band);
      peaksBefore[band] = Math.max(peaksBefore[band] ?? 0, before);
      peaksAfter[band] = Math.max(peaksAfter[band] ?? 0, after);
      return { band, before, after };
    });
    for (const { band, before, after } of levels) {
      if (before < peaksBefore[band]! * minRelevance && after > 0) {
        assert.ok(after < peaksAfter[band]! * minRelevance, 'A cut exposed a masked observation');
      }
    }
  }
}

function measures(scene: Scene, playback: ReadonlyMap<string, Playback>, points: readonly Vec3[]): string[] {
  const ground = points.map((point) => metricsFor(arrivalsAt(scene, playback, point)));
  const near = aroundPhones(scene, playback, 3);
  const share = (check: (value: (typeof ground)[number]) => boolean) => percent(ground.filter(check).length / ground.length);
  return [
    share((point) => point.echoDb >= -10), share((point) => point.preEchoDb >= -10), share((point) => point.levelDb >= 60),
    percent(near.strongEchoes), percent(near.strongPreEchoes), percent(near.heard),
  ];
}

const rows = cases.flatMap(({ name, scene, report, stepM }) => {
  const base = planCountryside(scene, report, 'Level regulation', {});
  const guard = planCountryside(scene, report, 'Edge echo guard', { levelEchoGuard: true });
  const points = listeners(scene, stepM).ground;
  const labels = [name, `${points.length}`];
  const hostId = scene.devices.find((device) => device.kind === 'pa')!.id;
  const { delays, gains } = base.plan;
  const compare = (nearCoverageDb: number) => {
    const result = relayDominance({ hostId, report, delays, gains }, nearCoverageDb);
    verifyCuts(hostId, report, gains, result.gains);
    const playback = plannedPlayback(scene, report, delays, result.gains);
    return [...labels, `Fixed leaders at ${nearCoverageDb} dB`, ...measures(scene, playback, points),
      `${result.resolvedConflicts}/${result.conflicts}`, `${result.leaderBands}`, `${result.cutBands}`];
  };
  return [
    [...labels, base.label, ...measures(scene, base.playback, points), '—', '—', '—'],
    [...labels, guard.label, ...measures(scene, guard.playback, points), '—', '—', '—'],
    compare(60),
    compare(55),
  ];
});

console.log(markdownTable([
  'Scene', 'Ground points', 'Plan', 'Ground echo', 'Ground pre-echo', 'Ground ≥60 dB',
  '3 m echo', '3 m pre-echo', '3 m ≥60 dB', 'Conflicts resolved', 'Leader bands', 'Bands cut',
], rows));
