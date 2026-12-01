// Sound paths from a loudspeaker to a listening position over the terrain and past structures: the
// direct (or terrain-diffracted) path, the ground bounce, first-order reflections from vertical
// surfaces and facades (image sources), and, when a building or wall is in the way, the path through
// its walls and the paths over and around it. Each path carries its delay, level change, phase, and
// departure and arrival directions. Levels depend on frequency: air, diffraction, walls, ground, and
// the loudspeaker's radiation pattern (which narrows with frequency, in any direction it points) all
// filter.

import { airAbsorptionDbPerMeter, refractedRay, speedOfSound, windAt, windDelayS } from './atmosphere.ts';
import { audibleFloorDb, type Device, type Directivity, type Reflector, type Scene } from './scene.ts';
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
  /** Direction the sound leaves the loudspeaker in: degrees clockwise from north, and elevation. */
  departAzimuthDeg: number;
  departElevationDeg: number;
}

/** The loudspeaker that actually sounds for a device: its own, or the external one it plays through. */
export interface SoundSource {
  kind: Device['kind'];
  x: number;
  y: number;
  above: number;
  facingDeg: number;
  tiltDeg: number;
  directivity: Directivity;
  speaker: Device['speaker'];
  /** A link's low-pass (Bluetooth codec), Hz; Infinity for the phone's own loudspeaker. */
  codecCutHz: number;
  programLevelDb: number;
  probeLevelDb: number;
  /** From a scheduled frame to sound leaving this loudspeaker (truth), seconds. */
  outputLatencyS: number;
  /** Horizontal velocity of this loudspeaker, m/s (truth). */
  velocity: { x: number; y: number };
  /** Whether the device's microphone sits at this loudspeaker (its own) or elsewhere. */
  external: boolean;
}

/** Where and how a loudspeaker radiates (its directivity defaults by kind). */
export type Radiator = Pick<SoundSource, 'kind' | 'facingDeg'> & Partial<Pick<SoundSource, 'tiltDeg' | 'directivity'>>;

/** The geometry `propagate` needs of a source: its position, and where and how it radiates. */
export type SourceGeometry = Radiator & Pick<SoundSource, 'x' | 'y' | 'above'>;

/** The DJ booth's PA: large horn-loaded boxes, omnidirectional only in the sub-bass. */
export const PA_DIRECTIVITY: Readonly<Directivity> = { radiusM: 0.3, order: 2, floorDb: -25 };
/** A phone: a small box whose body shadows its loudspeaker's rear at high frequencies. */
export const PHONE_DIRECTIVITY: Readonly<Directivity> = { radiusM: 0.035, order: 1, floorDb: -15 };
/** A portable Bluetooth speaker. */
export const BLUETOOTH_DIRECTIVITY: Readonly<Directivity> = { radiusM: 0.06, order: 1, floorDb: -18 };
/** An ideal point source, the same in every direction at every frequency (for tests). */
export const OMNIDIRECTIONAL: Readonly<Directivity> = { radiusM: 0, order: 1, floorDb: 0 };

const STILL = { x: 0, y: 0 } as const;

export function directivityOf(source: Pick<Radiator, 'kind' | 'directivity'>): Directivity {
  return source.directivity ?? (source.kind === 'pa' ? PA_DIRECTIVITY : PHONE_DIRECTIVITY);
}

