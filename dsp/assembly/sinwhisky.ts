// SinWhisky (R. Cecchini, 2014): circle-based interpolation. Through every three consecutive samples
// passes one circle; SinWhisky reads between samples along the arcs of the two circles that cover an
// interval and blends them with a sine window that favours each circle's centre.
//
// This kernel follows the recovered 2014 C (simpleWhisky, docs in the sinwhisky.py repository) rather
// than the later generated variant: x is scaled by the triplet's range ("aperture", unbounded), arcs are
// read at equal angle steps (y = oY + r·sin θ), and the window is the original finite one,
// sin(π(s·q + 1)/(2q + 2)) at local position s ∈ [0, 2] with q outputs per interval. The recovered
// source's defects are repaired, not reproduced: a straight or flat triplet is the line through it (the
// original dropped the line's intercept), and two samples read linearly. It reproduces the paper's page 8
// example to about 4e-6 (the paper printed single precision).
//
// Reading at start + m·step with q = 1/step and step = 1/(zoom + 1) is exactly the original's zoom; any
// other step reads the same arcs at other positions, so one kernel changes rate by any factor.
// Static buffers only, like the other kernels.

const MAX_INPUT: i32 = 8192;
const MAX_OUTPUT: i32 = 16384;
const TAU: f64 = 2 * Math.PI;

const input = memory.data(32768, 16); // f32[MAX_INPUT]
const output = memory.data(65536, 16); // f32[MAX_OUTPUT]
// Two cached triplets, 9 f64 each: line flag, y0, y2, oY, r, a0, d01, a1, d12.
const triplets = memory.data(144, 16);

@inline function f32At(base: usize, index: i32): f32 {
  return load<f32>(base + (<usize>index << 2));
}

@inline function setF32(base: usize, index: i32, value: f32): void {
  store<f32>(base + (<usize>index << 2), value);
}

@inline function field(slot: i32, index: i32): f64 {
  return load<f64>(triplets + (<usize>(slot * 9 + index) << 3));
}

@inline function setField(slot: i32, index: i32, value: f64): void {
  store<f64>(triplets + (<usize>(slot * 9 + index) << 3), value);
}

function angleOf(x: f64, y: f64, ox: f64, oy: f64, r: f64): f64 {
  let rx = (x - ox) / r;
  let ry = (y - oy) / r;
  if (rx > 1) rx = 1;
  if (rx < -1) rx = -1;
  if (ry > 1) ry = 1;
  if (ry < -1) ry = -1;
  let t = Math.acos(rx);
  if (ry < 0) t = TAU - t;
  return t;
}

/** Fits the circle through (0, y0), (a, y1), (2a, y2), a the triplet's range, into a slot. */
export function swFit(slot: i32, y0: f64, y1: f64, y2: f64): void {
  let apr = Math.abs(y0 - y1);
  if (Math.abs(y1 - y2) > apr) apr = Math.abs(y1 - y2);
  if (Math.abs(y0 - y2) > apr) apr = Math.abs(y0 - y2);
  setField(slot, 0, 1);
  setField(slot, 1, y0);
  setField(slot, 2, y2);
  if (!(apr > 0)) return;
  // In units of the aperture the shape is scale-invariant: x = 0, 1, 2.
  const a = y0 / apr;
  const b = y1 / apr;
  const c = y2 / apr;
  const det = 2 * ((b - c) * -1 + (a - b));
  if (Math.abs(det) < 1e-9) return;
  const bc = a * a - 1 - b * b;
  const cd = 1 + b * b - 4 - c * c;
  const ox = (bc * (b - c) - cd * (a - b)) / det;
  const oy = (-cd + bc) / det;
  const r = Math.sqrt(ox * ox + (a - oy) * (a - oy));
  const t0 = angleOf(0, a, ox, oy, r);
  const t1 = angleOf(1, b, ox, oy, r);
  const t2 = angleOf(2, c, ox, oy, r);
  // The original's direction of travel, and each interval's angle along it.
  const verse: f64 = t1 > t0 ? 1 : -1;
  setField(slot, 0, 0);
  setField(slot, 3, oy * apr);
  setField(slot, 4, r * apr);
  setField(slot, 5, t0);
  setField(slot, 6, verse * arc(t0, t1, verse));
  setField(slot, 7, t1);
  setField(slot, 8, verse * arc(t1, t2, verse));
}

function arc(from: f64, to: f64, verse: f64): f64 {
  if (verse > 0) {
    if (to < from) to += TAU;
    return to - from;
  }
  if (to > from) to -= TAU;
  return from - to;
}

/** A fitted triplet read at local position s ∈ [0, 2] (s = 1 is its middle sample). */
export function swEvaluate(slot: i32, s: f64): f64 {
  if (field(slot, 0) != 0) return field(slot, 1) + (field(slot, 2) - field(slot, 1)) * s * 0.5;
  const angle = s <= 1 ? field(slot, 5) + field(slot, 6) * s : field(slot, 7) + field(slot, 8) * (s - 1);
  return field(slot, 3) + field(slot, 4) * Math.sin(angle);
}

