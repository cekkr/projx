// SWC, an experimental low-latency program codec built on SinWhisky (docs in dsp/AGENTS.md).
//
// Encoder, per frame of `frame` samples at 48 kHz:
//   1. The input is low-passed (Kaiser sinc, 0.45 of the core's rate) and kept one sample in D: the core,
//      at 48/D kHz ("virtually" a lower rate; D = 1 keeps 48 kHz).
//   2. One predictor for the frame, the one with the least open-loop residual: the previous sample, the
//      order-2 or order-3 polynomial, or SinWhisky's circle through the last three samples continued by
//      one more equal angle (`swCircleNext`, no trigonometry, so bit-exact everywhere).
//   3. Closed-loop quantization with one step per frame, so the decoder rebuilds exactly what the encoder
//      predicted from. Optional noise feedback (encoder only, no bits) shapes the quantization noise
//      like the frame's LPC envelope, weighted by γ, so quiet parts of the spectrum stay quiet.
//   4. Residuals are Rice-coded: the first sample alone, then two halves of the frame.
//   5. For D > 1, the high band (the core's cutoff to 20 kHz, in D log-spaced bands) is sent as an energy
//      envelope, two values per frame in 1.5 dB steps: the decoder rebuilds it with shaped noise (the
//      white paper's "equalization" to bring back what SinWhisky cannot).
// Decoder: rebuilds the core, reads it back at 48 kHz with SinWhisky, and adds the high band.
//
// Every frame decodes on its own (warm-up samples use lower-order predictors), so a lost datagram costs
// one frame, which `swcConceal` fades out. Delay: the frame plus 16·D samples of filter and 2·D of
// SinWhisky look-ahead (1.0 ms at D = 3). Static memory only; packets are untrusted and bounds-checked.

import { swCircleNext, swFitInterval, swInterval } from './sinwhisky';

const FS: f64 = 48000;
const MAX_FRAME: i32 = 960; // 20 ms
const MIN_FRAME: i32 = 48; // 1 ms
const MAX_D: i32 = 4;
const TAPS_PER_D: i32 = 16;
const MAX_HALF: i32 = 64; // TAPS_PER_D · MAX_D
const ORDER: i32 = 10;
const SUBFRAMES: i32 = 2;
const MAX_BANDS: i32 = 4;
const MAX_PACKET: i32 = 8192;
const LEVEL_DB: f64 = 1.5;
const MIN_LEVEL: i32 = -80;
const ESCAPE: i32 = 24;
const HIGHEST_HZ: f64 = 20000;

// Encoder buffers.
const encInput = memory.data(3840, 16); // f32[MAX_FRAME]
const encHist = memory.data(8704, 16); // f64[MAX_FRAME + 2·MAX_HALF]
const taps = memory.data(1040, 16); // f64[2·MAX_HALF + 1]
const encCore = memory.data(11520, 16); // f64[MAX_FRAME / 2 + MAX_FRAME]: half a frame of history, then the frame
const encRec = memory.data(7680, 16); // f64[MAX_FRAME]
const encQ = memory.data(3840, 16); // i32[MAX_FRAME]
const noiseHist = memory.data(80, 16); // f64[ORDER]
const shaping = memory.data(80, 16); // f64[ORDER]
const lpc = memory.data(96, 16); // f64[ORDER + 1]
const lpcPrev = memory.data(96, 16); // f64[ORDER + 1]
const autoc = memory.data(96, 16); // f64[ORDER + 1]
const windowed = memory.data(11520, 16); // f64[MAX_FRAME / 2 + MAX_FRAME]
const packet = memory.data(8192, 16); // u8[MAX_PACKET]
// Band filters: per band three biquads (two high-passes at its low edge, a low-pass at its high edge).
const encCoef = memory.data(480, 16); // f64[MAX_BANDS · 3 · 5]
const encState = memory.data(384, 16); // f64[MAX_BANDS · 3 · 4]
// Decoder buffers.
const decPacket = memory.data(8192, 16); // u8[MAX_PACKET]
const decRec = memory.data(7680, 16); // f64[MAX_FRAME]
const decUp = memory.data(3856, 16); // f32[MAX_FRAME + 3]: three samples of history, then the core
const decOutput = memory.data(3840, 16); // f32[MAX_FRAME]
const decCoef = memory.data(480, 16);
const decState = memory.data(384, 16);
const decNoiseGain = memory.data(32, 16); // f64[MAX_BANDS]: rms of the band filter's output for unit white noise
const decGain = memory.data(32, 16); // f64[MAX_BANDS]: the last applied gain
const levels = memory.data(32, 16); // i32[SUBFRAMES · MAX_BANDS]

