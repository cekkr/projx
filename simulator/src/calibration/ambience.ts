// Ambience: the room's noise at a phone's microphone while the party plays (docs/BRIDGE.md §4
// `room.noiseDb`). A phone cannot stop the music to listen, so it measures with the program on and
// removes what it knows: it plays the program and hears it back (its own loudspeaker, the PA, its
// neighbours), cancels it like acoustic echo cancellation (`scene.programCancellationDb`), and subtracts
// the residual it expects. Where that residual is as loud as what it measured, the band is masked and
// says nothing about the room.
//
// Each §9 band is rendered as its own recording (white noise inside the band at the true noise level
// plus the program's residual, which cancellation leaves noise-like), then read through the `projx-dsp`
// FFT as a phone would: Hann-windowed Welch averaging, the band's bins summed, corrected for the
// window's noise bandwidth. Bands are rendered apart, so leakage from a loud band into a quiet one is
// not modelled. Pure and seeded.

import { BAND_COUNT, BAND_EDGES_HZ } from 'projx-node-helper/spatial';
import type { Dsp } from 'projx-dsp';
import { playbackGainDb, type Playback } from '../world/field.ts';
import { micPosition, sourceOf } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { bandLevelDb, sumDb, type Device, type Scene } from '../world/scene.ts';
import { bandNoiseDb, digitalToSpl, signalPaths, splToDigital } from './render.ts';

/** FFT points per Welch block, and blocks per band (1 s at 48 kHz). */
const FFT_SIZE = 4096;
const BLOCKS = 12;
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
   * program masks more than half of the bands.
   */
  noiseDb: number | null;
  /** The true noise over the same bands (all of them when `noiseDb` is null), for scoring. */
  trueNoiseDb: number;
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
  const { input, spectrum } = dsp.configureFft(FFT_SIZE);
  const fs = scene.sampleRate;
  const bands: AmbienceBand[] = [];
  for (let band = 0; band < BAND_COUNT; band++) {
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
    const programDb = sumDb(programs);
    const residualDb = programDb - scene.programCancellationDb;
    // Render the band: white noise whose in-band power is the noise plus the residual.
    const sigma = splToDigital(scene, sumDb([trueNoiseDb, residualDb])) * Math.sqrt(fs / 2 / (high - low));
    const lowBin = Math.ceil((low * FFT_SIZE) / fs);
    const highBin = Math.min(FFT_SIZE / 2, Math.floor((high * FFT_SIZE) / fs));
    let power = 0;
    for (let block = 0; block < BLOCKS; block++) {
      for (let n = 0; n < FFT_SIZE; n++) input[n] = Math.max(-1, Math.min(1, sigma * normal()));
      dsp.computeSpectrum();
      for (let bin = lowBin; bin <= highBin; bin++) power += 10 ** (spectrum[bin]! / 10) / 2;
    }
    const measuredDb = digitalToSpl(scene, Math.sqrt(power / BLOCKS / HANN_ENBW));
    // What the phone believes is left of the program, and the noise that leaves.
    const expectedDb = residualDb + RESIDUAL_ESTIMATE_SIGMA_DB * normal();
    const masked = expectedDb >= measuredDb - MASKED_WITHIN_DB;
    const noiseDb = masked ? null : 10 * Math.log10(10 ** (measuredDb / 10) - 10 ** (expectedDb / 10));
    bands.push({ band, trueNoiseDb: round(trueNoiseDb), programDb: round(programDb), measuredDb: round(measuredDb), noiseDb: noiseDb === null ? null : round(noiseDb) });
  }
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
