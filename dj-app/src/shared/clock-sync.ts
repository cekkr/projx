// Four-timestamp clock sync (docs/PROTOCOL.md §2). Do the math as integers even when the
// helper WebSocket envelope represents each of its three timestamps as a safe JSON number.

const MIN_NANOS = -(1n << 63n);
const MAX_NANOS = (1n << 63n) - 1n;

export interface ClockSample {
  clientSend: bigint;
  hostReceive: bigint;
  hostSend: bigint;
  clientReceive: bigint;
}

export interface ClockMeasurement {
  offsetNanos: bigint;
  roundTripNanos: bigint;
  uncertaintyNanos: bigint;
}

export function isInt64(value: bigint): boolean {
  return value >= MIN_NANOS && value <= MAX_NANOS;
}

export function measureClockSample(sample: ClockSample): ClockMeasurement | undefined {
  const { clientSend, hostReceive, hostSend, clientReceive } = sample;
  if (![clientSend, hostReceive, hostSend, clientReceive].every(isInt64)) return undefined;

  const elapsed = clientReceive - clientSend;
  const processing = hostSend - hostReceive;
  const outbound = hostReceive - clientSend;
  const inbound = hostSend - clientReceive;
  if (processing < 0n || elapsed < processing || ![elapsed, outbound, inbound].every(isInt64)) return undefined;

  const roundTripNanos = elapsed - processing;
  return { offsetNanos: (outbound + inbound) / 2n, roundTripNanos, uncertaintyNanos: roundTripNanos / 2n };
}

/** Earliest of the minimum-RTT samples in the last 32 accepted exchanges. */
export class ClockSyncEstimator {
  readonly #measurements: ClockMeasurement[] = [];

  add(sample: ClockSample): boolean {
    const measurement = measureClockSample(sample);
    if (!measurement) return false;
    this.#measurements.push(measurement);
    if (this.#measurements.length > 32) this.#measurements.shift();
    return true;
  }

  get estimate(): ClockMeasurement | undefined {
    let best: ClockMeasurement | undefined;
    for (const measurement of this.#measurements) {
      if (!best || measurement.roundTripNanos < best.roundTripNanos) best = measurement;
    }
    return best && { ...best };
  }

  clear(): void {
    this.#measurements.length = 0;
  }
}
