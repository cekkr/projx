// Band-limited cross-correlation of a recording block against a known probe, for acoustic
// calibration (docs/PROTOCOL.md §7): GCC-PHAT for robust arrival detection, or a plain matched filter
// whose peak reads the probe's gain. Static buffers only, like fft.ts, so memory never grows.

const MIN_LOG2: i32 = 8;
const MAX_LOG2: i32 = 13; // 8192 points

// Byte sizes are literals because memory.data needs compile-time constants (8192 × 4 bytes).
const input = memory.data(32768, 16); // f32[n]   caller-written samples (reference or recording block)
const refRe = memory.data(32768, 16); // f32[n]   reference spectrum
const refIm = memory.data(32768, 16); // f32[n]
const re = memory.data(32768, 16); // f32[n]      working buffers
const im = memory.data(32768, 16); // f32[n]
const output = memory.data(32768, 16); // f32[n]  correlation by lag
const bitReversed = memory.data(32768, 16); // i32[n]
const cosTable = memory.data(16384, 16); // f32[n/2]
const sinTable = memory.data(16384, 16); // f32[n/2]

let size: i32 = 0;
let bandLow: i32 = 0;
let bandHigh: i32 = 0;
let referenceEnergy: f64 = 0;
let peakValue: f64 = 0;

@inline function f32At(base: usize, index: i32): f32 {
  return load<f32>(base + (<usize>index << 2));
}

@inline function setF32(base: usize, index: i32, value: f32): void {
  store<f32>(base + (<usize>index << 2), value);
}

export function xcorrMinLog2(): i32 {
  return MIN_LOG2;
}

export function xcorrMaxLog2(): i32 {
  return MAX_LOG2;
}

export function xcorrSize(): i32 {
  return size;
}

export function xcorrInputPtr(): usize {
  return input;
}

export function xcorrOutputPtr(): usize {
  return output;
}

/** Value of the peak found by the last xcorrFirstPeak call. */
export function xcorrPeakValue(): f64 {
  return peakValue;
}

