// Radix-2 FFT producing a Hann-windowed magnitude spectrum in dBFS.
// All buffers are static data segments: no allocation and no memory growth, so JS views over
// `memory.buffer` stay valid for the lifetime of the instance.

import { linearToDb } from './db';

const MIN_LOG2: i32 = 4;
const MAX_LOG2: i32 = 13; // 8192 points

// Byte sizes are literals because memory.data needs compile-time constants (8192 × 4 bytes).
const input = memory.data(32768, 16); // f32[n]    time-domain samples written by the caller
const window = memory.data(32768, 16); // f32[n]   periodic Hann window
const bitReversed = memory.data(32768, 16); // i32[n]
const re = memory.data(32768, 16); // f32[n]       working buffers
const im = memory.data(32768, 16); // f32[n]
const cosTable = memory.data(16384, 16); // f32[n/2]
const sinTable = memory.data(16384, 16); // f32[n/2]
const spectrum = memory.data(16388, 16); // f32[n/2 + 1] dBFS per bin

let size: i32 = 0;

@inline function f32At(base: usize, index: i32): f32 {
  return load<f32>(base + (<usize>index << 2));
}

@inline function setF32(base: usize, index: i32, value: f32): void {
  store<f32>(base + (<usize>index << 2), value);
}

export function fftMinLog2(): i32 {
  return MIN_LOG2;
}

export function fftMaxLog2(): i32 {
  return MAX_LOG2;
}

/** Current transform size in points, or 0 before a successful fftInit. */
export function fftSize(): i32 {
  return size;
}

export function fftInputPtr(): usize {
  return input;
}

export function fftSpectrumPtr(): usize {
  return spectrum;
}

/** Prepares window, twiddle and bit-reversal tables for 2^log2 points. Returns false if out of range. */
export function fftInit(log2: i32): bool {
  if (log2 < MIN_LOG2 || log2 > MAX_LOG2) {
    return false;
  }
  const n = 1 << log2;
  for (let i = 0; i < n; i++) {
    setF32(window, i, <f32>(0.5 - 0.5 * Math.cos((2.0 * Math.PI * <f64>i) / <f64>n)));
    let reversed = 0;
    let bits = i;
    for (let b = 0; b < log2; b++) {
      reversed = (reversed << 1) | (bits & 1);
      bits >>= 1;
    }
    store<i32>(bitReversed + (<usize>i << 2), reversed);
  }
  for (let k = 0; k < n >> 1; k++) {
    const angle = (2.0 * Math.PI * <f64>k) / <f64>n;
    setF32(cosTable, k, <f32>Math.cos(angle));
    setF32(sinTable, k, <f32>Math.sin(angle));
  }
  size = n;
  return true;
}

/**
 * Windows the input, transforms it, and writes n/2 + 1 bins of dBFS to the spectrum buffer.
 * A full-scale sine centred on a bin reads 0 dBFS (Hann coherent gain is compensated).
 */
export function fftSpectrumDb(): void {
  const n = size;
  if (n == 0) {
    return;
  }

  for (let i = 0; i < n; i++) {
    const target = load<i32>(bitReversed + (<usize>i << 2));
    setF32(re, target, f32At(input, i) * f32At(window, i));
    setF32(im, target, 0);
  }

  for (let length = 2; length <= n; length <<= 1) {
    const half = length >> 1;
    const stride = n / length;
    for (let start = 0; start < n; start += length) {
      for (let j = 0; j < half; j++) {
        const c = f32At(cosTable, j * stride);
        const s = f32At(sinTable, j * stride);
        const a = start + j;
        const b = a + half;
        const br = f32At(re, b);
        const bi = f32At(im, b);
        // (br + i·bi) · e^(−iθ) = (br·c + bi·s) + i·(bi·c − br·s)
        const tr = br * c + bi * s;
        const ti = bi * c - br * s;
        const ar = f32At(re, a);
        const ai = f32At(im, a);
        setF32(re, b, ar - tr);
        setF32(im, b, ai - ti);
        setF32(re, a, ar + tr);
        setF32(im, a, ai + ti);
      }
    }
  }

  // Amplitude of a bin-centred sine: |X[k]| · 4 / n (2/n for one-sided, ×2 for Hann gain 0.5).
  const scale: f64 = 4.0 / <f64>n;
  const nyquist = n >> 1;
  for (let k = 0; k <= nyquist; k++) {
    const real = <f64>f32At(re, k);
    const imag = <f64>f32At(im, k);
    let amplitude = Math.sqrt(real * real + imag * imag) * scale;
    if (k == 0 || k == nyquist) {
      amplitude *= 0.5; // DC and Nyquist are not mirrored
    }
    setF32(spectrum, k, <f32>linearToDb(amplitude));
  }
}