let encD: i32 = 0;
let encFrame: i32 = 0;
let encSnr: f64 = 24;
let encGamma: f64 = 0.9;
let encBands: i32 = 0;
let encPredictor: i32 = 0;
let decD: i32 = 0;
let decFrame: i32 = 0;
let decBands: i32 = 0;
let noiseSeed: u32 = 0x9e3779b9;

@inline function f64At(base: usize, index: i32): f64 {
  return load<f64>(base + (<usize>index << 3));
}
@inline function setF64(base: usize, index: i32, value: f64): void {
  store<f64>(base + (<usize>index << 3), value);
}
@inline function f32At(base: usize, index: i32): f32 {
  return load<f32>(base + (<usize>index << 2));
}
@inline function setF32(base: usize, index: i32, value: f32): void {
  store<f32>(base + (<usize>index << 2), value);
}
@inline function i32At(base: usize, index: i32): i32 {
  return load<i32>(base + (<usize>index << 2));
}
@inline function setI32(base: usize, index: i32, value: i32): void {
  store<i32>(base + (<usize>index << 2), value);
}

// ---- Bits --------------------------------------------------------------------------------------------

let bitBase: usize = 0;
let bitPos: i32 = 0;
let bitLimit: i32 = 0;
let bitError: bool = false;

function bitsStart(base: usize, bytes: i32): void {
  bitBase = base;
  bitPos = 0;
  bitLimit = bytes << 3;
  bitError = false;
}

function put(value: u32, count: i32): void {
  for (let i = count - 1; i >= 0; i--) {
    if (bitPos >= bitLimit) {
      bitError = true;
      return;
    }
    const at = bitBase + <usize>(bitPos >> 3);
    const mask = <u8>(<i32>0x80 >> (bitPos & 7));
    if ((value >> <u32>i) & 1) store<u8>(at, load<u8>(at) | mask);
    else store<u8>(at, load<u8>(at) & ~mask);
    bitPos++;
  }
}

function get(count: i32): u32 {
  let value: u32 = 0;
  for (let i = 0; i < count; i++) {
    if (bitPos >= bitLimit) {
      bitError = true;
      return 0;
    }
    value = (value << 1) | ((<u32>load<u8>(bitBase + <usize>(bitPos >> 3)) >> <u32>(7 - (bitPos & 7))) & 1);
    bitPos++;
  }
  return value;
}

@inline function zigzag(v: i32): u32 {
  return v >= 0 ? <u32>v << 1 : (<u32>(-v) << 1) - 1;
}

/** Rice code with parameter k; quotients of ESCAPE or more are sent as ESCAPE ones and 32 raw bits. */
function putRice(v: i32, k: i32): void {
  const u = zigzag(v);
  const q = u >> <u32>k;
  if (q >= <u32>ESCAPE) {
    for (let i = 0; i < ESCAPE; i++) put(1, 1);
    put(u, 32);
    return;
  }
  for (let i: u32 = 0; i < q; i++) put(1, 1);
  put(0, 1);
  if (k > 0) put(u, k);
}

function getRice(k: i32): i32 {
  let q: u32 = 0;
  while (q < <u32>ESCAPE && get(1) == 1 && !bitError) q++;
  let u: u32;
  if (q == <u32>ESCAPE) u = get(32);
  else u = (q << <u32>k) | (k > 0 ? get(k) : 0);
  return (u & 1) ? -<i32>((u + 1) >> 1) : <i32>(u >> 1);
}

/** A partition whose residuals are all zero sends this parameter and nothing else. */
const ZERO_PARTITION: i32 = 31;

function riceParameter(base: usize, from: i32, to: i32): i32 {
  let sum: f64 = 0;
  for (let i = from; i < to; i++) sum += <f64>zigzag(i32At(base, i));
  if (sum == 0) return ZERO_PARTITION;
  const mean = sum / <f64>(to > from ? to - from : 1);
  let k = 0;
  while (k < 30 && <f64>(1 << (k + 1)) <= mean + 1) k++;
  return k;
}

