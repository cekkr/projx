// Times a stereo program's two sides in one recording (docs/PROTOCOL.md §11.2). The left and the right
// loudspeaker play signals the receiver knows but that resemble each other, so correlating with each alone
// mixes the two up. Per frequency, over many Hann-windowed blocks, this removes from the recording and from
// one side what the other explains, and keeps the phase of what is left. A frequency weighs by the partial
// coherence: nothing where the sides are the same or noise covers them. The maximum-likelihood weight,
// C²/(1 − C²), is more precise in theory, but lets a few held notes dominate, whose sidelobes then pass for
// arrivals. Shares xcorr.ts's transform, input and output.

import { bitReverseInPlace, butterflies, f32At, im, input, loadInput, output, re, setF32, xcorrSize } from './xcorr';

const MAX_BINS: i32 = 1024;
/** Spectra of the current block: left, right, capture. */
const blocks = memory.data(49152, 16); // f64[3 × 2 × MAX_BINS]
/** Per bin: |L|², |R|², |Y|², L*R, L*Y, R*Y (complex). */
const sums = memory.data(73728, 16); // f64[9 × MAX_BINS]
const FIELDS: i32 = 9;
/** A Hann window spreads each bin's noise over 1.5 of them. */
const HANN_BINS: f64 = 1.5;

let bandLow: i32 = 0;
let bins: i32 = 0;
let blockCount: i32 = 0;
/** Spread of the last side's frequencies about their mean: weighted, and weighted by the square. */
let spread: f64 = 0;
let squareSpread: f64 = 0;

@inline function sum(bin: i32, field: i32): f64 {
  return load<f64>(sums + (<usize>(bin * FIELDS + field) << 3));
}

@inline function add(bin: i32, field: i32, value: f64): void {
  store<f64>(sums + (<usize>(bin * FIELDS + field) << 3), sum(bin, field) + value);
}

@inline function block(signal: i32, bin: i32, part: i32): f64 {
  return load<f64>(blocks + (<usize>((signal * MAX_BINS + bin) * 2 + part) << 3));
}

/** Starts a measurement over bins low..high of the configured transform. False for an invalid band. */
export function sidesInit(low: i32, high: i32): bool {
  if (low < 1 || high < low || high >= xcorrSize() >> 1 || high - low + 1 > MAX_BINS) return false;
  bandLow = low;
  bins = high - low + 1;
  blockCount = 0;
  spread = 0;
  memory.fill(sums, 0, <usize>(bins * FIELDS) << 3);
  return true;
}

/** Windows and transforms input[0..n) as the block's left (0), right (1) or captured (2) signal. The capture completes it. */
export function sidesAdd(signal: i32): void {
  const n = xcorrSize();
  if (bins == 0 || signal < 0 || signal > 2) return;
  const step = 2.0 * Math.PI / <f64>n;
  for (let i = 0; i < n; i++) setF32(input, i, <f32>(<f64>f32At(input, i) * (0.5 - 0.5 * Math.cos(step * <f64>i))));
  loadInput();
  butterflies(false);
  for (let b = 0; b < bins; b++) {
    const at = blocks + (<usize>((signal * MAX_BINS + b) * 2) << 3);
    store<f64>(at, <f64>f32At(re, bandLow + b));
    store<f64>(at + 8, <f64>f32At(im, bandLow + b));
  }
  if (signal < 2) return;
  blockCount++;
  for (let b = 0; b < bins; b++) {
    const lr = block(0, b, 0), li = block(0, b, 1);
    const rr = block(1, b, 0), ri = block(1, b, 1);
    const yr = block(2, b, 0), yi = block(2, b, 1);
    add(b, 0, lr * lr + li * li);
    add(b, 1, rr * rr + ri * ri);
    add(b, 2, yr * yr + yi * yi);
    add(b, 3, lr * rr + li * ri);
    add(b, 4, lr * ri - li * rr);
    add(b, 5, lr * yr + li * yi);
    add(b, 6, lr * yi - li * yr);
    add(b, 7, rr * yr + ri * yi);
    add(b, 8, rr * yi - ri * yr);
  }
}

