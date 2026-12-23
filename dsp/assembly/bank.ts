// A speaker's six-band filter (docs/PROTOCOL.md §9.7): the plan's gain and correction per band, applied to a
// 48 kHz program in 480-frame slots. The reference of both phone cores' `BandEqualizer`.
//
// Each crossover is a linear-phase low-pass, a sinc under a Bohman window of three periods of its edge on
// each side, and at most LATENCY frames. A band is the difference of two neighbouring low-passes, so the bands
// add back to the input exactly. The window's spectrum is never negative, so neither is a band's response:
// gains up to 1 never amplify any frequency. The bands run by overlap-save, two real bands per inverse
// transform. Static buffers only, like the other kernels.

const RATE: f64 = 48000;
const SLOT: i32 = 480;
const SIZE: i32 = 2048;
const HALF_SIZE: i32 = 1024;
const BANDS: i32 = 6;
/** Half of the longest filter: SIZE holds it on both sides of one slot (2 · 784 + 480 = 2048). */
const LATENCY: i32 = 784;
const PERIODS: f64 = 3;
/** The largest band correction, 3 ms. */
const MAX_CORRECTION: i32 = 144;
const HISTORY: i32 = 624; // MAX_CORRECTION + SLOT
const RAMP: i32 = 48000;

// Byte sizes are literals because memory.data needs compile-time constants.
const input = memory.data(1920, 16); // f32[SLOT]
const output = memory.data(1920, 16); // f32[SLOT]
const nextGain = memory.data(48, 16); // f64[BANDS], linear
const nextDelay = memory.data(24, 16); // i32[BANDS], frames
const window = memory.data(16384, 16); // f64[SIZE]: the newest input last
const re = memory.data(16384, 16); // f64[SIZE]
const im = memory.data(16384, 16); // f64[SIZE]
const spectrumRe = memory.data(16384, 16); // f64[SIZE]: the input's bins, kept while re/im turn into bands
const spectrumIm = memory.data(16384, 16); // f64[SIZE]
const cosTable = memory.data(8192, 16); // f64[HALF_SIZE]
const sinTable = memory.data(8192, 16); // f64[HALF_SIZE]
const responses = memory.data(98304, 16); // f64[BANDS × SIZE] in bit-reversed bin order
const bands = memory.data(29952, 16); // f64[BANDS × HISTORY]: each band's last corrections' reach, then its newest slot
const fromGain = memory.data(48, 16); // f64[BANDS]
const fromDelay = memory.data(24, 16); // i32[BANDS]
const toGain = memory.data(48, 16); // f64[BANDS]
const toDelay = memory.data(24, 16); // i32[BANDS]

let tablesReady: bool = false;
let started: bool = false;
let queued: bool = false;
/** Frames of the current ramp already applied; RAMP when settled. */
let ramped: i32 = RAMP;

@inline function f64At(base: usize, index: i32): f64 {
  return load<f64>(base + (<usize>index << 3));
}

@inline function setF64(base: usize, index: i32, value: f64): void {
  store<f64>(base + (<usize>index << 3), value);
}

@inline function i32At(base: usize, index: i32): i32 {
  return load<i32>(base + (<usize>index << 2));
}

function edgeHz(index: i32): f64 {
  if (index == 0) return 120;
  if (index == 1) return 300;
  if (index == 2) return 800;
  if (index == 3) return 2000;
  return 5000;
}

/** One low-pass at `cutoff`: its zero-phase response at every bin, left in `re`. */
function lowPassResponse(cutoff: f64): void {
  const half = <i32>Math.min(<f64>LATENCY, Math.round((PERIODS * RATE) / cutoff));
  memory.fill(re, 0, <usize>SIZE << 3);
  memory.fill(im, 0, <usize>SIZE << 3);
  let sum: f64 = 0;
  for (let n = 0; n <= half; n++) {
    const x = <f64>n / <f64>(half + 1);
    const bohman = (1 - x) * Math.cos(Math.PI * x) + Math.sin(Math.PI * x) / Math.PI;
    const sinc = n == 0 ? (2 * cutoff) / RATE : Math.sin((2 * Math.PI * cutoff * <f64>n) / RATE) / (Math.PI * <f64>n);
    const tap = sinc * bohman;
    sum += n == 0 ? tap : 2 * tap;
    setF64(re, n, tap);
    if (n > 0) setF64(re, SIZE - n, tap);
  }
  for (let n = 0; n < SIZE; n++) setF64(re, n, f64At(re, n) / sum);
  forward();
}