// ---- Shared pieces ----------------------------------------------------------------------------------

function predict(kind: i32, x: usize, n: i32): f64 {
  const a = f64At(x, n - 1);
  if (kind == 0) return a;
  const b = f64At(x, n - 2);
  if (kind == 1) return 2 * a - b;
  const c = f64At(x, n - 3);
  if (kind == 2) return 3 * a - 3 * b + c;
  return swCircleNext(c, b, a);
}

/** Warm-up: the first samples of a frame use the orders their history allows. */
@inline function predictAt(kind: i32, x: usize, n: i32): f64 {
  if (n == 0) return 0;
  if (n == 1) return predict(0, x, 1);
  if (n == 2) return predict(1, x, 2);
  return predict(kind, x, n);
}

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

/** RBJ biquad (b0, b1, b2, a1, a2 normalized) into coef[offset..offset + 5]. */
function biquad(coef: usize, offset: i32, highpass: bool, hz: f64, q: f64): void {
  const w = 2 * Math.PI * hz / FS;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b1 = highpass ? -(1 + cos) : 1 - cos;
  const b0 = highpass ? (1 + cos) / 2 : (1 - cos) / 2;
  setF64(coef, offset, b0 / a0);
  setF64(coef, offset + 1, b1 / a0);
  setF64(coef, offset + 2, b0 / a0);
  setF64(coef, offset + 3, -2 * cos / a0);
  setF64(coef, offset + 4, (1 - alpha) / a0);
}

/** The high band for rate factor d: `bands` log-spaced bands from 0.45 of the core's rate to 20 kHz. */
function bandEdge(d: i32, bands: i32, b: i32): f64 {
  const low = 0.45 * FS / <f64>d;
  return low * Math.pow(HIGHEST_HZ / low, <f64>b / <f64>bands);
}

function designBands(coef: usize, state: usize, d: i32, bands: i32): void {
  for (let b = 0; b < bands; b++) {
    // Two high-passes (a fourth-order Butterworth) at the low edge, one low-pass at the high edge.
    biquad(coef, (b * 3) * 5, true, bandEdge(d, bands, b), 0.5412);
    biquad(coef, (b * 3 + 1) * 5, true, bandEdge(d, bands, b), 1.3066);
    biquad(coef, (b * 3 + 2) * 5, false, bandEdge(d, bands, b + 1), 0.7071);
  }
  memory.fill(state, 0, <usize>(MAX_BANDS * 3 * 4) << 3);
}

/** One sample through band b's three biquads (transposed direct form II). */
function bandSample(coef: usize, state: usize, b: i32, x: f64): f64 {
  let v = x;
  for (let s = 0; s < 3; s++) {
    const c = (b * 3 + s) * 5;
    const z = (b * 3 + s) * 2;
    const y = f64At(coef, c) * v + f64At(state, z);
    setF64(state, z, f64At(coef, c + 1) * v - f64At(coef, c + 3) * y + f64At(state, z + 1));
    setF64(state, z + 1, f64At(coef, c + 2) * v - f64At(coef, c + 4) * y);
    v = y;
  }
  return v;
}

// ---- Encoder ----------------------------------------------------------------------------------------

export function swcEncoderInputPtr(): usize {
  return encInput;
}

export function swcPacketPtr(): usize {
  return packet;
}

export function swcMaxPacket(): i32 {
  return MAX_PACKET;
}

export function swcMaxFrame(): i32 {
  return MAX_FRAME;
}

/** The predictor the last encoded frame used: 0 previous sample, 1 order 2, 2 order 3, 3 SinWhisky's circle. */
export function swcLastPredictor(): i32 {
  return encPredictor;
}

/**
 * Configures the encoder: rate factor d (1–4: a 48, 24, 16, or 12 kHz core), frame samples at 48 kHz
 * (a multiple of d, 48–960), the noise target in dB under the signal (0–60), and the noise-shaping
 * weight γ (0 for white noise, up to 0.98). Resets its state. Returns false for invalid arguments.
 */
