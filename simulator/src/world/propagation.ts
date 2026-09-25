// Sound paths from a loudspeaker to a listening position over the terrain and past structures: the
// direct (or terrain-diffracted) path, the ground bounce, first-order reflections from vertical
// surfaces and facades (image sources), and, when a building or wall is in the way, the path through
// its walls and the paths over and around it. Each path carries its delay, level change, phase, and
// arrival direction. Levels depend on frequency: air, diffraction, walls and ground all filter.

import { airAbsorptionDbPerMeter, speedOfSound } from './atmosphere.ts';
import type { Device, Reflector, Scene } from './scene.ts';
import { aroundPaths, crossing, facades, overPath, sideOf, wallLossDb, type Crossing } from './structures.ts';
import { distance, groundImage, groundReflection, heightAt, obstruction, onGround, type Vec3 } from './terrain.ts';

/**
 * `direct`: line of sight. `diffracted`: over a ridge of the terrain. `transmitted`: through the walls of
 * a building or a wall. `over` / `around`: diffracted over its roof or crest, or past its corners.
 * `ground`: the ground bounce. `reflection`: off a reflector or a facade.
 */
export type PathKind = 'direct' | 'diffracted' | 'transmitted' | 'over' | 'around' | 'ground' | 'reflection';

export interface Path {
  kind: PathKind;
  /** Reflector, facade, or structure id for `reflection`, `over`, and `around` paths. */
  via?: string;
  lengthM: number;
  delayS: number;
  /** Level change relative to the source level at 1 m on axis, dB (spreading, air, obstacles). */
  gainDb: number;
  /** Phase shift of the copy, radians (the ground bounce comes back nearly inverted). */
  phaseRad: number;
  /** Direction the sound arrives from, as seen by the listener: degrees clockwise from north. */
  azimuthDeg: number;
  /** Elevation of the arrival, degrees above the horizon. */
  elevationDeg: number;
}

export interface PropagationOptions {
  /** Include the ground bounce (small extra delay; matters for probes, not for echo maps). */
  ground?: boolean;
  /** Include first-order reflections from the scene's reflectors and facades. */
  reflections?: boolean;
}

/** Paths that carry a speaker's first arrival, as opposed to its echoes. */
export function isPrimary(kind: PathKind): boolean {
  return kind !== 'ground' && kind !== 'reflection';
}

/** Where a device's loudspeaker is, in 3D. */
export function devicePosition(scene: Scene, device: Pick<Device, 'x' | 'y' | 'above'>): Vec3 {
  return onGround(scene.terrain, device.x, device.y, device.above);
}

/** Where a device's microphone is, in 3D. */
export function micPosition(scene: Scene, device: Pick<Device, 'x' | 'y' | 'above' | 'mic'>): Vec3 {
  return device.mic
    ? onGround(scene.terrain, device.x + device.mic.dx, device.y + device.mic.dy, device.mic.above)
    : devicePosition(scene, device);
}

function arrival(from: Vec3, at: Vec3): { azimuthDeg: number; elevationDeg: number } {
  const dx = from.x - at.x;
  const dy = from.y - at.y;
  const dz = from.z - at.z;
  const azimuth = (Math.atan2(dx, dy) * 180) / Math.PI;
  return {
    azimuthDeg: (azimuth + 360) % 360,
    elevationDeg: (Math.atan2(dz, Math.hypot(dx, dy)) * 180) / Math.PI,
  };
}

/**
 * Loudspeaker directivity towards `toward`. The PA's high-frequency horns are directional
 * ((1 + cos θ)/2)², floored at −25 dB; phones are treated as omnidirectional.
 */
export function directivityDb(device: Pick<Device, 'kind' | 'facingDeg'>, from: Vec3, toward: Vec3): number {
  if (device.kind !== 'pa') {
    return 0;
  }
  const bearing = (Math.atan2(toward.x - from.x, toward.y - from.y) * 180) / Math.PI;
  const theta = ((bearing - device.facingDeg) * Math.PI) / 180;
  const pattern = ((1 + Math.cos(theta)) / 2) ** 2;
  return Math.max(-25, 20 * Math.log10(Math.max(pattern, 1e-6)));
}

