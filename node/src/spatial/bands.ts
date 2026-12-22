// Six frequency bands and the per-speaker band controls (docs/PROTOCOL.md §9.2). Mirrors
// FrequencyBands and BandControls in the Swift and Kotlin cores.

export const BAND_COUNT = 6;

/** Band `b` covers [BAND_EDGES_HZ[b], BAND_EDGES_HZ[b + 1]); the last band includes its upper edge. */
export const BAND_EDGES_HZ: readonly number[] = [40, 120, 300, 800, 2_000, 5_000, 16_000];

/** Gains are never positive (hearing safety) and never below this. */
export const MINIMUM_BAND_GAIN_DB = -24;
export const MAXIMUM_BAND_GAIN_DB = 0;

/** Trial cap on the spread of band delays; not a validated perceptual threshold. */
export const MAXIMUM_BAND_SPREAD_NANOS = 3_000_000;

/** Rejection codes shared by band-control checks and plan acceptance (§9.5). */
export type PlanRejection =
  | 'bad_plan'
  | 'stale_version'
  | 'out_of_window'
  | 'unsupported_band'
  | 'unsafe_gain'
  | 'band_delay'
  | 'channel_mix';

export interface BandControls {
  /** `null` mutes the band. */
  gainsDb: ReadonlyArray<number | null>;
  /** Band corrections ε in nanoseconds; zero for inactive bands. */
  delaysNanos: readonly number[];
}

export function bandIndex(frequencyHz: number): number | undefined {
  const last = BAND_EDGES_HZ.length - 1;
  if (!(frequencyHz >= BAND_EDGES_HZ[0]!) || frequencyHz > BAND_EDGES_HZ[last]!) {
    return undefined;
  }
  for (let band = 0; band < BAND_COUNT; band++) {
    if (frequencyHz < BAND_EDGES_HZ[band + 1]!) {
      return band;
    }
  }
  return BAND_COUNT - 1;
}

/** 0 dB on supported bands, muted elsewhere, no band corrections. */
export function neutralBandControls(supportedBands: readonly boolean[]): BandControls {
  return {
    gainsDb: supportedBands.map((supported) => (supported ? 0 : null)),
    delaysNanos: supportedBands.map(() => 0),
  };
}

/**
 * Largest difference of `residual + correction` between any two active bands (0 with fewer than two).
 * `chainResidualNanos` is the device's calibrated residual delay per band.
 */
export function bandSpreadNanos(
  controls: BandControls,
  supportedBands: readonly boolean[],
  chainResidualNanos: readonly number[] = ZERO_RESIDUALS,
): number {
  let min = Infinity;
  let max = -Infinity;
  for (let band = 0; band < BAND_COUNT; band++) {
    if (supportedBands[band] && controls.gainsDb[band] !== null) {
      const effective = (chainResidualNanos[band] ?? 0) + (controls.delaysNanos[band] ?? 0);
      min = Math.min(min, effective);
      max = Math.max(max, effective);
    }
  }
  return max >= min ? max - min : 0;
}

/**
 * The first §9.2 rule the controls break for a device with these capabilities, or `undefined`.
 * Checks, in order: `unsupported_band`, `unsafe_gain`, `band_delay`.
 */
export function bandControlsViolation(
  controls: BandControls,
  supportedBands: readonly boolean[],
  maxBandSpreadNanos: number,
  chainResidualNanos: readonly number[] = ZERO_RESIDUALS,
): PlanRejection | undefined {
  for (let band = 0; band < BAND_COUNT; band++) {
    if (!supportedBands[band] && controls.gainsDb[band] !== null) {
      return 'unsupported_band';
    }
  }
  for (const gain of controls.gainsDb) {
    if (gain !== null && !(gain >= MINIMUM_BAND_GAIN_DB && gain <= MAXIMUM_BAND_GAIN_DB)) {
      return 'unsafe_gain';
    }
  }
  let minActiveDelay = Infinity;
  for (let band = 0; band < BAND_COUNT; band++) {
    const delay = controls.delaysNanos[band] ?? 0;
    const active = supportedBands[band] === true && controls.gainsDb[band] !== null;
    if (active ? delay < 0 : delay !== 0) {
      return 'band_delay';
    }
    if (active) {
      minActiveDelay = Math.min(minActiveDelay, delay);
    }
  }
  if (minActiveDelay !== Infinity && minActiveDelay !== 0) {
    return 'band_delay';
  }
  const limit = Math.min(maxBandSpreadNanos, MAXIMUM_BAND_SPREAD_NANOS);
  return bandSpreadNanos(controls, supportedBands, chainResidualNanos) > limit ? 'band_delay' : undefined;
}

/** Rounds half away from zero, the §9 rounding rule for nanoseconds (Math.round rounds half up). */
export function roundHalfAwayFromZero(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

const ZERO_RESIDUALS: readonly number[] = [0, 0, 0, 0, 0, 0];
