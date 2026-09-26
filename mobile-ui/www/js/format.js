// Display formatting only. Physics and timing values come from the native bridge.

const formatters = new Map();

/** Formats `value` with exactly `digits` fraction digits in the given locale. */
export function formatNumber(value, digits, locale = undefined) {
  const key = `${locale ?? ''}|${digits}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    formatters.set(key, formatter);
  }
  return formatter.format(value);
}

/** Converts a nanosecond count to milliseconds for display. */
export function nanosToMillis(nanos) {
  return nanos / 1_000_000;
}

/** Distance for display: whole metres below 1 km, then kilometres with one decimal. */
export function formatDistance(meters, locale = undefined) {
  return meters < 1000 ? `${formatNumber(Math.round(meters), 0, locale)} m` : `${formatNumber(meters / 1000, 1, locale)} km`;
}

/** Human-readable text for a BridgeError or any other thrown value. */
export function describeError(error) {
  if (error?.code === 'bridge_unavailable') {
    return 'Browser preview: values appear only inside the AppX app.';
  }
  // Helper errors reach the screen through party.join (BRIDGE §4); their messages are for developers.
  if (error?.code === 'session_not_found') {
    return 'No party has that code. Check it with the DJ and try again.';
  }
  return error?.message ? String(error.message) : 'Something went wrong.';
}
