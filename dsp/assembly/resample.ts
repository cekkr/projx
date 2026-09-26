// Band-limited fractional resampling: reads a block at arbitrary positions start + n·step of the input
// (a Kaiser-windowed sinc with 64 taps, tabulated at 128 phases with linear interpolation between them).
// A receiver warps a recording by a rate this way (Doppler from movement, clock drift) so a known signal
// lines up with its reference again before correlation; playback resampling (docs/PROTOCOL.md §9.6)
// can use the same kernel. Static buffers only, like the other kernels.
//
// The sinc's cutoff is the input's Nyquist frequency, so the passband is flat to about 0.91 × Nyquist
// (21.9 kHz at 48 kHz) and the stopband is about 86 dB down. Reading slower than the input (step < 1)
// never aliases; reading faster folds the top step − 1 of the spectrum back below Nyquist, so steps
// are limited to 1.05 (content above 22.8 kHz at 48 kHz, outside every band a detector uses).

const HALF: i32 = 32; // taps on each side of the reading position
const TAPS: i32 = 64;
const PHASES: i32 = 128;
const MAX_INPUT: i32 = 9216;
const MAX_OUTPUT: i32 = 8192;
const MIN_STEP: f64 = 0.5;
const MAX_STEP: f64 = 1.05;
const KAISER_BETA: f64 = 8.6;

// Byte sizes are literals because memory.data needs compile-time constants.
const input = memory.data(36864, 16); // f32[MAX_INPUT]
const output = memory.data(32768, 16); // f32[MAX_OUTPUT]
const table = memory.data(33024, 16); // f32[(PHASES + 1) × TAPS]

let ready: bool = false;

@inline function f32At(base: usize, index: i32): f32 {
  return load<f32>(base + (<usize>index << 2));
}

@inline function setF32(base: usize, index: i32, value: f32): void {
  store<f32>(base + (<usize>index << 2), value);
}

/** Modified Bessel function of the first kind, order 0 (power series). */
function besselI0(x: f64): f64 {
  const half = x / 2;
  let term: f64 = 1;
  let sum: f64 = 1;
  for (let k = 1; k < 64; k++) {
    const factor = half / <f64>k;
    term *= factor * factor;
    sum += term;
    if (term < 1e-17 * sum) break;
  }
  return sum;
}

/** Windowed sinc at distance u samples from the reading position. */
function kernel(u: f64): f64 {
  const ratio = u / <f64>HALF;
  if (ratio <= -1 || ratio >= 1) return 0;
  const window = besselI0(KAISER_BETA * Math.sqrt(1 - ratio * ratio)) / besselI0(KAISER_BETA);
  if (Math.abs(u) < 1e-12) return window;
  const x = Math.PI * u;
  return (Math.sin(x) / x) * window;
}

function buildTable(): void {
  for (let phase = 0; phase <= PHASES; phase++) {
    const fraction = <f64>phase / <f64>PHASES;
    for (let tap = 0; tap < TAPS; tap++) {
      // Tap k weighs input sample floor(position) + k − HALF + 1.
      setF32(table, phase * TAPS + tap, <f32>kernel(<f64>(tap - HALF + 1) - fraction));
    }
  }
  ready = true;
}

export function resampleInputPtr(): usize {
  return input;
}

export function resampleOutputPtr(): usize {
  return output;
}

export function resampleMaxInput(): i32 {
  return MAX_INPUT;
}

export function resampleMaxOutput(): i32 {
  return MAX_OUTPUT;
}

/** Taps on each side of a reading position: output near the input's edges sees zeros beyond them. */
export function resampleHalfTaps(): i32 {
  return HALF;
}

/**
 * Writes output[n] = the input band-limited to Nyquist, read at position start + n·step (in input
 * samples), for n < count. Input samples outside 0..length − 1 count as zero. Returns false (and
 * writes nothing) when length or count exceed the buffers or step is outside [0.5, 1.05].
 */
export function resampleRun(length: i32, count: i32, start: f64, step: f64): bool {
  if (length < 0 || length > MAX_INPUT || count < 0 || count > MAX_OUTPUT || !(step >= MIN_STEP && step <= MAX_STEP) || !isFinite(start)) {
    return false;
  }
  if (!ready) buildTable();
  for (let n = 0; n < count; n++) {
    const position = start + <f64>n * step;
    const base = <i32>Math.floor(position);
    const scaled = (position - <f64>base) * <f64>PHASES;
    let phase = <i32>scaled;
    if (phase >= PHASES) phase = PHASES - 1;
    const blend = <f32>(scaled - <f64>phase);
    const low = table + (<usize>(phase * TAPS) << 2);
    const high = low + (<usize>TAPS << 2);
    const first = base - HALF + 1;
    let sum: f32 = 0;
    let tapFrom = 0;
    let tapTo = TAPS;
    if (first < 0) tapFrom = -first;
    if (first + TAPS > length) tapTo = length - first;
    for (let tap = tapFrom; tap < tapTo; tap++) {
      const a = f32At(low, tap);
      const weight = a + (f32At(high, tap) - a) * blend;
      sum += weight * f32At(input, first + tap);
    }
    setF32(output, n, sum);
  }
  return true;
}
