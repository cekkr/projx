import { ClockSyncEstimator, isInt64 } from '../../shared/clock-sync.ts';
import type { DjClockReply } from '../../shared/ipc.ts';
import { PROGRAM_FRAME_US } from './program-buffer.ts';

const PROBES = 5;
const MAX_AGE_MS = 1_000;
export const PROGRAM_CLOCK_REFRESH_MS = 2_000;
const NANOS_PER_SECOND = 1_000_000_000n;
const PROGRAM_FRAME_NANOS = BigInt(PROGRAM_FRAME_US) * 1_000n;
const MIN_RATE_SPAN_NANOS = 4n * NANOS_PER_SECOND;
const RATE_HISTORY_NANOS = 30n * NANOS_PER_SECOND;
const MAX_RATE_ANCHORS = 16;
const MAX_EXTRAPOLATION_NANOS = 8n * NANOS_PER_SECOND;
const PHASE_CORRECTION_NANOS = 8n * NANOS_PER_SECOND;
const MAX_DRIFT_PPB = 1_000_000n;
const MAX_IPC_UNCERTAINTY_NANOS = 2_000_000n;
const TIMESTAMP_MARGIN_NANOS = 2_000_000n;

export interface OutputClock {
  contextNanos: bigint;
  referenceNanos: bigint;
  ipcUncertaintyNanos: bigint;
  outputLatencyS: number | null;
}

interface ClockPosition {
  contextNanos: bigint;
  referenceNanos: bigint;
}

interface ClockSegment {
  base: ClockPosition;
  driftPpb: bigint;
}

interface ProgramClockStamp {
  referenceNanos: bigint;
  outputReferenceNanos: bigint;
}

function validAnchor(clock: OutputClock): boolean {
  return clock.contextNanos >= 0n && isInt64(clock.contextNanos) && isInt64(clock.referenceNanos)
    && clock.ipcUncertaintyNanos >= 0n && clock.ipcUncertaintyNanos <= MAX_IPC_UNCERTAINTY_NANOS;
}

function anchorsAgree(earlier: OutputClock, later: OutputClock): boolean {
  const contextStep = later.contextNanos - earlier.contextNanos;
  const referenceStep = later.referenceNanos - earlier.referenceNanos;
  if (contextStep <= 0n || referenceStep <= 0n) return false;
  const variation = contextStep * MAX_DRIFT_PPB / NANOS_PER_SECOND + earlier.ipcUncertaintyNanos
    + later.ipcUncertaintyNanos + TIMESTAMP_MARGIN_NANOS;
  const difference = referenceStep - contextStep;
  return difference >= -variation && difference <= variation;
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n) return -((-numerator + denominator / 2n) / denominator);
  return (numerator + denominator / 2n) / denominator;
}

function clampDrift(partsPerBillion: bigint): bigint {
  if (partsPerBillion < -MAX_DRIFT_PPB) return -MAX_DRIFT_PPB;
  if (partsPerBillion > MAX_DRIFT_PPB) return MAX_DRIFT_PPB;
  return partsPerBillion;
}

function projectReference(position: ClockPosition, contextNanos: bigint, driftPpb: bigint): bigint {
  const delta = contextNanos - position.contextNanos;
  return position.referenceNanos + delta + roundRatio(delta * driftPpb, NANOS_PER_SECOND);
}

/** Tracks the undelayed and realized hardware positions of chronological 10 ms frames. */
export class ProgramOutputClock {
  readonly #anchors: OutputClock[];
  readonly #segments: ClockSegment[];
  #lastInputNanos: bigint | undefined;
  #lastOutput: ClockPosition | undefined;

  private constructor(clock: OutputClock) {
    this.#segments = [{ base: clock, driftPpb: 0n }];
    this.#anchors = [clock];
  }

  static start(clock: OutputClock): ProgramOutputClock | undefined {
    return validAnchor(clock) ? new ProgramOutputClock({ ...clock }) : undefined;
  }

  /** Fits rate over a baseline and keeps the last emitted timestamp fixed as the mapping changes. */
  refresh(clock: OutputClock): boolean {
    if (!validAnchor(clock)) return false;
    const previous = this.#anchors.at(-1)!;
    if (!anchorsAgree(previous, clock)) return false;
    const baseline = this.#anchors.find((sample) => clock.contextNanos - sample.contextNanos <= RATE_HISTORY_NANOS);
    if (baseline && baseline !== previous && !anchorsAgree(baseline, clock)) return false;

    const anchor = { ...clock };
    this.#anchors.push(anchor);
    while (this.#anchors.length > MAX_RATE_ANCHORS || anchor.contextNanos - this.#anchors[0]!.contextNanos > RATE_HISTORY_NANOS) {
      this.#anchors.shift();
    }
    const first = this.#anchors[0]!;
    const span = anchor.contextNanos - first.contextNanos;
    const measuredDrift = span >= MIN_RATE_SPAN_NANOS
      ? clampDrift(roundRatio((anchor.referenceNanos - first.referenceNanos - span) * NANOS_PER_SECOND, span))
      : 0n;
    const base = this.#lastOutput ?? anchor;
    const phaseError = projectReference(anchor, base.contextNanos, measuredDrift) - base.referenceNanos;
    const correction = roundRatio(phaseError * NANOS_PER_SECOND, PHASE_CORRECTION_NANOS);
    const segment = { base, driftPpb: clampDrift(measuredDrift + correction) };
    if (!this.#lastOutput || this.#segments.at(-1)!.base.contextNanos === base.contextNanos) {
      this.#segments[this.#segments.length - 1] = segment;
    } else {
      this.#segments.push(segment);
    }
    return true;
  }

