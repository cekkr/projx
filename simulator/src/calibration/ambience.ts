// Ambience: the room's noise at a phone's microphone while the party plays (docs/BRIDGE.md §4
// `room.noiseDb`). A phone cannot stop the music to listen, so it measures with the program on and
// removes what it knows: it plays the program and hears it back (its own loudspeaker, the PA, its
// neighbours), cancels it like acoustic echo cancellation (`scene.programCancellationDb`), and subtracts
// the residual it expects. Where that residual is as loud as what it measured, the band is masked and
// says nothing about the room.
//
// The room and the program residual are each colored noise. They meet at one simulated ADC, so
// clipping and the spectrum's finite resolution affect all bands of the same recording.

import { BAND_COUNT, BAND_EDGES_HZ } from 'projx-node-helper/spatial';
import type { Dsp } from 'projx-dsp';
import { bandKernels, BAND_KERNEL_LENGTH } from '../world/auralize.ts';
import { playbackGainDb, type Playback } from '../world/field.ts';
import { micPosition, sourceOf } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { bandLevelDb, sumDb, type Device, type Scene } from '../world/scene.ts';
import { bandNoiseDb, digitalToSpl, signalPaths, splToDigital } from './render.ts';

/** A little over one second at 48 kHz, analyzed in half-overlapping Welch blocks. */
const FFT_SIZE = 8192;
const CAPTURE_FRAMES = FFT_SIZE * 6;
/** Hann's equivalent noise bandwidth, bins: a calibrated bin reads a sine's amplitude, not noise power. */
const HANN_ENBW = 1.5;
/** A band whose expected residual is within this of what was measured (a quarter of its power) is masked. */
export const MASKED_WITHIN_DB = 6;
/** How well a phone knows its own residual (its echo canceller's estimate of the echo left), dB. */
export const RESIDUAL_ESTIMATE_SIGMA_DB = 2;
/** Playing devices farther than this from the microphone are left out of the program it hears, metres. */
const PROGRAM_RADIUS_M = 150;

export interface AmbienceBand {
  band: number;
  /** The room's true noise in the band (ambient, noise sources, the microphone's own), dB SPL. */
  trueNoiseDb: number;
  /** The program reaching the microphone in the band, before cancellation, dB SPL. */
  programDb: number;
  /** What the microphone measured: the noise plus the program's residual after cancellation, dB SPL. */
  measuredDb: number;
  /** The noise it reports after subtracting the residual it expects; null where that masks it. */
  noiseDb: number | null;
}

export interface Ambience {
  deviceId: string;
  bands: AmbienceBand[];
  /**
   * The room's noise over the unmasked bands, dB SPL (the bridge's `room.noiseDb`); null when the
   * capture clips or the program masks more than half of the bands.
   */
  noiseDb: number | null;
  /** The true noise over the same bands (all of them when `noiseDb` is null), for scoring. */
  trueNoiseDb: number;
}

/** Read the six bands from the same capture. Split bins at band edges by their fractional overlap. */
export function capturedBandLevels(scene: Scene, dsp: Dsp, pcm: Float32Array): number[] {
  const { input, spectrum } = dsp.configureFft(FFT_SIZE);
  if (pcm.length < FFT_SIZE) throw new RangeError('ambience needs at least one full spectrum block');
  const powers = new Float64Array(spectrum.length);
  let blockCount = 0;
  for (let start = 0; start + FFT_SIZE <= pcm.length; start += FFT_SIZE / 2) {
    input.set(pcm.subarray(start, start + FFT_SIZE));
    dsp.computeSpectrum();
    for (const [bin, db] of spectrum.entries()) {
      if (db > -120) powers[bin]! += 10 ** (db / 10) / 2;
    }
    blockCount++;
  }
  const binHz = scene.sampleRate / FFT_SIZE;
  return BAND_EDGES_HZ.slice(0, -1).map((lowHz, band) => {
    const low = lowHz / binHz;
    const high = BAND_EDGES_HZ[band + 1]! / binHz;
    let power = 0;
    for (let bin = Math.max(0, Math.round(low)); bin < powers.length && bin - 0.5 < high; bin++) {
      const overlap = Math.min(high, bin + 0.5) - Math.max(low, bin - 0.5);
      power += powers[bin]! * overlap;
    }
    return digitalToSpl(scene, Math.sqrt(power / blockCount / HANN_ENBW));
  });
}

