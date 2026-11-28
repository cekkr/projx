// Measurements for the equalizer and codec experiment (EQ_CODEC_EXPERIMENTS.md): the component equalizer of
// sinwhisky.rs (projx-dsp assembly/eq.ts) against conventional dividers and equalizers, and the quality
// metrics both halves share. Pure functions of their inputs (no files, no processes); eq-codec.ts runs them.
import type { Dsp, EqualizerOptions } from 'projx-dsp';

export const TAU = 2 * Math.PI;

/** In-place radix-2 complex FFT (forward, e^{−i…}); length a power of two. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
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
  for (let size = 2; size <= n; size <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1, ci = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k, b = a + size / 2;
        const tr = re[b]! * cr - im[b]! * ci, ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a]! += tr;
        im[a]! += ti;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) {
    re[i]! /= n;
    im[i]! /= n;
  }
}

/** A deterministic uniform generator in [−0.5, 0.5). */
export function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296 - 0.5;
  };
}

// ---- dividers ------------------------------------------------------------------------------------

/** Bands of a signal (they sum to `sum`, the input or what the divider makes of it), aligned with the input. */
export interface Division {
  bands: Float64Array[];
  /** Samples of delay the method needs before its output is complete (0 for causal filters). */
  latency: number;
  milliseconds: number;
}

/** The component equalizer's bands (projx-dsp `equalize`), latency removed. */
export function componentBands(dsp: Dsp, x: Float32Array, options: EqualizerOptions): Division {
  const start = performance.now();
  const { bands, latency } = dsp.equalize(x, options);
  return { bands: bands.map((b) => Float64Array.from(b)), latency, milliseconds: performance.now() - start };
}

/** RBJ biquad coefficients [b0, b1, b2, a1, a2] (a0 normalized). */
type Biquad = [number, number, number, number, number];

function butterworth2(omega: number, high: boolean): Biquad {
  // Bilinear transform with prewarping, Q = 1/√2 (RBJ cookbook).
  const w = Math.min(omega, Math.PI * 0.999);
  const alpha = Math.sin(w) / Math.SQRT2;
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b0 = high ? (1 + cos) / 2 : (1 - cos) / 2;
  const b1 = high ? -(1 + cos) : 1 - cos;
  return [b0 / a0, b1 / a0, b0 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
}

/** RBJ peaking equalizer section at ω with gain in dB and bandwidth `q`. */
export function peaking(omega: number, gainDb: number, q: number): Biquad {
  const a = 10 ** (gainDb / 40);
  const alpha = Math.sin(omega) / (2 * q);
  const cos = Math.cos(omega);
  const a0 = 1 + alpha / a;
  return [(1 + alpha * a) / a0, (-2 * cos) / a0, (1 - alpha * a) / a0, (-2 * cos) / a0, (1 - alpha / a) / a0];
}

export function biquad(x: ArrayLike<number>, [b0, b1, b2, a1, a2]: Biquad): Float64Array {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let n = 0; n < x.length; n++) {
    const v = b0 * x[n]! + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x[n]!;
    y2 = y1;
    y1 = v;
    y[n] = v;
  }
  return y;
}

/** Linkwitz–Riley 4th order (two cascaded Butterworth 2nd orders) low or high pass. */
function lr4(x: ArrayLike<number>, omega: number, high: boolean): Float64Array {
  const section = butterworth2(omega, high);
  return biquad(biquad(x, section), section);
}

/**
 * The classic causal crossover: Linkwitz–Riley 4th order at every edge, the lower bands passed through the
 * higher edges' allpasses (LP + HP of an LR4 pair is an allpass) so the bands sum to an allpass of the
 * input: flat in level, not in phase.
 */
export function linkwitzRiley(x: ArrayLike<number>, edges: number[]): Division {
  const start = performance.now();
  const bands: Float64Array[] = [];
  let rest: Float64Array = Float64Array.from(x);
  for (let e = 0; e < edges.length; e++) {
    let low = lr4(rest, edges[e]!, false);
    // The allpasses of the edges above keep every band in phase with the ones above it.
    for (let f = e + 1; f < edges.length; f++) {
      const lp = lr4(low, edges[f]!, false);
      const hp = lr4(low, edges[f]!, true);
      low = lp.map((v, i) => v + hp[i]!);
    }
    bands.push(low);
    rest = lr4(rest, edges[e]!, true);
  }
  bands.push(rest);
  return { bands, latency: 0, milliseconds: performance.now() - start };
}

