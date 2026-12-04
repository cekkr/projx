// Nearby-party discovery for the player screen. Contract: docs/BRIDGE.md "Planned: party discovery"
// and docs/PROTOCOL.md §8. Native code owns location, reach and joining; this module only reads its
// snapshots and decides what the screen shows. No DOM access, so it runs under `node --test`.

import { createPreviewParty } from './preview-party.js';

/** How often the player screen asks for a fresh snapshot. UI refresh only, never audio timing. */
export const POLL_INTERVAL_MS = 2_000;

/** Party codes have six characters (docs/PROTOCOL.md §6); native validates the alphabet. */
export const PARTY_CODE_LENGTH = 6;

/**
 * A typed or pasted party code as the helper writes it: upper case, without spaces, dashes or other
 * separators ("k7m-2qx" → "K7M2QX"). Returns null unless six characters remain.
 */
export function normalizePartyCode(text) {
  const code = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === PARTY_CODE_LENGTH ? code : null;
}

/**
 * Returns `{ preview, snapshot, nearby(), join(sessionCode), leave() }`. Inside the apps it calls the native
 * bridge; in a desktop browser it returns simulated data so the screens can be previewed.
 */
export function createPartySource(bridge, { preview = createPreviewParty } = {}) {
  const browser = bridge.platform === 'browser';
  const source = browser ? preview() : {
    nearby: () => bridge.call('party.nearby'),
    join: (sessionCode) => bridge.call('party.join', { sessionCode }),
    leave: () => bridge.call('party.leave'),
  };
  let snapshot = null;
  let stale = false;
  let generation = 0;
  let request = 0;
  let changing = 0;

  async function change(action, joined) {
    ++generation;
    ++changing;
    try {
      const result = await action();
      if (snapshot) snapshot = { ...snapshot, joined };
      return result;
    } finally {
      --changing;
      ++generation;
    }
  }

  return {
    preview: browser,
    // Launch-only memory: routing to Settings must not erase the last known party state.
    get snapshot() { return snapshot; },
    get stale() { return stale; },
    ...(!browser ? {
      listen: () => bridge.call('simulator.listen'),
      stopListening: () => bridge.call('simulator.stopListening'),
    } : {}),
    async nearby() {
      const current = generation;
      const latest = ++request;
      try {
        const next = normalizeSnapshot(await source.nearby());
        if (current === generation && latest === request && !changing) {
          snapshot = next;
          stale = false;
        }
        return next;
      } catch (error) {
        if (current === generation && latest === request && !changing) {
          stale = true;
          if (error?.code === 'unknown_method') snapshot = null;
        }
        throw error;
      }
    },
    join: (sessionCode) => {
      const set = snapshot?.sets.find((set) => set.sessionCode === sessionCode);
      return change(() => source.join(sessionCode), set ? { ...set, sync: 'joining' } : null);
    },
    leave: () => change(() => source.leave(), null),
  };
}

const LOCATION_STATES = new Set(['searching', 'ready', 'denied', 'unavailable']);
const SYNC_STATES = new Set(['joining', 'calibrating', 'in_sync', 'covered', 'standby', 'no_signal']);

/** Keeps only well-formed fields so a partial or newer native reply cannot break the screen. */
export function normalizeSnapshot(value) {
  const location = LOCATION_STATES.has(value?.location) ? value.location : 'unavailable';
  const sets = Array.isArray(value?.sets) ? value.sets.map(normalizeSet).filter(Boolean) : [];
  const joined = normalizeSet(value?.joined);
  return {
    location,
    sets,
    joined: joined && { ...joined, ...(value.joined.peerMap ? { peerMap: normalizePeerMap(value.joined.peerMap, location) } : {}),
      ...(value.joined.details ? { details: normalizeDetails(value.joined.details) } : {}),
      sync: SYNC_STATES.has(value.joined.sync) ? value.joined.sync : 'joining' },
  };
}

const TIMINGS = new Set(['stage', 'wavefront', 'relay']);
const ROUTES = new Set(['internet', 'bluetooth', 'both', 'offline']);

/**
 * Keeps only well-formed fields of a joined phone's `details` (docs/BRIDGE.md §4): facts native measured
 * or planned, for display. Out-of-range values become null, so the screen never shows a made-up value.
 */
