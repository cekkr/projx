// Measuring the Opus encoder's whole delay so the announced OpusHead pre-skip states it (PROTOCOL §10.2).
// Chromium's encoder announces libopus's 312-sample look-ahead, but at 44.1 kHz its resampler to Opus's
// 48 kHz adds about 35 samples more (simulator/CODEC_EXPERIMENTS.md, "Codec delay"). Pure: no DOM or WebCodecs.

/** Opus decodes at 48 kHz; pre-skip counts samples at this rate. */
export const OPUS_RATE = 48_000;
/** Length of the test tone the worker encodes at startup. */
export const CALIBRATION_FRAMES_10MS = 30;
const TONES = 24;
const MEASURE_FROM = 4_800;
const MEASURE_LENGTH = 7_200;
const MAX_LAG = 1_440;
/** The measured delay may exceed the header by up to one frame, never fall short of it by more than this. */
const MAX_SHORTFALL_SAMPLES = 2;
const MIN_CORRELATION = 0.9;

/** Log-spaced tones from 180 Hz to 6.7 kHz with fixed phases: defined at any instant, so at any rate. */
export function calibrationTone(sampleRate: number, frames: number, delaySamples48k = 0): Float32Array<ArrayBuffer> {
  return toneSum(sampleRate, frames, delaySamples48k, 180, 1.17, 0.618_033_988_75);
}

/** Tones at `lowestHz · ratio^k` with phases `2π·frac(k · phaseStep)`; another choice gives an independent signal. */
export function toneSum(
  sampleRate: number, frames: number, delaySamples48k: number, lowestHz: number, ratio: number, phaseStep: number,
): Float32Array<ArrayBuffer> {
  const out = new Float32Array(frames);
  for (let k = 0; k < TONES; k++) {
    const hz = lowestHz * ratio ** k;
    const phase = 2 * Math.PI * ((k * phaseStep) % 1);
    const step = (2 * Math.PI * hz) / sampleRate;
    const start = phase - (2 * Math.PI * hz * delaySamples48k) / OPUS_RATE;
    for (let n = 0; n < frames; n++) out[n]! += 0.03 * Math.sin(start + step * n);
  }
  return out;
}

export interface LagMeasurement {
  /** Decoded sample `j` carries the tone's sample `j − lagSamples` at 48 kHz. */
  lagSamples: number;
  correlation: number;
}

/**
 * Normalized cross-correlation of a decoded 48 kHz signal against its reference (the test tone by default)
 * over 150 ms after the first 100 ms, at lags of 0–30 ms, refined by a parabola.
 */
export function measureLag(
  decoded: Float32Array, reference: Float32Array = calibrationTone(OPUS_RATE, MEASURE_FROM + MEASURE_LENGTH),
): LagMeasurement {
  if (decoded.length < MEASURE_FROM + MEASURE_LENGTH || reference.length < MEASURE_FROM + MEASURE_LENGTH) {
    throw new RangeError('The decoded signal or its reference is too short');
  }
  let decodedEnergy = 0;
  for (let j = MEASURE_FROM; j < MEASURE_FROM + MEASURE_LENGTH; j++) decodedEnergy += decoded[j]! ** 2;
  const values = new Float64Array(MAX_LAG + 1);
  for (let lag = 0; lag <= MAX_LAG; lag++) {
    let sum = 0;
    let energy = 0;
    for (let j = MEASURE_FROM; j < MEASURE_FROM + MEASURE_LENGTH; j++) {
      const r = reference[j - lag]!;
      sum += decoded[j]! * r;
      energy += r * r;
    }
    values[lag] = energy > 0 && decodedEnergy > 0 ? sum / Math.sqrt(energy * decodedEnergy) : 0;
  }
  let best = 0;
  for (let lag = 1; lag <= MAX_LAG; lag++) if (values[lag]! > values[best]!) best = lag;
  // A peak at either end of the search cannot be refined; the plausibility check rejects it anyway.
  if (best === 0 || best === MAX_LAG) return { lagSamples: best, correlation: values[best]! };
  const left = values[best - 1]!;
  const right = values[best + 1]!;
  const curvature = left - 2 * values[best]! + right;
  return { lagSamples: best + (curvature < 0 ? (0.5 * (left - right)) / curvature : 0), correlation: values[best]! };
}

/** The pre-skip field of a mono or stereo `OpusHead` version 1 (little-endian bytes 10–11). */
export function opusPreSkip(description: Uint8Array): number {
  if (description.length !== 19 || description[8] !== 1 || (description[9] !== 1 && description[9] !== 2)) throw new Error('Not a mono or stereo OpusHead version 1');
  return description[10]! | (description[11]! << 8);
}

/** A copy of the header announcing `preSkip`. */
export function withPreSkip(description: Uint8Array<ArrayBuffer>, preSkip: number): Uint8Array<ArrayBuffer> {
  opusPreSkip(description);
  if (!Number.isInteger(preSkip) || preSkip < 0 || preSkip > 0xffff) throw new RangeError('Pre-skip must fit 16 bits');
  const copy = description.slice();
  copy[10] = preSkip & 0xff;
  copy[11] = preSkip >> 8;
  return copy;
}

/**
 * The pre-skip to announce: the measured delay, rounded to a sample. Rejects a weak measurement, one shorter
 * than the encoder's own header, or one more than a frame longer, since each would misplace every frame.
 */
export function announcedPreSkip(headerPreSkip: number, measurement: LagMeasurement): number {
  const { lagSamples, correlation } = measurement;
  if (!(correlation >= MIN_CORRELATION)) throw new Error(`The Opus delay test tone decoded poorly (correlation ${correlation.toFixed(3)})`);
  if (!(lagSamples >= headerPreSkip - MAX_SHORTFALL_SAMPLES && lagSamples <= headerPreSkip + 480)) {
    throw new Error(`The Opus encoder's measured delay (${lagSamples.toFixed(1)} samples) disagrees with its header (${headerPreSkip})`);
  }
  return Math.max(headerPreSkip, Math.round(lagSamples));
}