/** Gain of a second-order band-pass response with −3 dB corners `lowHz` and `highHz` at `frequencyHz`. */
export function responseDb(frequencyHz: number, lowHz: number, highHz: number): number {
  return -10 * Math.log10(1 + (lowHz / frequencyHz) ** 4) - 10 * Math.log10(1 + (frequencyHz / highHz) ** 4);
}

/** Loudspeaker output at `frequencyHz` relative to its nominal level. */
export function speakerResponseDb(device: Pick<Device, 'speaker'>, frequencyHz: number): number {
  return responseDb(frequencyHz, device.speaker.lowCutHz, device.speaker.highCutHz);
}

/** Microphone sensitivity at `frequencyHz` relative to its nominal sensitivity. */
export function micResponseDb(device: Pick<Device, 'micHighCutHz'>, frequencyHz: number): number {
  return -10 * Math.log10(1 + (frequencyHz / device.micHighCutHz) ** 4);
}

function spreadingDb(lengthM: number): number {
  return -20 * Math.log10(Math.max(lengthM, 0.05));
}

/** Point where the segment a→b crosses the reflector's line, if it lies on the reflector's face. */
function reflectionPoint(reflector: Reflector, image: Vec3, receiver: Vec3): Vec3 | null {
  const ex = reflector.x2 - reflector.x1;
  const ey = reflector.y2 - reflector.y1;
  const dx = receiver.x - image.x;
  const dy = receiver.y - image.y;
  const denominator = dx * ey - dy * ex;
  if (Math.abs(denominator) < 1e-9) {
    return null;
  }
  const s = ((reflector.x1 - image.x) * ey - (reflector.y1 - image.y) * ex) / denominator; // along image→receiver
  const u = ((reflector.x1 - image.x) * dy - (reflector.y1 - image.y) * dx) / denominator; // along reflector
  if (s <= 0 || s >= 1 || u < 0 || u > 1) {
    return null;
  }
  const point = { x: image.x + dx * s, y: image.y + dy * s, z: image.z + (receiver.z - image.z) * s };
  return point.z >= reflector.bottom && point.z <= reflector.top ? point : null;
}

function mirror(reflector: Reflector, point: Vec3): Vec3 {
  const ex = reflector.x2 - reflector.x1;
  const ey = reflector.y2 - reflector.y1;
  const length2 = ex * ex + ey * ey;
  const t = ((point.x - reflector.x1) * ex + (point.y - reflector.y1) * ey) / length2;
  const footX = reflector.x1 + ex * t;
  const footY = reflector.y1 + ey * t;
  return { x: 2 * footX - point.x, y: 2 * footY - point.y, z: point.z };
}

type Surface = Reflector & { outward?: 1 | -1; structureId?: string };

/** Free-standing reflectors plus every facade. */
function surfaces(scene: Scene): Surface[] {
  const result: Surface[] = [...scene.reflectors];
  for (const structure of scene.structures) {
    for (const facade of facades(scene.terrain, structure)) result.push({ ...facade, structureId: structure.id });
  }
  return result;
}

function crossings(scene: Scene, a: Vec3, b: Vec3, except?: string): Crossing[] {
  const result: Crossing[] = [];
  for (const structure of scene.structures) {
    if (structure.id === except) continue;
    const crossed = crossing(scene.terrain, structure, a, b);
    if (crossed) result.push(crossed);
  }
  return result;
}

/**
 * Every path from `source` (a device) to the listening position `receiver`, at `frequencyHz`. When the
 * hill blocks the line of sight the direct path becomes `diffracted` and runs over the ridge. When a
 * structure blocks it, the sound arrives through the walls (`transmitted`, straight but quieter) and
 * over and around the structure; any other structure on the way adds its own over-the-top loss.
 */
