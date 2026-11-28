// Finds known signals in a recording with the projx-dsp cross-correlation kernel: overlap-save blocks,
// the earliest strong arrival (direct path ahead of louder echoes), and the signal's gain there.
// ProbeDetector looks for the one calibration probe; AnnounceDetector for many coded announces at
// once. Both configure the kernel, so use one detector per Dsp instance at a time.
//
// Two methods, selectable per scene:
// - `matched` (default): band-limited matched filter with an adaptive noise-floor threshold (CFAR).
//   It keeps the full time-bandwidth gain, so it works in outdoor noise.
// - `phat`: GCC-PHAT. Robust in reverberant rooms, but whitening every bin throws away that gain: in
//   the simulator it fails once per-bin SNR drops below about −10 dB, which is typical at a party.

import type { Dsp } from 'projx-dsp';
import type { ProbeSpec } from '../world/scene.ts';
import { ANNOUNCE, ANNOUNCE_CODES, announceWaveform, type AnnounceBand } from './announce.ts';
import { probeSamples, waveformSamples, type Waveform } from './probe.ts';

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
/**
 * Announces have autocorrelation sidelobes up to 0.216 of the peak (announce.ts), ahead of it as well
 * as behind, so their first-arrival threshold sits 4 dB above that: a direct path more than 9 dB
 * weaker than a later echo is missed.
 */
export const ANNOUNCE_FIRST_ARRIVAL_RATIO = 0.35;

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
    // A peak that straddles two blocks crosses the threshold at the end of the first one without a
    // local maximum there, so the search continues into the next blocks.
    let start = 0;
    let peak: ReturnType<Dsp['xcorrFirstPeak']> = null;
    for (let block = maxima.findIndex((value) => value >= threshold); block >= 0 && block < maxima.length && !peak; block++) {
      start = block * this.#step;
      this.#correlate(recording, start, phat);
      peak = this.#dsp.xcorrFirstPeak(0, this.#step, threshold);
    }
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

/** One code's arrival in a recording. */
export interface CodeDetection {
  code: number;
  /** First arrival, fractional samples from the start of the recording. */
  lagSamples: number;
  /** Matched-filter gain at the first arrival (peak amplitude of that copy). */
  gain: number;
  /** First arrival over the median noise floor of this code's correlation, dB. */
  snrDb: number;
  /** The strongest copy, which may be a later echo. */
  peak: { lagSamples: number; gain: number };
}

export interface AnnounceResult {
  detections: Map<number, CodeDetection>;
  /** Every code that cleared its noise floor, before cross-talk rejection. */
  candidates: Map<number, CodeDetection>;
  /** Codes whose apparent arrival was only another code leaking through (cross-talk). */
  crossTalk: number[];
}

/**
 * A code weaker than this fraction of another code, within one announce length of it, is taken to be
 * that code's cross-talk (several nearby codes' bounds add in power). The codes share one chip in seventeen (−25 dB); partial chip overlaps and the
 * chips' spectral skirts raise the leak: 0.14 at worst between any two codes, with or without a
 * distorting loudspeaker.
 */
export const CROSS_TALK_RATIO = 0.25;

/**
 * A device that cancelled its own announce still leaks it into other codes at about −26 dB of its
 * level (loudspeaker distortion and echoes the canceller does not model), so near its own announce it
 * ignores codes weaker than this fraction of that level (−20 dB).
 */
export const SELF_LEAK_RATIO = 0.1;

/** A strong signal already accounted for (such as the device's own, cancelled announce). */
export interface KnownSignal {
  lagSamples: number;
  gain: number;
  /** Candidates weaker than ratio × gain within one announce length of it are its leak. */
  ratio: number;
  /** Its own code, which it does not mask. */
  code?: number;
  /** Extra lags after it that its echoes can still leak into, samples. */
  tailSamples?: number;
}

/** Echoes of a device's own announce reach its microphone for about this long after it. */
export const SELF_ECHO_S = 0.1;
/**
 * Finds coded announces with the kernel's reference bank: each overlap-save block is transformed once
 * and correlated with every expected code. A code must clear its own noise floor (CFAR, as for the
 * probe), and must not be explained as cross-talk from a much stronger code nearby.
 */
