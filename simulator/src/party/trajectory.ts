// Oracle copy of the devices' delay transitions (docs/PROTOCOL.md §9.6): DelayTransition and
// DelayTrajectory from the Swift and Kotlin cores, for simulated devices. Tested against the same
// vectors (test/trajectory.test.ts). Instants and delays are integer nanoseconds.

export interface TransitionLimits {
  maxRateDeviation: number;
  maxRateAccelerationPerSecond: number;
}

export const DEFAULT_TRANSITION_LIMITS: Readonly<TransitionLimits> = { maxRateDeviation: 0.001, maxRateAccelerationPerSecond: 0.0005 };

/** Half away from zero, like Swift's rounded(). */
function round(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

export class DelayTransition {
  readonly startNanos: number;
  readonly durationNanos: number;
  readonly fromDelayNanos: number;
  readonly toDelayNanos: number;

  constructor(startNanos: number, durationNanos: number, fromDelayNanos: number, toDelayNanos: number) {
    this.startNanos = startNanos;
    this.durationNanos = durationNanos;
    this.fromDelayNanos = fromDelayNanos;
    this.toDelayNanos = toDelayNanos;
  }

  get endNanos(): number {
    return this.startNanos + this.durationNanos;
  }

  static minimumDurationNanos(deltaNanos: number, limits: TransitionLimits = DEFAULT_TRANSITION_LIMITS): number {
    if (deltaNanos === 0) return 0;
    const magnitude = Math.abs(deltaNanos);
    const byRate = (15 * magnitude) / (8 * limits.maxRateDeviation);
    const byAcceleration = Math.sqrt((10 * Math.sqrt(3) * (magnitude / 1e9)) / (3 * limits.maxRateAccelerationPerSecond)) * 1e9;
    return Math.ceil(Math.max(byRate, byAcceleration));
  }

  delayNanos(atNanos: number): number {
    if (this.durationNanos === 0 || atNanos >= this.endNanos) return this.toDelayNanos;
    if (atNanos <= this.startNanos) return this.fromDelayNanos;
    const v = (atNanos - this.startNanos) / this.durationNanos;
    const p = v * v * v * (10 + v * (-15 + 6 * v));
    return this.fromDelayNanos + round((this.toDelayNanos - this.fromDelayNanos) * p);
  }

  contentRate(atNanos: number): number {
    if (this.durationNanos === 0 || atNanos <= this.startNanos || atNanos >= this.endNanos) return 1;
    const v = (atNanos - this.startNanos) / this.durationNanos;
    const slope = 30 * v * v * (1 - v) * (1 - v);
    return 1 - ((this.toDelayNanos - this.fromDelayNanos) / this.durationNanos) * slope;
  }
}

export class DelayTrajectory {
  current: DelayTransition;
  queued: DelayTransition | null = null;

  constructor(delayNanos: number, atNanos: number) {
    this.current = new DelayTransition(atNanos, 0, delayNanos, delayNanos);
  }

  get targetDelayNanos(): number {
    return (this.queued ?? this.current).toDelayNanos;
  }

  retarget(toDelayNanos: number, atNanos: number, limits: TransitionLimits = DEFAULT_TRANSITION_LIMITS): void {
    if (this.queued && atNanos >= this.queued.startNanos) {
      this.current = this.queued;
      this.queued = null;
    }
    const from = this.current.toDelayNanos;
    const inRamp = atNanos < this.current.endNanos;
    if (toDelayNanos === from) {
      if (!inRamp) this.current = new DelayTransition(atNanos, 0, from, from);
      this.queued = null;
      return;
    }
    const next = new DelayTransition(inRamp ? this.current.endNanos : atNanos, DelayTransition.minimumDurationNanos(toDelayNanos - from, limits), from, toDelayNanos);
    if (inRamp) {
      this.queued = next;
    } else {
      this.current = next;
      this.queued = null;
    }
  }

  delayNanos(atNanos: number): number {
    return this.#segment(atNanos).delayNanos(atNanos);
  }

  contentRate(atNanos: number): number {
    return this.#segment(atNanos).contentRate(atNanos);
  }

  #segment(atNanos: number): DelayTransition {
    return this.queued && atNanos >= this.queued.startNanos ? this.queued : this.current;
  }
}
