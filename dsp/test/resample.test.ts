import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { Dsp } from '../src/index.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});

const fs = 48_000;

/** Largest error against `expected` over n in [from, to), relative to a unit-amplitude signal. */
function worstError(actual: Float32Array, expected: (n: number) => number, from: number, to: number): number {
  let worst = 0;
  for (let n = from; n < to; n++) worst = Math.max(worst, Math.abs((actual[n] ?? 0) - expected(n)));
  return worst;
}

describe('band-limited resampling', () => {
  test('whole-sample positions at step 1 copy the input exactly', () => {
    const { input } = dsp.resampler;
    for (let i = 0; i < 1000; i++) input[i] = Math.sin(i * 0.731) * 0.8;
    const output = dsp.resample(1000, 900, 50, 1);
    assert.ok(worstError(output, (n) => Math.fround(Math.sin((n + 50) * 0.731) * 0.8), 0, 900) < 1e-6);
  });

  test('reads a fractional position of a sine up to 21 kHz within −60 dB', () => {
    const { input, halfTaps } = dsp.resampler;
    for (const frequency of [1_000, 12_000, 19_000, 21_000]) {
      const signal = (t: number) => Math.sin((2 * Math.PI * frequency * t) / fs + 0.3);
      for (let i = 0; i < 4000; i++) input[i] = signal(i);
      const output = dsp.resample(4000, 3000, 400.37, 1);
      const error = worstError(output, (n) => signal(400.37 + n), 0, 3000);
      assert.ok(error < 1e-3, `${frequency} Hz: ${20 * Math.log10(error)} dB`);
      assert.equal(halfTaps, 32);
    }
  });

  test('warping by the rate a moving source compressed a chirp restores it, across chunk edges', () => {
    // A 17.6–20 kHz chirp heard from a source approaching at 1.5 m/s arrives compressed by 1 + v/c.
    const rate = 1 + 1.5 / 343;
    const chirp = (t: number) => (t < 0 || t > 0.3 ? 0 : Math.sin(2 * Math.PI * (17_600 * t + 4_000 * t * t)));
    const received = Float32Array.from({ length: 20_000 }, (_, n) => chirp((n / fs) * rate));
    const restored = dsp.warp(received, 1 / rate);
    assert.equal(restored.length, Math.floor((received.length - 1) * rate) + 1);
    // Away from the signal's own start and end (where it switches on abruptly), within −60 dB.
    const error = worstError(restored, (n) => chirp(n / fs), 100, Math.floor(0.3 * fs) - 100);
    assert.ok(error < 1e-3, `${20 * Math.log10(error)} dB`);
    // And past the signal, silence.
    assert.ok(worstError(restored, () => 0, Math.floor(0.3 * fs) + 100, restored.length) < 1e-3);
  });

  test('positions outside the input read zeros', () => {
    const { input } = dsp.resampler;
    input.fill(1, 0, 200);
    const output = dsp.resample(200, 100, -500, 1);
    assert.ok(worstError(output, () => 0, 0, 100) === 0);
  });

  test('rejects oversized blocks and steps that would alias', () => {
    const { input, output } = dsp.resampler;
    assert.throws(() => dsp.resample(input.length + 1, 10, 0, 1), RangeError);
    assert.throws(() => dsp.resample(100, output.length + 1, 0, 1), RangeError);
    assert.throws(() => dsp.resample(100, 10, 0, 1.06), RangeError);
    assert.throws(() => dsp.resample(100, 10, 0, 0.4), RangeError);
    assert.throws(() => dsp.resample(100, 10, Number.NaN, 1), RangeError);
    assert.doesNotThrow(() => dsp.resample(100, 10, 0, 44_100 / 48_000));
  });
});
