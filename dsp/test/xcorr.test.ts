import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { Dsp } from '../src/index.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(new URL('../build/projx-dsp.wasm', import.meta.url)));
});

/** Deterministic PRNG (mulberry32) and a Box–Muller Gaussian on top of it. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(next: () => number): () => number {
  return () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
}

/** Hann-tapered linear chirp from f0 to f1 Hz over `length` samples, evaluated at fractional sample t. */
function chirp(t: number, length: number, f0: number, f1: number, fs: number): number {
  if (t < 0 || t > length) return 0;
  const phase = 2 * Math.PI * ((f0 / fs) * t + ((f1 - f0) / (2 * fs * length)) * t * t);
  return (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / length)) * Math.sin(phase);
}

/**
 * O(n²) reference: analytic band-limited circular correlation envelope, with the kernel's scaling.
 * Returns |Σ_{k∈band} C_k e^{2πikl/n}| · scale, where C = X·conj(R) (whitened when phat).
 */
function referenceEnvelope(x: Float32Array, r: Float32Array, low: number, high: number, phat: boolean): number[] {
  const n = x.length;
  const dft = (signal: Float32Array, k: number): [number, number] => {
    let re = 0;
    let im = 0;
    for (let t = 0; t < n; t++) {
      re += (signal[t] ?? 0) * Math.cos((2 * Math.PI * k * t) / n);
      im -= (signal[t] ?? 0) * Math.sin((2 * Math.PI * k * t) / n);
    }
    return [re, im];
  };
  const bins: Array<[number, number, number]> = [];
  let energy = 0;
  for (let k = low; k <= high; k++) {
    const [xr, xi] = dft(x, k);
    const [rr, ri] = dft(r, k);
    energy += rr * rr + ri * ri;
    let cr = xr * rr + xi * ri;
    let ci = xi * rr - xr * ri;
    if (phat) {
      const magnitude = Math.hypot(cr, ci) + 1e-30;
      cr /= magnitude;
      ci /= magnitude;
    }
    bins.push([k, cr, ci]);
  }
  energy = (2 * energy) / n;
  const scale = phat ? 1 / bins.length : 2 / (n * energy);
  return Array.from({ length: n }, (_, l) => {
    let re = 0;
    let im = 0;
    for (const [k, cr, ci] of bins) {
      const angle = (2 * Math.PI * k * l) / n;
      re += cr * Math.cos(angle) - ci * Math.sin(angle);
      im += cr * Math.sin(angle) + ci * Math.cos(angle);
    }
    return Math.hypot(re, im) * scale;
  });
}

