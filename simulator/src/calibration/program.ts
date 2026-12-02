// Offline microphone PCM: program + announces share a nonlinear loudspeaker before frequency-
// dependent propagation. FFT convolution and fractional/rate reads use the portable Wasm kernels.
import type { Dsp } from 'projx-dsp';
import type { Playback } from '../world/field.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { micResponseDb, sourceOf, speakerResponseDb, type Path } from '../world/propagation.ts';
import { gaussian } from '../world/random.ts';
import type { Device, Scene } from '../world/scene.ts';
import { bandNoiseDb, pathLengthRate, signalPaths, softClip, splToDigital, type MixRequest } from './render.ts';

export const PROGRAM_SAMPLE_RATE = 48_000;
export const EXPERIMENT_BAND = { lowHz: 20_100, highHz: 22_500 };
const CUTS = [120, 300, 1_000, 2_500, 5_000, 16_000, 17_600, 20_000];
export const PROGRAM_CENTRES = [60, 190, 548, 1_581, 3_536, 8_944, 16_780, 18_762, 22_000];
const FILTER_LENGTH = 2_047;
const HALF = (FILTER_LENGTH - 1) / 2;

/** Blackman low-pass for the model's DAC reconstruction and anti-alias filter at 192 kHz. */
const OVERSAMPLE = 4;
const ANALOG_HALF = 511;
const analogKernel = (() => {
  const length = 2 * ANALOG_HALF + 1, cutoff = 23_500 / (PROGRAM_SAMPLE_RATE * OVERSAMPLE);
  const result = Float32Array.from({ length }, (_, i) => {
    const x = i - ANALOG_HALF;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    return sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (length - 1)));
  });
  const sum = result.reduce((s, v) => s + v, 0);
  return result.map((v) => v / sum);
})();

/** Offline oversampled analog speaker model; filters harmonics before the 48 kHz microphone ADC. */
export function renderSpeakerPcm(dsp: Dsp, signal: Float32Array, drive: number): Float32Array {
  const up = new Float32Array(signal.length * OVERSAMPLE);
  for (let i = 0; i < signal.length; i++) up[i * OVERSAMPLE] = signal[i]!;
  const reconstructed = dsp.convolve(up, analogKernel.map((v) => v * OVERSAMPLE));
  const clipped = reconstructed.slice(ANALOG_HALF, ANALOG_HALF + up.length).map((v) => softClip(v, drive));
  const filtered = dsp.convolve(clipped, analogKernel);
  return Float32Array.from({ length: signal.length }, (_, i) => filtered[i * OVERSAMPLE + ANALOG_HALF]!);
}

/** Complementary, linear-phase FIRs. Their sum is exactly a centred impulse. */
export function programKernels(): Float32Array[] {
  const lows = CUTS.map((cut) => {
    const kernel = Float32Array.from({ length: FILTER_LENGTH }, (_, i) => {
      const x = i - HALF;
      const sinc = x === 0 ? 2 * cut / PROGRAM_SAMPLE_RATE : Math.sin(2 * Math.PI * cut * x / PROGRAM_SAMPLE_RATE) / (Math.PI * x);
      const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (FILTER_LENGTH - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (FILTER_LENGTH - 1));
      return sinc * window;
    });
    const sum = kernel.reduce((a, b) => a + b, 0);
    return kernel.map((v) => v / sum);
  });
  return PROGRAM_CENTRES.map((_, b) => Float32Array.from({ length: FILTER_LENGTH }, (_, i) =>
    (b === lows.length ? (i === HALF ? 1 : 0) : lows[b]![i]!) - (b === 0 ? 0 : lows[b - 1]![i]!)));
}

export interface ProgramOptions {
  /** Program emitters after calibration; absent means the PA alone during calibration. */
  playback?: ReadonlyMap<string, Playback>;
  /** Subtract only the known linear program component. Distortion products remain. */
  cancelProgram?: boolean;
  /** Silence the announces without changing the slot structure, for false-positive controls. */
  silenceAnnounces?: boolean;
  /** Optional offline disturbance at the microphone input, before the ADC clamps samples. */
  disturbMicrophone?: (request: MixRequest, input: Float32Array) => void;
  /** Optional diagnostic microphone callback, before self-announce cancellation. */
  onCapture?: (request: MixRequest, pcm: Float32Array) => void;
}