export class AnnounceDetector {
  readonly #dsp: Dsp;
  readonly #input: Float32Array;
  readonly #size: number;
  readonly #step: number;
  readonly #length: number;
  readonly #minimumCoherence: number;
  readonly #slots = new Map<number, number>();

  constructor(dsp: Dsp, sampleRate: number, codes: readonly number[] = allCodes(), size = 8192, band: AnnounceBand = ANNOUNCE, minimumCoherence = 0) {
    if (!Number.isFinite(minimumCoherence) || minimumCoherence < 0 || minimumCoherence > 1) throw new RangeError('coherence threshold must be within 0..1');
    this.#minimumCoherence = minimumCoherence;
    const reference = announceWaveform(1, band);
    if (band.highHz >= sampleRate / 2) throw new RangeError('announce band must be below Nyquist');
    const { input } = dsp.configureXcorr(size);
    dsp.setXcorrBand(Math.max(1, Math.floor((band.lowHz * size) / sampleRate)), Math.min(size / 2 - 1, Math.ceil((band.highHz * size) / sampleRate)));
    this.#length = Math.round(reference.durationS * sampleRate);
    if (this.#length > size) throw new RangeError('announce is longer than the transform');
    for (const code of codes) {
      input.set(waveformSamples(announceWaveform(code, band), sampleRate));
      this.#slots.set(code, dsp.addXcorrBankReference(this.#length).slot);
    }
    this.#dsp = dsp;
    this.#input = input;
    this.#size = size;
    this.#step = size - this.#length + 1;
  }

  #load(recording: Float32Array, start: number): void {
    const end = Math.min(recording.length, start + this.#size);
    this.#input.set(recording.subarray(start, end));
    this.#input.fill(0, end - start);
    this.#dsp.transformXcorrBlock();
  }

  /**
   * The earliest local maximum at or above `threshold` that `accept` takes, searching blocks from
   * `fromBlock` (to `toBlock` at most). A peak that straddles two blocks crosses the threshold at the
   * end of the first one without a local maximum there, so the search runs on into the next blocks.
   */
  #peaks(
    recording: Float32Array,
    slot: number,
    fromBlock: number,
    threshold: number,
    accept: (lagSamples: number, gain: number) => boolean,
    toBlock = Infinity,
  ): { lagSamples: number; gain: number } | null {
    const dsp = this.#dsp;
    const blocks = Math.ceil(recording.length / this.#step);
    for (let block = Math.max(0, fromBlock); block < Math.min(blocks, toBlock + 2); block++) {
      this.#load(recording, block * this.#step);
      dsp.computeXcorrBank(slot, false);
      for (let from = 0; from < this.#step;) {
        const peak = dsp.xcorrFirstPeak(from, this.#step, threshold);
        if (!peak) break;
        const lagSamples = block * this.#step + peak.lag;
        if (accept(lagSamples, peak.value)) return { lagSamples, gain: peak.value };
        // Sub-sample refinement can place the peak up to half a sample before the index it was found at.
        from = Math.max(from + 1, Math.round(peak.lag) + 1);
      }
    }
    return null;
  }

  /**
   * Per-block maxima of `slot`'s correlation over the lags that no stronger signal in `sources`
   * explains. Blocks untouched by any leak window keep their raw maximum; the others are recomputed,
   * split at the window edges, with the kernel's range maxima.
   */
  #maskedMaxima(
    recording: Float32Array,
    slot: number,
    code: number,
    raw: readonly number[],
    sources: ReadonlyArray<KnownSignal & { code: number }>,
  ): number[] {
    const dsp = this.#dsp;
    const others = sources.filter((source) => source.code !== code);
    return raw.map((rawMax, block) => {
      const start = block * this.#step;
      const windows = others
        .map((source) => ({
          from: source.lagSamples - this.#length - start,
          to: source.lagSamples + this.#length + (source.tailSamples ?? 0) - start,
          level: source.ratio * source.gain,
        }))
        .filter((window) => window.to > 0 && window.from < this.#step);
      if (windows.length === 0 || rawMax >= Math.sqrt(windows.reduce((sum, window) => sum + window.level ** 2, 0))) return rawMax;
      this.#load(recording, start);
      dsp.computeXcorrBank(slot, false);
      const edges = [...new Set([0, this.#step, ...windows.flatMap((window) => [window.from, window.to])
        .map((edge) => Math.min(this.#step, Math.max(0, Math.ceil(edge))))])].sort((a, b) => a - b);
      let best = -Infinity;
      for (let k = 0; k + 1 < edges.length; k++) {
        const from = edges[k]!;
        const to = edges[k + 1]!;
        if (to <= from) continue;
        const level = Math.sqrt(windows.filter((window) => window.from < to && window.to > from).reduce((sum, window) => sum + window.level ** 2, 0));
        const value = dsp.xcorrMax(from, to);
        if (value >= level) best = Math.max(best, value);
      }
      return best;
    });
  }

  /**
   * Detects codes whose copies may arrive stretched in time by movement (Doppler) or a clock's drift.
   * The recording is read back at candidate rates with the kernel's band-limited resampler: speeding
   * it up or slowing it down puts a moving source's frequencies back on the ones its reference holds,
   * which the FFT correlation needs (a copy 300 ppm off, 0.1 m/s, no longer peaks at its lag).
   *
   * `ratesFor(code)` gives each code's candidate rates (by default only 1): a grid over the speed bound,
   * or a narrow window around the rate the devices' shared velocities predict. Every code is detected
   * at the union of those rates (the leak masking needs them all together), keeps the best of its own
   * candidates by matched-filter gain, and is refined a quarter and a half grid step either side. Lags
   * are mapped back to the recording's samples.
   */
  detectMoving(
    recording: Float32Array,
    codes: readonly number[],
    known: readonly KnownSignal[],
    ratesFor: (code: number) => readonly number[],
  ): MovingResult {
    const results = new Map<number, AnnounceResult>();
    const atRate = (rate: number): AnnounceResult => {
      const key = Math.round(rate * 1e9);
      const cached = results.get(key);
      if (cached) return cached;
      let result: AnnounceResult;
      if (rate === 1) {
        result = this.detect(recording, codes, known);
      } else {
        const warped = this.detect(this.#dsp.warp(recording, rate), codes, known.map((signal) => ({
          ...signal,
          lagSamples: signal.lagSamples / rate,
          ...(signal.tailSamples === undefined ? {} : { tailSamples: signal.tailSamples / rate }),
        })));
        const back = (detection: CodeDetection): CodeDetection => ({
          ...detection,
          lagSamples: detection.lagSamples * rate,
          peak: { ...detection.peak, lagSamples: detection.peak.lagSamples * rate },
        });
        result = {
          detections: new Map([...warped.detections].map(([code, detection]) => [code, back(detection)])),
          candidates: new Map([...warped.candidates].map(([code, detection]) => [code, back(detection)])),
          crossTalk: warped.crossTalk,
        };
      }
      results.set(key, result);
      return result;
    };
    const best = new Map<number, { rate: number; detection: CodeDetection; candidate: CodeDetection | undefined }>();
    const crossTalkEverywhere = new Set<number>();
    const consider = (code: number, rate: number) => {
      const result = atRate(rate);
      if (result.crossTalk.includes(code)) crossTalkEverywhere.add(code);
      const detection = result.detections.get(code);
      const current = best.get(code);
      if (detection && (!current || detection.gain > current.detection.gain)) {
        best.set(code, { rate, detection, candidate: result.candidates.get(code) });
      }
    };
    const grids = new Map(codes.map((code) => [code, ratesFor(code)]));
    // Every rate some code needs, in order, so the union is computed once.
    const union = [...new Set([...grids.values()].flat())].sort((a, b) => a - b);
    for (const rate of union) {
      for (const code of codes) {
        if (grids.get(code)!.includes(rate)) consider(code, rate);
      }
    }
    for (const code of codes) {
      const grid = grids.get(code)!;
      const entry = best.get(code);
      if (!entry || grid.length < 2) continue;
      const spacing = Math.min(...grid.slice(1).map((rate, k) => Math.abs(rate - grid[k]!)));
      for (const offset of [-0.5, -0.25, 0.25, 0.5]) consider(code, entry.rate + offset * spacing);
    }
    const detections = new Map([...best].map(([code, entry]) => [code, entry.detection]));
    return {
      detections,
      candidates: new Map([...best].map(([code, entry]) => [code, entry.candidate ?? entry.detection])),
      crossTalk: [...crossTalkEverywhere].filter((code) => !detections.has(code)),
      rates: new Map([...best].map(([code, entry]) => [code, entry.rate])),
    };
  }

  /** Detects each of `codes` (each must be in the bank) in `recording`. */
  detect(recording: Float32Array, codes: readonly number[], known: readonly KnownSignal[] = []): AnnounceResult {
    const dsp = this.#dsp;
    const slots = codes.map((code) => {
      const slot = this.#slots.get(code);
      if (slot === undefined) throw new RangeError(`code ${code} is not in this detector's bank`);
      return slot;
    });
    const maxima = codes.map(() => [] as number[]);
    const floors = codes.map(() => [] as number[]);
    for (let start = 0; start < recording.length; start += this.#step) {
      this.#load(recording, start);
      slots.forEach((slot, index) => {
        dsp.computeXcorrBank(slot, false);
        maxima[index]!.push(dsp.xcorrMax(0, this.#step));
        floors[index]!.push(dsp.xcorrMean(0, this.#step));
      });
    }

    // Each code's strongest copy leaks into the others, whether that code turns out to be a speaker or
    // is itself masked, so every one of them is a leak source. Around a lag, the sources within one
    // announce length (plus their echo tails) can leak up to ratio × their gain each, and their leaks,
    // with unrelated phases, add in power. A weaker copy is leak; each code's strongest copy is sought
    // only among lags where it stands above that bound.
    const sources: Array<KnownSignal & { code: number }> = known.map((source) => ({ ...source, code: source.code ?? 0 }));
    codes.forEach((code, index) => {
      const raw = Math.max(...maxima[index]!);
      if (!(raw > 0)) return;
      const peak = this.#peaks(recording, slots[index]!, maxima[index]!.indexOf(raw), raw * 0.999, () => true);
      if (peak) sources.push({ ...peak, ratio: CROSS_TALK_RATIO, code });
    });
    const leakBound = (code: number, lagSamples: number) => Math.sqrt(sources.reduce((sum, source) => (source.code !== code
      && lagSamples > source.lagSamples - this.#length && lagSamples < source.lagSamples + this.#length + (source.tailSamples ?? 0)
      ? sum + (source.ratio * source.gain) ** 2 : sum), 0));
    const explained = (code: number, lagSamples: number, gain: number) => gain < leakBound(code, lagSamples);
    const order = codes.map((code, index) => ({ code, index, raw: Math.max(...maxima[index]!) }))
      .sort((a, b) => b.raw - a.raw);

    const detections = new Map<number, CodeDetection>();
    const candidates = new Map<number, CodeDetection>();
    const crossTalk: number[] = [];
    for (const { code, index, raw } of order) {
      const floor = [...floors[index]!].sort((a, b) => a - b)[floors[index]!.length >> 1] ?? 0;
      const minimum = MIN_PEAK_TO_FLOOR * floor;
      if (!(raw >= minimum) || raw <= 0) continue;
      const blockMaxima = this.#maskedMaxima(recording, slots[index]!, code, maxima[index]!, sources);
      const strongest = Math.max(...blockMaxima);
      if (!(strongest >= minimum)) {
        crossTalk.push(code);
        continue;
      }
      const strongestBlock = blockMaxima.indexOf(strongest);
      const peak = this.#peaks(recording, slots[index]!, strongestBlock, strongest * 0.999,
        (lagSamples, gain) => !explained(code, lagSamples, gain));
      if (!peak) continue;
      if (dsp.xcorrBankCoherence(slots[index]!, peak.gain) < this.#minimumCoherence) continue;
      const threshold = Math.max(minimum, ANNOUNCE_FIRST_ARRIVAL_RATIO * peak.gain);
      // The earliest unexplained copy above the threshold, up to the strongest.
      const first = this.#peaks(recording, slots[index]!, blockMaxima.findIndex((value) => value >= threshold), threshold,
        (lagSamples, gain) => lagSamples >= peak.lagSamples - 0.5 || !explained(code, lagSamples, gain), strongestBlock) ?? peak;
      const arrival = first.lagSamples <= peak.lagSamples ? first : peak;
      const detection: CodeDetection = { code, ...arrival, snrDb: 20 * Math.log10(arrival.gain / Math.max(floor, 1e-12)), peak };
      candidates.set(code, detection);
      detections.set(code, detection);
    }
    return { detections, candidates, crossTalk };
  }
}

/**
 * Candidate reading rates for a detector that must find copies stretched by movement: a path that
 * shortens or lengthens at v m/s compresses or stretches the signal by 1 − v/c. Reading the recording
 * at rate r (r = 1 + L'/c for a path growing at L' m/s) puts the copy back on its reference's time
 * scale and frequencies. `stepPpm` is the grid spacing. The announce's matched filter loses 0.65 dB
 * 100 ppm off, 2.7 dB 200 ppm off, and finds the wrong lag 300 ppm off; and because its chips are
 * up-chirps, delay and Doppler trade against each other, so on a 400 ppm grid a ghost about 1 m/s off
 * (at a lag 0.5 ms off) can outscore a copy 200 ppm from the nearest rate. Hence 200 ppm, refined.
 */
export function dopplerRates(maxSpeedMps: number, c = 343, stepPpm = DOPPLER_STEP_PPM): number[] {
  const steps = Math.ceil(maxSpeedMps / c / (stepPpm * 1e-6));
  return Array.from({ length: 2 * steps + 1 }, (_, k) => 1 + (k - steps) * stepPpm * 1e-6);
}

/** Coarse rate grid spacing (see dopplerRates). */
export const DOPPLER_STEP_PPM = 200;

/**
 * Candidate rates around a predicted path growth rate (from the devices' shared velocities and
 * positions), ± `uncertaintyMps`, on the same grid spacing; always at least the nearest three.
 */
export function dopplerWindow(expectedMps: number, uncertaintyMps: number, c = 343, stepPpm = DOPPLER_STEP_PPM): number[] {
  const step = stepPpm * 1e-6;
  const center = 1 + expectedMps / c;
  const steps = Math.max(1, Math.ceil(uncertaintyMps / c / step));
  return Array.from({ length: 2 * steps + 1 }, (_, k) => center + (k - steps) * step);
}

/** An announce detection plus the reading rate its copy matched best. */
export interface MovingResult extends AnnounceResult {
  /** Per detected code: the reading rate r that matched (1 + the path's growth rate over c). */
  rates: Map<number, number>;
}

function allCodes(): number[] {
  return Array.from({ length: ANNOUNCE_CODES }, (_, index) => index + 1);
}

/**
 * Cancels a known copy from a recording, as a device cancels its own announce before listening for
 * others (like acoustic echo cancellation): subtracts `gain` × the clean waveform at `lagSamples`.
 * The canceller knows only what the device sent, not its loudspeaker's distortion or its echoes, and
 * the lag and gain are estimates, so a residual remains.
 */
export function subtractCopy(recording: Float32Array, waveform: Waveform, lagSamples: number, gain: number, sampleRate: number): Float32Array {
  const result = Float32Array.from(recording);
  const first = Math.max(0, Math.ceil(lagSamples));
  const last = Math.min(result.length - 1, Math.floor(lagSamples + waveform.durationS * sampleRate));
  for (let n = first; n <= last; n++) {
    result[n] = (result[n] ?? 0) - gain * waveform.at((n - lagSamples) / sampleRate);
  }
  return result;
}
