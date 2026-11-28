// SinWhisky and the SWC codec on program material (CODEC_EXPERIMENTS.md), pure and deterministic apart
// from timings. Four questions:
//   1. As the upsampler of a decimated stream, how close does SinWhisky come to the band-limited ideal?
//   2. As a predictor (its circle continued one step), how much residual does it leave?
//   3. Timing a known program in a microphone at a low rate: how precise is the refined peak?
//   4. SWC end to end: bitrate, fidelity, speed, and delay per core rate.
// Reference interpolators (linear, cubic, windowed sinc) are written out here so they can be compared.

import type { Dsp } from 'projx-dsp';
import { gaussian, mulberry32 } from '../world/random.ts';

export const FS = 48_000;

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 40; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

/** Kaiser-windowed sinc low-pass at `fc` cycles per sample, 2·half + 1 taps, unit gain at DC. */
export function lowpass(fc: number, half: number, beta = 9): Float64Array {
  const h = new Float64Array(2 * half + 1);
  let sum = 0;
  for (let i = -half; i <= half; i++) {
    const w = besselI0(beta * Math.sqrt(1 - (i / half) ** 2)) / besselI0(beta);
    const v = (i === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * i) / (Math.PI * i)) * w;
    h[i + half] = v;
    sum += v;
  }
  for (let i = 0; i < h.length; i++) h[i]! /= sum;
  return h;
}

export function convolve(x: ArrayLike<number>, h: Float64Array): Float64Array {
  const half = (h.length - 1) / 2, y = new Float64Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let s = 0;
    const from = Math.max(0, n - half), to = Math.min(x.length - 1, n + half);
    for (let k = from; k <= to; k++) s += x[k]! * h[k - n + half]!;
    y[n] = s;
  }
  return y;
}

/** What a stream decimated by `rate` can carry: the signal low-passed at 0.45 of its rate. */
export function bandLimited(x: ArrayLike<number>, rate: number): Float64Array {
  return rate === 1 ? Float64Array.from(x) : convolve(x, lowpass(0.45 / rate, 64 * rate));
}

export function decimate(x: ArrayLike<number>, rate: number): Float64Array {
  const band = bandLimited(x, rate);
  const core = new Float64Array(Math.floor(x.length / rate));
  for (let i = 0; i < core.length; i++) core[i] = band[i * rate]!;
  return core;
}

const kaiser = (() => {
  const table = new Float64Array(4097);
  for (let i = 0; i <= 4096; i++) table[i] = besselI0(8.6 * Math.sqrt(1 - (i / 4096) ** 2)) / besselI0(8.6);
  return table;
})();

/** Windowed-sinc reading (the band-limited ideal, `half` taps a side) at start + m·step. */
export function sincRead(x: ArrayLike<number>, count: number, start: number, step: number, half = 32): Float64Array {
  const y = new Float64Array(count);
  for (let m = 0; m < count; m++) {
    const p = start + m * step, c = Math.floor(p);
    let s = 0;
    for (let k = c - half + 1; k <= c + half; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = p - k, u = Math.abs(d / half);
      if (u >= 1) continue;
      s += x[k]! * (d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)) * kaiser[Math.round(u * 4096)]!;
    }
    y[m] = s;
  }
  return y;
}

export function linearRead(x: ArrayLike<number>, count: number, step: number): Float64Array {
  const y = new Float64Array(count);
  for (let m = 0; m < count; m++) {
    const p = m * step, k = Math.floor(p), t = p - k;
    y[m] = k + 1 < x.length ? x[k]! + (x[k + 1]! - x[k]!) * t : x[k] ?? 0;
  }
  return y;
}

/** Catmull-Rom cubic reading. */
export function cubicRead(x: ArrayLike<number>, count: number, step: number, start = 0): Float64Array {
  const y = new Float64Array(count), at = (i: number) => x[Math.max(0, Math.min(x.length - 1, i))]!;
  for (let m = 0; m < count; m++) {
    const p = start + m * step, k = Math.floor(p), t = p - k;
    const p0 = at(k - 1), p1 = at(k), p2 = at(k + 1), p3 = at(k + 2);
    y[m] = p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }
  return y;
}

