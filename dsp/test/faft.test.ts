// FAFT (assembly/faft.ts): the Fourier transform of SinWhisky's circle curve, checked against an
// independent reference: the same curve built in double precision here and integrated by Gauss–Legendre
// quadrature (sinwhisky.rs checks its FAFT the same way), plus what detection needs from it: tones found
// between bins and above 16 kHz, close tones, noise, the SIMD path, and validation.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Dsp } from '../src/index.ts';

let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(new URL('../build/appx-dsp.wasm', import.meta.url))));
});

// ---- the reference curve -------------------------------------------------------------------------

type Half = { kind: 'arc'; from: number; rate: number; cy: number; r: number; w: number } | { kind: 'line'; w: number };

/** The circle through (0, y0), (1, y1), (2, y2), x scaled by the range, angles unwrapped through the middle. */
function circle(y0: number, y1: number, y2: number) {
  const apr = Math.max(Math.abs(y0 - y1), Math.abs(y1 - y2), Math.abs(y0 - y2));
  if (!(apr > 0)) return undefined;
  const [a, b, c] = [y0 / apr, y1 / apr, y2 / apr];
  const det = 2 * ((b - c) * -1 + (a - b));
  if (Math.abs(det) < 1e-9) return undefined;
  const bc = a * a - 1 - b * b;
  const cd = 1 + b * b - 4 - c * c;
  const ox = (bc * (b - c) - cd * (a - b)) / det;
  const oy = (-cd + bc) / det;
  const r = Math.hypot(ox, a - oy);
  const angles = [Math.atan2(a - oy, -ox), Math.atan2(b - oy, 1 - ox), Math.atan2(c - oy, 2 - ox)];
  const tau = 2 * Math.PI;
  const wrap = (x: number) => ((x % tau) + tau) % tau;
  const direction = wrap(angles[1]! - angles[0]!) <= wrap(angles[2]! - angles[0]!) ? 1 : -1;
  const middle = angles[0]! + direction * wrap(direction * (angles[1]! - angles[0]!));
  const last = middle + direction * wrap(direction * (angles[2]! - angles[1]!));
  const cy = oy * apr;
  const radius = r * apr;
  const bound = 1e-8 * Math.max(1, Math.abs(y0), Math.abs(y1), Math.abs(y2));
  const ok = [[angles[0]!, y0], [middle, y1], [last, y2]].every(([angle, y]) => Math.abs(cy + radius * Math.sin(angle!) - y!) <= bound);
  return ok ? { cy, radius, a0: angles[0]!, a1: middle, a2: last } : undefined;
}

/** Each interval's halves, as the kernel builds them: the right half of circle n and the left of circle n + 1. */
function halves(samples: Float32Array): Half[][] {
  const y = Array.from(samples);
  const circles = y.map((_, k) => (k >= 1 && k <= y.length - 2 ? circle(y[k - 1]!, y[k]!, y[k + 1]!) : undefined));
  return y.slice(0, -1).map((_, n) => {
    const list: Array<['right' | 'left', ReturnType<typeof circle>]> = [];
    if (n >= 1 && n <= y.length - 2) list.push(['right', circles[n]]);
    if (n + 1 <= y.length - 2) list.push(['left', circles[n + 1]]);
    if (list.length === 0) return [{ kind: 'line', w: 1 }];
    return list.map(([side, c]) => c === undefined
      ? { kind: 'line' as const, w: 1 / list.length }
      : { kind: 'arc' as const, from: side === 'right' ? c.a1 : c.a0, rate: side === 'right' ? c.a2 - c.a1 : c.a1 - c.a0, cy: c.cy, r: c.radius, w: 1 / list.length });
  });
}

function evaluate(samples: Float32Array, curve: Half[][], position: number): number {
  const n = Math.min(curve.length - 1, Math.floor(position));
  const u = position - n;
  return curve[n]!.reduce((sum, half) => sum + half.w * (half.kind === 'line'
    ? samples[n]! + (samples[n + 1]! - samples[n]!) * u
    : half.cy + half.r * Math.sin(half.from + half.rate * u)), 0);
}

