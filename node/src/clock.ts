// Helper monotonic clock for clock.probe replies (docs/PROTOCOL.md §6).

const origin = process.hrtime.bigint();

/**
 * Nanoseconds since this process started, from the monotonic `process.hrtime` clock.
 *
 * Measured from process start rather than boot so the value stays an exact JSON number (below 2^53)
 * for about 104 days of uptime.
 */
export function helperNowNanos(): number {
  return Number(process.hrtime.bigint() - origin);
}