export function swcEncoderInit(d: i32, frame: i32, snrDb: f64, gamma: f64): bool {
  if (d < 1 || d > MAX_D || frame < MIN_FRAME || frame > MAX_FRAME || frame % d != 0 || !(snrDb >= 0 && snrDb <= 60) || !(gamma >= 0 && gamma <= 0.98)) {
    return false;
  }
  encD = d;
  encFrame = frame;
  encSnr = snrDb;
  encGamma = gamma;
  encBands = d > 1 ? d : 0;
  const half = d > 1 ? TAPS_PER_D * d : 0;
  let sum: f64 = 0;
  for (let i = -half; i <= half; i++) {
    const fc = 0.45 / <f64>d;
    const ratio = half > 0 ? <f64>i / <f64>half : 0;
    const window = besselI0(8 * Math.sqrt(1 - ratio * ratio)) / besselI0(8);
    const value = (i == 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * <f64>i) / (Math.PI * <f64>i)) * window;
    setF64(taps, i + half, value);
    sum += value;
  }
  for (let i = 0; i <= 2 * half; i++) setF64(taps, i, f64At(taps, i) / sum);
  memory.fill(encHist, 0, <usize>(MAX_FRAME + 2 * MAX_HALF) << 3);
  memory.fill(encCore, 0, <usize>(MAX_FRAME + MAX_FRAME / 2) << 3);
  memory.fill(noiseHist, 0, <usize>ORDER << 3);
  designBands(encCoef, encState, d, encBands);
  return true;
}

/** The encoder's and decoder's algorithmic delay beyond the frame, in samples at 48 kHz. */
export function swcDelay(d: i32): i32 {
  return d > 1 ? TAPS_PER_D * d + 2 * d : 0;
}

/**
 * Noise-feedback coefficients a_k·γ^k of the LPC envelope over the frame and the half frame before it
 * (Hann window, a small lag window, and a −40 dB floor), into `shaping`; returns the residual rms.
 */
function analyze(total: i32): f64 {
  let windowPower: f64 = 0;
  // The Hann window by rotation: one cosine and sine per frame.
  const angle = 2 * Math.PI / <f64>total;
  const rotCos = Math.cos(angle);
  const rotSin = Math.sin(angle);
  let c = Math.cos(angle / 2);
  let sn = Math.sin(angle / 2);
  for (let i = 0; i < total; i++) {
    const w = 0.5 - 0.5 * c;
    windowPower += w * w;
    setF64(windowed, i, w * f64At(encCore, i));
    const next = c * rotCos - sn * rotSin;
    sn = sn * rotCos + c * rotSin;
    c = next;
  }
  for (let k = 0; k <= ORDER; k++) {
    let s: f64 = 0;
    for (let i = k; i < total; i++) s += f64At(windowed, i) * f64At(windowed, i - k);
    const lag = 0.01 * <f64>k;
    setF64(autoc, k, s * Math.exp(-0.5 * lag * lag));
  }
  setF64(autoc, 0, f64At(autoc, 0) * 1.0001 + 1e-12);
  for (let k = 0; k <= ORDER; k++) setF64(lpc, k, 0);
  setF64(lpc, 0, 1);
  let error = f64At(autoc, 0);
  for (let i = 1; i <= ORDER; i++) {
    let acc = f64At(autoc, i);
    for (let j = 1; j < i; j++) acc += f64At(lpc, j) * f64At(autoc, i - j);
    const reflection = -acc / error;
    for (let j = 0; j <= ORDER; j++) setF64(lpcPrev, j, f64At(lpc, j));
    for (let j = 1; j < i; j++) setF64(lpc, j, f64At(lpcPrev, j) + reflection * f64At(lpcPrev, i - j));
    setF64(lpc, i, reflection);
    error *= 1 - reflection * reflection;
  }
  let g = encGamma;
  for (let k = 0; k < ORDER; k++) {
    setF64(shaping, k, f64At(lpc, k + 1) * g);
    g *= encGamma;
  }
  return Math.sqrt((error > 0 ? error : 0) / windowPower);
}

/**
 * Encodes the frame in `swcEncoderInputPtr` (frame f32 samples) into `swcPacketPtr`. Returns the packet's
 * length in bytes, or −1 when the encoder is not configured.
 */
