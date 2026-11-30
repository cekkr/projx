// Estimators that turn probe arrival times into calibration results: two-way ranging, output
// latency, source level, positions (and so directions), and the docs/PROTOCOL.md §3 alignment.
// This is a prototype of PROTOCOL.md §7 for evaluating designs; the product versions belong in the
// native cores (and dsp) with shared test vectors.

export interface Point2 {
  x: number;
  y: number;
}

/**
 * Two-way ("BeepBeep") ranging between devices A and B. Each time is read on the recording device's
 * own clock: tAA = A hears itself, tAB = A hears B, and so on. Clock offsets and output latencies
 * cancel; `selfA`/`selfB` are the loudspeaker-to-microphone distances each device assumes.
 */
export function twoWayDistance(
  tAA: number, tAB: number, tBB: number, tBA: number,
  selfA: number, selfB: number, speedOfSound: number,
): number {
  return (speedOfSound / 2) * ((tAB - tAA) - (tBB - tBA)) + (selfA + selfB) / 2;
}

/**
 * One-way ranging: emitter's estimated emission instant and the receiver's arrival, both on the
 * reference clock (the receiver converts with its docs/PROTOCOL.md §2 clock estimate). Both devices'
 * clock-sync errors enter the result, so two-way ranging is preferred whenever it is available.
 */
export function oneWayDistance(arrivalReference: number, emissionReference: number, speedOfSound: number): number {
  return speedOfSound * (arrivalReference - emissionReference);
}

/** Output latency from a device hearing its own probe: arrival − command − self path. */
export function selfLatency(arrivalLocal: number, commandLocal: number, self: number, speedOfSound: number): number {
  return arrivalLocal - commandLocal - self / speedOfSound;
}

export function passesLocationGate(acousticDistanceM: number, coarseDistanceM: number, combinedSigmaM: number): boolean {
  if (![acousticDistanceM, coarseDistanceM, combinedSigmaM].every((value) => Number.isFinite(value) && value >= 0)) return false;
  return Math.abs(acousticDistanceM - coarseDistanceM) <= Math.max(15, 4 * combinedSigmaM);
}

/** Compare in integer nanoseconds, as the native cores do. Keep the selected time in simulator seconds. */
export function selectOutputLatency(announceS: number | null, outputCheckS: number | null): number | null {
  const announce = announceS !== null && Number.isFinite(announceS) && announceS >= 0 ? announceS : null;
  const checked = outputCheckS !== null && Number.isFinite(outputCheckS) && outputCheckS >= 0 ? outputCheckS : null;
  if (announce === null || checked === null) return announce ?? checked;
  return Math.abs(Math.round(announce * 1e9) - Math.round(checked * 1e9)) > 20_000_000 ? checked : announce;
}

/** Source level back-computed from a received level: adds spreading and air absorption. */
export function sourceLevel(receivedDb: number, distanceM: number, absorptionDbPerM: number): number {
  return receivedDb + 20 * Math.log10(Math.max(distanceM, 0.05)) + absorptionDbPerM * distanceM;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : ((sorted[middle - 1]! + sorted[middle]!) / 2);
}

/**
 * Positions from pairwise horizontal distances (NaN = unknown), started from coarse GPS positions.
 * Each group of devices connected by known distances is solved on its own by SMACOF stress
 * majorization, then rotated, possibly mirrored, and shifted onto its members' GPS positions
 * (Procrustes): acoustic ranging fixes the shape, GPS only anchors it, and the anchoring error shrinks
 * as the group grows. Devices with no known distance keep their GPS position.
 */
