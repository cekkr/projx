// Sound paths from a loudspeaker to a listening position over the terrain: the direct (or
// diffracted) path, the ground bounce, and first-order reflections from vertical surfaces (image
// sources). Each path carries its delay, level change, and arrival direction.

import { airAbsorptionDbPerMeter, speedOfSound } from './atmosphere.ts';
import type { Device, Reflector, Scene } from './scene.ts';
import { distance, groundImage, heightAt, obstruction, onGround, type Vec3 } from './terrain.ts';

export type PathKind = 'direct' | 'diffracted' | 'ground' | 'reflection';

export interface Path {
  kind: PathKind;
  /** Reflector id for `reflection` paths. */
  via?: string;
  lengthM: number;
  delayS: number;
  /** Level change relative to the source level at 1 m on axis, dB (spreading, air, obstacles). */
  gainDb: number;
  /** Direction the sound arrives from, as seen by the listener: degrees clockwise from north. */
  azimuthDeg: number;
  /** Elevation of the arrival, degrees above the horizon. */
  elevationDeg: number;
}

export interface PropagationOptions {
  /** Include the ground bounce (small extra delay; matters for probes, not for echo maps). */
  ground?: boolean;
  /** Include first-order reflections from the scene's reflectors. */
  reflections?: boolean;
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

/**
 * Every path from `source` (a device) to the listening position `receiver`, for the band centred on
 * `frequencyHz`. The direct path becomes `diffracted` when the hill blocks the line of sight; its
 * length then runs over the ridge.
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

  const blocked = obstruction(scene.terrain, from, receiver, wavelength);
  const straight = distance(from, receiver);
  const directLength = blocked.edge ? distance(from, blocked.edge) + distance(blocked.edge, receiver) : straight;
  const firstLeg = blocked.edge ?? receiver;
  paths.push({
    kind: blocked.edge ? 'diffracted' : 'direct',
    lengthM: directLength,
    delayS: directLength / c,
    gainDb: spreadingDb(directLength) - alpha * directLength - blocked.lossDb + directivityDb(source, from, firstLeg),
    ...arrival(blocked.edge ?? from, receiver),
  });

  if (options.ground && !blocked.edge) {
    const image = groundImage(scene.terrain, from, receiver);
    const length = distance(image, receiver);
    // Grass: about −4 dB per bounce at these frequencies.
    paths.push({
      kind: 'ground',
      lengthM: length,
      delayS: length / c,
      gainDb: spreadingDb(length) - alpha * length - 4 + directivityDb(source, from, receiver),
      ...arrival(image, receiver),
    });
  }

  if (options.reflections) {
    for (const reflector of scene.reflectors) {
      const image = mirror(reflector, from);
      const point = reflectionPoint(reflector, image, receiver);
      if (!point) continue;
      const legs = [obstruction(scene.terrain, from, point, wavelength), obstruction(scene.terrain, point, receiver, wavelength)];
      const length = distance(image, receiver);
      paths.push({
        kind: 'reflection',
        via: reflector.id,
        lengthM: length,
        delayS: length / c,
        gainDb: spreadingDb(length) - alpha * length + reflector.reflectionDb
          - legs.reduce((total, leg) => total + leg.lossDb, 0) + directivityDb(source, from, point),
        ...arrival(point, receiver),
      });
    }
  }
  return paths;
}

/** Ground height under a device, for display. */
export function groundUnder(scene: Scene, x: number, y: number): number {
  return heightAt(scene.terrain, x, y);
}