export function swcEncode(): i32 {
  if (encFrame == 0) return -1;
  const d = encD;
  const n = encFrame;
  const frame = n / d;
  const half = d > 1 ? TAPS_PER_D * d : 0;
  // History: the last 2·half samples, then the new frame; core centres at half + j·d (delay: half).
  memory.copy(encHist, encHist + (<usize>n << 3), <usize>(2 * half) << 3);
  for (let i = 0; i < n; i++) setF64(encHist, 2 * half + i, <f64>f32At(encInput, i));
  const lookback = frame / 2;
  memory.copy(encCore, encCore + (<usize>frame << 3), <usize>lookback << 3);
  const x = encCore + (<usize>lookback << 3);
  for (let j = 0; j < frame; j++) {
    let s: f64 = 0;
    const centre = half + j * d;
    for (let i = -half; i <= half; i++) s += f64At(taps, i + half) * f64At(encHist, centre + i);
    setF64(x, j, s);
  }

  // The predictor with the least open-loop residual.
  let best = 0;
  let bestError = Infinity;
  for (let kind = 0; kind < 4; kind++) {
    let e: f64 = 0;
    for (let j = 3; j < frame; j++) {
      const r = f64At(x, j) - predict(kind, x, j);
      e += r * r;
    }
    if (e < bestError) {
      bestError = e;
      best = kind;
    }
  }
  encPredictor = best;

  // Step: the noise target under the LPC residual (shaped) or the frame's rms (white).
  let power: f64 = 0;
  for (let j = 0; j < frame; j++) power += f64At(x, j) * f64At(x, j);
  let level = Math.sqrt(power / <f64>frame);
  if (encGamma > 0) level = analyze(lookback + frame);
  let noise = level * Math.pow(10, -encSnr / 20);
  // Noise far under the whole frame's level (the high band included) is not worth bits: floor it 40 dB
  // under the target relative to the full-band input, and at −100 dBFS.
  let full: f64 = 0;
  for (let i = 0; i < n; i++) full += f64At(encHist, half + i) * f64At(encHist, half + i);
  const floor = Math.sqrt(full / <f64>n) * Math.pow(10, -(encSnr + 40) / 20);
  if (noise < floor) noise = floor;
  if (noise < 1e-5) noise = 1e-5;
  let exponent = <i32>Math.round(-4 * Math.log2(noise * Math.sqrt(12)));
  if (exponent < 0) exponent = 0;
  if (exponent > 63) exponent = 63;
  const step = Math.pow(2, -<f64>exponent / 4);

  // Closed loop, with noise feedback when shaping.
  for (let j = 0; j < frame; j++) {
    const prediction = predictAt(best, encRec, j);
    let feedback: f64 = 0;
    if (encGamma > 0) for (let k = 0; k < ORDER; k++) feedback += f64At(shaping, k) * f64At(noiseHist, k);
    let q = Math.round((f64At(x, j) - prediction - feedback) / step);
    if (q > 1048575) q = 1048575;
    if (q < -1048575) q = -1048575;
    setI32(encQ, j, <i32>q);
    let rebuilt = prediction + q * step;
    // The decoder's clamp, so both sides rebuild the same samples.
    if (!isFinite(rebuilt) || rebuilt > 8) rebuilt = 8;
    if (rebuilt < -8) rebuilt = -8;
    setF64(encRec, j, rebuilt);
    if (encGamma > 0) {
      memory.copy(noiseHist + 8, noiseHist, <usize>(ORDER - 1) << 3);
      setF64(noiseHist, 0, rebuilt - f64At(x, j));
    }
  }

  memory.fill(packet, 0, <usize>MAX_PACKET);
  bitsStart(packet, MAX_PACKET);
  const middle = frame / 2;
  const k0 = riceParameter(encQ, 0, 1);
  const k1 = riceParameter(encQ, 1, middle);
  const k2 = riceParameter(encQ, middle, frame);
  put(<u32>(d - 1), 2);
  put(<u32>best, 2);
  put(<u32>exponent, 6);
  put(<u32>k0, 5);
  put(<u32>k1, 5);
  put(<u32>k2, 5);
  if (k0 != ZERO_PARTITION) putRice(i32At(encQ, 0), k0);
  if (k1 != ZERO_PARTITION) for (let j = 1; j < middle; j++) putRice(i32At(encQ, j), k1);
  if (k2 != ZERO_PARTITION) for (let j = middle; j < frame; j++) putRice(i32At(encQ, j), k2);

  // The high band's envelope, from the input delayed like the core.
  if (encBands > 0) {
    const sub = n / SUBFRAMES;
    for (let s = 0; s < SUBFRAMES; s++) {
      for (let b = 0; b < encBands; b++) {
        let e: f64 = 0;
        for (let i = s * sub; i < (s + 1) * sub; i++) {
          const v = bandSample(encCoef, encState, b, f64At(encHist, half + i));
          e += v * v;
        }
        let value = <i32>Math.round(10 * Math.log10(e / <f64>sub + 1e-12) / LEVEL_DB);
        if (value < MIN_LEVEL) value = MIN_LEVEL;
        if (value > 0) value = 0;
        if (s == 0) put(<u32>(-value), 7);
        else putRice(value - i32At(levels, b), 1);
        setI32(levels, b, value);
      }
    }
  }
  if (bitError) return -1;
  return (bitPos + 7) >> 3;
}