/** 16-point Gauss–Legendre nodes and weights on [0, 1] (Newton on the Legendre polynomial). */
const GAUSS = (() => {
  const n = 16;
  const nodes: Array<[number, number]> = [];
  for (let i = 1; i <= n; i++) {
    let x = Math.cos((Math.PI * (i - 0.25)) / (n + 0.5));
    let derivative = 0;
    for (let iteration = 0; iteration < 100; iteration++) {
      let p0 = 1;
      let p1 = x;
      for (let k = 2; k <= n; k++) [p0, p1] = [p1, ((2 * k - 1) * x * p1 - (k - 1) * p0) / k];
      derivative = (n * (x * p1 - p0)) / (x * x - 1);
      const dx = p1 / derivative;
      x -= dx;
      if (Math.abs(dx) < 1e-16) break;
    }
    nodes.push([(1 - x) / 2, 1 / ((1 - x * x) * derivative * derivative)]);
  }
  return nodes;
})();

/** ∫ y(t) w(t) e^{−iωt} dt over [0, T), normalized by the weight sum, by quadrature of the reference curve. */
function quadrature(samples: Float32Array, curve: Half[][], omega: number, hann: boolean): [number, number] {
  const duration = curve.length;
  let re = 0;
  let im = 0;
  for (let n = 0; n < duration; n++) {
    for (const [u, weight] of GAUSS) {
      const t = n + u;
      const w = hann ? 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / duration) : 1;
      const value = evaluate(samples, curve, t) * w * weight;
      re += value * Math.cos(omega * t);
      im -= value * Math.sin(omega * t);
    }
  }
  const norm = hann ? duration / 2 : duration;
  return [re / norm, im / norm];
}

/** A deterministic test signal: tones (amplitude, ω, phase) plus uniform noise of `noise` amplitude. */
function signal(length: number, tones: ReadonlyArray<readonly [number, number, number]>, noise = 0, seed = 7): Float32Array {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648 - 0.5;
  };
  return Float32Array.from({ length }, (_, k) => tones.reduce((sum, [a, w, p]) => sum + a * Math.sin(w * k + p), 0) + 2 * noise * random());
}

