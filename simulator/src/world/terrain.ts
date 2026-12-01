// Hilly ground as a smooth height field (a tilted plane plus Gaussian hills), with the two effects
// sound cares about: blocking of the line of sight (knife-edge diffraction) and the ground bounce.

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Bounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface Hill {
  x: number;
  y: number;
  /** Peak height above the base plane, metres. */
  height: number;
  /** Gaussian standard deviation, metres. */
  radius: number;
}

export interface TerrainSpec {
  bounds: Bounds;
  /** Height of the base plane at the origin, metres. */
  base: number;
  /** Base-plane gradient (metres per metre) along x (east) and y (north). */
  slopeX: number;
  slopeY: number;
  hills: Hill[];
  /** Flow resistivity of the ground, kPa·s/m² (grass ≈ 200, packed earth ≈ 2000). Default 200. */
  flowResistivityKPa?: number;
}

export function heightAt(terrain: TerrainSpec, x: number, y: number): number {
  let z = terrain.base + terrain.slopeX * x + terrain.slopeY * y;
  for (const hill of terrain.hills) {
    const dx = x - hill.x;
    const dy = y - hill.y;
    z += hill.height * Math.exp(-(dx * dx + dy * dy) / (2 * hill.radius * hill.radius));
  }
  return z;
}

/** A point `above` metres over the ground at (x, y). */
export function onGround(terrain: TerrainSpec, x: number, y: number, above: number): Vec3 {
  return { x, y, z: heightAt(terrain, x, y) + above };
}

export function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

export interface Obstruction {
  /** Fresnel–Kirchhoff diffraction parameter of the worst obstruction; > 0 means the ray is blocked. */
  nu: number;
  /** Diffraction loss in dB (ITU-R P.526 single knife edge), 0 when the path is clear. */
  lossDb: number;
  /** The obstructing ridge point, when the ray is blocked. */
  edge: Vec3 | null;
}

/**
 * Worst terrain obstruction between `a` and `b` for sound of `wavelength` metres, sampled along
 * the ray. Partial obstruction of the first Fresnel zone (−0.78 < ν ≤ 0) already costs a few dB.
 */
export function obstruction(terrain: TerrainSpec, a: Vec3, b: Vec3, wavelength: number, samples = 48, pointAt?: (fraction: number) => Vec3): Obstruction {
  const total = distance(a, b);
  let worst = -Infinity;
  let edge: Vec3 | null = null;
  for (let i = 1; i < samples; i++) {
    const s = i / samples;
    const { x, y, z } = pointAt?.(s) ?? { x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s, z: a.z + (b.z - a.z) * s };
    const clearance = heightAt(terrain, x, y) - z;
    const d1 = total * s;
    const d2 = total - d1;
    const nu = clearance * Math.sqrt((2 * total) / (wavelength * d1 * d2));
    if (nu > worst) {
      worst = nu;
      edge = clearance > 0 ? { x, y, z: heightAt(terrain, x, y) } : null;
    }
  }
  if (worst <= -0.78) {
    return { nu: worst, lossDb: 0, edge: null };
  }
  const lossDb = 6.9 + 20 * Math.log10(Math.sqrt((worst - 0.1) ** 2 + 1) + worst - 0.1);
  return { nu: worst, lossDb, edge };
}

/**
 * Image of `source` mirrored in the local ground plane halfway to `receiver` (flat-ground
 * approximation), for the ground-bounce path.
 */
export function groundImage(terrain: TerrainSpec, source: Vec3, receiver: Vec3): Vec3 {
  const ground = heightAt(terrain, (source.x + receiver.x) / 2, (source.y + receiver.y) / 2);
  return { x: source.x, y: source.y, z: 2 * ground - source.z };
}

/** Grass, when the terrain does not say. */
export const DEFAULT_FLOW_RESISTIVITY_KPA = 200;

/**
 * Plane-wave reflection off porous ground at grazing angle `grazingRad`: magnitude in dB and phase in
 * radians. The ground's impedance follows Delany and Bazley (1970); near grazing incidence the bounce
 * comes back almost inverted, so it partly cancels the direct sound, more so at low frequencies.
 */
export function groundReflection(
  frequencyHz: number,
  grazingRad: number,
  flowResistivityKPa = DEFAULT_FLOW_RESISTIVITY_KPA,
): { gainDb: number; phaseRad: number } {
  const x = (1.21 * frequencyHz) / (flowResistivityKPa * 1000);
  // Normalized characteristic impedance Z = 1 + 0.0571·X^−0.754 − j·0.087·X^−0.732 (e^{jωt} convention).
  const zr = 1 + 0.0571 * x ** -0.754;
  const zi = -0.087 * x ** -0.732;
  const sin = Math.max(Math.sin(grazingRad), 1e-6);
  // R = (Z sinψ − 1) / (Z sinψ + 1)
  const nr = zr * sin - 1;
  const ni = zi * sin;
  const dr = zr * sin + 1;
  const di = zi * sin;
  const denominator = dr * dr + di * di;
  const rr = (nr * dr + ni * di) / denominator;
  const ri = (ni * dr - nr * di) / denominator;
  return { gainDb: 20 * Math.log10(Math.max(Math.hypot(rr, ri), 1e-6)), phaseRad: Math.atan2(ri, rr) };
}