/**
 * Masking a spectrum (PAPER_EQ_COMPRESSION §2.2): Hann-windowed frames of `window` samples at hop
 * window/2, each frame's FFT bins assigned to bands by brick-wall masks, overlap-added. The masks sum to
 * one and the periodic Hann windows sum to one, so the bands sum to the input exactly; a tone's leakage
 * goes to whichever band its kernel falls in.
 */
export function spectralMask(x: ArrayLike<number>, edges: number[], window = 2048): Division {
  const start = performance.now();
  const hop = window / 2;
  const n = x.length;
  const bands = Array.from({ length: edges.length + 1 }, () => new Float64Array(n));
  const fr = new Float64Array(window), fi = new Float64Array(window);
  const re = new Float64Array(window), im = new Float64Array(window);
  const band = (k: number) => {
    const omega = (TAU * Math.min(k, window - k)) / window;
    let b = 0;
    while (b < edges.length && omega >= edges[b]!) b++;
    return b;
  };
  const owners = Int32Array.from({ length: window }, (_, k) => band(k));
  for (let frame = -hop; frame < n; frame += hop) {
    for (let i = 0; i < window; i++) {
      const t = frame + i;
      fr[i] = t >= 0 && t < n ? x[t]! * (0.5 - 0.5 * Math.cos((TAU * i) / window)) : 0;
      fi[i] = 0;
    }
    fft(fr, fi);
    for (let b = 0; b <= edges.length; b++) {
      for (let k = 0; k < window; k++) {
        const mine = owners[k] === b;
        re[k] = mine ? fr[k]! : 0;
        im[k] = mine ? fi[k]! : 0;
      }
      fft(re, im, true);
      for (let i = 0; i < window; i++) {
        const t = frame + i;
        if (t >= 0 && t < n) bands[b]![t]! += re[i]!;
      }
    }
  }
  return { bands, latency: window, milliseconds: performance.now() - start };
}

/** A graphic equalizer of RBJ peaking sections, one per band at its geometric centre (octave Q). */
export function peakingEqualizer(x: ArrayLike<number>, edges: number[], gainsDb: number[], top = Math.PI * 0.9): Float64Array {
  let y: Float64Array = Float64Array.from(x);
  const bounds = [edges[0]! / 4, ...edges, top];
  for (let b = 0; b < gainsDb.length; b++) {
    if (gainsDb[b] === 0) continue;
    const centre = Math.sqrt(bounds[b]! * bounds[b + 1]!);
    const octaves = Math.log2(bounds[b + 1]! / bounds[b]!);
    const q = Math.sqrt(2 ** octaves) / (2 ** octaves - 1);
    y = biquad(y, peaking(Math.min(centre, Math.PI * 0.95), gainsDb[b]!, q));
  }
  return y;
}

// ---- metrics -------------------------------------------------------------------------------------

export const db = (v: number) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

export function rms(x: ArrayLike<number>, from = 0, to = x.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i]! ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Least-squares amplitude of a tone at ω in x[from, to). */
export function toneAmplitude(x: ArrayLike<number>, omega: number, from: number, to: number): number {
  let cc = 0, ss = 0, cs = 0, xc = 0, xs = 0;
  for (let t = from; t < to; t++) {
    const c = Math.cos(omega * t), s = Math.sin(omega * t);
    cc += c * c;
    ss += s * s;
    cs += c * s;
    xc += x[t]! * c;
    xs += x[t]! * s;
  }
  const det = cc * ss - cs * cs;
  const a = (xc * ss - xs * cs) / det;
  const b = (xs * cc - xc * cs) / det;
  return Math.hypot(a, b);
}

/** Largest |a − b| relative to the largest |a|. */
export function relativeError(a: ArrayLike<number>, b: ArrayLike<number>, from = 0, to = a.length): number {
  let error = 0, peak = 0;
  for (let i = from; i < to; i++) {
    error = Math.max(error, Math.abs(a[i]! - b[i]!));
    peak = Math.max(peak, Math.abs(a[i]!));
  }
  return error / peak;
}

/** Signal-to-noise ratio of `test` against `reference`, dB. */
export function snr(reference: ArrayLike<number>, test: ArrayLike<number>): number {
  let signal = 0, error = 0;
  const n = Math.min(reference.length, test.length);
  for (let i = 0; i < n; i++) {
    signal += reference[i]! ** 2;
    error += (test[i]! - reference[i]!) ** 2;
  }
  return error === 0 ? Infinity : 10 * Math.log10(signal / error);
}