// ---- Decoder ----------------------------------------------------------------------------------------

export function swcDecoderPacketPtr(): usize {
  return decPacket;
}

export function swcDecoderOutputPtr(): usize {
  return decOutput;
}

/** Configures the decoder for rate factor d and frame samples (as the encoder); resets its state. */
export function swcDecoderInit(d: i32, frame: i32): bool {
  if (d < 1 || d > MAX_D || frame < MIN_FRAME || frame > MAX_FRAME || frame % d != 0) return false;
  decD = d;
  decFrame = frame;
  decBands = d > 1 ? d : 0;
  noiseSeed = 0x9e3779b9;
  memory.fill(decUp, 0, <usize>(MAX_FRAME + 3) << 2);
  memory.fill(decGain, 0, <usize>MAX_BANDS << 3);
  designBands(decCoef, decState, d, decBands);
  // Each band's output rms for uniform white noise in [−1, 1) (variance 1/3), by integrating |H|².
  for (let b = 0; b < decBands; b++) {
    let sum: f64 = 0;
    const points = 4096;
    for (let i = 0; i < points; i++) {
      const w = Math.PI * (<f64>i + 0.5) / <f64>points;
      let magnitude: f64 = 1;
      for (let s = 0; s < 3; s++) {
        const c = (b * 3 + s) * 5;
        const cos1 = Math.cos(w);
        const sin1 = Math.sin(w);
        const cos2 = Math.cos(2 * w);
        const sin2 = Math.sin(2 * w);
        const nr = f64At(decCoef, c) + f64At(decCoef, c + 1) * cos1 + f64At(decCoef, c + 2) * cos2;
        const ni = -(f64At(decCoef, c + 1) * sin1 + f64At(decCoef, c + 2) * sin2);
        const dr = 1 + f64At(decCoef, c + 3) * cos1 + f64At(decCoef, c + 4) * cos2;
        const di = -(f64At(decCoef, c + 3) * sin1 + f64At(decCoef, c + 4) * sin2);
        magnitude *= (nr * nr + ni * ni) / (dr * dr + di * di);
      }
      sum += magnitude;
    }
    setF64(decNoiseGain, b, Math.sqrt(sum / <f64>points / 3));
  }
  return true;
}

@inline function noise(): f64 {
  noiseSeed ^= noiseSeed << 13;
  noiseSeed ^= noiseSeed >> 17;
  noiseSeed ^= noiseSeed << 5;
  return <f64>noiseSeed / 2147483648.0 - 1;
}

