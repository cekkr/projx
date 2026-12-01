// Buildings and walls as acoustic obstacles: which sound rays they block, how much gets through the
// walls (mass law), the paths over the roof and around the corners (ISO 9613-2 barrier attenuation),
// and their facades as reflectors. First-order engineering models, like the rest of the world model.

import type { Reflector } from './scene.ts';
import { distance, heightAt, type TerrainSpec, type Vec3 } from './terrain.ts';

export interface Point2 {
  x: number;
  y: number;
}

/** `building`: a closed convex solid with a flat roof. `wall`: a thin open barrier along a polyline. */
export type StructureKind = 'building' | 'wall';

export interface Structure {
  id: string;
  name: string;
  kind: StructureKind;
  /** Corners in metres: a convex polygon for a building (either winding), a polyline for a wall. */
  footprint: Point2[];
  /** Roof or crest height above the ground at the footprint's centroid, metres. */
  height: number;
  /** Surface density of the walls, kg/m²; sets the mass-law transmission loss. */
  surfaceDensityKgM2: number;
  /** Facade reflection loss, dB (≤ 0). */
  reflectionDb: number;
}

/** A ray's passage through a structure. */
export interface Crossing {
  structure: Structure;
  /** Walls the ray passes through: 2 for a building, 1 per crossed segment of a wall. */
  walls: number;
  /** Diffraction edges on the roof or crest above the first and last wall crossings. */
  firstEdge: Vec3;
  lastEdge: Vec3;
}

/** Transmission loss of one wall, capped: leaks and flanking paths keep more than this from mattering. */
export const MAX_WALL_LOSS_DB = 60;
/** ISO 9613-2 caps barrier attenuation at 20 dB for one edge and 25 dB for a thick barrier. */
const MAX_SINGLE_EDGE_DB = 20;
const MAX_DOUBLE_EDGE_DB = 25;

export function centroid(points: readonly Point2[]): Point2 {
  const n = points.length;
  return { x: points.reduce((sum, p) => sum + p.x, 0) / n, y: points.reduce((sum, p) => sum + p.y, 0) / n };
}

/** Absolute height of the roof or crest. */
export function structureTop(terrain: TerrainSpec, structure: Structure): number {
  const middle = centroid(structure.footprint);
  return heightAt(terrain, middle.x, middle.y) + structure.height;
}

/** The structure's segments: closed for a building, open for a wall. */
export function segments(structure: Structure): Array<[Point2, Point2]> {
  const points = structure.footprint;
  const closed = structure.kind === 'building';
  const result: Array<[Point2, Point2]> = [];
  for (let i = 0; i < points.length - (closed ? 0 : 1); i++) {
    result.push([points[i]!, points[(i + 1) % points.length]!]);
  }
  return result;
}

function cross(o: Point2, a: Point2, b: Point2): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Parameter t along a→b where it crosses segment p→q, or null. */
function segmentCrossing(a: Point2, b: Point2, p: Point2, q: Point2, includeStart: boolean): number | null {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = q.x - p.x;
  const sy = q.y - p.y;
  const denominator = rx * sy - ry * sx;
  if (Math.abs(denominator) < 1e-12) return null;
  const t = ((p.x - a.x) * sy - (p.y - a.y) * sx) / denominator;
  const u = ((p.x - a.x) * ry - (p.y - a.y) * rx) / denominator;
  return t > (includeStart ? -1e-9 : 1e-9) && t < 1 - 1e-9 && u >= 0 && u <= 1 ? Math.max(0, t) : null;
}

/** How a leg passes through `structure`. A sampled curve includes its internal vertices once, at the start of each leg. */
export function crossing(terrain: TerrainSpec, structure: Structure, a: Vec3, b: Vec3, includeStart = false): Crossing | null {
  const ts = segments(structure)
    .map(([p, q]) => segmentCrossing(a, b, p, q, includeStart))
    .filter((t): t is number => t !== null)
    .sort((x, y) => x - y);
  if (ts.length === 0) return null;
  const top = structureTop(terrain, structure);
  const heightAtT = (t: number) => a.z + (b.z - a.z) * t;
  const below = ts.filter((t) => heightAtT(t) < top);
  if (below.length === 0) return null;
  const at = (t: number): Vec3 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: top });
  return { structure, walls: below.length, firstEdge: at(ts[0]!), lastEdge: at(ts[ts.length - 1]!) };
}

/** Field-incidence mass law, 20·log10(m·f) − 47 dB per wall, never negative, capped. */
export function wallLossDb(surfaceDensityKgM2: number, frequencyHz: number): number {
  return Math.min(MAX_WALL_LOSS_DB, Math.max(0, 20 * Math.log10(surfaceDensityKgM2 * frequencyHz) - 47));
}

/**
 * ISO 9613-2 (eq. 14) barrier attenuation for a path `pathDifferenceM` longer than the blocked straight
 * line, with `edgeSpacingM` between the first and last diffracting edges (0 for one thin edge).
 */
