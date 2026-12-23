// Every microphone's capture of the program, rendered and correlated (docs/PROTOCOL.md §7's continuous
// refinement from the program, prototyped): what a phone records while the party plays, and what it can
// tell from it by correlating the program it knows.
//
// - Rendering: each playing loudspeaker's program goes through its own distortion (4× oversampled soft
//   clipping, program.ts) and is split into the six §9 bands (auralize.ts's filters, which add up to one
//   impulse); every path to the microphone (direct, over hills and roofs, through and around structures,
//   the ground bounce, facade echoes: propagation.ts at each band's centre) adds a delayed, scaled copy
//   with its planned delay and band gain, the microphone's response, and the band's noise (ambient, the
//   microphone's own, noise sources), then the converter clips. A phone that plays through a guest's
//   loudspeaker hears it from where it stands, like anyone else. The recording runs on the phone's clock:
//   its idea of the DJ's time is off by its clock-sync residual.
// - Correlating: 85 ms chunks of the known program, each correlated (the `projx-dsp` matched filter, band
//   limited) with the recording where it can arrive, and the envelopes averaged over seconds of chunks;
//   peaks are picked by the kernel too. The phone knows the program and when the DJ played it; it knows
//   nothing of the paths, levels, or other speakers.
// - `timeHost`: every microphone times the PA per band during calibration (only the PA plays), from a
//   window its coarse location predicts. It replaces the oracle's assumed program correlation.
// - `listen`: once the plans play, every microphone measures the arrivals it hears (300 Hz–5 kHz, the
//   band every loudspeaker plays, matched so that copies weigh by their energy): the first, the echo (a
//   copy more than 50 ms after the first), and the local now, to compare with what the model predicts
//   there. Peaks that a stronger peak's own program sidelobes explain (a beat, a bar, a held note) are
//   not arrivals: the phone knows the program's self-similarity.
//
// Pure and deterministic for a scene, a program, and a playback; no product code uses it.

import { BAND_COUNT, BAND_EDGES_HZ } from 'projx-node-helper/spatial';
import type { Dsp } from 'projx-dsp';
import { bandKernels, BAND_KERNEL_LENGTH } from '../world/auralize.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { metricsFor, playbackGainDb, type Arrival, type Playback } from '../world/field.ts';
import { inaudibleAt, isPrimary, micPosition, micResponseDb, sourceOf, speakerResponseDb, type Path } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import type { Device, Scene } from '../world/scene.ts';
import { renderSpeakerPcm } from './program.ts';
import { bandNoiseDb, signalPaths, splToDigital } from './render.ts';
import { firstArrival, type Observation } from './run.ts';

/** How far away a neighbour at the relay ceiling is still listened for, metres (it sets the listening window). */
const LISTEN_REACH_M = 300;
/** Samples of the program in one reference chunk, and the correlation's transform size. */
export const CHUNK = 4_096;
export const XCORR_SIZE = 8_192;
/**
 * Lags at each end of a correlation block that its wrapped part leaks into: the kernel's analytic
 * envelope is circular over the block, and a continuous program fills the wrapped lags too (a probe
 * does not), so each block keeps only its centre. Without the guard, every block's first lags peaked.
 */
const GUARD = 512;
/** Clean lags each correlation block yields (overlap-save, less the guards). */
const STEP = XCORR_SIZE - CHUNK + 1 - 2 * GUARD;
const FULL_RATE_GRID = { rate: 48_000, size: XCORR_SIZE, chunk: CHUNK, guard: GUARD, step: STEP };
const DECIMATION = 8;
const LOW_RATE_GRID = {
  rate: FULL_RATE_GRID.rate / DECIMATION, size: XCORR_SIZE / DECIMATION, chunk: CHUNK / DECIMATION,
  guard: GUARD / DECIMATION, step: Math.ceil(STEP / DECIMATION),
};
const LOW_RATE_BANDS = 4;
/**
 * Program chunks averaged: 32 (2.7 s) to time the PA, 36 (3.1 s) to hear the party. Over 1 s, a
 * classical excerpt's own correlation keeps sidelobes at −9 dB beyond 50 ms, which read as echoes; over
 * 3 s they fall to −12 dB.
 */
export const HOST_CHUNKS = 32;
export const LISTEN_CHUNKS = 36;
/**
 * An averaged envelope's peak must reach this many times its median to count (6 dB, 8 dB in the
 * 2–5 kHz band, 9.5 dB above 5 kHz). Measured with the PA silent (the control) on the countryside with
 * Beethoven: noise alone peaks at up to 1.4 times the median in bands 0–3, 1.9 in band 4, and 11 in
 * band 5, where a classical recording has little energy; band 5 therefore also needs the other bands'
 * agreement (`CROSS_BAND_S`).
 */