export function propagate(
  scene: Scene,
  source: Pick<Device, 'kind' | 'facingDeg' | 'x' | 'y' | 'above'>,
  receiver: Vec3,
  frequencyHz: number,
  options: PropagationOptions = {},
): Path[] {
  const from = devicePosition(scene, source);
  const c = speedOfSound(scene.air.temperatureC);
  const alpha = airAbsorptionDbPerMeter(frequencyHz, scene.air.temperatureC, scene.air.humidityPercent);
  const wavelength = c / frequencyHz;
  const paths: Path[] = [];
  const make = (kind: PathKind, lengthM: number, lossDb: number, first: Vec3, last: Vec3, extra: Partial<Path> = {}): Path => ({
    kind,
    lengthM,
    delayS: lengthM / c,
    gainDb: spreadingDb(lengthM) - alpha * lengthM - lossDb + directivityDb(source, from, first),
    phaseRad: 0,
    ...arrival(last, receiver),
    ...extra,
  });

  const blocked = obstruction(scene.terrain, from, receiver, wavelength);
  const straight = distance(from, receiver);
  const directLength = blocked.edge ? distance(from, blocked.edge) + distance(blocked.edge, receiver) : straight;
  const firstLeg = blocked.edge ?? receiver;
  const obstacles = crossings(scene, from, receiver);
  if (obstacles.length === 0) {
    paths.push(make(blocked.edge ? 'diffracted' : 'direct', directLength, blocked.lossDb, firstLeg, blocked.edge ?? from));
  } else {
    const walls = obstacles.reduce((total, obstacle) => total + obstacle.walls * wallLossDb(obstacle.structure.surfaceDensityKgM2, frequencyHz), 0);
    paths.push(make('transmitted', directLength, blocked.lossDb + walls, firstLeg, blocked.edge ?? from));
    const overLoss = obstacles.map((obstacle) => overPath(obstacle, from, receiver, wavelength).attenuationDb);
    obstacles.forEach((obstacle, index) => {
      const others = overLoss.reduce((total, loss, other) => (other === index ? total : total + loss), 0);
      const over = overPath(obstacle, from, receiver, wavelength);
      paths.push(make('over', over.lengthM, blocked.lossDb + over.attenuationDb + others, over.via[0]!, over.via.at(-1)!, { via: obstacle.structure.id }));
      for (const around of aroundPaths(obstacle.structure, from, receiver, wavelength)) {
        paths.push(make('around', around.lengthM, blocked.lossDb + around.attenuationDb + others, around.via[0]!, around.via.at(-1)!, { via: obstacle.structure.id }));
      }
    });
  }

  if (options.ground && !blocked.edge && obstacles.length === 0) {
    const image = groundImage(scene.terrain, from, receiver);
    const length = distance(image, receiver);
    const grazing = Math.asin(Math.min(1, Math.max(0, (receiver.z - image.z) / length)));
    const bounce = groundReflection(frequencyHz, grazing, scene.terrain.flowResistivityKPa);
    paths.push(make('ground', length, -bounce.gainDb, receiver, image, { phaseRad: bounce.phaseRad }));
  }

  if (options.reflections) {
    for (const surface of surfaces(scene)) {
      if (surface.outward && (sideOf(surface, from) !== surface.outward || sideOf(surface, receiver) !== surface.outward)) {
        continue;
      }
      const image = mirror(surface, from);
      const point = reflectionPoint(surface, image, receiver);
      if (!point) continue;
      // First order only: a leg blocked by another structure loses the echo.
      if (crossings(scene, from, point, surface.structureId).length || crossings(scene, point, receiver, surface.structureId).length) {
        continue;
      }
      const legs = [obstruction(scene.terrain, from, point, wavelength), obstruction(scene.terrain, point, receiver, wavelength)];
      const length = distance(image, receiver);
      paths.push(make('reflection', length, -surface.reflectionDb + legs.reduce((total, leg) => total + leg.lossDb, 0), point, point, { via: surface.id }));
    }
  }
  return paths;
}

/** Ground height under a device, for display. */
export function groundUnder(scene: Scene, x: number, y: number): number {
  return heightAt(scene.terrain, x, y);
}
