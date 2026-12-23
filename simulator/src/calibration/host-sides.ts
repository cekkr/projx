// A phone times the host's left and right loudspeakers from a stereo program itself (docs/PROTOCOL.md §11.2):
// it knows both channels, and its microphone records their sum. The `projx-dsp` sides kernel removes from the
// recording, and from each channel, what the other channel explains, and correlates what is left. Nothing is
// played for it, and a program whose channels are the same gives no answer. Pure and deterministic.

import type { HostSides } from 'projx-node-helper/spatial';
import type { Dsp } from 'projx-dsp';

const RATE = 48_000;
/** One correlation block (171 ms), and the step between blocks. */
const SIZE = 8_192;
const HOP = SIZE / 2;
/** Blocks per measurement: 5.5 s of program. */
export const SIDES_BLOCKS = 63;
export const SIDES_LENGTH = (SIDES_BLOCKS + 1) * HOP;
/** Where phones hear, PAs aim, and the correlation peak is narrow. */
const BAND = { lowHz: 300, highHz: 5_000 };
/** Both sides are sought within this of the expected arrival: less than half a block, whose lags wrap around. */
const SEARCH_S = 0.065;
/** A side counts when its peak stands this many times over the envelope's mean. */
export const SIDES_DETECT_RATIO = 7;
/**
 * Its first arrival is the earliest peak at this fraction of its strongest. Held notes leave sidelobes up to
 * about 0.58 of it, a quarter of a millisecond apart.
 */
const FIRST_ARRIVAL_RATIO = 0.6;
/** Another peak that strong this soon after leaves open which one is the arrival. */
const CLOSE_S = 0.001;
/** Sides this many deviations apart or closer may be one source. */
const TOGETHER_SIGMAS = 3;
/** What a correlated arrival is never better than (the oracle's rule). */
const TIMING_FLOOR_S = 60e-6;

/** One side's first arrival, seconds after the expected one. */
export interface SideTiming {
  offsetS: number;
  sigmaS: number;
  /** The strongest peak over the envelope's mean. */
  ratio: number;
}

/**
 * Times both sides in a recording. `left`, `right` and `capture` each hold `SIDES_LENGTH` samples at 48 kHz: what
 * the host played, and what the microphone recorded from the moment that music was expected to arrive.
 */
export function timeSides(dsp: Dsp, left: Float32Array, right: Float32Array, capture: Float32Array): { left?: SideTiming; right?: SideTiming } {
  if ([left, right, capture].some(({ length }) => length < SIDES_LENGTH)) throw new RangeError('incomplete recording of the two sides');
  dsp.configureXcorr(SIZE);
  dsp.sidesReset(Math.ceil((BAND.lowHz * SIZE) / RATE), Math.floor((BAND.highHz * SIZE) / RATE));
  for (let from = 0; from + SIZE <= SIDES_LENGTH; from += HOP) {
    dsp.sidesAdd(left.subarray(from, from + SIZE), right.subarray(from, from + SIZE), capture.subarray(from, from + SIZE));
  }
  const reach = Math.round(SEARCH_S * RATE);
  const [low, high] = [SIZE / 2 - reach, SIZE / 2 + reach + 1];
  const find = (side: 'left' | 'right'): SideTiming | undefined => {
    if (!dsp.sidesSolve(side)) return undefined;
    const strongest = dsp.xcorrMax(low, high);
    const ratio = strongest / dsp.xcorrMean(low, high);
    if (!(ratio >= SIDES_DETECT_RATIO)) return undefined;
    const threshold = FIRST_ARRIVAL_RATIO * strongest;
    const first = dsp.xcorrFirstPeak(low, high, threshold)!;
    let last = first.lag;
    for (let from = Math.ceil(last) + 1; from < first.lag + CLOSE_S * RATE; from = Math.ceil(last) + 1) {
      const next = dsp.xcorrFirstPeak(from, Math.ceil(first.lag + CLOSE_S * RATE), threshold);
      if (!next) break;
      last = next.lag;
    }
    const sigma = Math.hypot(dsp.sidesSigma(first.value), (last - first.lag) / 2) / RATE;
    return { offsetS: (first.lag - SIZE / 2) / RATE, sigmaS: Math.max(TIMING_FLOOR_S, sigma), ratio };
  };
  const [l, r] = [find('left'), find('right')];
  return { ...(l ? { left: l } : {}), ...(r ? { right: r } : {}) };
}

/**
 * The report field, or undefined when the recording does not show both sides. Sides that arrive together are not
 * reported either: the phone may stand on the stage's axis, or every loudspeaker of the PA may play both channels.
 * `expectedS` is the travel time assumed.
 */
export function hostSides(timing: ReturnType<typeof timeSides>, expectedS: number): HostSides | undefined {
  const { left, right } = timing;
  if (!left || !right) return undefined;
  const sigmaS = Math.hypot(left.sigmaS, right.sigmaS);
  if (Math.abs(left.offsetS - right.offsetS) <= TOGETHER_SIGMAS * sigmaS) return undefined;
  const nanos = (side: SideTiming) => Math.max(0, Math.round((expectedS + side.offsetS) * 1e9));
  return { leftNanos: nanos(left), rightNanos: nanos(right), sigmaNanos: Math.round(sigmaS * 1e9) };
}