/**
 * A 124 BPM loop as a DJ would play it: kick, off-beat bass, hats and ticks, claps, a detuned saw pad,
 * and a vibrato lead, normalized to −3 dBFS peak. Deterministic.
 */
export function danceLoop(seconds = 10, seed = 20260927): Float32Array {
  const n = Math.round(seconds * FS), y = new Float64Array(n), random = mulberry32(seed);
  const beat = 60 / 124;
  const saw = (phase: number) => 2 * (phase - Math.floor(phase + 0.5));
  const bassNotes = [41.2, 41.2, 49, 55, 36.7, 36.7, 43.65, 49];
  const chords = [[220, 261.6, 329.6], [196, 246.9, 293.7], [174.6, 220, 261.6], [196, 246.9, 329.6]];
  let bass = 0, hat = 0, previousNoise = 0, pad = 0, pad2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / FS, b = t / beat, inBeat = (b % 1) * beat, bar = Math.floor(b / 4);
    let v = 0.9 * Math.sin(2 * Math.PI * (45 * inBeat + 3.5 * (1 - Math.exp(-30 * inBeat)))) * Math.exp(-inBeat * 7);
    const eighth = (b * 2) % 2, eighthT = (eighth % 1) * beat / 2;
    if (eighth >= 1) {
      bass += 0.08 * (saw(bassNotes[Math.floor(b / 2) % 8]! * t) - bass);
      v += 0.45 * bass * Math.exp(-eighthT * 6);
    } else bass *= 0.999;
    const noise = random() * 2 - 1;
    hat = 0.97 * (hat + noise - previousNoise);
    previousNoise = noise;
    const offBeat = (b % 1) - 0.5, sixteenth = ((b * 4) % 1) * beat / 4;
    v += hat * (0.22 * (offBeat < 0 ? 0 : Math.exp(-offBeat * beat * 25)) + 0.07 * Math.exp(-sixteenth * 90));
    if (Math.floor(b) % 2 === 1) v += 0.35 * noise * Math.exp(-inBeat * 18);
    let chord = 0;
    for (const f of chords[bar % 4]!) chord += saw(f * t) + saw(f * 1.004 * t) + 0.5 * saw(2 * f * 0.998 * t);
    pad += 0.35 * (chord - pad);
    pad2 += 0.35 * (pad - pad2);
    v += 0.05 * pad2;
    if (bar % 4 >= 2) v += 0.06 * Math.tanh(4 * Math.sin(2 * Math.PI * 880 * (1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * t)) * t)) * Math.exp(-eighthT * 3);
    y[i] = v;
  }
  let peak = 0;
  for (const v of y) peak = Math.max(peak, Math.abs(v));
  return Float32Array.from(y, (v) => (v * 0.7) / peak);
}

// ---- Metrics ----------------------------------------------------------------------------------------

export function snrDb(reference: ArrayLike<number>, test: ArrayLike<number>, margin = 2000): number {
  let signal = 0, error = 0;
  for (let i = margin; i < Math.min(reference.length, test.length) - margin; i++) {
    signal += reference[i]! ** 2;
    error += (test[i]! - reference[i]!) ** 2;
  }
  return 10 * Math.log10(signal / error);
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const h = i + j + len / 2;
        const vr = re[h]! * cr - im[h]! * ci, vi = re[h]! * ci + im[h]! * cr;
        re[h] = re[i + j]! - vr;
        im[h] = im[i + j]! - vi;
        re[i + j]! += vr;
        im[i + j]! += vi;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
}

