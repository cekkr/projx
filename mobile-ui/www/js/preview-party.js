// Simulated nearby parties for desktop-browser previews only (no native bridge). The apps never use
// it: createPartySource picks it only when `bridge.platform === 'browser'`. Values are canned, not
// computed; reach and distance come from native code in the real apps.

const PREVIEW_SETS = [
  { sessionCode: 'K7M2QX', name: 'Sunset Rooftop', speakerCount: 23, distanceMeters: 40, reachable: true },
  { sessionCode: 'W4RH9S', name: 'Warehouse 9', speakerCount: 8, distanceMeters: 85, reachable: true },
  { sessionCode: 'B3ACH2', name: 'Beach Stage', speakerCount: 4, distanceMeters: 620, reachable: false },
];

const LOCATING_MS = 1_500;
const CALIBRATING_AFTER_MS = 1_500;
const IN_SYNC_AFTER_MS = 4_500;
/** Canned sound check (docs/BRIDGE.md §4 `details`), shown once the preview phone plays. */
const PREVIEW_DETAILS = {
  playback: { afterStageMs: 142, timing: 'wavefront', softerDb: 0 },
  delivery: { route: 'both', codec: 'Opus', kbps: 64, latencyMs: 118, bluetoothPercent: 35, lossPercent: 0.4, dropoutsPerMinute: 0 },
  room: { noiseDb: 58, speakersHeard: 4 },
};

export function createPreviewParty({ now = () => performance.now() } = {}) {
  const startedAt = now();
  let joined = null;

  return {
    async nearby() {
      if (now() - startedAt < LOCATING_MS) {
        return { location: 'searching', sets: [], joined: null };
      }
      if (!joined) {
        return { location: 'ready', sets: PREVIEW_SETS, joined: null };
      }
      // This phone counts as one more speaker of the party it joined.
      const sets = PREVIEW_SETS.map((set) => (set === joined.set ? { ...set, speakerCount: set.speakerCount + 1 } : set));
      const elapsed = now() - joined.at;
      const sync = elapsed < CALIBRATING_AFTER_MS ? 'joining' : elapsed < IN_SYNC_AFTER_MS ? 'calibrating' : 'in_sync';
      return { location: 'ready', sets, joined: { ...sets.find((set) => set.sessionCode === joined.set.sessionCode), sync,
        ...(sync === 'in_sync' ? { details: PREVIEW_DETAILS } : {}), peerMap: { nearby: [
        { peerId: 'preview-near-1', name: 'Alex', sync },
        { peerId: 'preview-near-2', name: 'Sam', sync },
      ], fartherCount: Math.max(0, joined.set.speakerCount - 2), unlocatedCount: 0 } } };
    },
    async join(sessionCode) {
      const code = String(sessionCode).trim().toUpperCase();
      const set = PREVIEW_SETS.find((candidate) => candidate.sessionCode === code);
      if (!set) {
        throw Object.assign(new Error(`No party with code ${code} in this preview.`), { code: 'session_not_found' });
      }
      joined = { set, at: now() };
      return {};
    },
    async leave() {
      joined = null;
      return {};
    },
  };
}