export function normalizeDetails(value) {
  const number = (n, min = 0, max = Infinity) => Number.isFinite(n) && n >= min && n <= max ? n : null;
  const playback = value?.playback, delivery = value?.delivery, room = value?.room;
  return {
    ...(value?.simulatorAudio === true ? { simulatorAudio: true } : {}),
    playback: playback && typeof playback === 'object' ? {
      afterStageMs: number(playback.afterStageMs, 0, 60_000),
      timing: TIMINGS.has(playback.timing) ? playback.timing : null,
      softerDb: number(playback.softerDb, 0, 200),
      ...(playback.bandLimited === true ? { bandLimited: true } : {}),
    } : null,
    delivery: delivery && typeof delivery === 'object' ? {
      route: ROUTES.has(delivery.route) ? delivery.route : null,
      codec: typeof delivery.codec === 'string' && delivery.codec.trim() ? delivery.codec.trim().slice(0, 16) : null,
      kbps: number(delivery.kbps, 0, 100_000),
      latencyMs: number(delivery.latencyMs, 0, 60_000),
      bluetoothPercent: number(delivery.bluetoothPercent, 0, 100),
      lossPercent: number(delivery.lossPercent, 0, 100),
      dropoutsPerMinute: number(delivery.dropoutsPerMinute, 0, 10_000),
    } : null,
    room: room && typeof room === 'object' ? {
      noiseDb: number(room.noiseDb, 0, 200),
      speakersHeard: Number.isSafeInteger(room.speakersHeard) && room.speakersHeard >= 0 ? room.speakersHeard : null,
    } : null,
  };
}

/** Allowlist only privacy-filtered nearby peers. No geometry enters the UI model. */
export function normalizePeerMap(value, location = 'unavailable') {
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const raw = Array.isArray(value?.nearby) ? value.nearby : [];
  const nearby = new Map();
  let hidden = 0;
  for (const peer of raw) {
    if (!peer || typeof peer.peerId !== 'string' || !peer.peerId || peer.peerId.length > 128) continue;
    // A far/unknown entry must never be promoted by an accidental producer extension.
    if (location !== 'ready' || (peer.proximity !== undefined && peer.proximity !== 'nearby')) { hidden++; continue; }
    nearby.set(peer.peerId, { peerId: peer.peerId,
      name: typeof peer.name === 'string' ? peer.name.trim().slice(0, 40) : '',
      sync: SYNC_STATES.has(peer.sync) ? peer.sync : 'joining' });
  }
  return { nearby: [...nearby.values()], fartherCount: count(value?.fartherCount), unlocatedCount: count(value?.unlocatedCount) + hidden };
}

function normalizeSet(value) {
  if (value === null || typeof value !== 'object' || typeof value.sessionCode !== 'string') {
    return null;
  }
  return {
    sessionCode: value.sessionCode,
    name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : 'Unnamed party',
    speakerCount: Number.isSafeInteger(value.speakerCount) && value.speakerCount >= 0 ? value.speakerCount : 0,
    distanceMeters: Number.isFinite(value.distanceMeters) ? value.distanceMeters : null,
    reachable: value.reachable === true,
  };
}

/**
 * What the player screen shows for a snapshot:
 * - `phase`: `joined`, `location_off`, `locating`, `nearby` (at least one party in reach),
 *   `out_of_reach` (parties found, none in reach), or `none`.
 * - `autoJoinCode`: the party to join automatically, or null. Native lists sets nearest first, so this
 *   is the nearest one in reach that the user has not left during this visit.
 */
export function describePlayer(snapshot, { autoJoin = true, declined = new Set() } = {}) {
  const { location, sets, joined } = snapshot;
  let phase;
  if (joined) {
    phase = 'joined';
  } else if (location === 'denied' || location === 'unavailable') {
    phase = 'location_off';
  } else if (sets.some((set) => set.reachable)) {
    phase = 'nearby';
  } else if (sets.length > 0) {
    phase = 'out_of_reach';
  } else {
    phase = location === 'searching' ? 'locating' : 'none';
  }
  const target = !joined && autoJoin ? sets.find((set) => set.reachable && !declined.has(set.sessionCode)) : undefined;
  return { phase, autoJoinCode: target?.sessionCode ?? null };
}
