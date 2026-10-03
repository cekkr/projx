// Level regulation (docs/PROTOCOL.md §9.4 step 10; P2P §19–§23): per band, the gains that bring the
// field at a set of listening points towards the session's party level, never above the gains the
// timing steps left (caps) and never above 0 dB (hearing safety: compensation only attenuates).
//
// A point's level is the energy sum of what plays there (P2P §19: E = Σ c·q, cross terms neglected), in
// dB relative to the target. The cost per point is a dead-zone quadratic: over the target by more than
// its `overDb` costs (L − T − over)², under it by more than its `underDb` costs `underWeight`·(T − under
// − L)², so a loud speaker comes down where it is louder than the party needs and stays up where its
// listeners need it. A speaker's adjacent bands are tied by `smoothing`·(g_b − g_b+1)² (P2P §20's
// spectral term), so cuts stay an EQ, not a notch filter, and every cut costs `restraint`·g² (P2P §20's
// change penalty, against the caps): inside a dead zone nothing pulls a band down but its neighbours,
// so a band is cut only as far as it, or a smooth EQ, needs. The problem is solved by Gauss–Seidel
// coordinate Newton steps in dB (each speaker band in a fixed order, at most 6 dB per step, projected
// onto [−24 dB, cap]); deterministic, and pure. The planner builds the points (planner.ts #regulate).

import { BAND_COUNT, MINIMUM_BAND_GAIN_DB } from './bands.ts';

/** One listening point: a reporter's microphone in one band. */
export interface LevelPoint {
  band: number;
  /** The level may be this much over the target before it costs anything, dB (Infinity: never). */
  overDb: number;
  /** The level may be this much under the target before it costs anything, dB (Infinity: never). */
  underDb: number;
  /** Weight of being under against being over. */
  underWeight: number;
  /** Weight of the whole point (a hearing ceiling weighs more than a party level). */
  weight: number;
  /** Energy of the contributors whose gain does not change here (the host, held members), relative to the target. */
  fixed: number;
  /** Each regulated contributor's energy at 0 dB, relative to the target (10^((L − T)/10)). */
  terms: Array<{ index: number; energy: number }>;
}

export interface LevelOptions {
  /** Weight of a cut against leaving the band at its cap (P2P §20's change penalty). */
  restraint: number;
  /** Weight tying a speaker's adjacent bands together (P2P §20). */
  smoothing: number;
  /** Most passes over every speaker band. */
  sweeps: number;
}

/** Largest change of one gain in one step, dB (a trust region: shares change as gains move). */
const MAX_STEP_DB = 6;
/** Converged when no gain moved more than this in a sweep, dB. */
const CONVERGED_DB = 0.01;
/** Smallest curvature a step divides by: a flat cost moves a gain at most this fast. */
const MIN_CURVATURE = 0.05;
const DB_PER_NEPER = Math.LN10 / 10;

/**
 * Regulated gains in dB: `caps[i][b]` (linear, 0 when muted) bounds each speaker band from above; only
 * those `variable(i, b)` says may move, between −24 dB and their cap. Returns the gains in dB per
 * participant and band (−Infinity where muted). `start`, when given, seeds the variables (a previous
 * pass's result); it changes the speed, not the fixed point.
 */