/** One renderer per frozen scene/round. Ground truth belongs to the forward model only. */
export class ProgramRenderer {
  readonly #scene: Scene;
  readonly #dsp: Dsp;
  readonly #pcm: Float32Array;
  readonly #rms: number;
  readonly #options: ProgramOptions;
  readonly #kernels = programKernels();
  readonly #paths = new Map<string, Path[]>();
  #key = '';
  #start = 0;
  #sources = new Map<string, Float32Array[]>();
  #historyS = 0;

  constructor(scene: Scene, dsp: Dsp, pcm: Float32Array, options: ProgramOptions = {}) {
    if (scene.sampleRate !== PROGRAM_SAMPLE_RATE || !pcm.length || !pcm.every(Number.isFinite)) throw new RangeError('program must be finite, nonempty mono PCM at 48000 Hz');
    const rms = Math.sqrt(dsp.analyzeLevel(pcm).sumSquares / pcm.length);
    if (!(rms > 0)) throw new RangeError('program must contain sound');
    this.#scene = scene; this.#dsp = dsp; this.#pcm = pcm; this.#rms = rms; this.#options = options;
    if (options.playback) for (const [id, play] of options.playback) {
      if (!scene.devices.some((d) => d.id === id) || !Number.isFinite(play.delayS) || play.delayS < 0
        || !Number.isFinite(play.timingErrorS) || !Number.isFinite(play.gainDb) || play.gainDb < -24 || play.gainDb > 0) throw new RangeError('invalid program playback');
    }
    for (const emitter of scene.devices) for (const receiver of scene.devices) {
      PROGRAM_CENTRES.forEach((frequency, b) => {
        const paths = signalPaths(scene, emitter, receiver, frequency);
        this.#paths.set(`${emitter.id}>${receiver.id}:${b}`, paths);
        for (const path of paths) this.#historyS = Math.max(this.#historyS, path.delayS);
      });
    }
    this.#historyS += 0.25; // fractional resampler/filter tails and clock/rate margin
  }