/**
 * Writes one side's arrivals (0 left, 1 right) to the output: the envelope by lag, with lag 0 at n/2, where a
 * single clean arrival peaks at 1. Returns false when no frequency tells the side from the other.
 */
export function sidesSolve(side: i32): bool {
  const n = xcorrSize();
  spread = 0;
  for (let k = 0; k < n; k++) {
    setF32(re, k, 0);
    setF32(im, k, 0);
    setF32(output, k, 0);
  }
  if (bins == 0 || side < 0 || side > 1 || blockCount < 4) return false;
  const other = 1 - side;
  const bias = 1.0 / <f64>blockCount;
  const omega = 2.0 * Math.PI / <f64>n;
  let total: f64 = 0, first: f64 = 0, second: f64 = 0;
  let total2: f64 = 0, first2: f64 = 0, second2: f64 = 0;
  for (let b = 0; b < bins; b++) {
    const own = sum(b, side), rest = sum(b, other), heard = sum(b, 2);
    if (!(own > 0 && rest > 0 && heard > 0)) continue;
    // conj(own)·other, conj(own)·capture and conj(other)·capture.
    const xr = sum(b, 3), xi = side == 0 ? sum(b, 4) : -sum(b, 4);
    const pr = sum(b, 5 + 2 * side), pi = sum(b, 6 + 2 * side);
    const qr = sum(b, 5 + 2 * other), qi = sum(b, 6 + 2 * other);
    const cr = pr - (xr * qr - xi * qi) / rest;
    const ci = pi - (xr * qi + xi * qr) / rest;
    const ownLeft = own - (xr * xr + xi * xi) / rest;
    const heardLeft = heard - (qr * qr + qi * qi) / rest;
    // What rounding leaves of a side the other explains entirely is not a signal.
    if (!(ownLeft > 1e-6 * own && heardLeft > 1e-9 * heard)) continue;
    const power = cr * cr + ci * ci;
    // Squared coherence, less what noise alone shows over this many blocks.
    const coherence = (power / (ownLeft * heardLeft) - bias) / (1.0 - bias);
    if (!(coherence > 0)) continue;
    const weight = Math.sqrt(coherence);
    const scale = (b + bandLow) & 1 ? -weight / Math.sqrt(power) : weight / Math.sqrt(power);
    setF32(re, bandLow + b, <f32>(cr * scale));
    setF32(im, bandLow + b, <f32>(ci * scale));
    const w = omega * <f64>(bandLow + b);
    total += weight;
    first += weight * w;
    second += weight * w * w;
    total2 += weight * weight;
    first2 += weight * weight * w;
    second2 += weight * weight * w * w;
  }
  if (!(total > 0)) return false;
  bitReverseInPlace();
  butterflies(true);
  for (let l = 0; l < n; l++) {
    const r = <f64>f32At(re, l), m = <f64>f32At(im, l);
    setF32(output, l, <f32>(Math.sqrt(r * r + m * m) / total));
  }
  const mean = first / total;
  spread = second - first * mean;
  squareSpread = second2 - 2 * mean * first2 + mean * mean * total2;
  return true;
}

/**
 * Standard deviation, in samples, of an arrival found with this `value` on the last side's envelope. The value
 * is how well the frequencies agree there, which gives their phase errors (normal, so that the mean cosine is
 * the value). A noisy measurement so reports the error it makes, though its weights are noisy too.
 */
export function sidesSigma(value: f64): f64 {
  if (!(spread > 0 && value > 0)) return Infinity;
  const v = Math.min(value, 1);
  const power = v * v;
  return Math.sqrt(HANN_BINS * squareSpread * (1 - power * power) / 2) / (v * spread);
}