export function regulateLevels(
  points: readonly LevelPoint[],
  caps: ReadonlyArray<ReadonlyArray<number>>,
  variable: (index: number, band: number) => boolean,
  options: LevelOptions,
  start?: ReadonlyArray<ReadonlyArray<number>>,
): number[][] {
  const gains = caps.map((row) => row.map((linear) => (linear > 0 ? 20 * Math.log10(linear) : Number.NEGATIVE_INFINITY)));
  // The points each speaker band contributes to, and its energy there.
  const terms = caps.map(() => Array.from({ length: BAND_COUNT }, (): Array<{ point: number; energy: number }> => []));
  points.forEach((point, p) => {
    for (const term of point.terms) {
      if (term.energy > 0 && caps[term.index]![point.band]! > 0) terms[term.index]![point.band]!.push({ point: p, energy: term.energy });
    }
  });
  const order: Array<[number, number]> = [];
  caps.forEach((row, index) => {
    for (let band = 0; band < BAND_COUNT; band++) {
      if (row[band]! > 0 && variable(index, band)) order.push([index, band]);
    }
  });
  const moves = (index: number, band: number) => caps[index]![band]! > 0 && variable(index, band);
  for (const [index, band] of order) {
    const seed = start?.[index]?.[band];
    if (seed !== undefined && Number.isFinite(seed)) gains[index]![band] = Math.min(gains[index]![band]!, Math.max(MINIMUM_BAND_GAIN_DB, seed));
  }
  // The energy at every point under the current gains.
  const sums = points.map((point) => point.fixed + point.terms.reduce((sum, term) => {
    const gain = gains[term.index]![point.band]!;
    return sum + (Number.isFinite(gain) ? term.energy * 10 ** (gain / 10) : 0);
  }, 0));
  const { smoothing, restraint } = options;
  for (let sweep = 0; sweep < options.sweeps; sweep++) {
    let largest = 0;
    for (const [index, band] of order) {
      const x = gains[index]![band]!;
      const power = 10 ** (x / 10);
      let gradient = 0;
      let curvature = 0;
      for (const { point, energy } of terms[index]![band]!) {
        const sum = sums[point]!;
        if (!(sum > 0)) continue;
        const { overDb, underDb, underWeight, weight } = points[point]!;
        const share = (energy * power) / sum;
        const level = 10 * Math.log10(sum);
        let slope = 0;
        let bend = 0;
        if (level > overDb) {
          slope = 2 * weight * (level - overDb);
          bend = 2 * weight;
        } else if (level < -underDb) {
          slope = 2 * weight * underWeight * (level + underDb);
          bend = 2 * weight * underWeight;
        }
        // d(level)/dx is the share; d(share)/dx is share·(1 − share) in nepers per dB.
        gradient += slope * share;
        curvature += bend * share * share + slope * share * (1 - share) * DB_PER_NEPER;
      }
      for (const neighbour of [band - 1, band + 1]) {
        if (neighbour < 0 || neighbour >= BAND_COUNT || !Number.isFinite(gains[index]![neighbour]!)) continue;
        // A fixed neighbour band (a held member's) still shapes the EQ; a muted one does not.
        if (!moves(index, neighbour) && caps[index]![neighbour]! <= 0) continue;
        gradient += 2 * smoothing * (x - gains[index]![neighbour]!);
        curvature += 2 * smoothing;
      }
      const cap = 20 * Math.log10(caps[index]![band]!);
      gradient += 2 * restraint * (x - cap);
      curvature += 2 * restraint;
      if (gradient === 0) continue;
      const step = Math.max(-MAX_STEP_DB, Math.min(MAX_STEP_DB, -gradient / Math.max(curvature, MIN_CURVATURE)));
      const next = Math.min(cap, Math.max(Math.min(cap, MINIMUM_BAND_GAIN_DB), x + step));
      if (next === x) continue;
      const change = 10 ** (next / 10) - power;
      for (const { point, energy } of terms[index]![band]!) sums[point]! += energy * change;
      gains[index]![band] = next;
      largest = Math.max(largest, Math.abs(next - x));
    }
    if (largest < CONVERGED_DB) break;
  }
  return gains;
}

/** The `q` quantile of `values` (nearest rank, lower), or undefined when empty. */
export function quantileOf(values: readonly number[], q: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}

/** A source at a zone's edge: its energy there at 0 dB (any scale shared by the point), and when it reaches the edge's microphone. */
export interface EdgeSource {
  index: number;
  energy: number;
  /** Its planned delay plus its propagation time to the microphone, nanoseconds. */
  arrivalNanos: number;
  /** From the microphone, metres. */
  distanceM: number;
}

