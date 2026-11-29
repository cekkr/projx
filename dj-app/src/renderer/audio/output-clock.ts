import { ClockSyncEstimator, isInt64 } from '../../shared/clock-sync.ts';
import type { DjClockReply } from '../../shared/ipc.ts';
import { PROGRAM_FRAME_US } from './program-buffer.ts';

const PROBES = 5;
const MAX_AGE_MS = 1_000;

export interface OutputClock {
  contextNanos: bigint;
  referenceNanos: bigint;
  ipcUncertaintyNanos: bigint;
  outputLatencyS: number | null;
}

/** Maps the program's 10 ms grid to the undelayed hardware stream, before the PA's look-ahead. */
export function programReferenceNanos(sequence: number, clock: OutputClock): bigint | undefined {
  if (!Number.isSafeInteger(sequence) || sequence < 0) return undefined;
  const contextNanos = BigInt(sequence) * BigInt(PROGRAM_FRAME_US) * 1_000n;
  const referenceNanos = clock.referenceNanos + (contextNanos - clock.contextNanos);
  return isInt64(contextNanos) && isInt64(referenceNanos) ? referenceNanos : undefined;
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