describe('FAFT', () => {
  test('the curve is SinWhisky\'s circles: through every sample, and the reference between them', () => {
    const samples = signal(300, [[0.6, 0.11, 0.3], [0.25, 0.93, 1.1], [0.1, 2.4, 0]], 0.01);
    assert.equal(dsp.prepareFaft(samples), 299);
    const curve = halves(samples);
    for (let k = 0; k < samples.length; k++) assert.ok(Math.abs(dsp.faftEvaluate(k) - samples[k]!) < 1e-6, `sample ${k}`);
    for (let k = 0; k < 2000; k++) {
      const position = (k * 299) / 2000 + 0.0137;
      if (position > 299) continue;
      const expected = evaluate(samples, curve, position);
      assert.ok(Math.abs(dsp.faftEvaluate(position) - expected) < 1e-9 * Math.max(1, Math.abs(expected)), `at ${position}: ${dsp.faftEvaluate(position)} vs ${expected}`);
    }
    // Flat and straight stretches are lines, and a two-sample curve is the line between them.
    const flat = Float32Array.from([1, 1, 1, 2, 3, 4, 4]);
    dsp.prepareFaft(flat);
    assert.ok(Math.abs(dsp.faftEvaluate(0.5) - 1) < 1e-12 && Math.abs(dsp.faftEvaluate(3.5) - 2.5) < 1e-9);
    dsp.prepareFaft([2, 4]);
    assert.equal(dsp.faftEvaluate(0.25), 2.5);
    assert.ok(Number.isNaN(dsp.faftEvaluate(1.5)) && Number.isNaN(dsp.faftEvaluate(-0.1)));
  });

  test('values equal the quadrature of the curve at any real frequency, rectangular and Hann', () => {
    const samples = signal(257, [[0.7, 0.3137, 0.2], [0.2, 1.7, 0.9]], 0.02, 3);
    dsp.prepareFaft(samples);
    const curve = halves(samples);
    const rates = curve.flat().flatMap((half) => (half.kind === 'arc' ? [Math.abs(half.rate)] : []));
    // DC, tiny, between bins, at an arc's own rate (resonance), above π (the curve's own content), negative.
    const omegas = [0, 1e-9, 0.04, 0.3137, 0.3137 + 0.37 * (2 * Math.PI / 256), rates[5]!, rates[40]!, 1.7, 2.9, Math.PI, 4.1, -0.8];
    for (const hann of [false, true]) {
      const values = dsp.faftValues(omegas, { hann });
      const largest = Math.max(...omegas.map((omega) => Math.hypot(...quadrature(samples, curve, omega, hann))));
      omegas.forEach((omega, k) => {
        const [re, im] = quadrature(samples, curve, omega, hann);
        const error = Math.hypot(values[2 * k]! - re, values[2 * k + 1]! - im);
        assert.ok(error < 1e-10 * largest, `${hann ? 'Hann' : 'rect'} ω ${omega}: ${error}`);
      });
    }
  });

  test('two frequencies per SIMD instruction give the same values, and a scan the same magnitudes', () => {
    const samples = signal(4096, [[0.5, 0.05, 0], [0.3, 0.71, 1], [0.1, 2.6, 2]], 0.05);
    const duration = dsp.prepareFaft(samples);
    const omegas = Array.from({ length: 333 }, (_, k) => 0.001 + k * 0.0093);
    for (const hann of [false, true]) {
      const scalar = Float64Array.from(dsp.faftValues(omegas, { hann }));
      const simd = Float64Array.from(dsp.faftValues(omegas, { hann, simd: true }));
      const largest = Math.max(...scalar.map(Math.abs));
      scalar.forEach((value, k) => assert.ok(Math.abs(value - simd[k]!) < 1e-12 * largest, `${k}: ${value} vs ${simd[k]}`));
    }
    const density = 2;
    const step = (2 * Math.PI) / duration / density;
    const grid = Array.from({ length: 700 }, (_, k) => 0.2 + k * step);
    const values = Float64Array.from(dsp.faftValues(grid, { hann: true }));
    for (const simd of [false, true]) {
      const scan = dsp.faftScan(0.2, step, grid.length, density, simd);
      grid.forEach((_, k) => assert.ok(Math.abs(scan[k]! - Math.hypot(values[2 * k]!, values[2 * k + 1]!)) < 1e-12, `${k}`));
    }
  });

  test('a unit tone reads 0.5 at its frequency, wherever it falls between bins; the curve\'s response is known', () => {
    for (const omega of [0.3137, 0.3137 + Math.PI / 512, 1.2345, 2.52]) {
      const samples = signal(1024, [[1, omega, 0.4]]);
      dsp.prepareFaft(samples);
      const [peak] = dsp.faftPeaks({ relativeFloor: 0.5 });
      assert.ok(peak && Math.abs(peak.omega - omega) < 2e-6, `${omega}: ${peak?.omega}`);
      // The curve's fundamental: 0.5 at low frequencies, less near Nyquist, by its response alone.
      if (omega < 0.4) assert.ok(Math.abs(peak!.magnitude - 0.5) < 2e-3, `${omega}: ${peak!.magnitude}`);
      assert.ok(Math.abs(peak!.amplitude - 1) < 2e-3, `${omega}: amplitude ${peak!.amplitude}`);
      assert.ok(peak!.curvature < 0);
    }
    // The response: flat at low frequencies, −0.45 dB at 1.23 rad/sample and about −4 dB at 2.52.
    assert.ok(Math.abs(dsp.faftToneGain(0.1) - 1) < 1e-3);
    assert.ok(Math.abs(20 * Math.log10(dsp.faftToneGain(1.2345)) + 0.45) < 0.02);
    assert.ok(Math.abs(20 * Math.log10(dsp.faftToneGain(2.52)) + 3.97) < 0.05);
    // Measuring it leaves the prepared curve as it was.
    const samples = signal(100, [[1, 0.2, 0]]);
    dsp.prepareFaft(samples);
    dsp.faftToneGain(1);
    assert.ok(Math.abs(dsp.faftEvaluate(50) - samples[50]!) < 1e-6 && dsp.faftDuration === 99);
  });

  test('peaks: tones between FFT bins, a near-ultrasonic pilot, and two tones a few bins apart, in noise', () => {
    // 48 kHz: 1 kHz, 3.217 kHz and a 19.25 kHz pilot over 2048 samples (bins 23.4 Hz apart), noise 40 dB down.
    const hz = (f: number) => (2 * Math.PI * f) / 48_000;
    const tones = [[0.5, hz(1_000), 0.1], [0.3, hz(3_217), 1.3], [0.2, hz(19_250), 2.2]] as const;
    dsp.prepareFaft(signal(2048, tones, 0.005, 11));
    const peaks = dsp.faftPeaks({ relativeFloor: 0.05 });
    for (const [amplitude, omega] of tones) {
      const found = peaks.find((peak) => Math.abs(peak.omega - omega) < 1e-3);
      assert.ok(found, `ω ${omega}`);
      // Within a twentieth of a bin, while an FFT's bin is ±half a bin (a 19.25 kHz pilot at 0.5 Hz).
      assert.ok(Math.abs(found.omega - omega) < (0.05 * 2 * Math.PI) / 2047, `ω ${omega}: off by ${(found.omega - omega) / (2 * Math.PI) * 48_000} Hz`);
      assert.ok(Math.abs(found.amplitude - amplitude) < 0.02 * amplitude, `amplitude ${found.amplitude} vs ${amplitude}`);
    }
    // Two tones 3 bins apart stay two peaks.
    dsp.prepareFaft(signal(1024, [[0.5, 0.6, 0], [0.4, 0.6 + (3 * 2 * Math.PI) / 1023, 0.7]]));
    assert.equal(dsp.faftPeaks({ lower: 0.5, upper: 0.7, relativeFloor: 0.3 }).length, 2);
    // A tone's Doppler: 300 ppm (0.1 m/s) on a 19 kHz pilot over 85 ms is 5.7 Hz, half a bin.
    const pilot = hz(19_000);
    dsp.prepareFaft(signal(4096, [[0.3, pilot * 1.0003, 0]], 0.003, 5));
    const [shifted] = dsp.faftPeaks({ lower: pilot * 0.99, upper: pilot * 1.01, relativeFloor: 0.5 });
    assert.ok(shifted && Math.abs(shifted.omega / pilot - 1.0003) < 3e-6, `rate ${shifted!.omega / pilot}`);
  });

  test('validation: sizes, non-finite input and frequencies, scans and peak options', () => {
    assert.throws(() => dsp.prepareFaft([1]), RangeError);
    assert.throws(() => dsp.prepareFaft(new Float32Array(dsp.maxFaftInput + 1)), RangeError);
    assert.throws(() => dsp.prepareFaft([1, Number.NaN, 2]), RangeError);
    dsp.prepareFaft(signal(64, [[1, 0.5, 0]]));
    assert.throws(() => dsp.faftValues([0.1, Number.POSITIVE_INFINITY]), RangeError);
    assert.throws(() => dsp.faftValues(new Float64Array(dsp.maxFaftQueries + 1)), RangeError);
    assert.throws(() => dsp.faftScan(0, 0.01, dsp.maxFaftQueries, 2), RangeError);
    assert.throws(() => dsp.faftScan(0, -1, 10), RangeError);
    assert.throws(() => dsp.faftPeaks({ lower: 1, upper: 0.5 }), RangeError);
    assert.throws(() => dsp.faftPeaks({ density: 0 }), RangeError);
    assert.throws(() => dsp.faftPeaks({ relativeFloor: 2 }), RangeError);
    assert.equal(dsp.faftValues([]).length, 0);
  });
});