/** A speaker's zone edge (one band): a circle of `radiusM` around its microphone. */
export interface EdgePoint {
  band: number;
  radiusM: number;
  sources: EdgeSource[];
}

export interface EchoGuardOptions {
  /** Every arrival that may land more than `echoNanos` off the loudest must stay this far under it, dB. */
  marginDb: number;
  echoNanos: number;
  /** m/s, for the arrival windows along the edge. */
  speedOfSound: number;
}

/**
 * The echo guard at zone edges (§9.4 step 10): around a speaker's microphone, a listener `radiusM` away
 * hears each source within a window of arrival times (a source farther than the radius anywhere within
 * ±r/c of its arrival at the microphone; one nearer, its own loudspeaker, about r/c later). Going down
 * the edge's sources from the loudest, one that is within `marginDb` of the loudest and may arrive more
 * than `echoNanos` apart from a louder one kept there is lowered to `marginDb` under the loudest (a
 * strong echo otherwise); one that may not come down (the host, a held member) makes the loudest come
 * down under it instead. Below −24 dB a band is muted while the speaker keeps another, else it stays at
 * −24 dB. Gains (dB per participant and band, −Infinity muted) only come down. Returns whether any did.
 */
export function edgeEchoGuard(
  points: readonly EdgePoint[],
  gains: number[][],
  movable: (index: number, band: number) => boolean,
  options: EchoGuardOptions,
): boolean {
  const { marginDb, echoNanos, speedOfSound } = options;
  let changed = false;
  let moved = false;
  const lower = (index: number, band: number, to: number) => {
    const current = gains[index]![band]!;
    let next = Math.min(current, to);
    if (next < MINIMUM_BAND_GAIN_DB) {
      const keepsAnother = gains[index]!.some((value, other) => other !== band && Number.isFinite(value));
      next = keepsAnother ? Number.NEGATIVE_INFINITY : Math.min(current, MINIMUM_BAND_GAIN_DB);
    }
    if (next < current) {
      gains[index]![band] = next;
      moved = true;
    }
  };
  for (let sweep = 0; sweep < 64; sweep++) {
    moved = false;
    for (const point of points) {
      const rNanos = (point.radiusM / speedOfSound) * 1e9;
      const heard = point.sources
        .map((source) => ({ ...source, level: 10 * Math.log10(source.energy) + gains[source.index]![point.band]! }))
        .filter((source) => Number.isFinite(source.level))
        .sort((a, b) => b.level - a.level || a.index - b.index);
      if (heard.length < 2) continue;
      const windowOf = (source: EdgeSource): [number, number] => {
        const d = (source.distanceM / speedOfSound) * 1e9;
        return source.distanceM < point.radiusM
          ? [source.arrivalNanos + rNanos - d, source.arrivalNanos + rNanos + d]
          : [source.arrivalNanos - rNanos, source.arrivalNanos + rNanos];
      };
      const loudest = heard[0]!;
      const kept = [windowOf(loudest)];
      for (const source of heard.slice(1)) {
        if (source.level < loudest.level - marginDb) break;
        const [lo, hi] = windowOf(source);
        if (!kept.some(([keptLo, keptHi]) => Math.max(hi - keptLo, keptHi - lo) > echoNanos)) {
          kept.push([lo, hi]);
          continue;
        }
        if (movable(source.index, point.band)) {
          lower(source.index, point.band, gains[source.index]![point.band]! - (source.level - (loudest.level - marginDb)) - 0.05);
        } else if (movable(loudest.index, point.band)) {
          lower(loudest.index, point.band, gains[loudest.index]![point.band]! - (loudest.level - (source.level - marginDb)) - 0.05);
          break;
        }
      }
    }
    if (!moved) break;
    changed = true;
  }
  return changed;
}