export const PROGRAM_DETECT_RATIO: readonly number[] = [2, 2, 2, 2, 2.5, 3];
/** Every path reaches every band within a few milliseconds: a band further than this from the others' median is a false peak. */
export const CROSS_BAND_S = 0.005;
/** The one detection threshold of `listen` (300 Hz–5 kHz). */
const LISTEN_DETECT_RATIO = 2.5;
/**
 * The first arrival is the earliest peak at this fraction of the strongest (−6 dB). Music is tonal: a
 * held note leaves correlation sidelobes one period either side of the peak, up to about 0.4 of it with
 * the matched filter (the probe's 0.3 picked them); whitening (PHAT) lowers them.
 */
const FIRST_ARRIVAL_RATIO = 0.5;
/** `listen`'s first arrival: within 10 dB of the strongest, as field.ts's spread. */
const LISTEN_FIRST_RATIO = 10 ** (-10 / 20);
/** The PA is searched from this long before to 160 ms after the arrival its coarse location predicts. */
const HOST_SEARCH_BEFORE_S = 0.03;
const HOST_WINDOWS = 3;
/** What `listen` correlates: the band every loudspeaker of the catalogue plays. */
export const LISTEN_BAND = { lowHz: 300, highHz: 5_000 } as const;
/**
 * A peak no stronger than this many times what a stronger peak's own program sidelobe puts there is that
 * sidelobe, not an arrival (a beat, a bar, a held note repeats the program: `#selfSimilarity`).
 */
const SIDELOBE_MARGIN = 1.5;
/** The program's self-similarity is known over lags up to this, s. */
const SELF_SPAN_S = 6;
/** A copy this long after the first is an echo, as in field.ts. */
const ECHO_S = 0.05;
/** Peaks and arrivals within this of the loudest count (−20 dB), as in field.ts. */
const SIGNIFICANT_RATIO = 0.1;
/** Paths more than this under the loudest in their band are not rendered, dB. */
const RENDER_RANGE_DB = 50;
/** Timing floor of a correlated arrival, as for ranging (oracle.ts). */
const TIMING_FLOOR_S = 60e-6;
/** Where the program starts in the DJ's time for the chunks correlated, seconds (any instant would do). */
const PROGRAM_EPOCH_S = 20;

const HALF = (BAND_KERNEL_LENGTH - 1) / 2;
/** Centre (geometric mean) of each §9 band, where paths are propagated. */
const CENTRES = Array.from({ length: BAND_COUNT }, (_, band) => Math.sqrt(BAND_EDGES_HZ[band]! * BAND_EDGES_HZ[band + 1]!));
/** Noise bands: the §9 bands, the first from 20 Hz and the last to 20 kHz. */
const NOISE_EDGES = [20, ...BAND_EDGES_HZ.slice(1, BAND_COUNT), 20_000];

/** One copy of the program at a microphone, in one band. */
interface Copy {
  deviceId: string;
  kind: Path['kind'];
  band: number;
  drive: number;
  /** When it arrives, true time relative to the DJ playing it, s. */
  timeS: number;
  /** Its level as a program level at the band centre (field.ts's convention), dB SPL. */
  levelDb: number;
  /** Digital amplitude factor on the unit-RMS band signal, with the path's phase sign. */
  amplitude: number;
}

/** The PA per band at one microphone, as a correlation found it (undefined: not found in that band). */
export interface HostTiming {
  propagationS: number;
  sigmaS: number;
  levelDb: number;
  /** Peak over the envelope's median, dB. */
  marginDb: number;
}

interface HostReference {
  programLevelDb: number;
  receiverClockUncertaintyS: number;
  hostClockUncertaintyS: number;
  /** Estimated microphone samples per program sample, anchored at the first sample. */
  sampleRateRatio?: number;
  /** Opt-in timing trial for bands 0–3. The other bands are unmeasured. */
  correlationRateHz?: 6_000 | 48_000;
}

/** A microphone's measurement of the PA, per band, with the truth for scoring. */
export interface HostCapture {
  id: string;
  distanceM: number;
  bands: Array<HostTiming | undefined>;
  /** What the model says, per band: the first arrival's time on the phone's clock and its level. */
  truth: Array<{ propagationS: number; levelDb: number; noiseDb: number } | undefined>;
  /** Found in no band: the phone reports the PA inaudible (P2P §57.2). */
  inaudible: boolean;
  /** Whether the same correlation found anything with the PA silent (a false detection); null where the control did not run. */
  falseDetection: boolean | null;
}