  stamp(sequence: number, outputDelayNanos = 0n): ProgramClockStamp | undefined {
    if (!Number.isSafeInteger(sequence) || sequence < 0 || outputDelayNanos < 0n) return undefined;
    const inputNanos = BigInt(sequence) * PROGRAM_FRAME_NANOS;
    const outputNanos = inputNanos + outputDelayNanos;
    if (!isInt64(outputNanos) || (this.#lastInputNanos !== undefined && inputNanos <= this.#lastInputNanos)
      || (this.#lastOutput && outputNanos <= this.#lastOutput.contextNanos)
      || outputNanos - this.#anchors.at(-1)!.contextNanos > MAX_EXTRAPOLATION_NANOS) return undefined;
    // Undelayed positions can still be behind the latest rate change, which was anchored at
    // the last issued hardware position. Keep the older slopes until both positions pass them.
    let inputSegment = 0;
    while (inputSegment + 1 < this.#segments.length && this.#segments[inputSegment + 1]!.base.contextNanos <= inputNanos) {
      inputSegment++;
    }
    const input = this.#segments[inputSegment]!;
    const output = this.#segments.at(-1)!;
    const referenceNanos = projectReference(input.base, inputNanos, input.driftPpb);
    const outputReferenceNanos = projectReference(output.base, outputNanos, output.driftPpb);
    if (!isInt64(referenceNanos) || !isInt64(outputReferenceNanos)) return undefined;
    if (inputSegment > 0) this.#segments.splice(0, inputSegment);
    this.#lastInputNanos = inputNanos;
    this.#lastOutput = { contextNanos: outputNanos, referenceNanos: outputReferenceNanos };
    return { referenceNanos, outputReferenceNanos };
  }
}

interface OutputClockSource {
  readonly state: string;
  readonly outputLatency: number;
  getOutputTimestamp(): { contextTime?: number; performanceTime?: number };
}

function millisecondsToNanos(ms: number): bigint | undefined {
  const whole = Math.trunc(ms);
  if (!Number.isSafeInteger(whole) || ms < 0) return undefined;
  const nanos = BigInt(whole) * 1_000_000n + BigInt(Math.round((ms - whole) * 1e6));
  return isInt64(nanos) ? nanos : undefined;
}

/** Maps a recent hardware stream position to the main-process reference clock (§2). */
export async function captureOutputClock(
  context: OutputClockSource,
  probe: () => Promise<DjClockReply>,
  now: () => number = () => performance.now(),
): Promise<OutputClock | null> {
  if (context.state !== 'running') return null;
  const clock = new ClockSyncEstimator();
  const started = now();
  for (let i = 0; i < PROBES; i += 1) {
    const clientSend = millisecondsToNanos(now());
    const reply = await probe();
    const received = now();
    if (context.state !== 'running' || received - started > MAX_AGE_MS) return null;
    const clientReceive = millisecondsToNanos(received);
    if (clientSend !== undefined && clientReceive !== undefined) {
      clock.add({ ...reply, clientSend, clientReceive });
    }
  }
  const { contextTime, performanceTime } = context.getOutputTimestamp();
  const estimate = clock.estimate;
  if (!estimate || contextTime === undefined || performanceTime === undefined || performanceTime <= 0 ||
      Math.abs(now() - performanceTime) > MAX_AGE_MS) return null;
  const contextNanos = millisecondsToNanos(contextTime * 1e3);
  const localNanos = millisecondsToNanos(performanceTime);
  if (contextNanos === undefined || localNanos === undefined) return null;
  const referenceNanos = localNanos + estimate.offsetNanos;
  if (!isInt64(referenceNanos)) return null;
  const outputLatencyS = context.outputLatency;
  return {
    contextNanos, referenceNanos, ipcUncertaintyNanos: estimate.uncertaintyNanos,
    outputLatencyS: Number.isFinite(outputLatencyS) && outputLatencyS >= 0 ? outputLatencyS : null,
  };
}