/** Prepares twiddle and bit-reversal tables for 2^log2 points and clears the reference. */
export function xcorrInit(log2: i32): bool {
  if (log2 < MIN_LOG2 || log2 > MAX_LOG2) {
    return false;
  }
  const n = 1 << log2;
  for (let i = 0; i < n; i++) {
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
  bandLow = 0;
  bandHigh = 0;
  referenceEnergy = 0;
  return true;
}

/** Loads the real input into re/im in bit-reversed order. */
function loadInput(): void {
  for (let i = 0; i < size; i++) {
    const target = load<i32>(bitReversed + (<usize>i << 2));
    setF32(re, target, f32At(input, i));
    setF32(im, target, 0);
  }
}

/** Swaps re/im into bit-reversed order in place. */
function bitReverseInPlace(): void {
  for (let i = 0; i < size; i++) {
    const j = load<i32>(bitReversed + (<usize>i << 2));
    if (i < j) {
      const r = f32At(re, i);
      const m = f32At(im, i);
      setF32(re, i, f32At(re, j));
      setF32(im, i, f32At(im, j));
      setF32(re, j, r);
      setF32(im, j, m);
    }
  }
}

/** Radix-2 butterflies on bit-reversed re/im. Forward uses e^(−iθ), inverse e^(+iθ) (unscaled). */
function butterflies(inverse: bool): void {
  const n = size;
  const sign: f32 = inverse ? -1 : 1;
  for (let length = 2; length <= n; length <<= 1) {
    const half = length >> 1;
    const stride = n / length;
    for (let start = 0; start < n; start += length) {
      for (let j = 0; j < half; j++) {
        const c = f32At(cosTable, j * stride);
        const s = sign * f32At(sinTable, j * stride);
        const a = start + j;
        const b = a + half;
        const br = f32At(re, b);
        const bi = f32At(im, b);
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
}

/**
 * Uses input[0..length) as the probe (zero-padded to n) and keeps its spectrum. Correlation is limited
 * to bins low..high (inclusive, 1 ≤ low ≤ high < n/2) and their mirrors. Returns false for invalid
 * arguments. The band-limited probe energy is available from xcorrReferenceEnergy.
 */
export function xcorrSetReference(length: i32, low: i32, high: i32): bool {
  const n = size;
  if (n == 0 || length < 1 || length > n || low < 1 || high < low || high >= n >> 1) {
    return false;
  }
  for (let i = length; i < n; i++) {
    setF32(input, i, 0);
  }
  loadInput();
  butterflies(false);
  let energy: f64 = 0;
  for (let k = 0; k < n; k++) {
    const r = f32At(re, k);
    const m = f32At(im, k);
    setF32(refRe, k, r);
    setF32(refIm, k, m);
    if (k >= low && k <= high) {
      energy += <f64>r * <f64>r + <f64>m * <f64>m;
    }
  }
  // Parseval over the band and its mirror: time-domain energy of the band-limited probe.
  referenceEnergy = (2.0 * energy) / <f64>n;
  bandLow = low;
  bandHigh = high;
  return true;
}

export function xcorrReferenceEnergy(): f64 {
  return referenceEnergy;
}

/**
 * Envelope of the circular cross-correlation of input[0..n) with the reference, limited to the band:
 * output[l] = |z[l]|, where z is the analytic (positive-frequency) form of Σ x[t + l]·r[t]. The
 * envelope is smooth, so the earliest-peak search is not fooled by the probe's carrier cycles.
 * With `phat`, each bin is whitened (phase transform) and a perfect, noise-free match peaks at 1.
 * Without it, the output is divided by the reference energy, so the peak reads the gain of the probe
 * copy at that lag. Lags 0..n − length are free of wrap-around.
 */
export function xcorrCompute(phat: bool): void {
  const n = size;
  if (n == 0 || bandHigh == 0) {
    return;
  }
  loadInput();
  butterflies(false);
  for (let k = 0; k < n; k++) {
    let cr: f32 = 0;
    let ci: f32 = 0;
    if (k >= bandLow && k <= bandHigh) {
      const xr = f32At(re, k);
      const xi = f32At(im, k);
      const rr = f32At(refRe, k);
      const ri = f32At(refIm, k);
      // X · conj(R)
      cr = xr * rr + xi * ri;
      ci = xi * rr - xr * ri;
      if (phat) {
        const magnitude = <f32>Math.sqrt(<f64>cr * <f64>cr + <f64>ci * <f64>ci) + <f32>1e-30;
        cr /= magnitude;
        ci /= magnitude;
      }
    }
    // Negative frequencies stay zero: the inverse transform is the analytic correlation.
    setF32(re, k, cr);
    setF32(im, k, ci);
  }
  bitReverseInPlace();
  butterflies(true);
  const bins = <f64>(bandHigh - bandLow + 1);
  const scale: f64 = phat ? 1.0 / bins : 2.0 / (<f64>n * (referenceEnergy > 0 ? referenceEnergy : 1.0));
  for (let l = 0; l < n; l++) {
    const r = <f64>f32At(re, l);
    const m = <f64>f32At(im, l);
    setF32(output, l, <f32>(Math.sqrt(r * r + m * m) * scale));
  }
}

/** Largest output value over lags from..to − 1 (clamped to the transform). */
export function xcorrMax(from: i32, to: i32): f64 {
  const start = max(from, 0);
  const end = min(to, size);
  let best: f64 = -Infinity;
  for (let l = start; l < end; l++) {
    const value = <f64>f32At(output, l);
    if (value > best) {
      best = value;
    }
  }
  return best;
}

/** Mean output value over lags from..to − 1: the noise floor of the envelope, for CFAR thresholds. */
export function xcorrMean(from: i32, to: i32): f64 {
  const start = max(from, 0);
  const end = min(to, size);
  if (end <= start) {
    return 0;
  }
  let total: f64 = 0;
  for (let l = start; l < end; l++) {
    total += <f64>f32At(output, l);
  }
  return total / <f64>(end - start);
}

/**
 * Earliest local maximum at or above `threshold` over lags from..to − 1, refined by parabolic
 * interpolation. Returns the fractional lag, or −1 if none; xcorrPeakValue returns its value.
 * Using a threshold relative to the strongest peak picks the direct path ahead of a louder echo.
 */
export function xcorrFirstPeak(from: i32, to: i32, threshold: f64): f64 {
  const start = max(from, 0);
  const end = min(to, size);
  peakValue = 0;
  for (let l = start; l < end; l++) {
    const y1 = <f64>f32At(output, l);
    if (y1 < threshold) {
      continue;
    }
    const y0 = l > 0 ? <f64>f32At(output, l - 1) : -Infinity;
    const y2 = l + 1 < size ? <f64>f32At(output, l + 1) : -Infinity;
    if (y1 < y0 || y1 < y2) {
      continue;
    }
    let delta: f64 = 0;
    let value = y1;
    if (y0 != -Infinity && y2 != -Infinity) {
      const denominator = y0 - 2.0 * y1 + y2;
      if (denominator < 0) {
        delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denominator));
        value = y1 - 0.25 * (y0 - y2) * delta;
      }
    }
    peakValue = value;
    return <f64>l + delta;
  }
  return -1;
}
