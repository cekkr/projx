// The equalizer and codec experiment's bench (src/experiments/eq-codec-bench.ts): its conventional
// references behave as their textbooks say, its metrics measure what they claim, and the component
// equalizer keeps a tone near an edge in its band where they do not.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { biquad, edgeLeakage, fft, linkwitzRiley, logSpectralDistance, noise, peaking, relativeError, snr, spectralMask, toneAmplitude } from '../src/experiments/eq-codec-bench.ts';

let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

describe('equalizer and codec bench', () => {
  test('the FFT inverts itself and finds a bin-centred tone', () => {
    const re = Float64Array.from({ length: 64 }, (_, t) => Math.cos((2 * Math.PI * 5 * t) / 64));
    const im = new Float64Array(64);
    fft(re, im);
    assert.ok(Math.abs(re[5]! - 32) < 1e-9 && Math.abs(re[59]! - 32) < 1e-9 && Math.abs(re[6]!) < 1e-9);
    fft(re, im, true);
    assert.ok(Math.abs(re[1]! - Math.cos((2 * Math.PI * 5) / 64)) < 1e-12);
  });

  test('Linkwitz–Riley bands sum to an allpass: flat in level, not the input', () => {
    const random = noise(3);
    const x = Float64Array.from({ length: 1 << 14 }, () => random());
    const edges = [0.05, 0.3];
    const { bands } = linkwitzRiley(x, edges);
    const sum = x.map((_, i) => bands.reduce((s, b) => s + b[i]!, 0));
    // Level: a tone keeps its amplitude through the sum (an allpass)...
    for (const omega of [0.01, 0.05, 0.12, 0.3, 1.2]) {
      const tone = Float64Array.from({ length: 1 << 14 }, (_, t) => Math.sin(omega * t));
      const out = linkwitzRiley(tone, edges).bands.reduce((s, b) => s.map((v, i) => v + b[i]!), new Float64Array(tone.length));
      assert.ok(Math.abs(toneAmplitude(out, omega, 4096, 16_000) - 1) < 1e-3, `ω ${omega}`);
    }
    // ...but its phase moves, so the sum is not the input.
    assert.ok(relativeError(x, sum) > 0.1);
  });

  test('the spectral mask is complete, and splits a tone near an edge', () => {
    const random = noise(5);
    const x = Float64Array.from({ length: 20_000 }, (_, t) => 0.5 * Math.sin(0.1 * t) + 0.1 * random());
    const { bands } = spectralMask(x, [0.1 + (0.3 * 2 * Math.PI) / 2048]);
    assert.ok(relativeError(x, x.map((_, i) => bands[0]![i]! + bands[1]![i]!)) < 1e-12);
    assert.ok(toneAmplitude(bands[1]!, 0.1, 4096, 16_000) > 0.01, 'the kernel leaks across the edge');
  });

  test('RBJ peaking: its gain at the centre, unity far away', () => {
    const omega = 0.2;
    for (const [at, gain] of [[0.2, 6], [0.01, 0], [2, 0]] as const) {
      const tone = Float64Array.from({ length: 20_000 }, (_, t) => Math.sin(at * t));
      const out = biquad(tone, peaking(omega, 6, 1));
      assert.ok(Math.abs(20 * Math.log10(toneAmplitude(out, at, 4096, 16_000)) - gain) < 0.05, `ω ${at}`);
    }
  });

  test('metrics: SNR and log-spectral distance of a known error', () => {
    const random = noise(9);
    const x = Float64Array.from({ length: 1 << 15 }, (_, t) => Math.sin(0.05 * t) + 0.3 * random());
    const y = x.map((v) => v * 1.01);
    assert.ok(Math.abs(snr(x, y) - 40) < 0.01);
    assert.equal(snr(x, x), Infinity);
    assert.ok(logSpectralDistance(x, y, 44_100) < 0.2 && logSpectralDistance(x, x.map((v) => 2 * v), 44_100) > 5);
  });

  test('a tone near an edge: the component equalizer keeps it, the crossovers split it', () => {
    const [component, , butterworth, lr, mask] = edgeLeakage(dsp, 0.14, [-0.5, 1], 0.6);
    for (const leak of component!.leakDb) assert.ok(leak < -60, `component ${leak}`);
    for (const row of [butterworth!, lr!]) for (const leak of row.leakDb) assert.ok(leak > -15, `${row.method} ${leak}`);
    assert.ok(mask!.leakDb[0]! > -60, 'masking leaks half a bin from the edge');
  });
});