/**
 * Log-spectral distance over third-octave bands from 100 Hz to 20 kHz (1024-sample Hann frames, half
 * overlapping), in dB: the whole range, and from 8 kHz up. Differences more than 60 dB under the frame's
 * loudest band count as inaudible, and frames more than 50 dB under the loudest are skipped. It judges
 * the spectral envelope, so it scores a noise-rebuilt high band fairly, which a waveform SNR cannot;
 * it is not a perceptual model.
 */
export function logSpectralDistance(reference: ArrayLike<number>, test: ArrayLike<number>, margin = 2000): { all: number; high: number } {
  const size = 1024, edges: number[] = [];
  for (let f = 100; f < 20_000; f *= 2 ** (1 / 3)) edges.push(f);
  edges.push(20_000);
  const bins = edges.map((f) => Math.round((f / FS) * size));
  const high = edges.findIndex((f) => f >= 8000);
  const rows: Array<{ d: number[]; energy: number }> = [];
  const power = (x: ArrayLike<number>, start: number) => {
    const re = new Float64Array(size), im = new Float64Array(size);
    for (let i = 0; i < size; i++) re[i] = x[start + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
    fft(re, im);
    return bins.slice(0, -1).map((from, k) => {
      let p = 0;
      for (let i = from; i < Math.max(from + 1, bins[k + 1]!); i++) p += re[i]! ** 2 + im[i]! ** 2;
      return p;
    });
  };
  for (let start = margin; start + size < Math.min(reference.length, test.length) - margin; start += size / 2) {
    const a = power(reference, start), b = power(test, start);
    const floor = Math.max(...a) * 1e-6 + 1e-12;
    rows.push({ d: a.map((pa, k) => 10 * Math.log10((b[k]! + floor) / (pa + floor))), energy: a.reduce((s, v) => s + v, 0) });
  }
  const loudest = Math.max(...rows.map((row) => row.energy));
  const kept = rows.filter((row) => row.energy > loudest * 1e-5);
  const rms = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0) / v.length);
  return {
    all: kept.reduce((s, row) => s + rms(row.d), 0) / kept.length,
    high: kept.reduce((s, row) => s + rms(row.d.slice(high)), 0) / kept.length,
  };
}

// ---- 1. Upsampling a decimated stream ----------------------------------------------------------------

export interface UpsamplingRow { rate: number; method: string; snrDb: number; nsPerSample: number }

/** SNR of each interpolator against the band-limited signal (the most any interpolator can recover). */
export function compareUpsamplers(dsp: Dsp, signal: Float32Array, rates: readonly number[] = [2, 3, 4, 6]): UpsamplingRow[] {
  const rows: UpsamplingRow[] = [];
  for (const rate of rates) {
    const band = bandLimited(signal, rate), core = decimate(signal, rate), count = (core.length - 1) * rate + 1;
    const core32 = Float32Array.from(core);
    const methods: Array<[string, () => ArrayLike<number>]> = [
      ['linear', () => linearRead(core, count, 1 / rate)],
      ['cubic', () => cubicRead(core, count, 1 / rate)],
      ['SinWhisky', () => dsp.sinWhiskyRead(core32, 1 / rate, 0, count)],
      ['windowed sinc (64 taps)', () => sincRead(core, count, 0, 1 / rate)],
    ];
    for (const [method, run] of methods) {
      const started = performance.now();
      const y = run();
      const elapsed = performance.now() - started;
      rows.push({ rate, method, snrDb: snrDb(band, y), nsPerSample: (elapsed * 1e6) / count });
    }
  }
  return rows;
}

// ---- 2. Predictors -----------------------------------------------------------------------------------

export interface PredictorRow { rate: number; gains: Record<string, number>; circleBestShare: number }