  #prepare(request: MixRequest): void {
    const scene = this.#scene, fs = scene.sampleRate;
    const key = JSON.stringify([request.windowStartS, request.length, request.emissions.map((e) => [e.emitter.id, e.emissionS, e.waveform.name, e.levelDb])]);
    if (key === this.#key) return;
    this.#key = key;
    this.#sources.clear();
    this.#start = request.windowStartS - this.#historyS;
    const length = request.length + Math.ceil((this.#historyS + 0.25) * fs) + FILTER_LENGTH;
    const ids = new Set(request.emissions.map((e) => e.emitter.id));
    if (scene.musicDuringCalibration) for (const d of scene.devices) {
      if (this.#options.playback ? this.#options.playback.has(d.id) : d.kind === 'pa') ids.add(d.id);
    }
    for (const id of ids) {
      const device = scene.devices.find((d) => d.id === id)!, source = sourceOf(device);
      const dacRate = 1 + device.clockDriftPpm * 1e-6;
      const play = this.#options.playback?.get(id);
      const program = scene.musicDuringCalibration && (this.#options.playback ? play !== undefined : device.kind === 'pa');
      const emissions = request.emissions.filter((e) => e.emitter.id === id);
      // SPL reference scales music and probes together, preserving their actual relative levels.
      const baseSpl = program ? source.programLevelDb + (play?.gainDb ?? 0) : source.probeLevelDb;
      const mixedSamples = new Float32Array(length);
      const probeSamples = new Float32Array(length);
      const cancellation = program && this.#options.cancelProgram ? 1 - 10 ** (-scene.programCancellationDb / 20) : 0;
      const musicStart = play ? play.delayS + play.timingErrorS : source.outputLatencyS;
      const firstIndex = (this.#start - HALF / fs - musicStart) * fs * dacRate;
      const from = Math.floor(firstIndex) - 32;
      const tiled = program ? Float32Array.from({ length: Math.ceil(length * dacRate) + 65 }, (_, i) =>
        this.#pcm[((from + i) % this.#pcm.length + this.#pcm.length) % this.#pcm.length]!) : null;
      const musicSamples = tiled ? this.#dsp.warp(tiled, dacRate, firstIndex - from, length) : null;
      for (let i = 0; i < length; i++) {
        const time = this.#start + (i - HALF) / fs;
        // Loop the decoded excerpt explicitly. Never substitute a spectrum/noise model for music.
        if (!this.#options.silenceAnnounces) for (const e of emissions) {
          probeSamples[i]! += e.waveform.at((time - e.emissionS) * dacRate) * this.#rms
            * 10 ** (((e.levelDb ?? source.probeLevelDb) - baseSpl) / 20) / e.waveform.rms;
        }
      }
      // Source-side high-pass removes chip-edge splatter below 20 kHz before the loudspeaker.
      const shapedProbe = this.#dsp.convolve(probeSamples, this.#kernels.at(-1)!);
      for (let i = 0; i < length; i++) mixedSamples[i] = (musicSamples?.[i] ?? 0) + shapedProbe[i + HALF]!;
      const dry = renderSpeakerPcm(this.#dsp, mixedSamples, source.speaker.drive);
      if (cancellation && musicSamples) {
        const knownLinear = renderSpeakerPcm(this.#dsp, musicSamples, 0);
        for (let i = 0; i < length; i++) dry[i]! -= cancellation * knownLinear[i]!;
      }
      // Time-domain nonlinearity precedes codec/speaker filtering and all acoustic paths.
      const scale = splToDigital(scene, baseSpl) / this.#rms;
      const bands = this.#kernels.map((kernel) => {
        const filtered = this.#dsp.convolve(dry, kernel);
        return filtered.slice(2 * HALF, 2 * HALF + length - FILTER_LENGTH).map((v) => v * scale);
      });
      this.#sources.set(id, bands);
    }
  }

  render = (_scene: Scene, request: MixRequest): Float32Array => {
    this.#prepare(request);
    const scene = this.#scene, fs = scene.sampleRate, receiver = request.receiver;
    const output = new Float32Array(request.length);
    const adcRate = 1 + receiver.clockDriftPpm * 1e-6;
    const c = speedOfSound(scene.air.temperatureC);
    for (const [id, bands] of this.#sources) {
      const emitter = scene.devices.find((d) => d.id === id)!, source = sourceOf(emitter);
      const emissionAnchor = request.emissions.find((e) => e.emitter.id === id)?.emissionS ?? 0;
      const program = scene.musicDuringCalibration && (this.#options.playback ? this.#options.playback.has(id) : emitter.kind === 'pa');
      const emission = request.emissions.find((e) => e.emitter.id === id);
      PROGRAM_CENTRES.forEach((frequency, b) => {
        const response = 10 ** ((speakerResponseDb(source, frequency) + micResponseDb(receiver, frequency)) / 20);
        for (const path of this.#paths.get(`${id}>${receiver.id}:${b}`)!) {
          const rate = 1 / (1 + pathLengthRate(emitter, receiver, path) / c);
          const gain = response * 10 ** (path.gainDb / 20) * Math.cos(path.phaseRad);
          if (Math.abs(gain) < 1e-12) continue;
          // A probe-only source has finite support. Do not resample seconds of zeros on every path.
          const first = program ? 0 : Math.max(0, Math.floor((emissionAnchor + path.delayS - request.windowStartS - 0.04) * fs * adcRate));
          const last = program ? request.length : Math.min(request.length, Math.ceil((emissionAnchor + path.delayS + (emission?.waveform.durationS ?? 0) / rate - request.windowStartS + 0.04) * fs * adcRate));
          if (last <= first) continue;
          const start = (emissionAnchor + (request.windowStartS + first / (fs * adcRate) - path.delayS - emissionAnchor) * rate - this.#start) * fs;
          const samples = this.#dsp.warp(bands[b]!, rate / adcRate, start, last - first);
          for (let i = 0; i < samples.length; i++) output[first + i]! += samples[i]! * gain;
        }
      });
    }
    // Actual music is already present. Environmental/microphone noise remains seeded.
    const noSyntheticMusic = { ...scene, musicDuringCalibration: false };
    const normal = gaussian(request.random);
    const white = Float32Array.from({ length: output.length + 2 * HALF }, () => normal());
    const edges = [0, ...CUTS, fs / 2];
    this.#kernels.forEach((kernel, b) => {
      const noiseRms = splToDigital(scene, bandNoiseDb(noSyntheticMusic, receiver, edges[b]!, edges[b + 1]!));
      const energy = kernel.reduce((sum, v) => sum + v * v, 0);
      const scale = noiseRms / Math.sqrt(energy);
      const filtered = this.#dsp.convolve(white, kernel);
      for (let i = 0; i < output.length; i++) output[i]! += filtered[i + 2 * HALF]! * scale;
    });
    this.#options.disturbMicrophone?.(request, output);
    for (let i = 0; i < output.length; i++) output[i] = Math.max(-1, Math.min(1, output[i]!));
    this.#options.onCapture?.(request, output);
    return output;
  };
}