describe('band-limited cross-correlation', () => {
  test('matches an O(n²) reference in plain and PHAT modes', () => {
    const n = 256;
    const noise = gaussian(random(7));
    const probe = Float32Array.from({ length: 64 }, () => noise());
    const padded = new Float32Array(n);
    padded.set(probe);
    const recording = Float32Array.from({ length: n }, () => noise());
    const { input, output } = dsp.configureXcorr(n);
    for (const phat of [false, true]) {
      input.set(probe);
      dsp.setXcorrReference(probe.length, 10, 60);
      input.set(recording);
      dsp.computeXcorr(phat);
      const reference = referenceEnvelope(recording, padded, 10, 60, phat);
      for (let l = 0; l < n; l++) {
        assert.ok(Math.abs((output[l] ?? 0) - (reference[l] ?? 0)) < 1e-3 * Math.max(1, Math.abs(reference[l] ?? 0)),
          `phat=${phat} lag ${l}: ${output[l]} vs ${reference[l]}`);
      }
    }
  });

  test('finds a fractional delay of a near-ultrasonic chirp in noise and reads its gain', () => {
    const fs = 48_000;
    const n = 4096;
    const length = 1024;
    const delay = 1234.37;
    const gain = 0.3;
    const noise = gaussian(random(11));
    const { input, output } = dsp.configureXcorr(n);
    for (let i = 0; i < length; i++) input[i] = chirp(i, length, 18_000, 20_000, fs);
    const energy = dsp.setXcorrReference(length, Math.floor((18_000 * n) / fs), Math.ceil((20_000 * n) / fs));
    assert.ok(energy > 0);
    for (let i = 0; i < n; i++) input[i] = gain * chirp(i - delay, length, 18_000, 20_000, fs) + 0.02 * noise();

    dsp.computeXcorr(true);
    const valid = n - length + 1;
    const strongest = dsp.xcorrMax(0, valid);
    const arrival = dsp.xcorrFirstPeak(0, valid, 0.5 * strongest);
    assert.ok(arrival, 'no peak');
    // A 2 kHz-wide probe gives a ~24-sample envelope; within 1 sample is 7 mm of range at 48 kHz,
    // far inside the < 1 ms (34 cm) calibration target.
    assert.ok(Math.abs(arrival.lag - delay) < 1, `lag ${arrival.lag}`);
    assert.ok(arrival.value > 0.5, `PHAT peak ${arrival.value}`);

    dsp.computeXcorr(false);
    const level = output[Math.round(arrival.lag)] ?? 0;
    assert.ok(Math.abs(level - gain) < 0.05 * gain, `gain ${level}`);
  });

  test('picks the direct path ahead of a louder, later echo', () => {
    const fs = 48_000;
    const n = 4096;
    const length = 1024;
    const { input } = dsp.configureXcorr(n);
    for (let i = 0; i < length; i++) input[i] = chirp(i, length, 18_000, 20_000, fs);
    dsp.setXcorrReference(length, 1536, 1707);
    for (let i = 0; i < n; i++) {
      input[i] = 0.2 * chirp(i - 1000.5, length, 18_000, 20_000, fs) + 0.4 * chirp(i - 1300, length, 18_000, 20_000, fs);
    }
    dsp.computeXcorr(true);
    const valid = n - length + 1;
    // PHAT whitening compresses a weaker early arrival (here about 0.26 of the echo's peak for a true
    // gain ratio of 0.5), so the first-arrival threshold must sit well below one half.
    const arrival = dsp.xcorrFirstPeak(0, valid, 0.2 * dsp.xcorrMax(0, valid));
    assert.ok(arrival && Math.abs(arrival.lag - 1000.5) < 2, `lag ${arrival?.lag}`);
  });

  test('the matched filter lifts a probe buried 4 dB under band noise clear of the noise floor', () => {
    const fs = 48_000;
    const n = 8192;
    const length = 2400;
    const noise = gaussian(random(5));
    const { input } = dsp.configureXcorr(n);
    for (let i = 0; i < length; i++) input[i] = chirp(i, length, 18_000, 20_000, fs);
    dsp.setXcorrReference(length, 3072, 3414);
    // Probe RMS = 0.433·0.02 ≈ 0.0087; white noise σ = 0.05 leaves 0.05/√12 ≈ 0.0144 RMS inside the
    // 2 kHz band (−4.4 dB SNR). The 100× time-bandwidth product adds 20 dB.
    for (let i = 0; i < n; i++) input[i] = 0.02 * chirp(i - 3000.25, length, 18_000, 20_000, fs) + 0.05 * noise();
    dsp.computeXcorr(false);
    const valid = n - length + 1;
    const floor = dsp.xcorrMean(0, valid);
    // 4.5× the mean of a Rayleigh envelope keeps false alarms rare over a whole recording window.
    const peak = dsp.xcorrFirstPeak(0, valid, 4.5 * floor);
    assert.ok(peak && Math.abs(peak.lag - 3000.25) < 2, `lag ${peak?.lag}, floor ${floor}`);
    assert.ok(Math.abs(peak.value - 0.02) < 0.004, `gain ${peak.value}`);
  });

  test('the reference bank matches single-reference correlation, one forward transform per block', () => {
    const fs = 48_000;
    const n = 4096;
    const length = 1024;
    const low = Math.floor((17_000 * n) / fs);
    const high = Math.ceil((20_000 * n) / fs);
    const bands: Array<[number, number]> = [[17_000, 18_500], [18_500, 20_000], [17_000, 20_000]];
    const noise = gaussian(random(3));
    const recording = Float32Array.from({ length: n }, (_, i) =>
      0.3 * chirp(i - 700.4, length, 17_000, 18_500, fs) + 0.1 * chirp(i - 1900, length, 18_500, 20_000, fs) + 0.01 * noise());
    const { input, output } = dsp.configureXcorr(n);

    // Single-reference results, each with its reference loaded over the same band.
    const expected: Float32Array[][] = [];
    for (const [f0, f1] of bands) {
      const perMode: Float32Array[] = [];
      for (const phat of [false, true]) {
        for (let i = 0; i < length; i++) input[i] = chirp(i, length, f0, f1, fs);
        dsp.setXcorrReference(length, low, high);
        input.set(recording);
        dsp.computeXcorr(phat);
        perMode.push(Float32Array.from(output));
      }
      expected.push(perMode);
    }

    dsp.setXcorrBand(low, high);
    for (const [index, [f0, f1]] of bands.entries()) {
      for (let i = 0; i < length; i++) input[i] = chirp(i, length, f0, f1, fs);
      assert.equal(dsp.addXcorrBankReference(length).slot, index);
    }
    assert.equal(dsp.xcorrBankCount, bands.length);
    input.set(recording);
    dsp.transformXcorrBlock();
    for (const [index, perMode] of expected.entries()) {
      for (const [mode, phat] of [false, true].entries()) {
        dsp.computeXcorrBank(index, phat);
        assert.deepEqual(Float32Array.from(output), perMode[mode], `reference ${index}, phat=${phat}`);
      }
    }
    // Each coded chirp finds its own copy, and reads its gain.
    dsp.computeXcorrBank(0, false);
    assert.ok(Math.abs(dsp.xcorrFirstPeak(0, n - length + 1, 0.15)!.lag - 700.4) < 1);
    dsp.computeXcorrBank(1, false);
    const second = dsp.xcorrFirstPeak(0, n - length + 1, 0.05)!;
    assert.ok(Math.abs(second.lag - 1900) < 1 && Math.abs(second.value - 0.1) < 0.01, JSON.stringify(second));
  });

  test('the reference bank has fixed limits', () => {
    const { slots, bins } = dsp.xcorrBankLimits;
    assert.deepEqual({ slots, bins }, { slots: 16, bins: 512 });
    const { input } = dsp.configureXcorr(1024);
    assert.equal(dsp.xcorrBankCount, 0);
    assert.throws(() => dsp.addXcorrBankReference(64), RangeError, 'no band set');
    assert.throws(() => dsp.setXcorrBand(0, 10), RangeError);
    assert.throws(() => dsp.setXcorrBand(10, 512), RangeError);
    dsp.setXcorrBand(10, 200);
    input.fill(0.5, 0, 64);
    for (let slot = 0; slot < slots; slot++) dsp.addXcorrBankReference(64);
    assert.throws(() => dsp.addXcorrBankReference(64), RangeError, 'bank full');
    assert.throws(() => dsp.computeXcorrBank(slots, false), RangeError);
    dsp.setXcorrBand(10, 200);
    assert.equal(dsp.xcorrBankCount, 0);
  });

  test('rejects unsupported sizes and bands', () => {
    for (const size of [0, 128, 1000, 16_384]) {
      assert.throws(() => dsp.configureXcorr(size), RangeError, String(size));
    }
    assert.equal(dsp.minXcorrSize, 256);
    assert.equal(dsp.maxXcorrSize, 8192);
    dsp.configureXcorr(256);
    assert.throws(() => dsp.setXcorrReference(0, 1, 10), RangeError);
    assert.throws(() => dsp.setXcorrReference(64, 0, 10), RangeError);
    assert.throws(() => dsp.setXcorrReference(64, 20, 10), RangeError);
    assert.throws(() => dsp.setXcorrReference(64, 1, 128), RangeError);
  });
});