/** Shape broadband white noise to the model's target SPL density in each band. */
function renderNoise(scene: Scene, dsp: Dsp, levelsDb: readonly number[], normal: () => number): Float32Array {
  const filter = new Float32Array(BAND_KERNEL_LENGTH);
  for (const [band, kernel] of bandKernels().entries()) {
    const widthHz = BAND_EDGES_HZ[band + 1]! - BAND_EDGES_HZ[band]!;
    const scale = splToDigital(scene, levelsDb[band]!) * Math.sqrt(scene.sampleRate / 2 / widthHz);
    for (let i = 0; i < filter.length; i++) filter[i]! += scale * kernel[i]!;
  }
  const padding = filter.length - 1;
  const white = Float32Array.from({ length: CAPTURE_FRAMES + padding }, () => normal());
  return dsp.convolve(white, filter).subarray(padding, padding + CAPTURE_FRAMES);
}

/**
 * Measures the noise at `device`'s microphone while `playback` plays (each device's program at its own
 * level and band gains; the PA included when it plays).
 */
export function measureAmbience(scene: Scene, dsp: Dsp, device: Device, playback: ReadonlyMap<string, Playback>): Ambience {
  const quiet: Scene = { ...scene, musicDuringCalibration: false };
  const mic = micPosition(scene, device);
  const players = scene.devices.filter((other) => {
    if (!playback.has(other.id)) return false;
    const source = sourceOf(other);
    return other.id === device.id || other.kind === 'pa' || Math.hypot(source.x - mic.x, source.y - mic.y) <= PROGRAM_RADIUS_M;
  });
  const random = mulberry32(hashSeed(`ambience:${device.id}`, scene.seed));
  const normal = gaussian(random);
  const levels = Array.from({ length: BAND_COUNT }, (_, band) => {
    const low = BAND_EDGES_HZ[band]!;
    const high = BAND_EDGES_HZ[band + 1]!;
    const center = Math.sqrt(low * high);
    const trueNoiseDb = bandNoiseDb(quiet, device, low, high);
    // The program at the microphone: as calibration assumes it, 6 dB under the overall level at 1 kHz,
    // falling 4.5 dB per octave, at each player's level and band gain, over its loudest path.
    const programs: number[] = [];
    for (const player of players) {
      const gain = playbackGainDb(playback.get(player.id)!, center);
      const path = signalPaths(scene, player, device, center)[0];
      if (gain === null || !path) continue;
      programs.push(bandLevelDb(sourceOf(player).programLevelDb - 6, -4.5, center, high - low) + gain + path.gainDb);
    }
    return { band, trueNoiseDb, programDb: sumDb(programs) };
  });
  const room = renderNoise(scene, dsp, levels.map(({ trueNoiseDb }) => trueNoiseDb), normal);
  const residual = renderNoise(scene, dsp, levels.map(({ programDb }) => programDb - scene.programCancellationDb), normal);
  let clipped = false;
  const recording = Float32Array.from(room, (value, frame) => {
    const sample = value + residual[frame]!;
    if (Math.abs(sample) >= 1) clipped = true;
    return Math.max(-1, Math.min(1, sample));
  });
  const measured = capturedBandLevels(scene, dsp, recording);
  // The model's echo canceller predicts the residual spectrum with per-band level error.
  const expected = capturedBandLevels(scene, dsp, residual);
  const bands = levels.map(({ band, trueNoiseDb, programDb }): AmbienceBand => {
    const measuredDb = measured[band]!;
    const expectedDb = expected[band]! + RESIDUAL_ESTIMATE_SIGMA_DB * normal();
    const masked = clipped || expectedDb >= measuredDb - MASKED_WITHIN_DB;
    const noiseDb = masked ? null : 10 * Math.log10(10 ** (measuredDb / 10) - 10 ** (expectedDb / 10));
    return { band, trueNoiseDb: round(trueNoiseDb), programDb: round(programDb), measuredDb: round(measuredDb), noiseDb: noiseDb === null ? null : round(noiseDb) };
  });
  const open = bands.filter((entry) => entry.noiseDb !== null);
  const reported = open.length * 2 >= BAND_COUNT;
  return {
    deviceId: device.id,
    bands,
    noiseDb: reported ? round(sumDb(open.map((entry) => entry.noiseDb!))) : null,
    trueNoiseDb: round(sumDb((reported ? open : bands).map((entry) => entry.trueNoiseDb))),
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
