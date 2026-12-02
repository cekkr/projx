import { DEFAULT_TRANSITION_LIMITS, minimumTransitionNanos } from 'projx-node-helper/spatial';

const RAMP_POINTS = 512;

interface DelayRamp {
  startS: number;
  endS: number;
  stepS: number;
  values: Float32Array<ArrayBuffer>;
}

interface DelayParam {
  readonly maxValue: number;
  setValueCurveAtTime(values: Float32Array<ArrayBuffer>, startS: number, durationS: number): void;
}

/** Schedules the PA's AudioParam and maps mix positions through the same delay automation. */
export class DjSetDelay {
  readonly #ramps: DelayRamp[] = [];
  #settledDelayS = 0;
  #lastStampedOutputS = 0;
  #rampEndS: number;

  constructor(currentTime: number) {
    this.#rampEndS = currentTime;
  }

  rampTo(param: DelayParam, targetS: number, currentTime: number): number {
    const previous = this.#ramps.at(-1);
    const startDelayS = previous ? previous.values[RAMP_POINTS]! : this.#settledDelayS;
    const delta = Math.fround(Math.min(targetS, param.maxValue)) - startDelayS;
    if (delta === 0) return this.#rampEndS;
    const durationS = minimumTransitionNanos(Math.ceil(Math.abs(delta) * 1e9), DEFAULT_TRANSITION_LIMITS) / 1e9;
    // Audio already timestamped by the encoder may still be inside the look-ahead line.
    const startS = Math.max(currentTime + 0.01, this.#rampEndS, this.#lastStampedOutputS);
    const values = new Float32Array(RAMP_POINTS + 1);
    for (let i = 0; i <= RAMP_POINTS; i++) {
      const v = i / RAMP_POINTS;
      values[i] = startDelayS + delta * v * v * v * (10 + v * (-15 + 6 * v));
    }
    param.setValueCurveAtTime(values, startS, durationS);
    this.#rampEndS = startS + durationS;
    this.#ramps.push({ startS, endS: this.#rampEndS, stepS: durationS / RAMP_POINTS, values });
    return this.#rampEndS;
  }

  /** Drops ramps whose final input position has passed. Callers advance in mix order. */
  discardBefore(inputS: number): void {
    while (this.#ramps.length) {
      const { endS, values } = this.#ramps[0]!;
      const finalDelayS = values[RAMP_POINTS]!;
      if (inputS < endS - finalDelayS) break;
      this.#settledDelayS = finalDelayS;
      this.#ramps.shift();
    }
  }

  /** Solves input = output − delay(output) for the frame's first sample. */
  stampDelayNanos(inputS: number): bigint {
    this.discardBefore(inputS);
    const ramp = this.#ramps[0];
    const delayS = ramp && inputS >= ramp.startS - ramp.values[0]!
      ? delayWithinRamp(ramp, inputS)
      : this.#settledDelayS;
    this.#lastStampedOutputS = inputS + delayS;
    return BigInt(Math.round(delayS * 1e9));
  }
}

function delayWithinRamp({ startS, stepS, values }: DelayRamp, inputS: number): number {
  // The AudioParam is linear between curve points. The rate limit keeps the input cursor
  // increasing through the ramp, so we can invert the same segments by binary search.
  const inputOffsetS = inputS - startS;
  let low = 0;
  let high = RAMP_POINTS;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    if (mid * stepS - values[mid]! <= inputOffsetS) low = mid;
    else high = mid;
  }
  const lowerDelay = values[low]!;
  const upperDelay = values[high]!;
  const fraction = (inputOffsetS - (low * stepS - lowerDelay)) / (stepS - (upperDelay - lowerDelay));
  return lowerDelay + Math.min(1, Math.max(0, fraction)) * (upperDelay - lowerDelay);
}