/** What one microphone hears once the plans play: measured by correlation, and predicted by the model. */
export interface ListenCapture {
  id: string;
  distanceM: number;
  /** Its own playback delay, when it plays. */
  delayS: number | null;
  measured: { firstS: number; nowS: number; echoDb: number; peaks: number } | null;
  predicted: { firstS: number; nowS: number; echoDb: number; levelDb: number } | null;
  /** The copies at the microphone (bands 2–4 together), for the maps: when each speaker's sound arrives. */
  copies: Array<{ deviceId: string; timeS: number; levelDb: number; primary: boolean }>;
}

export class ProgramCapture {
  readonly #scene: Scene;
  readonly #dsp: Dsp;
  readonly #pcm: Float32Array;
  readonly #rms: number;
  readonly #kernels: Float32Array[];
  /** What a device plays instead of the program, and the RMS its level refers to (PROTOCOL §11.2). */
  readonly #channels: ReadonlyMap<string, Float32Array>;
  readonly #channelRms: number;
  /** Per loudspeaker drive: the distorted program split into the six bands, unit RMS overall. */
  readonly #bands = new Map<string, Float32Array[]>();
  readonly #quiet: Scene;
  /** Whiten the correlation (GCC-PHAT) to time arrivals; levels always come from the matched filter. */
  readonly #phat: boolean;
  #self: Float32Array | undefined;
  #antiAlias: Float32Array | undefined;
  #lowRateReference: Float32Array | undefined;

  constructor(scene: Scene, dsp: Dsp, pcm: Float32Array, options: { phat?: boolean; channels?: ReadonlyMap<string, Float32Array> } = {}) {
    if (scene.sampleRate !== 48_000 || pcm.length < 4 * XCORR_SIZE || !pcm.every(Number.isFinite)) {
      throw new RangeError('program must be finite mono PCM at 48 kHz, at least 0.7 s long');
    }
    const rms = Math.sqrt(dsp.analyzeLevel(pcm).sumSquares / pcm.length);
    if (!(rms > 0)) throw new RangeError('program must contain sound');
    this.#scene = scene;
    this.#dsp = dsp;
    this.#pcm = pcm;
    this.#rms = rms;
    this.#kernels = bandKernels().map((kernel) => Float32Array.from(kernel));
    // Noise without the PA's music: the music is rendered, not modelled as noise.
    this.#quiet = { ...scene, musicDuringCalibration: false };
    this.#phat = options.phat ?? true;
    // A stereo program's sides keep their balance: both levels refer to the sides' mean power.
    this.#channels = options.channels ?? new Map();
    let power = 0;
    for (const channel of this.#channels.values()) {
      if (channel.length !== pcm.length || !channel.every(Number.isFinite)) throw new RangeError('a channel must be finite PCM as long as the program');
      power += dsp.analyzeLevel(channel).sumSquares / pcm.length / this.#channels.size;
    }
    this.#channelRms = Math.sqrt(power) || rms;
  }

  get durationS(): number {
    return this.#pcm.length / this.#scene.sampleRate;
  }