/**
 * Log-spectral distance (dB, RMS over third-octave bands 100 Hz–20 kHz, averaged over 1024-sample Hann
 * frames that hold at least 1e-5 of the loudest frame's energy) at sample rate `rate`.
 */
export function logSpectralDistance(reference: ArrayLike<number>, test: ArrayLike<number>, rate: number): number {
  const size = 1024;
  const edges: number[] = [];
  for (let f = 100; f < Math.min(20_000, rate / 2); f *= 2 ** (1 / 3)) edges.push(f);
  edges.push(Math.min(20_000, rate / 2));
  const bins = edges.map((f) => Math.round((f / rate) * size));
  const power = (x: ArrayLike<number>, start: number) => {
    const re = new Float64Array(size), im = new Float64Array(size);
    for (let i = 0; i < size; i++) re[i] = x[start + i]! * (0.5 - 0.5 * Math.cos((TAU * i) / size));
    fft(re, im);
    return bins.slice(0, -1).map((from, k) => {
      let p = 0;
      for (let i = from; i < Math.max(from + 1, bins[k + 1]!); i++) p += re[i]! ** 2 + im[i]! ** 2;
      return p;
    });
  };
  const rows: Array<{ d: number[]; energy: number }> = [];
  for (let start = 0; start + size <= Math.min(reference.length, test.length); start += size / 2) {
    const a = power(reference, start), b = power(test, start);
    const floor = Math.max(...a) * 1e-6 + 1e-12;
    rows.push({ d: a.map((pa, k) => 10 * Math.log10((b[k]! + floor) / (pa + floor))), energy: a.reduce((s, v) => s + v, 0) });
  }
  const loudest = Math.max(...rows.map((r) => r.energy));
  const kept = rows.filter((r) => r.energy > loudest * 1e-5);
  return kept.reduce((s, r) => s + Math.sqrt(r.d.reduce((t, v) => t + v * v, 0) / r.d.length), 0) / kept.length;
}

// ---- synthetic tests -----------------------------------------------------------------------------

export interface LeakageRow { method: string; offsets: number[]; leakDb: number[] }

/**
 * A tone `offset` resolutions (2π/2048) from an edge, in faint noise: the level that reaches the other
 * band, relative to its own band's, for each method. Negative offsets are below the edge.
 */
export function edgeLeakage(dsp: Dsp, edge: number, offsets: number[], seconds = 1, rate = 44_100): LeakageRow[] {
  const bin = TAU / 2048;
  const n = Math.round(seconds * rate);
  const methods: Array<[string, (x: Float32Array) => Division]> = [
    ['component (zero-phase)', (x) => componentBands(dsp, x, { edges: [edge] })],
    ['component (causal)', (x) => componentBands(dsp, x, { edges: [edge], lookahead: 0 })],
    ['Butterworth zero-phase alone', (x) => componentBands(dsp, x, { edges: [edge], maxTones: 0 })],
    ['Linkwitz–Riley 4', (x) => linkwitzRiley(x, [edge])],
    ['spectral mask (Hann 2048)', (x) => spectralMask(x, [edge])],
  ];
  return methods.map(([method, divide]) => ({
    method,
    offsets,
    leakDb: offsets.map((offset) => {
      const random = noise(17);
      const omega = edge + offset * bin;
      const x = Float32Array.from({ length: n }, (_, t) => 0.5 * Math.sin(omega * t + 0.3) + 1e-4 * random());
      const { bands } = divide(x);
      const [own, other] = offset < 0 ? [0, 1] : [1, 0];
      const from = 8192, to = n - 8192;
      return db(toneAmplitude(bands[other]!, omega, from, to) / toneAmplitude(bands[own]!, omega, from, to));
    }),
  }));
}

export interface GainRow { method: string; worstDb: number; meanDb: number; nearEdgeDb: number }

/**
 * Gain accuracy: tones at random frequencies across three bands (some within two resolutions of an
 * edge) in noise 50 dB down, equalized by `gainsDb`; each tone's output amplitude against its band's
 * target. Returns the worst and mean |error| in dB, and the worst for tones near an edge.
 */