export function localize(distances: number[][], gps: Point2[], iterations = 300): Point2[] {
  const n = gps.length;
  const known = (i: number, j: number) => Number.isFinite(distances[i]?.[j] ?? NaN);
  const result = gps.map((p) => ({ ...p }));
  const seen = new Set<number>();
  for (let first = 0; first < n; first++) {
    if (seen.has(first)) continue;
    const group = [first];
    seen.add(first);
    for (let k = 0; k < group.length; k++) {
      for (let j = 0; j < n; j++) {
        if (!seen.has(j) && known(group[k]!, j)) {
          seen.add(j);
          group.push(j);
        }
      }
    }
    if (group.length < 2) continue;
    const anchors = group.map((i) => gps[i]!);
    const cx = anchors.reduce((total, p) => total + p.x, 0) / group.length;
    const cy = anchors.reduce((total, p) => total + p.y, 0) / group.length;
    let layout = anchors.map((p) => ({ x: p.x - cx, y: p.y - cy }));
    for (let iteration = 0; iteration < iterations; iteration++) {
      layout = layout.map((a, i) => {
        let x = 0;
        let y = 0;
        layout.forEach((b, j) => {
          if (i === j) return;
          const current = Math.max(1e-9, Math.hypot(a.x - b.x, a.y - b.y));
          // Unknown pairs follow the current layout, so they exert no pull.
          const ratio = known(group[i]!, group[j]!) ? distances[group[i]!]![group[j]!]! / current : 1;
          x += ratio * (a.x - b.x);
          y += ratio * (a.y - b.y);
        });
        return { x: x / group.length, y: y / group.length };
      });
    }
    procrustes(layout, anchors).forEach((p, k) => {
      result[group[k]!] = p;
    });
  }
  return result;
}

/** Best rigid (rotation, optional mirror, translation) fit of `shape` onto `anchors`. */
export function procrustes(shape: Point2[], anchors: Point2[]): Point2[] {
  const n = shape.length;
  const mean = (points: Point2[]) => ({
    x: points.reduce((total, p) => total + p.x, 0) / n,
    y: points.reduce((total, p) => total + p.y, 0) / n,
  });
  const anchorMean = mean(anchors);
  let best: Point2[] = shape;
  let bestResidual = Infinity;
  for (const mirror of [1, -1]) {
    const mirrored = shape.map((p) => ({ x: p.x * mirror, y: p.y }));
    const shapeMean = mean(mirrored);
    let dot = 0;
    let cross = 0;
    for (let i = 0; i < n; i++) {
      const sx = mirrored[i]!.x - shapeMean.x;
      const sy = mirrored[i]!.y - shapeMean.y;
      const ax = anchors[i]!.x - anchorMean.x;
      const ay = anchors[i]!.y - anchorMean.y;
      dot += sx * ax + sy * ay;
      cross += sx * ay - sy * ax;
    }
    const angle = Math.atan2(cross, dot);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const fitted = mirrored.map((p) => {
      const sx = p.x - shapeMean.x;
      const sy = p.y - shapeMean.y;
      return { x: anchorMean.x + sx * cos - sy * sin, y: anchorMean.y + sx * sin + sy * cos };
    });
    const residual = fitted.reduce((total, p, i) => total + (p.x - anchors[i]!.x) ** 2 + (p.y - anchors[i]!.y) ** 2, 0);
    if (residual < bestResidual) {
      bestResidual = residual;
      best = fitted;
    }
  }
  return best;
}

/** Bearing from `from` to `to`, degrees clockwise from north. */
export function bearingDeg(from: Point2, to: Point2): number {
  return ((Math.atan2(to.x - from.x, to.y - from.y) * 180) / Math.PI + 360) % 360;
}

/** Smallest signed difference between two bearings, degrees. */
export function angleDifference(a: number, b: number): number {
  return ((a - b + 540) % 360) - 180;
}

export const MIN_GAIN_DB = -24;

/**
 * docs/PROTOCOL.md §3 alignment for speakers at `distances` (metres to the listening point):
 * delay (D − d)/c and gain 20·log10(max(d, 0.5)/max(D, 0.5)) clamped to ≥ −24 dB, never positive.
 * The simulator's oracle copy of the rule implemented by SpeakerAlignment in both native cores.
 */
export function alignment(distances: number[], speedOfSound: number): Array<{ delayS: number; gainDb: number }> {
  const farthest = Math.max(...distances);
  return distances.map((d) => ({
    delayS: Math.round(((farthest - d) / speedOfSound) * 1e9) / 1e9,
    gainDb: Math.max(MIN_GAIN_DB, 20 * Math.log10(Math.max(d, 0.5) / Math.max(farthest, 0.5))),
  }));
}