/** Prediction gain (signal over residual, dB) of each fixed predictor and of choosing per 10 ms block. */
export function comparePredictors(dsp: Dsp, signal: Float32Array, rates: readonly number[] = [1, 2, 3]): PredictorRow[] {
  const names = ['previous', 'order 2', 'order 3', 'SinWhisky circle'];
  return rates.map((rate) => {
    const x = decimate(signal, rate), block = Math.round((0.01 * FS) / rate);
    const errors = [0, 0, 0, 0];
    let power = 0, fixedBest = 0, withCircle = 0, circleWins = 0, blocks = 0;
    for (let from = 3; from + block <= x.length; from += block) {
      const sums = [0, 0, 0, 0];
      for (let n = from; n < from + block; n++) {
        const a = x[n - 1]!, b = x[n - 2]!, c = x[n - 3]!;
        const predictions = [a, 2 * a - b, 3 * a - 3 * b + c, dsp.circleNext(c, b, a)];
        power += x[n]! ** 2;
        for (let k = 0; k < 4; k++) sums[k]! += (x[n]! - predictions[k]!) ** 2;
      }
      for (let k = 0; k < 4; k++) errors[k]! += sums[k]!;
      const fixed = Math.min(sums[0]!, sums[1]!, sums[2]!);
      fixedBest += fixed;
      withCircle += Math.min(fixed, sums[3]!);
      if (sums[3]! < fixed) circleWins++;
      blocks++;
    }
    const gains: Record<string, number> = {};
    names.forEach((name, k) => (gains[name] = 10 * Math.log10(power / errors[k]!)));
    gains['best polynomial per block'] = 10 * Math.log10(power / fixedBest);
    gains['best of all per block'] = 10 * Math.log10(power / withCircle);
    return { rate, gains, circleBestShare: circleWins / blocks };
  });
}

// ---- 3. Timing a known program at a low rate ---------------------------------------------------------

export interface TimingRow { rate: number; method: string; rmsUs: number; maxUs: number }

/**
 * A phone knows the program it receives, so it can time the PA by correlating that program with its
 * microphone. Here: 0.5 s windows at 40 fractional delays, microphone noise 10 dB under the program,
 * correlated at 48/rate kHz; the integer peak is refined by each method. Errors in µs.
 */
export function compareTiming(dsp: Dsp, program: Float32Array, rates: readonly number[] = [1, 3, 6, 12], trials = 40): TimingRow[] {
  const rows: TimingRow[] = [];
  const zoom = 32;
  const refine: Record<string, (c: Float64Array, k: number) => number> = {
    parabolic: (c, k) => {
      const den = c[k - 1]! - 2 * c[k]! + c[k + 1]!;
      return den < 0 ? k + (0.5 * (c[k - 1]! - c[k + 1]!)) / den : k;
    },
    'SinWhisky zoom': (c, k) => {
      const y = dsp.sinWhiskyRead(Float32Array.from(c.subarray(k - 3, k + 4)), 1 / zoom, 0, 6 * zoom + 1);
      let best = 0;
      for (let i = 1; i < y.length; i++) if (y[i]! > y[best]!) best = i;
      return k - 3 + best / zoom;
    },
    'cubic zoom': (c, k) => {
      const y = cubicRead(c, 2 * zoom + 1, 1 / zoom, k - 1);
      let best = 0;
      for (let i = 1; i < y.length; i++) if (y[i]! > y[best]!) best = i;
      return k - 1 + best / zoom;
    },
    'sinc zoom': (c, k) => {
      const y = sincRead(c, 2 * zoom + 1, k - 1, 1 / zoom, 16);
      let best = 0;
      for (let i = 1; i < y.length; i++) if (y[i]! > y[best]!) best = i;
      return k - 1 + best / zoom;
    },
  };
  for (const rate of rates) {
    const random = mulberry32(7 + rate), normal = gaussian(random);
    const errors: Record<string, number[]> = Object.fromEntries(Object.keys(refine).map((name) => [name, []]));
    for (let trial = 0; trial < trials; trial++) {
      const length = 24_000, start = 48_000 + Math.floor(random() * (program.length - 3 * 48_000));
      const delay = 100 + 20 * random();
      const reference = program.subarray(start, start + length + 4000);
      const mic = sincRead(program, length + 4000, start - delay, 1);
      let p = 0;
      for (const v of mic) p += v * v;
      const sigma = Math.sqrt(p / mic.length / 10);
      for (let i = 0; i < mic.length; i++) mic[i]! += sigma * normal();
      const r = decimate(reference, rate), m = decimate(mic, rate);
      const maxLag = Math.ceil(140 / rate) + 8, c = new Float64Array(maxLag + 1);
      const from = Math.ceil(2000 / rate), to = r.length - Math.ceil(2000 / rate);
      for (let lag = 0; lag <= maxLag; lag++) {
        let s = 0;
        for (let i = from; i < to; i++) s += m[i + lag]! * r[i]!;
        c[lag] = s;
      }
      let k = 4;
      for (let i = 4; i < maxLag - 4; i++) if (c[i]! > c[k]!) k = i;
      for (const [name, method] of Object.entries(refine)) errors[name]!.push(((method(c, k) * rate - delay) / FS) * 1e6);
    }
    for (const [method, values] of Object.entries(errors)) {
      rows.push({
        rate, method,
        rmsUs: Math.sqrt(values.reduce((s, v) => s + v * v, 0) / values.length),
        maxUs: Math.max(...values.map(Math.abs)),
      });
    }
  }
  return rows;
}

