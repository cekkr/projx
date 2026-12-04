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

const PLATFORM_NAMES = { ios: 'iOS', android: 'Android', browser: 'Browser preview' };

/** The platform `app.info` reports, as people write it ("ios" → "iOS"). */
export function formatPlatform(platform) {
  return PLATFORM_NAMES[platform] ?? String(platform ?? '');
}

/** Human-readable text for a BridgeError or any other thrown value. */
export function describeError(error) {
  if (error?.code === 'bridge_unavailable') {
    return 'Browser preview: values appear only inside the projX app.';
  }
  // Helper errors reach the screen through party.join (BRIDGE §4); their messages are for developers.
  if (error?.code === 'session_not_found') {
    return 'No party has that code. Check it with the DJ and try again.';
  }
  if (error?.code === 'timeout' || error?.code === 'simulator_unreachable') {
    return "projX isn't answering. Check your connection and try again.";
  }
  return error?.message ? String(error.message) : 'Something went wrong.';
}

const TIMING_TEXT = { stage: 'in step with the stage', wavefront: "as the stage's sound passes", relay: 'relaying' };
/** Keeps a number and its unit on one line. */
const NBSP = '\u00a0';
const ROUTE_TEXT = {
  internet: 'Internet',
  bluetooth: 'Bluetooth, from nearby phones',
  both: 'Internet and Bluetooth',
  offline: 'Not reaching this phone',
};

/** A delay after the stage for display: milliseconds below one second, then seconds with two decimals. */
export function formatDelay(ms, locale = undefined) {
  return ms < 1000 ? `${formatNumber(Math.round(ms), 0, locale)}${NBSP}ms` : `${formatNumber(ms / 1000, 2, locale)}${NBSP}s`;
}

/**
 * The joined phone's "Sound check" rows (docs/BRIDGE.md §4 `details`), as `{ label, value }` text. Only
 * present facts become rows; nothing is computed beyond unit formatting.
 */
export function detailRows(details, locale = undefined) {
  const rows = [];
  const { playback, delivery, room } = details ?? {};
  if (playback?.afterStageMs !== null && playback?.afterStageMs !== undefined) {
    // A band-limited plan (docs/PROTOCOL.md §10.7): the lighter program, fewer bands, so it can keep up.
    rows.push({ label: 'Plays', value: [`${formatDelay(playback.afterStageMs, locale)} after the stage`, TIMING_TEXT[playback.timing], playback.bandLimited ? 'lighter stream' : null].filter(Boolean).join(' · ') });
  }
  if (delivery?.route) {
    const share = delivery.route === 'both' && delivery.bluetoothPercent !== null
      ? ` (${formatNumber(Math.round(delivery.bluetoothPercent), 0, locale)}${NBSP}% by Bluetooth)` : '';
    rows.push({ label: 'Music from', value: ROUTE_TEXT[delivery.route] + share });
  }
  const stream = [
    [delivery?.codec, delivery?.kbps !== null && delivery?.kbps !== undefined ? `${formatNumber(Math.round(delivery.kbps), 0, locale)}${NBSP}kbit/s` : null].filter(Boolean).join(' '),
    delivery?.latencyMs !== null && delivery?.latencyMs !== undefined ? `arrives in ${formatDelay(delivery.latencyMs, locale)}` : null,
  ].filter(Boolean);
  if (stream.length) rows.push({ label: 'Stream', value: stream.join(' · ') });
  if (delivery && (delivery.dropoutsPerMinute !== null || delivery.lossPercent)) {
    const dropouts = delivery.dropoutsPerMinute === null ? null
      : delivery.dropoutsPerMinute === 0 ? 'None' : `${formatNumber(delivery.dropoutsPerMinute, 1, locale)} a minute`;
    // Frames lost while measuring: shown only when some were (concealment hides a few).
    const lost = delivery.lossPercent === null || delivery.lossPercent === 0 ? null : `${formatNumber(delivery.lossPercent, 1, locale)}${NBSP}% of frames lost`;
    rows.push({ label: 'Dropouts', value: [dropouts, lost].filter(Boolean).join(' · ') });
  }
  if (room && (room.noiseDb !== null || room.speakersHeard !== null)) {
    const heard = room.speakersHeard === null ? null : room.speakersHeard === 1 ? 'hears 1 speaker' : `hears ${room.speakersHeard} speakers`;
    const noise = room.noiseDb === null ? null : `${formatNumber(Math.round(room.noiseDb), 0, locale)}${NBSP}dB noise`;
    const value = [noise, heard].filter(Boolean).join(' · ');
    rows.push({ label: 'Room', value: value.charAt(0).toUpperCase() + value.slice(1) });
  }
  return rows;
}

/** A hint for a phone its plan plays softer than the user's level, or null under 3 dB. */
export function softerHint(details, locale = undefined) {
  const softer = details?.playback?.softerDb;
  return softer === null || softer === undefined || softer < 3 ? null
    : `Playing ${formatNumber(Math.round(softer), 0, locale)}${NBSP}dB softer: speakers near you carry the sound`;
}