/** The loudspeaker that sounds for `device`. */
export function sourceOf(device: Device): SoundSource {
  const external = device.external;
  if (!external) {
    return {
      kind: device.kind, x: device.x, y: device.y, above: device.above,
      facingDeg: device.facingDeg, tiltDeg: device.tiltDeg ?? 0, directivity: directivityOf(device),
      speaker: device.speaker, codecCutHz: Infinity,
      programLevelDb: device.programLevelDb, probeLevelDb: device.probeLevelDb,
      outputLatencyS: device.outputLatencyS, velocity: device.velocity ?? STILL, external: false,
    };
  }
  return {
    kind: device.kind, x: device.x + external.dx, y: device.y + external.dy, above: external.above,
    facingDeg: external.facingDeg, tiltDeg: external.tiltDeg, directivity: external.directivity ?? BLUETOOTH_DIRECTIVITY,
    speaker: external.speaker, codecCutHz: external.codecCutHz ?? Infinity,
    programLevelDb: external.programLevelDb, probeLevelDb: external.probeLevelDb,
    // The speaker stays put when the phone is carried around.
    outputLatencyS: device.outputLatencyS + external.latencyS, velocity: STILL, external: true,
  };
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

/** Direction of `from` as seen from `at`: degrees clockwise from north, and elevation. */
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

/** Unit vector of a loudspeaker's axis. */
export function axisOf(source: Pick<Radiator, 'facingDeg' | 'tiltDeg'>): Vec3 {
  const azimuth = (source.facingDeg * Math.PI) / 180;
  const elevation = ((source.tiltDeg ?? 0) * Math.PI) / 180;
  return { x: Math.cos(elevation) * Math.sin(azimuth), y: Math.cos(elevation) * Math.cos(azimuth), z: Math.sin(elevation) };
}

/**
 * Loudspeaker directivity towards `toward`, at `frequencyHz`, in 3D: the axis can point anywhere,
 * up included. Power pattern (1 − m) + m·((1 + cos θ)/2)^(2·order) with m = (ka)² / (1 + (ka)²), so a
 * box radiates evenly while its size is small against the wavelength and beams above that; floored at
 * the directivity's floor. A phone facing up sounds full-range straight above and loses its treble
 * (about 6 dB) towards listeners around it.
 */
export function directivityDb(source: Radiator, from: Vec3, toward: Vec3, frequencyHz: number, c = 343): number {
  const { radiusM, order, floorDb, verticalOrder, verticalRadiusM } = directivityOf(source);
  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  const dz = toward.z - from.z;
  const length = Math.hypot(dx, dy, dz);
  if (length < 1e-9) return 0;
  const axis = axisOf(source);
  const beaming = (radius: number) => {
    const ka = (2 * Math.PI * frequencyHz * radius) / c;
    return (ka * ka) / (1 + ka * ka);
  };
  let power: number;
  if (verticalOrder === undefined) {
    const cos = (axis.x * dx + axis.y * dy + axis.z * dz) / length;
    const m = beaming(radiusM);
    power = 1 - m + m * ((1 + cos) / 2) ** (2 * order);
  } else {
    // Two apertures: the direction's angle off the axis in the loudspeaker's horizontal plane (spanned by
    // the axis and the horizontal "right" beside it), and its angle out of that plane.
    const azimuth = (source.facingDeg * Math.PI) / 180;
    const right = { x: Math.cos(azimuth), y: -Math.sin(azimuth), z: 0 };
    const up = { x: right.y * axis.z - right.z * axis.y, y: right.z * axis.x - right.x * axis.z, z: right.x * axis.y - right.y * axis.x };
    const along = (axis.x * dx + axis.y * dy + axis.z * dz) / length;
    const side = (right.x * dx + right.y * dy + right.z * dz) / length;
    const lift = (up.x * dx + up.y * dy + up.z * dz) / length;
    const inPlane = Math.hypot(along, side);
    const cosHorizontal = inPlane > 1e-9 ? along / inPlane : 1;
    const cosVertical = Math.min(1, inPlane / Math.max(Math.hypot(inPlane, lift), 1e-12));
    const mh = beaming(radiusM);
    const mv = beaming(verticalRadiusM ?? radiusM);
    power = (1 - mh + mh * ((1 + cosHorizontal) / 2) ** (2 * order))
      * (1 - mv + mv * ((1 + cosVertical) / 2) ** (2 * verticalOrder));
  }
  return Math.max(floorDb, 10 * Math.log10(Math.max(power, 1e-12)));
}

/** Gain of a second-order band-pass response with −3 dB corners `lowHz` and `highHz` at `frequencyHz`. */
export function responseDb(frequencyHz: number, lowHz: number, highHz: number): number {
  return -10 * Math.log10(1 + (lowHz / frequencyHz) ** 4) - 10 * Math.log10(1 + (frequencyHz / highHz) ** 4);
}

/** Width of a codec's transition band, Hz, and how far it attenuates above it, dB. */
const CODEC_TRANSITION_HZ = 1_000;
const CODEC_STOP_DB = -60;

/**
 * A codec's low-pass, dB: flat to half a transition below the cut, falling linearly (in dB) to the
 * stopband half a transition above it. Transform codecs such as SBC drop whole sub-bands above their
 * cut, so it is nearly a brick wall; 0 without a codec.
 */
export function codecResponseDb(frequencyHz: number, cutHz: number): number {
  if (!Number.isFinite(cutHz)) return 0;
  const position = (frequencyHz - (cutHz - CODEC_TRANSITION_HZ / 2)) / CODEC_TRANSITION_HZ;
  return CODEC_STOP_DB * Math.min(1, Math.max(0, position));
}

/** Loudspeaker output at `frequencyHz` relative to its nominal level, after any link's codec. */
export function speakerResponseDb(source: Pick<SoundSource, 'speaker'> & { codecCutHz?: number }, frequencyHz: number): number {
  return responseDb(frequencyHz, source.speaker.lowCutHz, source.speaker.highCutHz) + codecResponseDb(frequencyHz, source.codecCutHz ?? Infinity);
}

/**
 * The loudest any copy of `source`'s program can be at `point`, at `frequencyHz`, before its plan's gain,
 * dB SPL: its level at 1 m on axis through its response, with spreading and air absorption over the
 * straight line. Every path is at least that long, and its pattern, the ground, the terrain, walls and
 * barriers only take away.
 */
export function loudestPossibleDb(scene: Scene, source: SoundSource, point: Vec3, frequencyHz: number): number {
  const length = distance(devicePosition(scene, source), point);
  const alpha = airAbsorptionDbPerMeter(frequencyHz, scene.air.temperatureC, scene.air.humidityPercent);
  return source.programLevelDb + speakerResponseDb(source, frequencyHz) + spreadingDb(length) - alpha * length;
}

/**
 * Whether `device`'s copies at `point` can be left out (`scene.skipInaudiblePhones`): a phone whose
 * loudest possible copy there, under its plan's `gainDb`, stays under the ambient noise.
 */
export function inaudibleAt(scene: Scene, device: Device, source: SoundSource, point: Vec3, frequencyHz: number, gainDb: number): boolean {
  return scene.skipInaudiblePhones === true && device.kind === 'phone'
    && loudestPossibleDb(scene, source, point, frequencyHz) + gainDb < audibleFloorDb(scene, frequencyHz);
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
  source: SourceGeometry,
  receiver: Vec3,
  frequencyHz: number,
  options: PropagationOptions = {},
): Path[] {
  const from = devicePosition(scene, source);
  const c = speedOfSound(scene.air.temperatureC);
  const wind = scene.air.windMps ?? STILL;
  const shear = scene.air.windShearPerS;
  const hasShear = shear && (shear.x !== 0 || shear.y !== 0);
  const windAtHeight = (height: number) => windAt(wind, shear ?? STILL, height, c);
  const windCorrectionS = scene.air.windMps && !hasShear ? windDelayS(windAtHeight(0), from, receiver, c) : 0;
  const legCorrection = (a: Vec3, b: Vec3) => windDelayS(windAtHeight((a.z + b.z) / 2), a, b, c);
  const pathCorrection = (waypoints: readonly Vec3[]) => {
    if (!hasShear) return windCorrectionS;
    let correction = 0;
    let start = from;
    for (const point of waypoints) {
      correction += legCorrection(start, point);
      start = point;
    }
    return correction + legCorrection(start, receiver);
  };
  if (hasShear) {
    windAtHeight(from.z);
    windAtHeight(receiver.z);
  }
  const alpha = airAbsorptionDbPerMeter(frequencyHz, scene.air.temperatureC, scene.air.humidityPercent);
  const wavelength = c / frequencyHz;
  const paths: Path[] = [];
  const make = (kind: PathKind, lengthM: number, lossDb: number, first: Vec3, last: Vec3, waypoints: readonly Vec3[], extra: Partial<Path> = {}): Path => {
    const departure = arrival(first, from);
    return {
      kind,
      lengthM,
      delayS: lengthM / c + pathCorrection(waypoints),
      gainDb: spreadingDb(lengthM) - alpha * lengthM - lossDb + directivityDb(source, from, first, frequencyHz, c),
      phaseRad: 0,
      ...arrival(last, receiver),
      departAzimuthDeg: departure.azimuthDeg,
      departElevationDeg: departure.elevationDeg,
      ...extra,
    };
  };

  const blocked = obstruction(scene.terrain, from, receiver, wavelength);
  const straight = distance(from, receiver);
  const directLength = blocked.edge ? distance(from, blocked.edge) + distance(blocked.edge, receiver) : straight;
  const firstLeg = blocked.edge ?? receiver;
  const directWaypoints = blocked.edge ? [blocked.edge] : [];
  const obstacles = crossings(scene, from, receiver);
  if (obstacles.length === 0) {
    const ray = hasShear ? refractedRay(from, receiver, shear, c) : undefined;
    let intersectsStructure = false;
    let previous = from;
    const intersectsWall = (a: Vec3, b: Vec3) => scene.structures.some((structure) => crossing(scene.terrain, structure, a, b, true));
    const curved = ray && obstruction(scene.terrain, from, receiver, wavelength, 48, (fraction) => {
      const point = ray.pointAt(fraction);
      windAtHeight(point.z);
      intersectsStructure ||= intersectsWall(previous, point);
      previous = point;
      return point;
    });
    if (ray && curved && !curved.edge && !intersectsStructure && !intersectsWall(previous, receiver)) {
      paths.push(make('direct', ray.lengthM, curved.lossDb, ray.departure, ray.arrival, [], {
        delayS: straight / c + legCorrection(from, receiver) - ray.advanceS,
      }));
    } else if (!curved || blocked.edge) {
      paths.push(make(blocked.edge ? 'diffracted' : 'direct', directLength, blocked.lossDb, firstLeg, blocked.edge ?? from, directWaypoints));
    }
  } else {
    const walls = obstacles.reduce((total, obstacle) => total + obstacle.walls * wallLossDb(obstacle.structure.surfaceDensityKgM2, frequencyHz), 0);
    paths.push(make('transmitted', directLength, blocked.lossDb + walls, firstLeg, blocked.edge ?? from, directWaypoints));
    const overLoss = obstacles.map((obstacle) => overPath(obstacle, from, receiver, wavelength).attenuationDb);
    obstacles.forEach((obstacle, index) => {
      const others = overLoss.reduce((total, loss, other) => (other === index ? total : total + loss), 0);
      const over = overPath(obstacle, from, receiver, wavelength);
      paths.push(make('over', over.lengthM, blocked.lossDb + over.attenuationDb + others, over.via[0]!, over.via.at(-1)!, over.via, { via: obstacle.structure.id }));
      for (const around of aroundPaths(obstacle.structure, from, receiver, wavelength)) {
        paths.push(make('around', around.lengthM, blocked.lossDb + around.attenuationDb + others, around.via[0]!, around.via.at(-1)!, around.via, { via: obstacle.structure.id }));
      }
    });
  }

  if (options.ground && !blocked.edge && obstacles.length === 0) {
    const image = groundImage(scene.terrain, from, receiver);
    const length = distance(image, receiver);
    const grazing = Math.asin(Math.min(1, Math.max(0, (receiver.z - image.z) / length)));
    const bounce = groundReflection(frequencyHz, grazing, scene.terrain.flowResistivityKPa);
    // It leaves the loudspeaker towards the specular point on the ground plane.
    const groundZ = (from.z + image.z) / 2;
    const s = (groundZ - image.z) / Math.max(receiver.z - image.z, 1e-9);
    const point = { x: image.x + (receiver.x - image.x) * s, y: image.y + (receiver.y - image.y) * s, z: groundZ };
    paths.push(make('ground', length, -bounce.gainDb, point, image, [point], { phaseRad: bounce.phaseRad }));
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
      paths.push(make('reflection', length, -surface.reflectionDb + legs.reduce((total, leg) => total + leg.lossDb, 0), point, point, [point], { via: surface.id }));
    }
  }
  return paths;
}

/** Ground height under a device, for display. */
export function groundUnder(scene: Scene, x: number, y: number): number {
  return heightAt(scene.terrain, x, y);
}
