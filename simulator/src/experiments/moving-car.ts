import type { Dsp } from 'projx-dsp';
import { speedOfSound } from '../world/atmosphere.ts';
import { CAR_ROAD_OFFSET_M, CAR_ROUTE_LATENCY_S, CAR_TEMPERATURE_C, CAR_TRIAL_SECONDS } from '../world/moving-car.ts';
import { danceLoop, FS, lowpass } from './codec-bench.ts';

const NANOS_PER_SECOND = 1e9;
const MAX_OBSERVATION_AGE_NANOS = 250_000_000;
const MAX_DELAY_NANOS = 3_000_000_000;
const MAX_RATE_OFFSET = 0.12;
const MAX_RATE_ACCELERATION = 0.5;
const TRACKING_FREQUENCY = 20;
const FADE_FRAMES = FS * 0.02;

export interface MotionObservation {
  measuredAtNanos: number;
  delayNanos: number;
  /** Change in propagation delay per second, positive when moving away from the PA. */
  delayRate: number;
}

/** Local follower driven by derived path estimates and sampled on the acoustic output timeline. */
export class MotionPlayout {
  #observation: MotionObservation | undefined;
  #delayS = 0;
  #delayRate = 0;
  #audibleFrames = 0;

  get gain(): number { return this.#audibleFrames / FADE_FRAMES; }
  get delayS(): number { return this.#delayS; }
  get rate(): number { return 1 - this.#delayRate; }

  observe(observation: MotionObservation, receivedAtNanos: number): boolean {
    const { measuredAtNanos, delayNanos, delayRate } = observation;
    if (!Number.isSafeInteger(measuredAtNanos) || !Number.isSafeInteger(receivedAtNanos)
      || measuredAtNanos > receivedAtNanos || receivedAtNanos - measuredAtNanos > MAX_OBSERVATION_AGE_NANOS
      || (this.#observation && measuredAtNanos <= this.#observation.measuredAtNanos)
      || !Number.isSafeInteger(delayNanos) || delayNanos < 0 || delayNanos > MAX_DELAY_NANOS
      || !Number.isFinite(delayRate) || Math.abs(delayRate) > MAX_RATE_OFFSET) return false;
    this.#observation = { measuredAtNanos, delayNanos, delayRate };
    return true;
  }

  /** Advance exactly one 48 kHz sample. Instants denote intended acoustic arrival in the cabin. */
  advance(presentationNanos: number, minimumDelayNanos: number): void {
    const observation = this.#observation;
    const ageNanos = observation ? presentationNanos - observation.measuredAtNanos : Infinity;
    const targetRate = observation?.delayRate ?? 0;
    const targetNanos = observation ? observation.delayNanos + ageNanos * targetRate : 0;
    const playable = ageNanos >= 0 && ageNanos <= MAX_OBSERVATION_AGE_NANOS
      && targetNanos >= minimumDelayNanos && targetNanos <= MAX_DELAY_NANOS;
    const targetS = targetNanos / NANOS_PER_SECOND;

    if (playable && this.#audibleFrames === 0) {
      this.#delayS = targetS;
      this.#delayRate = targetRate;
    } else {
      // Critically damped tracking. New observations change acceleration, preserving delay and rate.
      const acceleration = playable
        ? TRACKING_FREQUENCY ** 2 * (targetS - this.#delayS) + 2 * TRACKING_FREQUENCY * (targetRate - this.#delayRate)
        : -2 * TRACKING_FREQUENCY * this.#delayRate;
      const nextRate = Math.max(-MAX_RATE_OFFSET, Math.min(MAX_RATE_OFFSET,
        this.#delayRate + Math.max(-MAX_RATE_ACCELERATION, Math.min(MAX_RATE_ACCELERATION, acceleration)) / FS));
      this.#delayS += (this.#delayRate + nextRate) / (2 * FS);
      this.#delayRate = nextRate;
    }
    this.#audibleFrames = playable ? Math.min(FADE_FRAMES, this.#audibleFrames + 1) : Math.max(0, this.#audibleFrames - 1);
  }
}

export const CAR_RENDER_BLOCK = 128;
const PREROLL_S = 1;
const ROUTE_LATENCY_NANOS = CAR_ROUTE_LATENCY_S * NANOS_PER_SECOND;
const DECODED_PROGRAM_LATENCY_NANOS = 30_000_000;
const OBSERVATION_PERIOD_NANOS = 50_000_000;
const OBSERVATION_LATENCY_NANOS = 20_000_000;
const CAR_SPEED_MPS = 100 / 3.6;
const SOUND_SPEED_MPS = speedOfSound(CAR_TEMPERATURE_C);

function carAlongRoadM(timeS: number): number {
  return (timeS - CAR_TRIAL_SECONDS / 2) * CAR_SPEED_MPS;
}

/** Isolated direct-path reference. The controller receives only the noisy, delayed observations. */
export function runMovingCar(dsp: Dsp, program: Float32Array) {
  // The decoder can only have supplied samples through this point by the last output block.
  const decodedS = PREROLL_S + CAR_TRIAL_SECONDS - (ROUTE_LATENCY_NANOS + DECODED_PROGRAM_LATENCY_NANOS) / NANOS_PER_SECOND;
  if (program.length < Math.ceil(decodedS * FS) || !program.every(Number.isFinite)) {
    throw new RangeError('moving car trial needs a 15-second excerpt of finite mono PCM at 48 kHz');
  }
  // Band-limit on the producer side before variable-rate reading, including rates above 1.05.
  const filter = Float32Array.from(lowpass(16_000 / FS, 64));
  const source = dsp.convolve(program, filter).subarray(64, 64 + program.length);
  const pcm = new Float32Array(CAR_TRIAL_SECONDS * FS);
  const playout = new MotionPlayout();
  const { input, halfTaps } = dsp.resampler;
  dsp.resample(0, 0, 0, 1); // initialize sinc coefficients before timing any block
  let measuredAtNanos = -3 * OBSERVATION_PERIOD_NANOS;
  let minRate = 1, maxRate = 1, maxErrorMs = 0, maxFixedErrorMs = 0;
  let maxRateStep = 0, previousRate = 1, previousPosition = 0, fixedDelayS = 0;
  let minCursorStep = Infinity, maxCursorStep = 0, unavailableFrames = 0, fadedFrames = 0;
  const blockTimesMs: number[] = [];

  for (let first = 0; first < pcm.length; first += CAR_RENDER_BLOCK) {
    const started = performance.now();
    const submitNanos = Math.round(first * NANOS_PER_SECOND / FS) - ROUTE_LATENCY_NANOS;
    while (measuredAtNanos + OBSERVATION_LATENCY_NANOS <= submitNanos) {
      const timeS = measuredAtNanos / NANOS_PER_SECOND;
      const alongM = carAlongRoadM(timeS);
      const rangeM = Math.hypot(alongM, CAR_ROAD_OFFSET_M);
      const delayNanos = Math.round(rangeM / SOUND_SPEED_MPS * NANOS_PER_SECOND + 100_000 * Math.sin(17 * timeS));
      const delayRate = (CAR_SPEED_MPS * alongM / rangeM + 0.1 * Math.cos(13 * timeS)) / SOUND_SPEED_MPS;
      playout.observe({ measuredAtNanos, delayNanos, delayRate }, measuredAtNanos + OBSERVATION_LATENCY_NANOS);
      measuredAtNanos += OBSERVATION_PERIOD_NANOS;
    }
    const decodedThrough = Math.floor((PREROLL_S + (submitNanos - DECODED_PROGRAM_LATENCY_NANOS) / NANOS_PER_SECOND) * FS);
    const end = Math.min(first + CAR_RENDER_BLOCK, pcm.length);
    let sliceStart = 0, sliceEnd = 0;
    for (let frame = first; frame < end; frame++) {
      const presentationNanos = Math.round(frame * NANOS_PER_SECOND / FS);
      const minimumDelayNanos = presentationNanos - submitNanos + DECODED_PROGRAM_LATENCY_NANOS
        + Math.ceil((halfTaps + 1) * NANOS_PER_SECOND / FS);
      playout.advance(presentationNanos, minimumDelayNanos);
      const position = PREROLL_S * FS + frame - playout.delayS * FS;
      const base = Math.floor(position);
      if (base - halfTaps + 1 >= 0 && base + halfTaps <= decodedThrough && playout.gain > 0
        && playout.delayS * NANOS_PER_SECOND <= MAX_DELAY_NANOS) {
        if (base - halfTaps + 1 < sliceStart || base + halfTaps >= sliceEnd) {
          sliceStart = base - halfTaps + 1;
          sliceEnd = Math.min(decodedThrough + 1, sliceStart + 2 * halfTaps + Math.ceil((1 + MAX_RATE_OFFSET) * CAR_RENDER_BLOCK));
          for (let i = sliceStart; i < sliceEnd; i++) input[i - sliceStart] = source[i]!;
        }
        // A single read uses its explicit fractional position. Playback speed is the distance between reads.
        pcm[frame] = playout.gain * dsp.resample(sliceEnd - sliceStart, 1, position - sliceStart, 1)[0]!;
      } else {
        unavailableFrames++;
      }
      if (playout.gain < 1) fadedFrames++;

      const trueDelayS = Math.hypot(carAlongRoadM(frame / FS), CAR_ROAD_OFFSET_M) / SOUND_SPEED_MPS;
      if (frame === 0) fixedDelayS = playout.delayS;
      maxFixedErrorMs = Math.max(maxFixedErrorMs, 1000 * Math.abs(fixedDelayS - trueDelayS));
      maxErrorMs = Math.max(maxErrorMs, 1000 * Math.abs(playout.delayS - trueDelayS));
      minRate = Math.min(minRate, playout.rate);
      maxRate = Math.max(maxRate, playout.rate);
      if (frame > 0) {
        maxRateStep = Math.max(maxRateStep, Math.abs(playout.rate - previousRate));
        minCursorStep = Math.min(minCursorStep, position - previousPosition);
        maxCursorStep = Math.max(maxCursorStep, position - previousPosition);
      }
      previousRate = playout.rate;
      previousPosition = position;
    }
    blockTimesMs.push(performance.now() - started);
  }
  return { pcm, minRate, maxRate, maxRateStep, minCursorStep, maxCursorStep, maxErrorMs, maxFixedErrorMs, unavailableFrames, fadedFrames, blockTimesMs };
}

/** An excerpt centred on closest approach for the bounded native debug audition. */
export function movingCarAudition(dsp: Dsp, durationS: number, seed: number): Float32Array {
  const { pcm } = runMovingCar(dsp, danceLoop(PREROLL_S + CAR_TRIAL_SECONDS, seed));
  const start = Math.round((CAR_TRIAL_SECONDS - durationS) / 2 * FS);
  return pcm.slice(start, start + durationS * FS);
}
