// What a listener hears across the venue once speakers play with given delays and gains: how far
// apart the speakers' sounds arrive (sync spread), whether a late copy is loud enough to be heard as
// an echo, whether an early one is (a pre-echo: the louder sound comes second), the overall level,
// where the loudest sound comes from, and how the tone is distorted (treble against bass, after
// loudspeakers, air, ground, walls and diffraction have filtered it).

import { bandIndex } from 'projx-node-helper/spatial';
import { inaudibleAt, isPrimary, propagate, sourceOf, speakerResponseDb } from './propagation.ts';
import type { Path } from './propagation.ts';
import { LISTENER_HEIGHT_M, sumDb, type Scene } from './scene.ts';
import { onGround, type Vec3 } from './terrain.ts';

/** How a speaker plays: its compensation delay and gain, and its actual timing error. */
export interface Playback {
  delayS: number;
  gainDb: number;
  /** Extra lateness in practice (clock-sync residual plus output-latency error), seconds. */
  timingErrorS: number;
  /**
   * Its plan's band gains (docs/PROTOCOL.md §9.2), per §9 band: dB ≤ 0, or null for a muted band. Absent
   * means neutral. Frequencies outside the bands take no band gain.
   */
  bandGainsDb?: ReadonlyArray<number | null>;
}

/** A playback's gain at a frequency: its overall gain plus its band's; null when that band is muted. */
export function playbackGainDb(play: Playback, frequencyHz: number): number | null {
  const band = bandIndex(frequencyHz);
  if (band === undefined || !play.bandGainsDb) return play.gainDb;
  const bandGain = play.bandGainsDb[band];
  return bandGain === null ? null : play.gainDb + (bandGain ?? 0);
}

export interface Arrival {
  deviceId: string;
  kind: string;
  timeS: number;
  levelDb: number;
  azimuthDeg: number;
}

export interface PointMetrics {
  /** Spread of the direct arrivals within 10 dB of the loudest, milliseconds. */
  spreadMs: number;
  /** Loudest arrival more than 50 ms after the first one, relative to the loudest arrival, dB. */
  echoDb: number;
  /**
   * Loudest arrival more than 20 ms before the loudest one, relative to it, dB: a pre-echo, heard on its
   * own because the louder sound comes second (P2P §59). −Infinity when there is none.
   */
  preEchoDb: number;
  /** Total level, dB SPL. */
  levelDb: number;
  /** Direction of the loudest arrival, degrees clockwise from north. */
  directionDeg: number;
}

/** Bass and treble frequencies of the tone map (inside docs/PROTOCOL.md §9 bands 0 and 5). */
export const BASS_HZ = 100;
export const TREBLE_HZ = 8_000;

/** Frequency the program-material maps are evaluated at (mid band of music). */
export const PROGRAM_FREQUENCY_HZ = 1_000;
const ECHO_THRESHOLD_S = 0.05;
/**
 * How early a copy must come before the loudest arrival to be heard as a pre-echo, seconds: backward
 * masking hides a quieter sound only a few to about twenty milliseconds before a louder one.
 */
export const PRE_ECHO_LEAD_S = 0.02;
const SPREAD_WINDOW_DB = 10;
const SIGNIFICANT_DB = 20;

/**
 * Every copy of the program each playing speaker delivers to `point`, at `frequencyHz`, from the
 * loudspeaker it actually plays through (an external Bluetooth speaker when it has one).
 */
export function arrivalsAt(
  scene: Scene,
  playback: ReadonlyMap<string, Playback>,
  point: Vec3,
  frequencyHz = PROGRAM_FREQUENCY_HZ,
  options: { reflections?: boolean } = { reflections: true },
): Arrival[] {
  const arrivals: Arrival[] = [];
  for (const device of scene.devices) {
    const play = playback.get(device.id);
    if (!play) continue;
    const gain = playbackGainDb(play, frequencyHz);
    if (gain === null) continue;
    const source = sourceOf(device);
    if (inaudibleAt(scene, device, source, point, frequencyHz, gain)) continue;
    const response = speakerResponseDb(source, frequencyHz);
    for (const path of propagate(scene, source, point, frequencyHz, options)) {
      arrivals.push({
        deviceId: device.id,
        kind: path.kind,
        timeS: play.delayS + play.timingErrorS + path.delayS,
        levelDb: source.programLevelDb + gain + response + path.gainDb,
        azimuthDeg: path.azimuthDeg,
      });
    }
  }
  return arrivals;
}

