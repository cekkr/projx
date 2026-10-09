import type { PartyStatus } from '../../shared/ipc.ts';

export const SPEAKER_GROUPS = [
  { key: 'ready', label: 'Ready to play', tone: 'live' },
  { key: 'equalized', label: 'Ready · equalized', tone: 'live' },
  { key: 'covered', label: 'PA covers them', tone: 'quiet' },
  { key: 'excluded', label: 'Excluded', tone: 'busy' },
  { key: 'cannotAlign', label: 'Cannot align', tone: 'busy' },
  { key: 'waiting', label: 'Waiting', tone: 'quiet' },
  { key: 'outOfSync', label: 'Out of sync', tone: 'busy' },
  { key: 'rejected', label: 'Refused plan', tone: 'danger' },
] as const;

/** Presentation only: readiness is an acknowledged plan, not proof of audio playback. */
export function summarizeSpeakers(status: PartyStatus): {
  counts: Record<(typeof SPEAKER_GROUPS)[number]['key'], number>;
  longestDelayNanos: number | null;
} {
  const counts = { ready: 0, equalized: 0, covered: 0, excluded: 0, cannotAlign: 0, waiting: 0, outOfSync: 0, rejected: 0 };
  let longestDelayNanos: number | null = null;
  if (status.state !== 'live') return { counts, longestDelayNanos };
  const byId = new Map(status.alignment?.speakers.map((speaker) => [speaker.peerId, speaker]));
  for (const peer of status.peers) {
    if (peer.role !== 'speaker') continue;
    const alignment = byId.get(peer.peerId);
    switch (alignment?.state) {
      case 'aligned':
      case 'wavefront':
      case 'relay':
        if (alignment.ackedVersion >= alignment.planVersion) counts[alignment.equalized === true ? 'equalized' : 'ready']++;
        else counts.waiting++;
        // Excluded and stale members' old delays are not active plans for this overview.
        if (alignment.delayNanos !== null && Number.isFinite(alignment.delayNanos)) {
          longestDelayNanos = longestDelayNanos === null ? alignment.delayNanos : Math.max(longestDelayNanos, alignment.delayNanos);
        }
        break;
      case 'late': counts.covered++; break;
      case 'excluded': counts.excluded++; break;
      case 'infeasible': counts.cannotAlign++; break;
      case 'incoherent': counts.outOfSync++; break;
      case 'rejected': counts.rejected++; break;
      default: counts.waiting++;
    }
  }
  return { counts, longestDelayNanos };
}