function buildTables(): void {
  for (let k = 0; k < HALF_SIZE; k++) {
    const angle = (2 * Math.PI * <f64>k) / <f64>SIZE;
    setF64(cosTable, k, Math.cos(angle));
    setF64(sinTable, k, Math.sin(angle));
  }
  // Band b is low-pass b less low-pass b − 1; the last band is everything above the last edge.
  for (let k = 0; k < SIZE; k++) setF64(responses, (BANDS - 1) * SIZE + k, 1);
  for (let edge = 0; edge < BANDS - 1; edge++) {
    lowPassResponse(edgeHz(edge));
    for (let k = 0; k < SIZE; k++) {
      const value = f64At(re, k);
      setF64(responses, edge * SIZE + k, f64At(responses, edge * SIZE + k) + value);
      setF64(responses, (edge + 1) * SIZE + k, (edge + 1 == BANDS - 1 ? 1 : 0) - value);
    }
  }
  tablesReady = true;
}

/** Decimation in frequency: natural order in, bit-reversed bins out. */
function forward(): void {
  for (let length = SIZE; length >= 2; length >>= 1) {
    const half = length >> 1;
    const stride = SIZE / length;
    for (let start = 0; start < SIZE; start += length) {
      for (let j = 0; j < half; j++) {
        const c = f64At(cosTable, j * stride);
        const s = f64At(sinTable, j * stride);
        const a = start + j;
        const b = a + half;
        const ar = f64At(re, a), ai = f64At(im, a);
        const br = f64At(re, b), bi = f64At(im, b);
        const dr = ar - br, di = ai - bi;
        setF64(re, a, ar + br);
        setF64(im, a, ai + bi);
        setF64(re, b, dr * c + di * s);
        setF64(im, b, di * c - dr * s);
      }
    }
  }
}

/** Decimation in time: bit-reversed bins in, natural order out, scaled by SIZE. */
function inverse(): void {
  for (let length = 2; length <= SIZE; length <<= 1) {
    const half = length >> 1;
    const stride = SIZE / length;
    for (let start = 0; start < SIZE; start += length) {
      for (let j = 0; j < half; j++) {
        const c = f64At(cosTable, j * stride);
        const s = f64At(sinTable, j * stride);
        const a = start + j;
        const b = a + half;
        const ar = f64At(re, a), ai = f64At(im, a);
        const br = f64At(re, b), bi = f64At(im, b);
        const tr = br * c - bi * s;
        const ti = bi * c + br * s;
        setF64(re, b, ar - tr);
        setF64(im, b, ai - ti);
        setF64(re, a, ar + tr);
        setF64(im, a, ai + ti);
      }
    }
  }
}

export function bankInputPtr(): usize { return input; }
export function bankOutputPtr(): usize { return output; }
export function bankGainsPtr(): usize { return nextGain; }
export function bankDelaysPtr(): usize { return nextDelay; }
export function bankSlotFrames(): i32 { return SLOT; }
export function bankLatency(): i32 { return LATENCY; }
export function bankMaxCorrection(): i32 { return MAX_CORRECTION; }

/** Starts from silence. The next bankRetarget applies at once. */
export function bankReset(): void {
  if (!tablesReady) buildTables();
  memory.fill(window, 0, <usize>SIZE << 3);
  memory.fill(bands, 0, <usize>(BANDS * HISTORY) << 3);
  started = false;
  if (queued) memory.copy(toGain, nextGain, <usize>BANDS << 3);
  if (queued) memory.copy(toDelay, nextDelay, <usize>BANDS << 2);
  queued = false;
  ramped = RAMP;
}

