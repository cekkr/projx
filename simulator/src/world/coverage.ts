// Where one extra loudspeaker helps and where it echoes, against the PA. The speaker plays on the PA's
// wavefront at its own position (what §9 and §10 plan for a speaker the PA's sound reaches first), so
// listeners downstream hear both together and listeners upstream hear it late: up to twice their
// distance from it over c. Its kind, power, aperture, and aim decide how much of its sound goes each
// way. A separate sweep measures the combined field of the PA and several speakers with reflections.

import { arrivalsAt, metricsFor, PROGRAM_FREQUENCY_HZ, type Playback } from './field.ts';
import { gardenScene } from './garden.ts';
import { devicePosition, isPrimary, propagate, sourceOf, speakerResponseDb, type SoundSource } from './propagation.ts';
import { LISTENER_HEIGHT_M, phone, type Device, type Directivity, type Scene } from './scene.ts';
import { externalSpeaker, type SpeakerModelId } from './speakers.ts';
import { onGround, type Vec3 } from './terrain.ts';

/** Two copies further apart than this are heard as an echo (as field.ts). */
export const ECHO_S = 0.05;
/** Copies closer than this fuse into one sound (the precedence effect's fusion zone). */
export const FUSED_S = 0.005;
/** A copy this far under the louder one is not heard as an echo (as field.ts). */
const ECHO_WITHIN_DB = 20;
/** A late copy this close to the louder one is a strong, disturbing echo. */
const STRONG_ECHO_WITHIN_DB = 10;
/** The speaker counts as adding level where it raises the total by this much. */
const ADDS_DB = 1;

export interface CoverageOptions {
  /** Listeners on a square grid within this distance of the speaker, metres. */
  radiusM?: number;
  stepM?: number;
  /** Program frequency the levels are compared at, Hz. */
  frequencyHz?: number;
}

export interface Coverage {
  /** Share of listeners around the speaker where it adds ≥ 1 dB and arrives within 5 ms of the PA. */
  reinforced: number;
  /** Adds ≥ 1 dB but 5–50 ms off the PA: a smeared, doubled sound. */
  smeared: number;
  /** A copy more than 50 ms off the louder one and within 20 dB of it: an audible echo. */
  echo: number;
  /** The same within 10 dB: a strong echo. */
  strongEcho: number;
  /** The speaker is louder than the PA there. */
  dominant: number;
  /** Largest level added anywhere, dB. */
  maxGainDb: number;
  listeners: number;
  /** When the speaker plays (the PA's arrival at it), seconds after the PA. */
  delayS: number;
}

interface Heard {
  timeS: number;
  levelDb: number;
}

/** The earliest primary-path arrival and the combined level of those paths. */
function firstHeard(scene: Scene, source: SoundSource, point: Vec3, frequencyHz: number): Heard | null {
  const paths = propagate(scene, source, point, frequencyHz).filter((path) => isPrimary(path.kind));
  if (!paths.length) return null;
  const level = 10 * Math.log10(paths.reduce((total, path) => total + 10 ** (path.gainDb / 10), 0));
  return {
    timeS: Math.min(...paths.map((path) => path.delayS)),
    levelDb: source.programLevelDb + speakerResponseDb(source, frequencyHz) + level,
  };
}

function* listenerGrid(scene: Scene, center: { x: number; y: number }, radius: number, step: number): Generator<Vec3> {
  for (let dy = -radius; dy <= radius; dy += step) {
    for (let dx = -radius; dx <= radius; dx += step) {
      const distance = Math.hypot(dx, dy);
      if (distance <= radius && distance >= 1) yield onGround(scene.terrain, center.x + dx, center.y + dy, LISTENER_HEIGHT_M);
    }
  }
}

/**
 * How `speaker` (a device of `scene`, usually a phone with an external loudspeaker) shares the field
 * with the PA `pa` when it plays on the PA's wavefront at its own position.
 */
