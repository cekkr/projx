// The stereo sides kernel (PROTOCOL §11.2): two loudspeakers playing correlated channels, told apart in one
// recording.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { Dsp } from '../src/index.ts';

const dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
const SIZE = 8192, BLOCKS = 40, HOP = SIZE / 2, LENGTH = (BLOCKS + 1) * HOP + 2048;
const LOW = 51, HIGH = 853; // 300 Hz–5 kHz at 48 kHz

function noise(seed: number, length = LENGTH): Float32Array {
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  return Float32Array.from({ length }, () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()) * 0.1);
}

const mix = (...parts: Array<[Float32Array, number]>) => Float32Array.from({ length: LENGTH }, (_, i) => parts.reduce((sum, [signal, gain]) => sum + gain * (signal[i] ?? 0), 0));
/** `signal` arriving `samples` later. */
const late = (signal: Float32Array, samples: number) => {
  const padded = new Float32Array(LENGTH + 512);
  padded.set(signal, 256);
  return dsp.warp(padded, 1, 256 - samples, LENGTH);
};

/** Each side's strongest arrival, in samples after the block's start, with its deviation. */
function time(left: Float32Array, right: Float32Array, capture: Float32Array) {
  dsp.configureXcorr(SIZE);
  dsp.sidesReset(LOW, HIGH);
  for (let k = 0; k < BLOCKS; k++) {
    const [from, to] = [k * HOP + 1024, k * HOP + 1024 + SIZE];
    dsp.sidesAdd(left.subarray(from, to), right.subarray(from, to), capture.subarray(from, to));
  }
  return (['left', 'right'] as const).map((side) => {
    if (!dsp.sidesSolve(side)) return null;
    const peak = dsp.xcorrFirstPeak(0, SIZE, dsp.xcorrMax(0, SIZE))!;
    return { lag: peak.lag - SIZE / 2, value: peak.value, sigma: dsp.sidesSigma(peak.value), floor: dsp.xcorrMean(0, SIZE) };
  });
}

describe('timing a stereo program\'s two sides', () => {
  const [a, b, common, room] = [1, 2, 3, 4].map((seed) => noise(seed)) as [Float32Array, Float32Array, Float32Array, Float32Array];
  const left = mix([a, 0.5], [common, 1]), right = mix([b, 0.5], [common, 1]);

  test('each side is timed although both mostly play the same', () => {
    const capture = mix([late(left, 40.3), 0.5], [late(right, -95.6), 0.4], [room, 0.3]);
    const [l, r] = time(left, right, capture);
    for (const [found, truth] of [[l, 40.3], [r, -95.6]] as const) {
      assert.ok(found && Math.abs(found.lag - truth) < Math.max(0.1, 4 * found.sigma), `${found?.lag} against ${truth}`);
      assert.ok(found.sigma < 1 && found.value > 0.7 && found.value > 8 * found.floor, `${found.sigma}, ${found.value}, ${found.floor}`);
    }
    // Swapped loudspeakers swap the times: the sides are told apart by what they play.
    const [sl, sr] = time(right, left, capture);
    assert.ok(Math.abs(sl!.lag - r!.lag) < 0.01 && Math.abs(sr!.lag - l!.lag) < 0.01);
  });

  test('the deviation it reports is the one it makes, loud or faint', () => {
    for (const gain of [0.1, 0.2, 1]) {
      const trials = 16;
      let squares = 0, claimed = 0;
      for (let trial = 0; trial < trials; trial++) {
        const [l] = time(left, right, mix([late(left, 20), gain], [late(right, 60), gain], [noise(100 + trial), 1]));
        squares += (l!.lag - 20) ** 2 / trials;
        claimed += l!.sigma ** 2 / trials;
      }
      const ratio = Math.sqrt(squares / claimed);
      assert.ok(ratio > 0.5 && ratio < 1.6, `gain ${gain}: made ${Math.sqrt(squares)} of ${Math.sqrt(claimed)} samples claimed`);
    }
  });

  test('a mono program has no sides, and silence shows none', () => {
    assert.deepEqual(time(common, common, mix([late(common, 30), 0.5], [room, 0.1])), [null, null]);
    for (const found of time(left, right, room)) assert.ok(!found || found.value < 6 * found.floor, `${found?.value} over ${found?.floor}`);
  });

  test('a wrong band or block is refused', () => {
    dsp.configureXcorr(SIZE);
    assert.throws(() => dsp.sidesReset(0, 10), RangeError);
    assert.throws(() => dsp.sidesReset(1, 1025), RangeError);
    dsp.sidesReset(LOW, HIGH);
    assert.equal(dsp.sidesSolve('left'), false);
    assert.throws(() => dsp.sidesAdd(left, right, right), RangeError);
  });
});
