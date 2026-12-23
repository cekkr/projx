// Phones timing a stereo stage's two sides from the music (PROTOCOL §11.2), at the festival, with a synthetic
// program whose channels share most of their sound.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { hostSides, SIDES_LENGTH, timeSides } from '../src/calibration/host-sides.ts';
import { danceLoop } from '../src/experiments/codec-bench.ts';
import { measureStageSides, plannedFromSides, programSimilarity, SIDES_PROGRAM_S } from '../src/experiments/host-sides.ts';

const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const [common, a, b] = [1, 2, 3].map((seed) => danceLoop(SIDES_PROGRAM_S, seed)) as [Float32Array, Float32Array, Float32Array];
const program = { left: common.map((value, i) => 0.6 * value + 0.3 * a[i]!), right: common.map((value, i) => 0.6 * value + 0.3 * b[i]!) };

describe('the stage\'s two sides, from the music', () => {
  test('phones across the festival tell them apart, and report how well', () => {
    assert.ok(programSimilarity(program) > 0.7);
    const round = measureStageSides(dsp, program, { every: 9 });
    const found = round.measurements.filter((entry) => entry.errorUs !== null);
    assert.ok(found.length >= 0.8 * round.measurements.length, `${found.length} of ${round.measurements.length}`);
    for (const { id, errorUs, sigmaUs } of found) assert.ok(Math.abs(errorUs!) <= 4 * sigmaUs!, `${id}: ${errorUs} µs of ${sigmaUs}`);
    // With the stage silent, or a mono PA, nobody claims two sides.
    assert.ok(round.controls >= 5);
    assert.deepEqual([round.silentReports, round.monoReports], [0, 0]);
  });

  test('a mono program and a short recording give nothing', () => {
    assert.equal(hostSides(timeSides(dsp, common, common, common), 0.1), undefined);
    assert.throws(() => timeSides(dsp, common, common, common.subarray(0, SIDES_LENGTH - 1)), RangeError);
  });

  test('sides that arrive together are not reported', () => {
    const side = (offsetS: number) => ({ offsetS, sigmaS: 1e-4, ratio: 20 });
    assert.equal(hostSides({ left: side(0), right: side(3e-4) }, 0.1), undefined);
    assert.equal(hostSides({ left: side(0) }, 0.1), undefined);
    assert.deepEqual(hostSides({ left: side(-0.002), right: side(0.003) }, 0.1), { leftNanos: 98_000_000, rightNanos: 103_000_000, sigmaNanos: 141_421 });
  });

  test('without any phone\'s times the planner leans nobody', () => {
    assert.equal(plannedFromSides(new Map()).leaning, 0);
  });
});