export function coverageAgainstPa(scene: Scene, pa: Device, speaker: Device, options: CoverageOptions = {}): Coverage {
  const radius = options.radiusM ?? 60;
  const step = options.stepM ?? 3;
  const frequency = options.frequencyHz ?? 1_000;
  const paSource = sourceOf(pa);
  const source = sourceOf(speaker);
  const at = onGround(scene.terrain, source.x, source.y, source.above);
  const delayS = firstHeard(scene, paSource, at, frequency)?.timeS ?? 0;
  const count = { reinforced: 0, smeared: 0, echo: 0, strongEcho: 0, dominant: 0, listeners: 0 };
  let maxGainDb = 0;
  for (const point of listenerGrid(scene, source, radius, step)) {
    const main = firstHeard(scene, paSource, point, frequency);
    const extra = firstHeard(scene, source, point, frequency);
    if (!main || !extra) continue;
    count.listeners++;
    const offsetS = Math.abs(delayS + extra.timeS - main.timeS);
    const gainDb = 10 * Math.log10(1 + 10 ** ((extra.levelDb - main.levelDb) / 10));
    maxGainDb = Math.max(maxGainDb, gainDb);
    if (extra.levelDb > main.levelDb) count.dominant++;
    if (offsetS > ECHO_S && Math.abs(extra.levelDb - main.levelDb) <= STRONG_ECHO_WITHIN_DB) count.strongEcho++;
    if (offsetS > ECHO_S && Math.abs(extra.levelDb - main.levelDb) <= ECHO_WITHIN_DB) count.echo++;
    else if (gainDb >= ADDS_DB && offsetS <= FUSED_S) count.reinforced++;
    else if (gainDb >= ADDS_DB) count.smeared++;
  }
  const share = (n: number) => (count.listeners ? n / count.listeners : 0);
  return {
    reinforced: share(count.reinforced),
    smeared: share(count.smeared),
    echo: share(count.echo),
    strongEcho: share(count.strongEcho),
    dominant: share(count.dominant),
    maxGainDb,
    listeners: count.listeners,
    delayS,
  };
}

export interface WavefrontEchoes {
  listeners: number;
  echo: number;
  strongEcho: number;
  strongPreEcho: number;
}

/** Score late and early copies on the same grid with or without first-order wall reflections. */
export function wavefrontEchoes(
  scene: Scene,
  pa: Device,
  speakers: readonly Device[],
  center: { x: number; y: number },
  options: CoverageOptions & { reflections: boolean },
): WavefrontEchoes {
  const frequency = options.frequencyHz ?? PROGRAM_FREQUENCY_HZ;
  const paSource = sourceOf(pa);
  const playingScene = { ...scene, devices: [pa, ...speakers] };
  const playback = new Map<string, Playback>([[pa.id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]]);
  for (const speaker of speakers) {
    const source = sourceOf(speaker);
    const point = devicePosition(scene, source);
    const front = firstHeard(scene, paSource, point, frequency);
    if (front) playback.set(speaker.id, { delayS: front.timeS, gainDb: 0, timingErrorS: 0 });
  }
  const count = { listeners: 0, echo: 0, strongEcho: 0, strongPreEcho: 0 };
  for (const point of listenerGrid(scene, center, options.radiusM ?? 60, options.stepM ?? 3)) {
    const arrivals = arrivalsAt(playingScene, playback, point, frequency, { reflections: options.reflections });
    const { echoDb, preEchoDb } = metricsFor(arrivals);
    count.listeners++;
    if (echoDb >= -ECHO_WITHIN_DB) count.echo++;
    if (echoDb >= -STRONG_ECHO_WITHIN_DB) count.strongEcho++;
    if (preEchoDb >= -STRONG_ECHO_WITHIN_DB) count.strongPreEcho++;
  }
  return {
    listeners: count.listeners,
    echo: count.listeners ? count.echo / count.listeners : 0,
    strongEcho: count.listeners ? count.strongEcho / count.listeners : 0,
    strongPreEcho: count.listeners ? count.strongPreEcho / count.listeners : 0,
  };
}

