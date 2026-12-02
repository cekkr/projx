import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Dsp } from 'projx-dsp';
import { FS } from '../src/experiments/codec-bench.ts';
import { CAR_TRIAL_SECONDS, MotionPlayout, runMovingCar } from '../src/experiments/moving-car.ts';
import { speedOfSound } from '../src/world/atmosphere.ts';

test('a 100 km/h car tracks the PA wavefront through closest approach with a continuous PCM cursor', async () => {
  const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  // A 15-second 44.1 kHz excerpt can have one fewer sample after resampling to 48 kHz.
  const program = new Float32Array((CAR_TRIAL_SECONDS + 1) * FS - 1);
  const markersS = [2, 6.8, 11];
  for (const stamp of markersS) program[Math.round((stamp + 1) * FS)] = 1;

  const result = runMovingCar(dsp, program);
  assert.equal(result.pcm.length, CAR_TRIAL_SECONDS * FS);
  assert.equal(result.unavailableFrames, 0);
  assert.equal(result.fadedFrames, 959); // the 20 ms startup ramp completes on sample 960
  assert.ok(result.maxFixedErrorMs > 400);
  assert.ok(result.maxErrorMs < 1);
  assert.ok(result.maxRate > 1.07 && result.minRate < 0.93);
  assert.ok(result.maxRateStep <= 0.5 / FS + 1e-12);
  assert.ok(result.minCursorStep >= 0.88 - 1e-9 && result.maxCursorStep <= 1.12 + 1e-9);

  // Measure marker arrivals directly in PCM against the intersection of each PA wave and the road.
  for (const stamp of markersS) {
    let arrivalS = stamp;
    for (let iteration = 0; iteration < 16; iteration++) {
      arrivalS = stamp + Math.hypot((arrivalS - 7) * (100 / 3.6), 60) / speedOfSound(20);
    }
    const expected = arrivalS * FS;
    let peak = Math.floor(expected) - 2_400;
    for (let i = peak + 1; i <= expected + 2_400; i++) {
      if (result.pcm[i]! > result.pcm[peak]!) peak = i;
    }
    assert.ok(result.pcm[peak]! > 0.5);
    assert.ok(Math.abs(peak - expected) < FS / 1_000, `peak ${peak} expected ${expected}`);
  }
});

test('motion loss fades in 20 ms and fresh timing can re-anchor a silent cursor', () => {
  const playout = new MotionPlayout();
  const nanosAt = (frame: number) => Math.round(frame * 1e9 / FS);
  const cutoff = FS / 4;
  const fadeFrames = FS / 50;
  const anchor = { measuredAtNanos: 0, delayNanos: 300_000_000, delayRate: -0.05 };
  assert.equal(playout.observe(anchor, 0), true);
  assert.equal(playout.observe({ ...anchor, delayNanos: 100_000_000 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 2 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 1, delayRate: -1 }, 1), false);
  assert.equal(playout.observe({ ...anchor, measuredAtNanos: 1 }, 300_000_000), false);
  for (let i = 0; i <= cutoff; i++) playout.advance(nanosAt(i), 100_000_000);
  assert.equal(playout.gain, 1);
  assert.ok(Math.abs(playout.rate - 1.05) < 0.00001);
  for (let i = 1; i <= fadeFrames; i++) {
    const previousRate = playout.rate;
    playout.advance(nanosAt(cutoff + i), 100_000_000);
    assert.equal(playout.gain, (fadeFrames - i) / fadeFrames);
    assert.ok(Math.abs(playout.rate - previousRate) <= 0.5 / FS + 1e-12);
  }
  const resumedAt = nanosAt(cutoff + fadeFrames + 1);
  assert.equal(playout.observe({ measuredAtNanos: resumedAt, delayNanos: 150_000_000, delayRate: 0.04 }, resumedAt), true);
  playout.advance(resumedAt, 180_000_000);
  assert.equal(playout.gain, 0);
  playout.advance(nanosAt(cutoff + fadeFrames + 2), 100_000_000);
  assert.equal(playout.gain, 1 / fadeFrames);
  assert.ok(playout.delayS > 0.15 && playout.delayS < 0.150002);
  assert.equal(playout.rate, 0.96);
});