// ---- 4. SWC end to end -------------------------------------------------------------------------------

export interface CodecSettings { rate: number; frame: number; snrDb: number; shaping: number }
export interface CodecRun extends CodecSettings {
  kbps: number;
  /** SNR under the core's cutoff, against the band-limited input. */
  coreSnrDb: number;
  lsd: { all: number; high: number };
  encodeNs: number;
  decodeNs: number;
  /** Algorithmic delay: frame plus filter and look-ahead, ms. */
  delayMs: number;
  predictors: number[];
  output: Float32Array;
}

/** Encodes and decodes a signal frame by frame through the Wasm codec, aligned for comparison. */
export function runCodec(dsp: Dsp, signal: Float32Array, settings: CodecSettings): CodecRun {
  const { rate, frame } = settings;
  const input = dsp.configureSwcEncoder(settings);
  dsp.configureSwcDecoder(rate, frame);
  const decoded = new Float32Array(signal.length), predictors = [0, 0, 0, 0];
  let bytes = 0, frames = 0, encode = 0, decode = 0;
  for (let i = 0; i + frame <= signal.length; i += frame) {
    input.set(signal.subarray(i, i + frame));
    let t = performance.now();
    const packet = dsp.encodeSwc();
    encode += performance.now() - t;
    bytes += packet.length;
    frames++;
    predictors[dsp.swcLastPredictor]!++;
    const copy = packet.slice();
    t = performance.now();
    decoded.set(dsp.decodeSwc(copy).output, i);
    decode += performance.now() - t;
  }
  const delay = dsp.swcDelay(rate), samples = frames * frame;
  const output = decoded.slice(delay, samples);
  const reference = signal.subarray(0, output.length);
  return {
    ...settings,
    kbps: (bytes * 8) / (samples / FS) / 1000,
    coreSnrDb: snrDb(bandLimited(reference, rate), bandLimited(output, rate)),
    lsd: logSpectralDistance(reference, output),
    encodeNs: (encode * 1e6) / samples,
    decodeNs: (decode * 1e6) / samples,
    delayMs: ((frame + delay) / FS) * 1000,
    predictors,
    output,
  };
}

/** Aligns a reference codec's decoded output to the input (priming delay), by correlation. */
export function align(signal: Float32Array, decoded: Float32Array, maxLag = 6000): { output: Float32Array; lag: number } {
  let best = 0, bestValue = -Infinity;
  for (let lag = 0; lag < maxLag; lag++) {
    let s = 0;
    for (let i = 24_000; i < 48_000; i++) s += decoded[i + lag]! * signal[i]!;
    if (s > bestValue) {
      bestValue = s;
      best = lag;
    }
  }
  return { output: decoded.subarray(best, best + signal.length), lag: best };
}