/** Reads the core at 48 kHz from `decUp` and adds the high band with the given levels (null: fade out). */
function render(frame: i32, haveLevels: bool): void {
  const d = decD;
  const n = decFrame;
  if (d == 1) {
    for (let i = 0; i < n; i++) setF32(decOutput, i, f32At(decUp, 3 + i));
    clampOutput(n);
    return;
  }
  // Positions 1 + m/d of the history-prefixed core: two samples of look-ahead.
  const length = frame + 3;
  let cached = -1;
  for (let m = 0; m < n; m++) {
    const position = 1 + <f64>m / <f64>d;
    const k = <i32>Math.floor(position);
    const t = position - <f64>k;
    let value: f64;
    if (t == 0) value = <f64>f32At(decUp, k);
    else {
      if (k != cached) {
        swFitInterval(decUp, length, k, cached);
        cached = k;
      }
      value = swInterval(decUp, length, k, t, <f64>d);
    }
    setF32(decOutput, m, <f32>value);
  }
  const sub = n / SUBFRAMES;
  for (let b = 0; b < decBands; b++) {
    let gain = f64At(decGain, b);
    for (let s = 0; s < SUBFRAMES; s++) {
      const target = haveLevels ? Math.pow(10, <f64>i32At(levels, s * MAX_BANDS + b) * LEVEL_DB / 20) / f64At(decNoiseGain, b) : 0;
      for (let i = 0; i < sub; i++) {
        const g = gain + (target - gain) * <f64>(i + 1) / <f64>sub;
        const v = bandSample(decCoef, decState, b, noise());
        const at = s * sub + i;
        setF32(decOutput, at, f32At(decOutput, at) + <f32>(v * g));
      }
      gain = target;
    }
    setF64(decGain, b, gain);
  }
  clampOutput(n);
}

/** Full scale at most: a corrupt or hostile packet must never play louder than the program can. */
function clampOutput(n: i32): void {
  for (let i = 0; i < n; i++) {
    const v = f32At(decOutput, i);
    if (v > 1) setF32(decOutput, i, 1);
    else if (v < -1) setF32(decOutput, i, -1);
    else if (v != v) setF32(decOutput, i, 0);
  }
}

/** Keeps the last three core samples as the next frame's history. */
function keepHistory(frame: i32): void {
  for (let i = 0; i < 3; i++) setF32(decUp, i, f32At(decUp, frame + i));
}

/**
 * Decodes the packet of `length` bytes in `swcDecoderPacketPtr` into `swcDecoderOutputPtr` (frame f32
 * samples at 48 kHz, 2·d samples behind the core). Returns the samples written, or −1 for a packet that
 * does not parse (the frame is then concealed).
 */
export function swcDecode(length: i32): i32 {
  if (decFrame == 0) return -1;
  if (length < 1 || length > MAX_PACKET) {
    swcConceal();
    return -1;
  }
  const d = decD;
  const frame = decFrame / d;
  bitsStart(decPacket, length);
  const coded = <i32>get(2) + 1;
  const kind = <i32>get(2);
  const step = Math.pow(2, -<f64>get(6) / 4);
  const k0 = <i32>get(5);
  const k1 = <i32>get(5);
  const k2 = <i32>get(5);
  if (bitError || coded != d) {
    swcConceal();
    return -1;
  }
  const middle = frame / 2;
  for (let j = 0; j < frame; j++) {
    const k = j == 0 ? k0 : j < middle ? k1 : k2;
    const q = k == ZERO_PARTITION ? 0 : getRice(k);
    let value = predictAt(kind, decRec, j) + <f64>q * step;
    // A corrupt packet must not blow up the output.
    if (!isFinite(value) || value > 8) value = 8;
    if (value < -8) value = -8;
    setF64(decRec, j, value);
  }
  for (let s = 0; s < SUBFRAMES && decBands > 0; s++) {
    for (let b = 0; b < decBands; b++) {
      let value: i32 = s == 0 ? -<i32>get(7) : i32At(levels, b) + getRice(1);
      if (value < MIN_LEVEL) value = MIN_LEVEL;
      if (value > 0) value = 0;
      setI32(levels, s * MAX_BANDS + b, value);
    }
  }
  if (bitError) {
    swcConceal();
    return -1;
  }
  for (let j = 0; j < frame; j++) setF32(decUp, 3 + j, <f32>f64At(decRec, j));
  render(frame, true);
  keepHistory(frame);
  return decFrame;
}

/** A lost frame: the core fades from its last value to silence and the high band fades out. */
export function swcConceal(): void {
  if (decFrame == 0) return;
  const frame = decFrame / decD;
  const last = f32At(decUp, 2);
  for (let j = 0; j < frame; j++) {
    const fade = 1 - <f64>(j + 1) / <f64>frame;
    setF32(decUp, 3 + j, <f32>(<f64>last * fade * fade));
  }
  render(frame, false);
  keepHistory(frame);
}
