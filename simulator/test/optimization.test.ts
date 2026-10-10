import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { checkPlan, evenlySpaced, gapSeconds, ListeningBench, listeningSummary, selectedProgramRuns } from '../src/results/optimization.ts';
import { planInProcess } from '../src/transport/compare.ts';
import { arrivalsAt, type Arrival, type Playback } from '../src/world/field.ts';
import { festivalScene } from '../src/world/festival.ts';
import { hillScene } from '../src/world/scene.ts';
import { onGround } from '../src/world/terrain.ts';

test('fixed sampling keeps coverage holes in the denominator', () => {
  assert.deepEqual(evenlySpaced([0, 1, 2, 3, 4, 5], 3), [1, 3, 5]);
  assert.deepEqual(evenlySpaced([1, 2], 64), [1, 2]);
  assert.deepEqual(evenlySpaced([], 64), []);
  assert.throws(() => evenlySpaced([1], 0), RangeError);
  const a = (timeS: number, levelDb: number): Arrival => ({ deviceId: String(timeS), kind: 'direct', timeS, levelDb, azimuthDeg: 0 });
  const survey = listeningSummary([[a(0, 70)], [], [a(0, 65), a(0.1, 70)], [a(0, 40)]]);
  assert.equal(survey.coverage, 0.5);
  assert.equal(survey.cleanCoverage, 0.25);
  assert.equal(survey.echoes, 0.25);
  assert.equal(survey.preEchoes, 0.25);
  assert.equal(survey.samples, 4);
});

test('duration-based concealment treats 10 and 20 ms frames equally, including trailing gaps', () => {
  for (const frame of [0.01, 0.02]) {
    assert.equal(gapSeconds(new Array(0.04 / frame).fill(true), frame, 0.04), 0);
    assert.ok(Math.abs(gapSeconds([false, ...new Array(0.06 / frame).fill(true)], frame, 0.04) - 0.06) < 1e-12);
    assert.equal(gapSeconds([true, false, true], frame, 0.04), 0);
  }
  assert.equal(gapSeconds([], 0.01, 0.04), 0);
  assert.throws(() => gapSeconds([], 0, 0.04), RangeError);
});

test('cached listening paths match direct propagation under delays, cuts, mutes and audibility pruning', () => {
  const scene = { ...hillScene(), skipInaudiblePhones: true };
  const points = [[30, 80], [90, 140], [200, 240]].map(([x, y]) => onGround(scene.terrain, x!, y!, 1.5));
  const bench = new ListeningBench(scene, points);
  for (const cut of [0, -12, -24]) {
    const playback = new Map<string, Playback>(scene.devices.filter((d) => d.kind !== 'reference').map((d, i) => [d.id,
      { delayS: i * 0.07, timingErrorS: 0.0003, gainDb: 0, bandGainsDb: [null, cut, cut, i % 3 === 1 ? null : cut, cut, cut] }]));
    const cached = bench.evaluate(playback);
    for (const [i, point] of points.entries()) {
      const reference = arrivalsAt(scene, playback, point);
      assert.equal(cached[i]!.length, reference.length);
      reference.forEach((r, j) => {
        const actual = cached[i]![j]!;
        assert.equal(actual.deviceId, r.deviceId);
        assert.equal(actual.kind, r.kind);
        assert.ok(Math.abs(actual.levelDb - r.levelDb) < 1e-10);
        assert.ok(Math.abs(actual.timeS - r.timeS) < 1e-12);
      });
    }
  }
  assert.deepEqual(bench.evaluate(new Map()), points.map(() => []));
  assert.throws(() => bench.evaluate(new Map([['pa', { delayS: 0, timingErrorS: 0, gainDb: 1 }]])), RangeError);
});

test('experiment guard checks real helper plans and rejects unsafe gains and early playback', () => {
  const original = festivalScene();
  const scene = { ...original, network: { ...original.network, measureS: 1, playS: 2 } };
  const report = oracleCalibration(scene);
  const phones = scene.devices.filter((d) => d.kind === 'phone').map((d) => d.id);
  const plan = planInProcess(scene, report, phones, 'offload', 'datagram');
  checkPlan(scene, plan, plan.delays, plan.gains);
  const id = phones.find((id) => plan.delays.has(id))!;
  assert.ok(id);
  const gains = new Map(plan.gains);
  gains.set(id, [1, 0, 0, 0, 0, 0]);
  assert.throws(() => checkPlan(scene, plan, plan.delays, gains), /unsafe bands/);
  const delays = new Map(plan.delays);
  delays.set(id, -1);
  assert.throws(() => checkPlan(scene, plan, delays, plan.gains), /out of window/);
  delays.set(id, NaN);
  assert.throws(() => checkPlan(scene, plan, delays, plan.gains), /out of window/);
});


test('band-limited plans use their lighter stream for deadline statistics', () => {
  const original = festivalScene();
  const scene = { ...original, network: { ...original.network, measureS: 2, playS: 2, booth: null } };
  const phones = scene.devices.filter((d) => d.kind === 'phone').map((d) => d.id);
  const base = planInProcess(scene, oracleCalibration(scene), phones, 'offload', 'datagram');
  const entry = base.run.devices.find((d) => d.limitedMinDelayS !== null)!;
  assert.ok(entry, 'fixture must offer a lighter stream');
  // Explicitly select one offered program, independent of which plan this fixture's timing chooses.
  const selected = { ...base, status: { ...base.status, speakers: base.status.speakers.map((s) =>
    ({ ...s, bandLimited: s.peerId === entry.deviceId })) } };
  const runs = selectedProgramRuns(scene, selected);
  const lighter = runs.get(entry.deviceId)!;
  assert.notEqual(lighter, base.run);
  const delivered = lighter.devices.find((d) => d.deviceId === entry.deviceId)!;
  assert.equal(delivered.minDelayS, entry.limitedMinDelayS);
  assert.equal(delivered.boundS, entry.limitedBoundS);
  assert.equal(delivered.kbps, scene.network.bandLimited!.kbps);
  const other = base.run.devices.find((d) => d.deviceId !== entry.deviceId)!;
  assert.equal(runs.get(other.deviceId), base.run);
});