export function gainAccuracy(dsp: Dsp, edges: number[], gainsDb: number[], seconds = 2, rate = 44_100, seed = 5): GainRow[] {
  const random = noise(seed);
  const bin = TAU / 2048;
  const n = Math.round(seconds * rate);
  const tones: Array<{ omega: number; amplitude: number; phase: number; near: boolean }> = [];
  for (let k = 0; k < 18; k++) {
    let omega = 0.01 + (0.6 - 0.01) * (random() + 0.5);
    let near = false;
    if (k % 3 === 0) {
      omega = edges[(k / 3) % edges.length]! + (random() * 4) * bin;
      near = true;
    }
    tones.push({ omega, amplitude: 0.05 + 0.1 * (random() + 0.5), phase: TAU * random(), near });
  }
  // Keep tones a few resolutions apart, so each one's amplitude can be measured on its own.
  tones.sort((a, b) => a.omega - b.omega);
  const spaced = tones.filter((tone, k) => k === 0 || tone.omega - tones[k - 1]!.omega > 3 * bin);
  const x = Float32Array.from({ length: n }, (_, t) => spaced.reduce((s, tone) => s + tone.amplitude * Math.sin(tone.omega * t + tone.phase), 0) + 3e-3 * random());
  const target = (omega: number) => {
    let b = 0;
    while (b < edges.length && omega >= edges[b]!) b++;
    return 10 ** (gainsDb[b]! / 20);
  };
  const gains = gainsDb.map((g) => 10 ** (g / 20));
  const weighted = (division: Division) => {
    const y = new Float64Array(n);
    division.bands.forEach((band, b) => band.forEach((v, t) => (y[t]! += gains[b]! * v)));
    return y;
  };
  const outputs: Array<[string, ArrayLike<number>]> = [
    ['component (zero-phase)', dsp.equalize(x, { edges }, gains).output],
    ['component (causal)', dsp.equalize(x, { edges, lookahead: 0 }, gains).output],
    ['Butterworth zero-phase alone', dsp.equalize(x, { edges, maxTones: 0 }, gains).output],
    ['Linkwitz–Riley 4', weighted(linkwitzRiley(x, edges))],
    ['spectral mask (Hann 2048)', weighted(spectralMask(x, edges))],
    ['RBJ peaking (one per band)', peakingEqualizer(x, edges, gainsDb)],
  ];
  return outputs.map(([method, y]) => {
    const from = 8192, to = n - 8192;
    const errors = spaced.map((tone) => ({ near: tone.near, error: Math.abs(db(toneAmplitude(y, tone.omega, from, to) / (tone.amplitude * target(tone.omega)))) }));
    return {
      method,
      worstDb: Math.max(...errors.map((e) => e.error)),
      meanDb: errors.reduce((s, e) => s + e.error, 0) / errors.length,
      nearEdgeDb: Math.max(0, ...errors.filter((e) => e.near).map((e) => e.error)),
    };
  });
}

export interface TransientRow { method: string; preEchoDb: number; ringDb: number }

/**
 * A click in silence with the middle band removed (gains 1, 0, 1): energy of the output more than
 * `guard` samples before the click (pre-echo) and after it (ringing), relative to the click's own.
 */
export function transient(dsp: Dsp, edges: number[], guard = 64, rate = 44_100): TransientRow[] {
  const n = rate;
  const at = n / 2;
  const x = new Float32Array(n);
  x[at] = 0.8;
  const gains = [1, 0, 1];
  const weighted = (division: Division) => {
    const y = new Float64Array(n);
    division.bands.forEach((band, b) => band.forEach((v, t) => (y[t]! += gains[b]! * v)));
    return y;
  };
  const outputs: Array<[string, ArrayLike<number>]> = [
    ['component (zero-phase)', dsp.equalize(x, { edges }, gains).output],
    ['component (causal)', dsp.equalize(x, { edges, lookahead: 0 }, gains).output],
    ['Butterworth zero-phase alone', dsp.equalize(x, { edges, maxTones: 0 }, gains).output],
    ['Linkwitz–Riley 4', weighted(linkwitzRiley(x, edges))],
    ['spectral mask (Hann 2048)', weighted(spectralMask(x, edges))],
  ];
  return outputs.map(([method, y]) => {
    let before = 0, after = 0, total = 0;
    for (let t = 0; t < n; t++) {
      const e = y[t]! ** 2;
      total += e;
      if (t < at - guard) before += e;
      if (t > at + guard) after += e;
    }
    return { method, preEchoDb: 10 * Math.log10(before / total), ringDb: 10 * Math.log10(after / total) };
  });
}