// ---- the speaker sweep: one catalogue speaker at a time, out on the PA's axis ------------------

/** How a swept speaker is aimed, against the flow of the PA's sound past it. */
export const AIMS = {
  away: { facingDeg: 0, tiltDeg: 0, label: 'with the flow (away from the PA)' },
  across: { facingDeg: 90, tiltDeg: 0, label: 'across the flow' },
  back: { facingDeg: 180, tiltDeg: 0, label: 'back at the PA' },
  up: { facingDeg: 0, tiltDeg: 90, label: 'up' },
} as const;
export type Aim = keyof typeof AIMS;

/** A flat lawn with the garden's PA at the origin, facing north; nothing else. */
export function sweepScene(): { scene: Scene; pa: Device } {
  const garden = gardenScene();
  const pa = { ...garden.devices.find((device) => device.kind === 'pa')!, x: 0, y: 0 };
  const scene: Scene = {
    ...garden,
    devices: [pa],
    reflectors: [],
    structures: [],
    terrain: { bounds: { minX: -300, maxX: 300, minY: -100, maxY: 450 }, base: 0, slopeX: 0, slopeY: 0, hills: [] },
  };
  return { scene, pa };
}

/** The program frequency a model is judged at: 1 kHz, or 63 Hz for a subwoofer. */
export function judgedAtHz(model: SpeakerModelId | 'phone'): number {
  return model === 'subwoofer' ? 63 : 1_000;
}

/**
 * A phone `distanceM` north of the PA playing through `model` (or its own loudspeaker), aimed `aim`,
 * at `volumeDb`; optionally with another pattern (the aperture sweep).
 */
export function sweptSpeaker(model: SpeakerModelId | 'phone', distanceM: number, aim: Aim, volumeDb = 0, directivity?: Directivity): Device {
  const { facingDeg, tiltDeg } = AIMS[aim];
  const device = phone('swept', 'Swept speaker', 0, distanceM, 1, facingDeg, tiltDeg);
  if (model === 'phone') return device;
  const external = externalSpeaker(model, { dx: 0, dy: 0, above: model === 'subwoofer' ? 0.4 : 1.5, aim: facingDeg, tiltDeg, volumeDb });
  return { ...device, external: directivity ? { ...external, directivity } : external };
}

/** On-axis level of `speaker` at 1 m over the PA's level at the speaker, at `frequencyHz`, dB. */
export function marginOverPaDb(scene: Scene, pa: Device, speaker: Device, frequencyHz: number): number {
  const source = sourceOf(speaker);
  const main = firstHeard(scene, sourceOf(pa), onGround(scene.terrain, source.x, source.y, source.above), frequencyHz);
  return source.programLevelDb + speakerResponseDb(source, frequencyHz) - (main?.levelDb ?? -Infinity);
}

/** Strong echoes over at most this share of the listeners count as echo-safe. */
export const ECHO_SAFE_SHARE = 0.01;

/**
 * The loudest gain (0 down to −45 dB, in 1 dB steps) at which `build(gain)` puts strong echoes on at
 * most 1 % of its listeners, with its coverage there and its on-axis margin over the PA at 1 m.
 */
export function echoSafeGain(
  scene: Scene,
  pa: Device,
  build: (volumeDb: number) => Device,
  options: CoverageOptions = {},
): { gainDb: number; coverage: Coverage; marginDb: number } | null {
  for (let gainDb = 0; gainDb >= -45; gainDb--) {
    const speaker = build(gainDb);
    const coverage = coverageAgainstPa(scene, pa, speaker, options);
    if (coverage.strongEcho <= ECHO_SAFE_SHARE) {
      return { gainDb, coverage, marginDb: marginOverPaDb(scene, pa, speaker, options.frequencyHz ?? 1_000) };
    }
  }
  return null;
}
