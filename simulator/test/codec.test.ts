// The codec experiment's bench (CODEC_EXPERIMENTS.md): its material is deterministic, SWC round-trips
// through it at the rate and delay it promises, and a program timed at 8 kHz keeps microsecond precision.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { comparePredictors, compareTiming, danceLoop, FS, runCodec } from '../src/experiments/codec-bench.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

test('the dance loop is deterministic and peaks at −3 dBFS', () => {
  const a = danceLoop(2), b = danceLoop(2);
  assert.deepEqual(a, b);
  assert.equal(a.length, 2 * FS);
  assert.ok(Math.abs(Math.max(...a.map(Math.abs)) - 0.7) < 1e-6);
});

test('SWC at a 16 kHz core carries the loop at about 50 kbit/s with 11 ms of delay', () => {
  const run = runCodec(dsp, danceLoop(3), { rate: 3, frame: 480, snrDb: 30, shaping: 0 });
  assert.ok(run.kbps > 30 && run.kbps < 70, `${run.kbps} kbit/s`);
  assert.ok(run.coreSnrDb > 24, `${run.coreSnrDb} dB`);
  assert.ok(run.lsd.all < 2.5, `LSD ${run.lsd.all} dB`);
  assert.ok(Math.abs(run.delayMs - 11.125) < 1e-9);
  assert.equal(run.predictors.reduce((s, v) => s + v, 0), 300);
});

test('choosing among the polynomials and the circle per block never predicts worse than the polynomials alone', () => {
  for (const row of comparePredictors(dsp, danceLoop(2), [1, 3])) {
    assert.ok(row.gains['best of all per block']! >= row.gains['best polynomial per block']! - 1e-9);
  }
});

test('a program correlated at 8 kHz is timed within tens of microseconds, far inside the 1 ms budget', () => {
  const rows = compareTiming(dsp, danceLoop(6), [6], 8);
  for (const row of rows) assert.ok(row.maxUs < 100, `${row.method}: ${row.maxUs} µs`);
  assert.ok(rows.find((row) => row.method === 'sinc zoom')!.rmsUs < 10);
});

test('the codec-delay experiment reads an OpusHead pre-skip and measures a decoder lag within a quarter sample', async () => {
  const { codecDelayNanos, measureLag, opusHeadPreSkip } = await import('../src/experiments/codec-delay.ts');
  assert.equal(opusHeadPreSkip('4f707573486561640101380180bb0000000000'), 312);
  assert.equal(opusHeadPreSkip('4f707573486561640102380180bb0000000000'), null);
  assert.equal(codecDelayNanos(312), 6_500_000n);
  assert.equal(codecDelayNanos(1), 20_833n);
  assert.equal(codecDelayNanos(2), 41_667n);
  const loop = danceLoop(4);
  // A decoder 312.4 samples late, read with the windowed sinc, then a late joiner's tail of it.
  const late = dsp.warp(loop, 1, -312.4);
  const whole = measureLag(loop, late, 0);
  assert.ok(Math.abs(whole.lagSamples - 312.4) < 0.25, `${whole.lagSamples}`);
  assert.ok(whole.correlation > 0.99);
  const tail = measureLag(loop, late.subarray(300 * 480), 300 * 480, { from: 12_000, length: 24_000 });
  assert.ok(Math.abs(tail.lagSamples - 312.4) < 0.25, `${tail.lagSamples}`);
});