export function barrierAttenuationDb(pathDifferenceM: number, wavelengthM: number, edgeSpacingM: number): number {
  const ratio = edgeSpacingM > 0 ? (5 * wavelengthM) / edgeSpacingM : Infinity;
  const c3 = Number.isFinite(ratio) ? (1 + ratio * ratio) / (1 / 3 + ratio * ratio) : 1;
  const value = 10 * Math.log10(3 + (20 / wavelengthM) * c3 * Math.max(0, pathDifferenceM));
  return Math.min(value, edgeSpacingM > 0 ? MAX_DOUBLE_EDGE_DB : MAX_SINGLE_EDGE_DB);
}

/** A diffracted path: its corner points (excluding the ends), length, and ISO attenuation. */
export interface DetourPath {
  via: Vec3[];
  lengthM: number;
  attenuationDb: number;
}

/** Over the roof or crest: a → first edge → last edge → b. */
export function overPath(crossed: Crossing, a: Vec3, b: Vec3, wavelengthM: number): DetourPath {
  const { firstEdge, lastEdge } = crossed;
  const spacing = distance(firstEdge, lastEdge);
  const via = spacing > 1e-6 ? [firstEdge, lastEdge] : [firstEdge];
  const lengthM = distance(a, firstEdge) + spacing + distance(lastEdge, b);
  return { via, lengthM, attenuationDb: barrierAttenuationDb(lengthM - distance(a, b), wavelengthM, spacing) };
}

/** Convex hull, counter-clockwise, without collinear points (Andrew's monotone chain). */
export function convexHull(points: readonly Point2[]): Point2[] {
  const sorted = [...points].sort((p, q) => p.x - q.x || p.y - q.y);
  if (sorted.length < 3) return sorted;
  const lower: Point2[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-12) lower.pop();
    lower.push(p);
  }
  const upper: Point2[] = [];
  for (const p of [...sorted].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-12) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/**
 * The two ways around the structure at ear height: the shortest horizontal detours past its corners on
 * the left and on the right of a→b (each the hull of a, b and that side's corners). Heights are
 * interpolated along the detour.
 */
export function aroundPaths(structure: Structure, a: Vec3, b: Vec3, wavelengthM: number): DetourPath[] {
  const paths: DetourPath[] = [];
  for (const side of [1, -1]) {
    const corners = structure.footprint.filter((p) => side * cross(a, b, p) > 1e-9);
    if (corners.length === 0) continue;
    const hull = convexHull([a, b, ...corners]);
    const start = hull.findIndex((p) => p === a);
    if (start < 0 || !hull.includes(b)) continue;
    const rotated = [...hull.slice(start), ...hull.slice(0, start)];
    // Counter-clockwise from a: right-side corners come before b, left-side corners after it.
    const bIndex = rotated.indexOf(b);
    const chain = side > 0 ? rotated.slice(bIndex + 1).reverse() : rotated.slice(1, bIndex);
    if (chain.length === 0) continue;
    const planar = [a, ...chain, b];
    let horizontal = 0;
    const cumulative = [0];
    for (let i = 1; i < planar.length; i++) {
      horizontal += Math.hypot(planar[i]!.x - planar[i - 1]!.x, planar[i]!.y - planar[i - 1]!.y);
      cumulative.push(horizontal);
    }
    const via = chain.map((p, i) => ({ x: p.x, y: p.y, z: a.z + ((b.z - a.z) * cumulative[i + 1]!) / horizontal }));
    const lengthM = Math.hypot(horizontal, b.z - a.z);
    const spacing = cumulative[chain.length]! - cumulative[1]!;
    paths.push({ via, lengthM, attenuationDb: barrierAttenuationDb(lengthM - distance(a, b), wavelengthM, spacing) });
  }
  return paths;
}

/**
 * Facades as reflectors. A building's faces reflect only outwards, so each carries the side it faces;
 * a wall reflects on both sides.
 */
export function facades(terrain: TerrainSpec, structure: Structure): Array<Reflector & { outward?: 1 | -1 }> {
  const top = structureTop(terrain, structure);
  const building = structure.kind === 'building';
  // Outward is to the right of each edge for a counter-clockwise footprint.
  const winding = building ? Math.sign(signedArea(structure.footprint)) || 1 : 1;
  return segments(structure).map(([p, q], index) => ({
    id: `${structure.id}:${index}`,
    name: structure.name,
    x1: p.x, y1: p.y, x2: q.x, y2: q.y,
    bottom: Math.min(heightAt(terrain, p.x, p.y), heightAt(terrain, q.x, q.y)) - 1,
    top,
    reflectionDb: structure.reflectionDb,
    ...(building ? { outward: (winding > 0 ? -1 : 1) as 1 | -1 } : {}),
  }));
}

/** On which side of reflector p→q a point lies: 1 left, −1 right. */
export function sideOf(reflector: Pick<Reflector, 'x1' | 'y1' | 'x2' | 'y2'>, point: Point2): number {
  return Math.sign(cross({ x: reflector.x1, y: reflector.y1 }, { x: reflector.x2, y: reflector.y2 }, point));
}

function signedArea(points: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const q = points[(i + 1) % points.length]!;
    area += p.x * q.y - q.x * p.y;
  }
  return area / 2;
}
