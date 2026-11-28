import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { Dsp } from '../src/index.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});

function sine(frames: number, cyclesPerFrame: number, amplitude: number): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => amplitude * Math.sin(2 * Math.PI * cyclesPerFrame * i));
}

/** O(n²) reference: Hann-windowed DFT magnitude in dBFS with the same scaling as the kernel. */
function referenceSpectrumDb(samples: Float32Array): number[] {
  const n = samples.length;
  const result: number[] = [];
  for (let k = 0; k <= n / 2; k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const windowed = (samples[i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
      re += windowed * Math.cos((2 * Math.PI * k * i) / n);
      im -= windowed * Math.sin((2 * Math.PI * k * i) / n);
    }
    let amplitude = (Math.hypot(re, im) * 4) / n;
    if (k === 0 || k === n / 2) amplitude *= 0.5;
    result.push(amplitude <= 1e-6 ? -120 : 20 * Math.log10(amplitude));
  }
  return result;
}

describe('FFT spectrum', () => {
  test('matches a naive DFT for a two-tone signal', () => {
    const n = 256;
    const { input, spectrum } = dsp.configureFft(n);
    const signal = sine(n, 10 / n, 0.5).map((v, i) => v + 0.25 * Math.cos((2 * Math.PI * 37.3 * i) / n));
    input.set(signal);
    dsp.computeSpectrum();
    const reference = referenceSpectrumDb(signal);
    for (let k = 0; k < reference.length; k++) {
      if ((reference[k] ?? -120) > -80) {
        assert.ok(Math.abs((spectrum[k] ?? 0) - (reference[k] ?? 0)) < 0.01, `bin ${k}: ${spectrum[k]} vs ${reference[k]}`);
      }
    }
  });

  test('a bin-centred full-scale sine reads 0 dBFS; half scale reads −6.02 dBFS', () => {
    const n = 2048;
    const { input, spectrum } = dsp.configureFft(n);
    for (const [amplitude, expectedDb] of [[1, 0], [0.5, -6.0206]] as const) {
      input.set(sine(n, 43 / n, amplitude));
      dsp.computeSpectrum();
      const peakBin = spectrum.indexOf(Math.max(...spectrum));
      assert.equal(peakBin, 43);
      assert.ok(Math.abs((spectrum[43] ?? 0) - expectedDb) < 0.01, `${spectrum[43]} dB`);
    }
  });

  test('silence reads the −120 dB floor', () => {
    const { input, spectrum } = dsp.configureFft(64);
    input.fill(0);
    dsp.computeSpectrum();
    assert.ok(spectrum.every((value) => value === -120));
  });

  test('rejects sizes that are not supported powers of two', () => {
    for (const size of [0, 8, 100, 16384]) {
      assert.throws(() => dsp.configureFft(size), RangeError, String(size));
    }
    assert.equal(dsp.minFftSize, 16);
    assert.equal(dsp.maxFftSize, 8192);
  });
});

describe('level meter', () => {
  test('peak and RMS of a full-scale sine, across several kernel blocks', () => {
    const frames = 48_000;
    const level = dsp.analyzeLevel(sine(frames, 1000 / 48_000, 1));
    assert.ok(Math.abs(level.peak - 1) < 1e-4);
    assert.ok(Math.abs(Math.sqrt(level.sumSquares / frames) - Math.SQRT1_2) < 1e-4);
  });

  test('linearToDb converts and floors', () => {
    assert.equal(dsp.linearToDb(1), 0);
    assert.ok(Math.abs(dsp.linearToDb(0.5) + 6.0206) < 1e-4);
    assert.equal(dsp.linearToDb(0), -120);
  });
});
