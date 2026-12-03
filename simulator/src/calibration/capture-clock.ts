/** A captured frame position and its monotonic timestamp mapped onto the program clock. */
export interface CaptureClockAnchor {
  frame: number;
  referenceNanos: bigint;
  uncertaintyNanos: bigint;
}

const MIN_BASELINE_NS = 2_000_000_000n;
const MAX_BASELINE_NS = 8_000_000_000n;
const MAX_UNCERTAINTY_NS = 1_000_000n;
/** Bounds both the rate fit and the capture length needed for resampling. */
export const MAX_CAPTURE_RATE_OFFSET = 1_000e-6;
const MAX_ESTIMATE_ERROR = 50e-6;

/**
 * Estimate microphone samples per nominal program sample. Intersect the rate bounds from
 * the anchor pairs, allowing each timestamp its declared uncertainty. A common phase
 * offset cancels in the differences. Callers supply anchors from one uninterrupted capture.
 */
export function captureRateRatio(anchors: readonly CaptureClockAnchor[], sampleRate: number): number | undefined {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || anchors.length < 3) return undefined;
  const first = anchors[0]!;
  const last = anchors.at(-1)!;
  const span = last.referenceNanos - first.referenceNanos;
  if (span < MIN_BASELINE_NS || span > MAX_BASELINE_NS) return undefined;

  let minimum = 1 - MAX_CAPTURE_RATE_OFFSET;
  let maximum = 1 + MAX_CAPTURE_RATE_OFFSET;
  for (const [index, current] of anchors.entries()) {
    const previous = anchors[index - 1];
    if (!Number.isSafeInteger(current.frame) || current.frame < 0
      || current.uncertaintyNanos < 0n || current.uncertaintyNanos > MAX_UNCERTAINTY_NS
      || (previous && (current.frame <= previous.frame || current.referenceNanos <= previous.referenceNanos))) return undefined;
    for (let earlier = 0; earlier < index; earlier++) {
      const start = anchors[earlier]!;
      const elapsed = current.referenceNanos - start.referenceNanos;
      const slack = current.uncertaintyNanos + start.uncertaintyNanos;
      const nominalNanos = (current.frame - start.frame) / sampleRate * 1e9;
      minimum = Math.max(minimum, nominalNanos / Number(elapsed + slack));
      if (elapsed > slack) maximum = Math.min(maximum, nominalNanos / Number(elapsed - slack));
    }
  }
  if (minimum > maximum || maximum - minimum > 2 * MAX_ESTIMATE_ERROR) return undefined;
  return (minimum + maximum) / 2;
}
