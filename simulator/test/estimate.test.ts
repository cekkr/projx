import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  alignment, localize, oneWayDistance, passesLocationGate, procrustes, selectOutputLatency, selfLatency, twoWayDistance,
} from '../src/calibration/estimate.ts';
import { speedOfSound } from '../src/world/atmosphere.ts';
import { gaussian, mulberry32 } from '../src/world/random.ts';

test('two-way ranging cancels clock offsets and output latencies', () => {
  const c = 343;
  const d = 42;
  const [selfA, selfB] = [0.1, 0.12];
  const [offsetA, offsetB] = [1234.5, -77.25]; // local clocks
  const [emitA, emitB] = [10.3, 11.9]; // true emission instants, including unknown latencies
  const tAA = emitA + selfA / c + offsetA;
  const tAB = emitB + d / c + offsetA;
  const tBB = emitB + selfB / c + offsetB;
  const tBA = emitA + d / c + offsetB;
  assert.ok(Math.abs(twoWayDistance(tAA, tAB, tBB, tBA, selfA, selfB, c) - d) < 1e-9);
});

test('one-way ranging is the time of flight on the reference clock', () => {
  assert.ok(Math.abs(oneWayDistance(5.1, 5, 343) - 34.3) < 1e-9);
});

test('shared native ranging vectors agree in the simulator\'s timing range', async () => {
  const fixture = await readFile(new URL('../../docs/acoustic-ranging-vectors.tsv', import.meta.url), 'utf8');
  const safe = (delta: bigint) => Number.isSafeInteger(Number(delta));
  const seconds = (nanos: bigint) => Number(nanos) / 1e9;
  let tested = 0;
  for (const line of fixture.trimEnd().split('\n').slice(1)) {
    const [label, method, a, b, c, d, selfA, selfB, speed, expected] = line.split('\t');
    // The simulator receives relative seconds. Rebase before conversion to preserve distant clock origins.
    if (expected === 'reject' || !Number.isSafeInteger(Number(expected))) continue;
    let delay: number;
    if (method === 'two_way') {
      const first = BigInt(b!) - BigInt(a!);
      const second = BigInt(d!) - BigInt(c!);
      if (!safe(first) || !safe(second)) continue;
      delay = twoWayDistance(0, seconds(first), 0, seconds(second), Number(selfA), Number(selfB), Number(speed)) / Number(speed);
    } else if (method === 'one_way') {
      delay = oneWayDistance(seconds(BigInt(a!) + BigInt(c!) - BigInt(b!)), 0, 1);
    } else {
      assert.equal(method, 'self_latency');
      delay = selfLatency(seconds(BigInt(a!) - BigInt(b!)), 0, Number(selfA), Number(speed));
    }
    // Compare the unrounded simulator time within one rounding cell of the native result.
    assert.ok(Math.abs(delay * 1e9 - Number(expected)) <= 0.500001, label);
    tested++;
  }
  assert.ok(tested >= 7, 'all three estimator paths should have matching cases');
});

test('shared calibration vectors cover the simulator location gate and route selection', async () => {
  const fixture = await readFile(new URL('../../docs/calibration-check-vectors.tsv', import.meta.url), 'utf8');
  const seconds = (nanos: string | undefined) => nanos === 'none' ? null : Number(nanos) / 1e9;
  for (const line of fixture.trimEnd().split('\n').slice(1)) {
    const [label, method, measured, check, sigma, expected] = line.split('\t');
    if (method === 'location') {
      assert.equal(passesLocationGate(Number(measured), Number(check), Number(sigma)), expected === 'true', label);
    } else {
      assert.equal(method, 'route');
      const estimate = selectOutputLatency(seconds(measured), seconds(check));
      assert.equal(estimate === null ? null : Math.round(estimate * 1e9), expected === 'none' ? null : Number(expected), label);
    }
  }
});

test('alignment matches the vectors of SpeakerAlignmentTests (Swift) and SpeakerAlignmentTest (Kotlin)', () => {
  const c = speedOfSound(20);
  const [far, near] = alignment([20, 10], c);
  assert.deepEqual(far, { delayS: 0, gainDb: 0 });
  assert.ok(Math.abs(near!.delayS * 1e9 - (10 / c) * 1e9) <= 0.5);
  assert.ok(Math.abs(near!.gainDb - 20 * Math.log10(0.5)) < 1e-9);
  const [, here] = alignment([100, 0], c);
  assert.equal(here!.gainDb, -24); // clamped, never below −24 dB
});

test('localization recovers a layout from distances better than GPS', () => {
  const truth = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }, { x: 20, y: 60 }];
  const normal = gaussian(mulberry32(3));
  const gps = truth.map((p) => ({ x: p.x + 4 * normal(), y: p.y + 4 * normal() }));
  const distances = truth.map((a) => truth.map((b) => Math.hypot(a.x - b.x, a.y - b.y)));
  distances[0]![4] = NaN; // one unknown pair
  distances[4]![0] = NaN;
  const estimated = localize(distances, gps);
  const error = (points: typeof truth) => points.reduce((total, p, i) => total + Math.hypot(p.x - truth[i]!.x, p.y - truth[i]!.y), 0) / truth.length;
  assert.ok(error(estimated) < error(gps), `estimated ${error(estimated)} vs GPS ${error(gps)}`);
  const shape = localize(distances, gps);
  for (let i = 0; i < truth.length; i++) {
    for (let j = 0; j < truth.length; j++) {
      if (Number.isFinite(distances[i]![j]!)) {
        assert.ok(Math.abs(Math.hypot(shape[i]!.x - shape[j]!.x, shape[i]!.y - shape[j]!.y) - distances[i]![j]!) < 0.05);
      }
    }
  }
});

test('procrustes undoes a rotation and a mirror image', () => {
  const anchors = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }];
  const mirroredRotated = anchors.map((p) => ({ x: -p.y + 3, y: -p.x - 7 }));
  const fitted = procrustes(mirroredRotated, anchors);
  fitted.forEach((p, i) => assert.ok(Math.hypot(p.x - anchors[i]!.x, p.y - anchors[i]!.y) < 1e-9));
});