/** Moves to the gains and corrections in the control buffers. One that arrives during a ramp waits for its end. */
export function bankRetarget(): bool {
  for (let b = 0; b < BANDS; b++) {
    const gain = f64At(nextGain, b);
    const delay = i32At(nextDelay, b);
    if (!(gain >= 0 && gain <= 1) || delay < 0 || delay > MAX_CORRECTION) return false;
  }
  if (!started) {
    memory.copy(toGain, nextGain, <usize>BANDS << 3);
    memory.copy(toDelay, nextDelay, <usize>BANDS << 2);
  } else {
    queued = true;
    startQueuedRamp();
  }
  return true;
}

function startQueuedRamp(): void {
  if (!queued || ramped < RAMP) return;
  queued = false;
  if (memory.compare(toGain, nextGain, <usize>BANDS << 3) == 0 && memory.compare(toDelay, nextDelay, <usize>BANDS << 2) == 0) return;
  memory.copy(fromGain, toGain, <usize>BANDS << 3);
  memory.copy(fromDelay, toDelay, <usize>BANDS << 2);
  memory.copy(toGain, nextGain, <usize>BANDS << 3);
  memory.copy(toDelay, nextDelay, <usize>BANDS << 2);
  ramped = 0;
}

/** Filters input[0..SLOT) into output[0..SLOT): the program LATENCY frames earlier, with the controls applied. */
export function bankProcess(): void {
  if (!tablesReady) bankReset();
  started = true;
  startQueuedRamp();
  memory.copy(window, window + (<usize>SLOT << 3), <usize>(SIZE - SLOT) << 3);
  for (let i = 0; i < SLOT; i++) setF64(window, SIZE - SLOT + i, <f64>load<f32>(input + (<usize>i << 2)));

  memory.copy(re, window, <usize>SIZE << 3);
  memory.fill(im, 0, <usize>SIZE << 3);
  forward();
  memory.copy(spectrumRe, re, <usize>SIZE << 3);
  memory.copy(spectrumIm, im, <usize>SIZE << 3);
  for (let b = 0; b < BANDS; b += 2) {
    const first = responses + (<usize>(b * SIZE) << 3);
    const second = responses + (<usize>((b + 1) * SIZE) << 3);
    for (let k = 0; k < SIZE; k++) {
      const xr = f64At(spectrumRe, k), xi = f64At(spectrumIm, k);
      const p = f64At(first, k), q = f64At(second, k);
      setF64(re, k, xr * p - xi * q);
      setF64(im, k, xi * p + xr * q);
    }
    inverse();
    keep(b, re);
    keep(b + 1, im);
  }

  for (let i = 0; i < SLOT; i++) {
    const moving = ramped < RAMP;
    const blend = <f64>ramped / <f64>RAMP;
    let sum: f64 = 0;
    for (let b = 0; b < BANDS; b++) {
      const at = b * HISTORY + MAX_CORRECTION + i;
      let value = f64At(toGain, b) * f64At(bands, at - i32At(toDelay, b));
      if (moving) {
        const from = f64At(fromGain, b) * f64At(bands, at - i32At(fromDelay, b));
        value = from + (value - from) * blend;
      }
      sum += value;
    }
    store<f32>(output + (<usize>i << 2), <f32>sum);
    if (moving) ramped++;
  }
}

/** Appends one band's new slot: the frames whose filter reaches lie wholly inside the window. */
function keep(band: i32, source: usize): void {
  const row = bands + (<usize>(band * HISTORY) << 3);
  memory.copy(row, row + (<usize>SLOT << 3), <usize>MAX_CORRECTION << 3);
  for (let i = 0; i < SLOT; i++) setF64(row, MAX_CORRECTION + i, f64At(source, LATENCY + i) / <f64>SIZE);
}