  /** What `deviceId` plays through a loudspeaker of `drive`, in bands (looped at its ends). */
  #bandsOf(drive: number, deviceId: string): Float32Array[] {
    const channel = this.#channels.get(deviceId);
    const rms = channel ? this.#channelRms : this.#rms;
    const key = `${drive.toFixed(1)}${channel ? `:${deviceId}` : ''}`;
    const cached = this.#bands.get(key);
    if (cached) return cached;
    const n = this.#pcm.length;
    const dry = renderSpeakerPcm(this.#dsp, channel ?? this.#pcm, Number(drive.toFixed(1)));
    // Circular filtering: pad with the loop's other end so the bands loop cleanly too.
    const padded = new Float32Array(n + 2 * HALF);
    for (let i = 0; i < padded.length; i++) padded[i] = dry[(i - HALF + n) % n]!;
    const bands = this.#kernels.map((kernel) => {
      const filtered = this.#dsp.convolve(padded, kernel);
      return filtered.slice(2 * HALF, 2 * HALF + n).map((value) => value / rms);
    });
    this.#bands.set(key, bands);
    return bands;
  }

  /** Every copy of the program `playback` puts at `receiver`'s microphone, per band. */
  copiesAt(receiver: Device, playback: ReadonlyMap<string, Playback>): Copy[] {
    const scene = this.#scene;
    const microphone = micPosition(scene, receiver);
    const copies: Copy[] = [];
    for (const device of scene.devices) {
      const play = playback.get(device.id);
      if (!play) continue;
      const source = sourceOf(device);
      CENTRES.forEach((frequency, band) => {
        const gain = playbackGainDb(play, frequency);
        if (gain === null) return;
        if (device !== receiver && inaudibleAt(scene, device, source, microphone, frequency, gain)) return;
        const response = speakerResponseDb(source, frequency) + micResponseDb(receiver, frequency);
        for (const path of signalPaths(scene, device, receiver, frequency)) {
          const levelDb = source.programLevelDb + gain + response + path.gainDb;
          copies.push({
            deviceId: device.id, kind: path.kind, band, drive: source.speaker.drive,
            timeS: play.delayS + play.timingErrorS + path.delayS,
            levelDb,
            amplitude: splToDigital(scene, levelDb) * Math.cos(path.phaseRad),
          });
        }
      });
    }
    const loudest = new Map<number, number>();
    for (const copy of copies) loudest.set(copy.band, Math.max(loudest.get(copy.band) ?? -Infinity, copy.levelDb));
    return copies.filter((copy) => copy.levelDb >= loudest.get(copy.band)! - RENDER_RANGE_DB);
  }

  /**
   * The recording at `receiver` of `length` samples from `startS` on its own clock (its idea of the DJ's
   * time): every copy, the band noise, and the converter's clipping. `tag` seeds the noise.
   */
  render(receiver: Device, copies: readonly Copy[], startS: number, length: number, tag: string): Float32Array {
    const scene = this.#scene;
    const fs = scene.sampleRate;
    const output = new Float32Array(length);
    const n = this.#pcm.length;
    // Sample k is heard at true time startS + k/fs + the phone's clock-sync residual.
    const trueStart = startS + receiver.syncErrorS;
    for (const copy of copies) {
      const signal = this.#bandsOf(copy.drive, copy.deviceId)[copy.band]!;
      const position = (trueStart - copy.timeS) * fs;
      const whole = Math.floor(position);
      const frac = position - whole;
      const a0 = copy.amplitude * (1 - frac);
      const a1 = copy.amplitude * frac;
      let index = ((whole % n) + n) % n;
      for (let k = 0; k < length; k++) {
        const next = index + 1 === n ? 0 : index + 1;
        output[k]! += a0 * signal[index]! + a1 * signal[next]!;
        index = next;
      }
    }
    // Band noise: white noise through one filter that sums each band's filter at that band's level.
    const combined = new Float32Array(BAND_KERNEL_LENGTH);
    this.#kernels.forEach((kernel, band) => {
      const rms = splToDigital(scene, bandNoiseDb(this.#quiet, receiver, NOISE_EDGES[band]!, NOISE_EDGES[band + 1]!));
      const energy = kernel.reduce((sum, value) => sum + value * value, 0);
      for (let i = 0; i < kernel.length; i++) combined[i]! += (kernel[i]! * rms) / Math.sqrt(energy);
    });
    const normal = gaussian(mulberry32(hashSeed(`capture:${receiver.id}:${tag}`, scene.seed)));
    const white = Float32Array.from({ length: length + 2 * HALF }, () => normal());
    const noise = this.#dsp.convolve(white, combined);
    for (let k = 0; k < length; k++) output[k] = Math.max(-1, Math.min(1, output[k]! + noise[k + 2 * HALF]!));
    return output;
  }

  /** The clean program played at DJ time `timeS`, `length` samples (what every phone knows). */
  #programAt(timeS: number, length: number): Float32Array {
    const n = this.#pcm.length;
    const start = Math.round(timeS * this.#scene.sampleRate);
    return Float32Array.from({ length }, (_, k) => this.#pcm[(((start + k) % n) + n) % n]!);
  }

  /** The existing complementary bands sum to a 2 kHz low-pass. Remove its common FIR delay. */
  #decimate(samples: Float32Array, start = 0, count = Math.ceil(samples.length / DECIMATION)): Float32Array {
    this.#antiAlias ??= Float32Array.from({ length: BAND_KERNEL_LENGTH }, (_, i) => {
      let sum = 0;
      for (let band = 0; band < LOW_RATE_BANDS; band++) sum += this.#kernels[band]![i]!;
      return sum;
    });
    const filtered = this.#dsp.convolve(samples, this.#antiAlias);
    return Float32Array.from({ length: count }, (_, i) => filtered[start + HALF + i * DECIMATION]!);
  }

  /**
   * The averaged correlation envelope of `recording` (starting GUARD samples before `lagFromS` after the
   * first chunk's DJ time) with `chunks` consecutive program chunks from `PROGRAM_EPOCH_S`, over `windows` blocks of
   * lags from `lagFromS`, band-limited to `lowHz`–`highHz`. Index j is the lag lagFromS + j/fs.
   */
  #envelope(
    recording: Float32Array, chunks: number, windows: number, lowHz: number, highHz: number, phat = this.#phat,
    offset = 0, { rate, size, chunk, guard, step } = FULL_RATE_GRID, reference?: Float32Array,
  ): Float32Array {
    const dsp = this.#dsp;
    const { input, output } = dsp.configureXcorr(size);
    const low = Math.max(1, Math.floor((lowHz * size) / rate));
    const high = Math.min(size / 2 - 1, Math.ceil((highHz * size) / rate));
    const envelope = new Float32Array(windows * step + 1);
    // Chunks weigh by their energy in the band: a quiet passage would otherwise amplify the noise it
    // is correlated with (the matched filter is normalized by the reference's energy).
    let total = 0;
    for (let k = 0; k < chunks; k++) {
      input.set(reference?.subarray(k * chunk, (k + 1) * chunk) ?? this.#programAt(PROGRAM_EPOCH_S + (k * chunk) / rate, chunk));
      const energy = dsp.setXcorrReference(chunk, low, high);
      if (!(energy > 0)) continue;
      total += energy;
      for (let w = 0; w < windows; w++) {
        const start = k * chunk + offset + w * step;
        input.set(recording.subarray(start, start + size));
        dsp.computeXcorr(phat);
        for (let l = 0; l < step; l++) envelope[w * step + l]! += output[guard + l]! * energy;
      }
    }
    for (let j = 0; j < envelope.length; j++) envelope[j] = total > 0 ? envelope[j]! / total : 0;
    envelope[windows * step] = envelope[windows * step - 1]!;
    return envelope;
  }

  /** Peaks of an envelope at or above `threshold`, earliest first, with the kernel's sub-sample refinement. */
  #peaks(envelope: Float32Array, threshold: number, limit = Infinity, size = XCORR_SIZE): Array<{ lag: number; value: number }> {
    const dsp = this.#dsp;
    const { output } = dsp.configureXcorr(size);
    const peaks: Array<{ lag: number; value: number }> = [];
    // The envelope is longer than the kernel's buffer: search it block by block. Each block's last lag
    // needs its right neighbour, so the next block starts one lag before it and searches from its second.
    let from = 0;
    let searchFrom = 0;
    while (peaks.length < limit) {
      const count = Math.min(size, envelope.length - from);
      output.fill(0);
      output.set(envelope.subarray(from, from + count));
      const end = count - 1;
      let lag = searchFrom;
      while (peaks.length < limit) {
        const peak = dsp.xcorrFirstPeak(lag, end, threshold);
        if (!peak) break;
        peaks.push({ lag: from + peak.lag, value: peak.value });
        // The refinement moves a peak by up to half a lag either way: resume after its sample.
        lag = Math.max(lag, Math.ceil(peak.lag)) + 1;
      }
      if (from + count >= envelope.length) break;
      from += end - 1;
      searchFrom = 1;
    }
    return peaks;
  }

  /**
   * The program's own correlation over the chunks `listen` uses, lags −SELF_SPAN_S…+SELF_SPAN_S, relative
   * to its peak at 0: what a single clean arrival looks like, sidelobes included. A phone can compute it,
   * since it knows the program.
   */
  #selfSimilarity(): Float32Array {
    if (this.#self) return this.#self;
    const fs = this.#scene.sampleRate;
    const span = Math.round(SELF_SPAN_S * fs);
    const windows = Math.ceil((2 * span + 1) / STEP);
    const clean = this.#programAt(PROGRAM_EPOCH_S - SELF_SPAN_S - GUARD / fs, LISTEN_CHUNKS * CHUNK + windows * STEP + XCORR_SIZE);
    const envelope = this.#envelope(clean, LISTEN_CHUNKS, windows, LISTEN_BAND.lowHz, LISTEN_BAND.highHz, false);
    const peak = envelope[span]!;
    this.#self = envelope.map((value) => value / peak);
    return this.#self;
  }

  /** Peaks that are not a stronger peak's program sidelobe, earliest first. */
  #arrivals(peaks: ReadonlyArray<{ lag: number; value: number }>): Array<{ lag: number; value: number }> {
    const self = this.#selfSimilarity();
    const span = Math.round(SELF_SPAN_S * this.#scene.sampleRate);
    const kept: Array<{ lag: number; value: number }> = [];
    for (const peak of [...peaks].sort((a, b) => b.value - a.value)) {
      let explained = 0;
      for (const other of kept) {
        const index = span + Math.round(peak.lag - other.lag);
        if (index >= 0 && index < self.length) explained = Math.max(explained, other.value * self[index]!);
      }
      if (peak.value > SIDELOBE_MARGIN * explained) kept.push(peak);
    }
    return kept.sort((a, b) => a.lag - b.lag);
  }

  /** Median of an envelope: its noise floor. */
  static #median(values: Float32Array): number {
    return ProgramCapture.#quantile(values, 0.5);
  }

  static #quantile(values: Float32Array, q: number): number {
    const sorted = Float32Array.from(values).sort();
    return sorted[Math.floor(q * (sorted.length - 1))] ?? 0;
  }

  /** Search and recording bounds given the predicted travel time on the program clock. */
  static hostWindow(predictedS: number): { lagFromS: number; startS: number; length: number } {
    const lagFromS = Math.max(0, predictedS - HOST_SEARCH_BEFORE_S);
    return {
      lagFromS,
      startS: PROGRAM_EPOCH_S + lagFromS - GUARD / 48_000,
      length: HOST_CHUNKS * CHUNK + HOST_WINDOWS * STEP + XCORR_SIZE,
    };
  }

  /**
   * Calibration: `receiver` times the PA per band from `HOST_CHUNKS` of program, only the PA playing, in
   * the window its coarse position `gps` predicts. With `silent`, the PA does not play (the control).
   */
  timeHost(pa: Device, receiver: Device, gps: { x: number; y: number }, silent = false): Array<HostTiming | undefined> {
    const scene = this.#scene;
    const c = speedOfSound(scene.estimator.temperatureC);
    const predicted = Math.hypot(gps.x - pa.x, gps.y - pa.y, pa.above - receiver.above) / c;
    const { lagFromS, startS, length } = ProgramCapture.hostWindow(predicted);
    const copies = silent ? [] : this.copiesAt(receiver, new Map([[pa.id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]]));
    const recording = this.render(receiver, copies, startS, length, silent ? 'host-control' : 'host');
    return this.estimateHost(recording, lagFromS, {
      programLevelDb: pa.programLevelDb,
      receiverClockUncertaintyS: receiver.clockUncertaintyS,
      hostClockUncertaintyS: pa.clockUncertaintyS,
    });
  }

  /** Time the known program from a capture anchored at the search window's first sample. */
  estimateHost(
    recording: Float32Array,
    lagFromS: number,
    { programLevelDb, receiverClockUncertaintyS, hostClockUncertaintyS, sampleRateRatio = 1, correlationRateHz = 48_000 }: HostReference,
  ): Array<HostTiming | undefined> {
    const { length } = ProgramCapture.hostWindow(0);
    if (!(sampleRateRatio >= 0.999 && sampleRateRatio <= 1.001)) throw new RangeError('invalid host capture rate');
    if (recording.length <= Math.ceil((length - 1) * Math.max(1, sampleRateRatio))) throw new RangeError('incomplete host capture');
    const lowRate = correlationRateHz === 6_000;
    const grid = lowRate ? LOW_RATE_GRID : FULL_RATE_GRID;
    const { rate, size, step, chunk } = grid;
    let program: Float32Array | undefined;
    if (lowRate) {
      const paddedLength = HOST_CHUNKS * CHUNK + 2 * HALF;
      this.#lowRateReference ??= this.#decimate(this.#programAt(PROGRAM_EPOCH_S - HALF / FULL_RATE_GRID.rate, paddedLength), HALF, HOST_CHUNKS * chunk);
      program = this.#lowRateReference;
      recording = this.#decimate(recording);
    }
    const count = lowRate ? HOST_CHUNKS * chunk + HOST_WINDOWS * step + size : length;
    const samples = sampleRateRatio === 1 ? recording : this.#dsp.warp(recording, sampleRateRatio, 0, count);
    // The program at the PA's nominal level, as the recording's scale sees the known program.
    const reference = splToDigital(this.#scene, programLevelDb) / this.#rms;
    const found = CENTRES.map((_, band) => {
      if (lowRate && band >= LOW_RATE_BANDS) return undefined;
      const [low, high] = [BAND_EDGES_HZ[band]!, BAND_EDGES_HZ[band + 1]!];
      const envelope = this.#envelope(samples, HOST_CHUNKS, HOST_WINDOWS, low, high, this.#phat, 0, grid, program);
      const floor = ProgramCapture.#median(envelope);
      const strongest = envelope.reduce((max, value) => Math.max(max, value), 0);
      const ratio = PROGRAM_DETECT_RATIO[band]!;
      if (!(strongest >= ratio * floor) || !(strongest > 0)) return undefined;
      const [first] = this.#peaks(envelope, Math.max(ratio * floor, FIRST_ARRIVAL_RATIO * strongest), 1, size);
      if (!first) return undefined;
      const marginDb = 20 * Math.log10(first.value / floor);
      // The copy's gain is the matched filter's value there (a whitened peak reads no level): one block
      // of lags around the peak is enough.
      const lag = Math.round(first.lag);
      const offset = Math.min(Math.max(0, lag - (step >> 1)), (HOST_WINDOWS - 1) * step);
      const gain = this.#phat ? this.#envelope(samples, HOST_CHUNKS, 1, low, high, false, offset, grid, program)[lag - offset]! : first.value;
      // A correlation peak is about one over the bandwidth wide, and a whitened peak's margin over the
      // envelope's median is not an SNR: σ shrinks with the square root of the margin from half the
      // width (the bass bands time to about a millisecond, the upper ones to tens of microseconds).
      const timing = Math.max(TIMING_FLOOR_S, 0.5 / (high - low) / 10 ** (marginDb / 40));
      return {
        propagationS: lagFromS + first.lag / rate,
        sigmaS: Math.hypot(timing, receiverClockUncertaintyS, hostClockUncertaintyS),
        levelDb: programLevelDb + 20 * Math.log10(Math.max(gain, 1e-12) / reference),
        marginDb,
      };
    });
    // Cross-band consistency: a band far from the median of the others is dropped, and band 5 alone
    // (where music is thinnest) is never trusted.
    return found.map((timing, band) => {
      if (!timing) return undefined;
      const others = found.filter((entry, other) => entry && other !== band).map((entry) => entry!.propagationS).sort((a, b) => a - b);
      if (others.length === 0) return band === BAND_COUNT - 1 ? undefined : timing;
      const median = others[others.length >> 1]!;
      return Math.abs(timing.propagationS - median) <= CROSS_BAND_S ? timing : undefined;
    });
  }

  /**
   * Every microphone other than the PA's times the PA (and runs the silent control). `gpsOf` gives each
   * device's coarse position (what the round's location says).
   */
  timeHostEverywhere(gpsOf: (id: string) => { x: number; y: number }, options: { ids?: ReadonlySet<string>; controlEvery?: number } = {}): HostCapture[] {
    const { ids, controlEvery = 8 } = options;
    const scene = this.#scene;
    const pa = scene.devices.find((device) => device.kind === 'pa');
    if (!pa) return [];
    return scene.devices.filter((device) => device !== pa && (!ids || ids.has(device.id))).map((receiver, index) => {
      const bands = this.timeHost(pa, receiver, gpsOf(receiver.id));
      const control = index % controlEvery === 0 ? this.timeHost(pa, receiver, gpsOf(receiver.id), true) : undefined;
      const truth = CENTRES.map((frequency, band) => {
        const first = firstArrival(signalPaths(scene, pa, receiver, frequency));
        if (!first) return undefined;
        const response = speakerResponseDb(sourceOf(pa), frequency) + micResponseDb(receiver, frequency);
        return {
          propagationS: first.delayS - receiver.syncErrorS,
          levelDb: pa.programLevelDb + response + first.gainDb,
          noiseDb: bandNoiseDb(this.#quiet, receiver, NOISE_EDGES[band]!, NOISE_EDGES[band + 1]!),
        };
      });
      return {
        id: receiver.id,
        distanceM: Math.hypot(receiver.x - pa.x, receiver.y - pa.y),
        bands,
        truth,
        inaudible: bands.every((entry) => entry === undefined),
        falseDetection: control === undefined ? null : control.some((entry) => entry !== undefined),
      };
    });
  }

  /**
   * What `receiver` hears once `playback` plays: the averaged envelope over the lags where anything can
   * arrive (from the DJ's beat to after the PA's predicted arrival and the ceiling), its peaks,
   * and the model's arrivals there for comparison.
   */
  listen(receiver: Device, playback: ReadonlyMap<string, Playback>, gps: { x: number; y: number }): ListenCapture {
    const scene = this.#scene;
    const fs = scene.sampleRate;
    const pa = scene.devices.find((device) => device.kind === 'pa')!;
    const c = speedOfSound(scene.estimator.temperatureC);
    const own = playback.get(receiver.id)?.delayS;
    const paArrival = Math.hypot(gps.x - pa.x, gps.y - pa.y) / c;
    // From when the DJ set plays (its look-ahead, PROTOCOL §10.7: nothing plays before it, and the session
    // can tell its phones) to after the latest copy it listens for: the PA's, its own, or a neighbour's at
    // the 1.5 s ceiling from LISTEN_REACH_M away (the microphone does not know its neighbours' delays; a
    // loud speaker farther out arrives after the window).
    const paDelay = playback.get(pa.id)?.delayS ?? 0;
    const fromS = Math.max(0, paDelay - 0.005);
    const toS = Math.max(own ?? 0, paDelay + paArrival, 1.5 + LISTEN_REACH_M / c) + 0.3;
    const windows = Math.ceil(((toS - fromS) * fs) / STEP);
    // A phone listening while it plays subtracts the program it sends (scene.programCancellationDb): its
    // own loudspeaker's copies are its residual, in the recording and in the model alike. Uncancelled, a
    // playing phone's own copy is the loudest at its microphone and its loudspeaker-shaped sidelobes read
    // as arrivals the program's self-similarity cannot explain.
    const residual = 10 ** (-scene.programCancellationDb / 20);
    const copies = this.copiesAt(receiver, playback).map((copy) => copy.deviceId === receiver.id
      ? { ...copy, levelDb: copy.levelDb - scene.programCancellationDb, amplitude: copy.amplitude * residual }
      : copy);
    const length = LISTEN_CHUNKS * CHUNK + windows * STEP + XCORR_SIZE;
    const recording = this.render(receiver, copies, PROGRAM_EPOCH_S + fromS - GUARD / fs, length, 'listen');
    // Matched, not whitened: echo levels must weigh copies by their energy (a whitened correlation lifts a
    // copy that is weak overall but alone in a few bins); the self-similarity takes the tonal sidelobes.
    const envelope = this.#envelope(recording, LISTEN_CHUNKS, windows, LISTEN_BAND.lowHz, LISTEN_BAND.highHz, false);
    // Many arrivals over the scan (a relay zone) lift the median: the floor is the envelope's lower
    // fifth, which stays near the noise and the program's sidelobes.
    const floor = ProgramCapture.#quantile(envelope, 0.2);
    const strongest = envelope.reduce((max, value) => Math.max(max, value), 0);
    let measured: ListenCapture['measured'] = null;
    if (strongest >= LISTEN_DETECT_RATIO * floor && strongest > 0) {
      const peaks = this.#arrivals(this.#peaks(envelope, Math.max(LISTEN_DETECT_RATIO * floor, SIGNIFICANT_RATIO * strongest)));
      // The first arrival as field.ts defines it: the earliest within 10 dB of the loudest (the program's
      // own sidelobes are already discounted, so the probe's threshold is safe here).
      const first = peaks.find((peak) => peak.value >= LISTEN_FIRST_RATIO * strongest) ?? peaks[0]!;
      const late = peaks.filter((peak) => peak.lag / fs - first.lag / fs > ECHO_S);
      const power = peaks.reduce((sum, peak) => sum + peak.value ** 2, 0);
      measured = {
        firstS: fromS + first.lag / fs,
        nowS: fromS + peaks.reduce((sum, peak) => sum + peak.value ** 2 * peak.lag, 0) / power / fs,
        echoDb: late.length ? 20 * Math.log10(Math.max(...late.map((peak) => peak.value)) / strongest) : -Infinity,
        peaks: peaks.length,
      };
    }
    // The model at the same microphone, over the bands the correlation hears (2–4: 300 Hz–5 kHz), each copy's
    // power summed across them, on the phone's clock, and only what arrives while the microphone listens (a
    // loud speaker far out arrives after the window, where the recording cannot hear it either).
    const merged = new Map<string, Arrival>();
    for (const copy of copies) {
      if (copy.band < 2 || copy.band > 4 || copy.timeS > toS) continue;
      const key = `${copy.deviceId}:${copy.kind}:${Math.round(copy.timeS * 1e4)}`;
      const current = merged.get(key);
      const levelDb = current ? 10 * Math.log10(10 ** (current.levelDb / 10) + 10 ** (copy.levelDb / 10)) : copy.levelDb;
      merged.set(key, { deviceId: copy.deviceId, kind: copy.kind, timeS: copy.timeS - receiver.syncErrorS, levelDb, azimuthDeg: 0 });
    }
    const arrivals = [...merged.values()];
    let predicted: ListenCapture['predicted'] = null;
    if (arrivals.length > 0) {
      const metrics = metricsFor(arrivals);
      const loudest = Math.max(...arrivals.map((arrival) => arrival.levelDb));
      const significant = arrivals.filter((arrival) => arrival.levelDb >= loudest - 20);
      const weights = significant.map((arrival) => 10 ** ((arrival.levelDb - loudest) / 10));
      predicted = {
        firstS: Math.min(...arrivals.filter((arrival) => arrival.levelDb >= loudest - 10).map((arrival) => arrival.timeS)),
        nowS: significant.reduce((sum, arrival, k) => sum + weights[k]! * arrival.timeS, 0) / weights.reduce((a, b) => a + b, 0),
        echoDb: metrics.echoDb,
        levelDb: metrics.levelDb,
      };
    }
    return {
      id: receiver.id,
      distanceM: Math.hypot(receiver.x - pa.x, receiver.y - pa.y),
      delayS: own ?? null,
      measured,
      predicted,
      copies: arrivals.map((arrival) => ({ deviceId: arrival.deviceId, timeS: arrival.timeS, levelDb: arrival.levelDb, primary: isPrimary(arrival.kind as Path['kind']) })),
    };
  }
}

/** The §9 observations of the PA from a microphone's `HostTiming`s, with relevance filled in later. */
export function hostObservations(pa: Device, timings: ReadonlyArray<HostTiming | undefined>): Array<Omit<Observation, 'relevance'> & { levelDb: number }> {
  return timings.flatMap((timing, band) => timing
    ? [{ emitterId: pa.id, band, method: 'one-way' as const, propagationS: timing.propagationS, sigmaS: timing.sigmaS, levelDb: timing.levelDb }]
    : []);
}
