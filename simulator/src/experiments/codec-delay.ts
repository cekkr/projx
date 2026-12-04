// The codec-delay experiment (CODEC_EXPERIMENTS.md, "Codec delay"): does the pre-skip that the DJ app's
// Opus encoder announces (PROTOCOL §10.4) equal the lag between its input and the decoded program, for the
// whole stream and for a late joiner's fresh decoder? Pure helpers; the entry point owns files and Electron.

/** Pre-skip of a mono `OpusHead` version 1 in 48 kHz samples (little-endian bytes 10–11), or null. */
export function opusHeadPreSkip(opusHead: string): number | null {
  if (!/^4f707573486561640101[0-9a-f]{12}000000$/.test(opusHead)) return null;
  return parseInt(opusHead.slice(22, 24) + opusHead.slice(20, 22), 16);
}

/** The PROTOCOL §10.4 codec delay: pre-skip at 48 kHz in ns, rounded half away from zero. */
export function codecDelayNanos(preSkip: number): bigint {
  return (BigInt(preSkip) * 1_000_000_000n + 24_000n) / 48_000n;
}

export interface LagEstimate {
  /** Decoded sample `j` carries input sample `j − lagSamples` (48 kHz, sub-sample). */
  lagSamples: number;
  /** Normalized correlation at the peak. */
  correlation: number;
}

/**
 * Lag of `decoded` against `reference`, where decoded[j] ≈ reference[origin + j − lag], from `length` samples
 * of the decoded stream starting at `from`, searching `minLag`..`maxLag` and refining the peak by a parabola.
 */
export function measureLag(
  reference: Float32Array, decoded: Float32Array, origin: number,
  { from = 48_000, length = 96_000, minLag = -960, maxLag = 4_800 } = {},
): LagEstimate {
  if (from < 0 || from + length > decoded.length) throw new RangeError('the measured window must lie within the decoded stream');
  const values: number[] = [];
  let decodedEnergy = 0;
  for (let j = from; j < from + length; j++) decodedEnergy += decoded[j]! ** 2;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0, e = 0;
    for (let j = from; j < from + length; j++) {
      const r = reference[origin + j - lag] ?? 0;
      s += decoded[j]! * r;
      e += r * r;
    }
    values.push(e > 0 && decodedEnergy > 0 ? s / Math.sqrt(e * decodedEnergy) : 0);
  }
  let best = 0;
  for (let k = 1; k < values.length; k++) if (values[k]! > values[best]!) best = k;
  const left = values[best - 1] ?? values[best]!, right = values[best + 1] ?? values[best]!;
  const curvature = left - 2 * values[best]! + right;
  const offset = curvature < 0 ? 0.5 * (left - right) / curvature : 0;
  return { lagSamples: minLag + best + offset, correlation: values[best]! };
}