/** The original window at local position s ∈ [0, 2] with q outputs per interval. */
@inline export function swWeight(s: f64, q: f64): f64 {
  return Math.sin(Math.PI * (s * q + 1) / (2 * q + 2));
}

/**
 * The circle through (0, y0), (1, y1), (2, y2), x scaled by the range as SinWhisky does, continued by one
 * more equal angle: the value at x = 3. The rotation that took the second point to the third is applied
 * once more with a dot and a cross product, so there is no trigonometry, and the result is the same on
 * every IEEE 754 machine. A straight or flat triplet continues its line.
 */
export function swCircleNext(y0: f64, y1: f64, y2: f64): f64 {
  let apr = Math.abs(y0 - y1);
  if (Math.abs(y1 - y2) > apr) apr = Math.abs(y1 - y2);
  if (Math.abs(y0 - y2) > apr) apr = Math.abs(y0 - y2);
  if (!(apr > 0)) return y2;
  const a = y0 / apr;
  const b = y1 / apr;
  const c = y2 / apr;
  const det = 2 * ((b - c) * -1 + (a - b));
  if (Math.abs(det) < 1e-9) return 2 * y2 - y1;
  const bc = a * a - 1 - b * b;
  const cd = 1 + b * b - 4 - c * c;
  const ox = (bc * (b - c) - cd * (a - b)) / det;
  const oy = (-cd + bc) / det;
  const v1x = 1 - ox;
  const v1y = b - oy;
  const v2x = 2 - ox;
  const v2y = c - oy;
  const r2 = v1x * v1x + v1y * v1y;
  const cos = (v1x * v2x + v1y * v2y) / r2;
  const sin = (v1x * v2y - v1y * v2x) / r2;
  return (oy + sin * v2x + cos * v2y) * apr;
}

/**
 * The samples at `base` (`length` of them) read at k + t, t ∈ (0, 1), from the circles centred at k and
 * k + 1 that `swFitInterval` fitted into slots 0 and 1. The first and last intervals use the one circle
 * that covers them, and two samples read linearly.
 */
export function swInterval(base: usize, length: i32, k: i32, t: f64, q: f64): f64 {
  let sum: f64 = 0;
  let weights: f64 = 0;
  if (k >= 1 && k <= length - 2) {
    const w = swWeight(1 + t, q);
    sum += w * swEvaluate(0, 1 + t);
    weights += w;
  }
  if (k + 1 <= length - 2) {
    const w = swWeight(t, q);
    sum += w * swEvaluate(1, t);
    weights += w;
  }
  if (weights == 0) {
    const a = <f64>f32At(base, k);
    return a + (<f64>f32At(base, k + 1) - a) * t;
  }
  return sum / weights;
}

/**
 * Fits the two circles over interval [k, k + 1] of the samples at `base` into slots 0 and 1. When the
 * previous call fitted interval k − 1 (`previous`), its second circle is this interval's first, so only
 * one circle is fitted.
 */
export function swFitInterval(base: usize, length: i32, k: i32, previous: i32): void {
  if (previous == k - 1 && k >= 2 && k <= length - 2) memory.copy(triplets, triplets + 72, 72);
  else if (k >= 1 && k <= length - 2) swFit(0, <f64>f32At(base, k - 1), <f64>f32At(base, k), <f64>f32At(base, k + 1));
  if (k + 1 <= length - 2) swFit(1, <f64>f32At(base, k), <f64>f32At(base, k + 1), <f64>f32At(base, k + 2));
}

export function swInputPtr(): usize {
  return input;
}

export function swOutputPtr(): usize {
  return output;
}

export function swMaxInput(): i32 {
  return MAX_INPUT;
}

export function swMaxOutput(): i32 {
  return MAX_OUTPUT;
}

/**
 * Writes output[m] = the input (length samples) read by SinWhisky at position start + m·step, blending
 * with the window of q outputs per interval (the original's zoom + 1; pass 1/step to match the reading
 * rate). Whole positions return the samples themselves; positions outside [0, length − 1] read zero.
 * Returns false (writing nothing) for sizes beyond the buffers, a non-positive step or q, or a
 * non-finite start.
 */
export function swRead(length: i32, count: i32, start: f64, step: f64, q: f64): bool {
  if (length < 1 || length > MAX_INPUT || count < 0 || count > MAX_OUTPUT || !(step > 0) || !(q > 0) || !isFinite(start) || !isFinite(step)) {
    return false;
  }
  let cached = -2;
  for (let m = 0; m < count; m++) {
    const position = start + <f64>m * step;
    let value: f64 = 0;
    if (position >= 0 && position <= <f64>(length - 1)) {
      const k = <i32>Math.floor(position);
      const t = position - <f64>k;
      if (t == 0 || length == 1) {
        value = <f64>f32At(input, k);
      } else {
        if (k != cached) {
          swFitInterval(input, length, k, cached);
          cached = k;
        }
        value = swInterval(input, length, k, t, q);
      }
    }
    setF32(output, m, <f32>value);
  }
  return true;
}
