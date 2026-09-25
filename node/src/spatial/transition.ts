// Duration of a jump-free change of a speaker's common delay (docs/PROTOCOL.md §9.6). Devices execute the
// transition (DelayTransition in the Swift and Kotlin cores); the planner only needs its length, to hold
// a speaker still until its ramp has finished.

export interface TransitionLimits {
  /** Largest |r − 1| while realigning (dimensionless). */
  maxRateDeviation: number;
  /** Largest |dr/dt|, per second. */
  maxRateAccelerationPerSecond: number;
}

export const DEFAULT_TRANSITION_LIMITS: Readonly<TransitionLimits> = {
  maxRateDeviation: 0.001,
  maxRateAccelerationPerSecond: 0.0005,
};

/** Shortest quintic ramp for a delay change of `deltaNanos` within `limits`, rounded up to 1 ns. */
export function minimumTransitionNanos(deltaNanos: number, limits: TransitionLimits = DEFAULT_TRANSITION_LIMITS): number {
  if (deltaNanos === 0) {
    return 0;
  }
  const magnitude = Math.abs(deltaNanos);
  const byRate = (15 * magnitude) / (8 * limits.maxRateDeviation);
  const byAcceleration = Math.sqrt((10 * Math.sqrt(3) * (magnitude / 1e9)) / (3 * limits.maxRateAccelerationPerSecond)) * 1e9;
  return Math.ceil(Math.max(byRate, byAcceleration));
}
