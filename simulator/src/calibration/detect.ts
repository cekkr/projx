// Finds the probe in a recording with the appx-dsp cross-correlation kernel: overlap-save blocks,
// the earliest strong arrival (direct path ahead of louder echoes), and the probe's gain there.
//
// Two methods, selectable per scene:
// - `matched` (default): band-limited matched filter with an adaptive noise-floor threshold (CFAR).
//   It keeps the full time-bandwidth gain, so it works in outdoor noise.
// - `phat`: GCC-PHAT. Robust in reverberant rooms, but whitening every bin throws away that gain: in
//   the simulator it fails once per-bin SNR drops below about −10 dB, which is typical at a party.

import type { Dsp } from 'appx-dsp';
import type { ProbeSpec } from '../world/scene.ts';
import { probeSamples } from './probe.ts';

export type DetectionMethod = 'matched' | 'phat';

export interface Detection {
  /** Arrival of the probe's start, in (fractional) samples from the start of the recording. */
  lagSamples: number;
  /** Detection margin: arrival peak over the noise floor (matched), or the PHAT peak as dB (phat). */
  snrDb: number;
  /** Matched-filter gain of the probe copy at the arrival: its peak digital amplitude. */
  gain: number;
}

/**
 * Matched filter: the peak must exceed this many times the mean envelope (14 dB). Over the ~70 000
 * lags of a recording window, 13 dB still let noise peaks through in the simulator.
 */
export const MIN_PEAK_TO_FLOOR = 5;
/** PHAT peaks below this are treated as noise (noise alone peaks near √(ln n / bins) ≈ 0.16). */
export const MIN_PHAT = 0.3;
/** First-arrival thresholds relative to the strongest peak. PHAT compresses weaker early arrivals. */
const FIRST_ARRIVAL_RATIO: Record<DetectionMethod, number> = { matched: 0.3, phat: 0.2 };

export class ProbeDetector {
  readonly #dsp: Dsp;
  readonly #input: Float32Array;
  readonly #output: Float32Array;
  readonly #size: number;
  readonly #step: number;
  readonly #method: DetectionMethod;

  constructor(dsp: Dsp, probe: ProbeSpec, sampleRate: number, method: DetectionMethod = 'matched', size = 8192) {
    const reference = probeSamples(probe, sampleRate);
    const { input, output } = dsp.configureXcorr(size);
    input.set(reference);
    const low = Math.max(1, Math.floor((probe.lowHz * size) / sampleRate));
    const high = Math.min(size / 2 - 1, Math.ceil((probe.highHz * size) / sampleRate));
    dsp.setXcorrReference(reference.length, low, high);
    this.#dsp = dsp;
    this.#input = input;
    this.#output = output;
    this.#size = size;
    this.#method = method;
    // Overlap-save: each block yields the lags that do not wrap around.
    this.#step = size - reference.length + 1;
  }

  #correlate(recording: Float32Array, start: number, phat: boolean): void {
    const end = Math.min(recording.length, start + this.#size);
    this.#input.set(recording.subarray(start, end));
    this.#input.fill(0, end - start);
    this.#dsp.computeXcorr(phat);
  }

  detect(recording: Float32Array): Detection | null {
    const phat = this.#method === 'phat';
    const maxima: number[] = [];
    const floors: number[] = [];
    for (let start = 0; start < recording.length; start += this.#step) {
      this.#correlate(recording, start, phat);
      maxima.push(this.#dsp.xcorrMax(0, this.#step));
      floors.push(this.#dsp.xcorrMean(0, this.#step));
    }
    const strongest = Math.max(...maxima);
    // The median block floor ignores the one or two blocks that contain the probe.
    const floor = [...floors].sort((a, b) => a - b)[floors.length >> 1] ?? 0;
    const minimum = phat ? MIN_PHAT : MIN_PEAK_TO_FLOOR * floor;
    if (!(strongest >= minimum) || strongest <= 0) {
      return null;
    }
    const threshold = Math.max(minimum, FIRST_ARRIVAL_RATIO[this.#method] * strongest);
    const block = maxima.findIndex((value) => value >= threshold);
    const start = block * this.#step;
    this.#correlate(recording, start, phat);
    const peak = this.#dsp.xcorrFirstPeak(0, this.#step, threshold);
    if (!peak) {
      return null;
    }
    let gain = peak.value;
    if (phat) {
      this.#dsp.computeXcorr(false);
      gain = this.#output[Math.min(this.#size - 1, Math.round(peak.lag))] ?? 0;
    }
    const snrDb = 20 * Math.log10(phat ? peak.value / MIN_PHAT * MIN_PEAK_TO_FLOOR : peak.value / Math.max(floor, 1e-12));
    return { lagSamples: start + peak.lag, snrDb, gain };
  }
}