/**
 * Treble minus bass at `point`, dB, for a program with equal level in both: 0 is a faithful tone,
 * negative is dull (air, walls and diffraction take the treble), positive is thin (phones play no bass).
 */
export function toneAt(scene: Scene, playback: ReadonlyMap<string, Playback>, point: Vec3): number {
  const level = (frequency: number) => sumDb(arrivalsAt(scene, playback, point, frequency, {}).map((arrival) => arrival.levelDb));
  return level(TREBLE_HZ) - level(BASS_HZ);
}

export function metricsFor(arrivals: Arrival[]): PointMetrics {
  if (arrivals.length === 0) {
    return { spreadMs: 0, echoDb: -Infinity, preEchoDb: -Infinity, levelDb: -Infinity, directionDeg: 0 };
  }
  let loudest = arrivals[0]!;
  for (const arrival of arrivals) if (arrival.levelDb > loudest.levelDb) loudest = arrival;
  const direct = arrivals.filter((arrival) => isPrimary(arrival.kind as Path['kind'])
    && arrival.levelDb >= loudest.levelDb - SPREAD_WINDOW_DB);
  const times = direct.map((arrival) => arrival.timeS);
  const significant = arrivals.filter((arrival) => arrival.levelDb >= loudest.levelDb - SIGNIFICANT_DB);
  const first = Math.min(...significant.map((arrival) => arrival.timeS));
  let echoDb = -Infinity;
  let preEchoDb = -Infinity;
  for (const arrival of significant) {
    if (arrival.timeS - first > ECHO_THRESHOLD_S) echoDb = Math.max(echoDb, arrival.levelDb - loudest.levelDb);
    if (loudest.timeS - arrival.timeS > PRE_ECHO_LEAD_S) preEchoDb = Math.max(preEchoDb, arrival.levelDb - loudest.levelDb);
  }
  return {
    spreadMs: times.length ? (Math.max(...times) - Math.min(...times)) * 1000 : 0,
    echoDb,
    preEchoDb,
    levelDb: sumDb(arrivals.map((arrival) => arrival.levelDb)),
    directionDeg: loudest.azimuthDeg,
  };
}

export interface FieldMap {
  nx: number;
  ny: number;
  bounds: Scene['terrain']['bounds'];
  spreadMs: number[];
  echoDb: number[];
  levelDb: number[];
  directionDeg: number[];
  /** Treble minus bass, dB (see toneAt). */
  toneDb: number[];
}

/** Metrics on an nx × ny grid of listener positions (row-major, north row last). */
export function computeField(scene: Scene, playback: ReadonlyMap<string, Playback>, nx = 80, ny = 60): FieldMap {
  const { bounds } = scene.terrain;
  const field: FieldMap = { nx, ny, bounds, spreadMs: [], echoDb: [], levelDb: [], directionDeg: [], toneDb: [] };
  for (let j = 0; j < ny; j++) {
    const y = bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY);
    for (let i = 0; i < nx; i++) {
      const x = bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX);
      const point = onGround(scene.terrain, x, y, LISTENER_HEIGHT_M);
      const metrics = metricsFor(arrivalsAt(scene, playback, point));
      const tone = toneAt(scene, playback, point);
      field.toneDb.push(Number.isFinite(tone) ? round(tone, 1) : 0);
      field.spreadMs.push(round(metrics.spreadMs, 2));
      field.echoDb.push(Number.isFinite(metrics.echoDb) ? round(metrics.echoDb, 1) : -99);
      field.levelDb.push(Number.isFinite(metrics.levelDb) ? round(metrics.levelDb, 1) : 0);
      field.directionDeg.push(Math.round(metrics.directionDeg));
    }
  }
  return field;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
