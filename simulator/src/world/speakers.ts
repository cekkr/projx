// Loudspeakers guests bring to a party, as a catalogue: a phone can play through any of them, over
// Bluetooth or a cable. Each model has a kind, a power (its music level at 1 m on axis at full volume),
// a passband, and an aperture (its nominal −6 dB coverage, horizontal × vertical, above the frequency
// where the box beams). A placement puts one beside its phone and aims it: towards a direction given
// as a vector (x east, y north) or an azimuth, and tilted up or down. Plain data, like scene.ts.

import type { Directivity, ExternalSpeaker } from './scene.ts';

export type SpeakerModelId = 'bt-mini' | 'bt-360' | 'bt-party' | 'pa-top' | 'column' | 'subwoofer';

export interface SpeakerModel {
  id: SpeakerModelId;
  name: string;
  route: ExternalSpeaker['kind'];
  /** Latency the route adds to the phone's own output latency, seconds. */
  latencyS: number;
  /** A Bluetooth codec's low-pass, Hz; absent on a wired route. */
  codecCutHz?: number;
  speaker: ExternalSpeaker['speaker'];
  /** Music level at 1 m on axis at full volume, dB SPL: the model's power. */
  programLevelDb: number;
  directivity: Directivity;
}

/** Calibration signals play this far under the program (a phone: 72 against 88 dB). */
export const PROBE_BELOW_PROGRAM_DB = 16;

/**
 * The pattern order whose high-frequency lobe ((1 + cos θ)/2)^(2·order) (power) is 6 dB down at half the
 * coverage angle: 180° gives 1 (a cardioid, a phone), 90° about 4.4 (a horn), 360° gives 0 (omni).
 */
export function orderForCoverage(coverageDeg: number): number {
  if (coverageDeg >= 360) return 0;
  const half = ((Math.min(Math.max(coverageDeg, 1), 359) / 2) * Math.PI) / 180;
  return Math.log(10 ** (-6 / 10)) / (2 * Math.log((1 + Math.cos(half)) / 2));
}

/**
 * A pattern with the nominal coverage `horizontalDeg` × `verticalDeg` (−6 dB, full angles), a radiating
 * size that sets where it starts to beam, and a rear floor. Equal apertures give one symmetric pattern.
 */
export function coverageDirectivity(
  horizontalDeg: number,
  verticalDeg: number,
  radiusM: number,
  floorDb: number,
  verticalRadiusM?: number,
): Directivity {
  const coverage = { horizontalDeg, verticalDeg };
  if (horizontalDeg === verticalDeg && verticalRadiusM === undefined) {
    return { radiusM, order: orderForCoverage(horizontalDeg), floorDb, coverage };
  }
  return {
    radiusM, order: orderForCoverage(horizontalDeg), floorDb, coverage,
    verticalOrder: orderForCoverage(verticalDeg), ...(verticalRadiusM === undefined ? {} : { verticalRadiusM }),
  };
}

export const SPEAKER_MODELS: Readonly<Record<SpeakerModelId, SpeakerModel>> = {
  'bt-mini': {
    id: 'bt-mini', name: 'Mini Bluetooth speaker', route: 'bluetooth', latencyS: 0.2, codecCutHz: 16_000,
    speaker: { lowCutHz: 110, highCutHz: 16_000, drive: 0.9 }, programLevelDb: 92,
    directivity: coverageDirectivity(180, 180, 0.04, -15),
  },
  'bt-360': {
    id: 'bt-360', name: '360° Bluetooth speaker', route: 'bluetooth', latencyS: 0.18, codecCutHz: 20_000,
    speaker: { lowCutHz: 75, highCutHz: 18_000, drive: 0.7 }, programLevelDb: 98,
    directivity: coverageDirectivity(360, 60, 0.05, -12),
  },
  'bt-party': {
    id: 'bt-party', name: 'Party speaker (boombox)', route: 'bluetooth', latencyS: 0.16, codecCutHz: 20_000,
    speaker: { lowCutHz: 45, highCutHz: 17_500, drive: 0.6 }, programLevelDb: 112,
    directivity: coverageDirectivity(120, 80, 0.15, -18),
  },
  'pa-top': {
    id: 'pa-top', name: 'Active PA top (12" + horn)', route: 'wired', latencyS: 0.004,
    speaker: { lowCutHz: 55, highCutHz: 19_500, drive: 0.3 }, programLevelDb: 124,
    directivity: coverageDirectivity(90, 50, 0.18, -22),
  },
  column: {
    id: 'column', name: 'Column array (1.2 m)', route: 'wired', latencyS: 0.003,
    speaker: { lowCutHz: 90, highCutHz: 18_500, drive: 0.3 }, programLevelDb: 118,
    directivity: coverageDirectivity(120, 20, 0.08, -20, 0.6),
  },
  subwoofer: {
    id: 'subwoofer', name: 'Subwoofer (18")', route: 'wired', latencyS: 0.006,
    speaker: { lowCutHz: 32, highCutHz: 120, drive: 0.4 }, programLevelDb: 124,
    directivity: coverageDirectivity(360, 360, 0.23, 0),
  },
};

/** Azimuth of the direction (x east, y north), degrees clockwise from north. */
export function azimuthOf(x: number, y: number): number {
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

export interface Placement {
  /** Position relative to its phone, metres, and height above the ground. */
  dx: number;
  dy: number;
  above: number;
  /** Where its axis points: a direction vector (x east, y north), or an azimuth in degrees. */
  aim: { x: number; y: number } | number;
  /** Elevation of the axis, degrees (90: facing up). */
  tiltDeg?: number;
  /** The owner's volume, dB (≤ 0: a speaker never plays above its own full level). */
  volumeDb?: number;
}

/** A catalogue speaker placed beside its phone, as the external route the phone plays through. */
export function externalSpeaker(modelId: SpeakerModelId, placement: Placement): ExternalSpeaker {
  const model = SPEAKER_MODELS[modelId];
  const volumeDb = Math.min(0, placement.volumeDb ?? 0);
  const programLevelDb = model.programLevelDb + volumeDb;
  return {
    kind: model.route, name: model.name, model: model.id,
    dx: placement.dx, dy: placement.dy, above: placement.above,
    facingDeg: typeof placement.aim === 'number' ? ((placement.aim % 360) + 360) % 360 : azimuthOf(placement.aim.x, placement.aim.y),
    tiltDeg: placement.tiltDeg ?? 0,
    latencyS: model.latencyS,
    ...(model.codecCutHz === undefined ? {} : { codecCutHz: model.codecCutHz }),
    speaker: { ...model.speaker },
    directivity: model.directivity,
    programLevelDb,
    probeLevelDb: programLevelDb - PROBE_BELOW_PROGRAM_DB,
  };
}
