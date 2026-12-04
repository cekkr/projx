import type { PartyStatus, SpeakerAlignment } from '../../shared/ipc.ts';

export const SPEAKER_GROUPS = [
  { key: 'ready', label: 'Ready to play', tone: 'live' },
  { key: 'equalized', label: 'Ready · equalized', tone: 'live' },
  { key: 'covered', label: 'Covered by the PA', tone: 'quiet' },
  { key: 'waiting', label: 'Getting ready', tone: 'quiet' },
  { key: 'excluded', label: 'Silenced', tone: 'busy' },
  { key: 'cannotAlign', label: 'Cannot align', tone: 'busy' },
  { key: 'outOfSync', label: 'Out of sync', tone: 'busy' },
  { key: 'rejected', label: 'Refused settings', tone: 'danger' },
] as const;

type GroupKey = (typeof SPEAKER_GROUPS)[number]['key'];

/** Groups that are silent for a reason the DJ may want to look at (not the PA covering them). */
const ATTENTION: readonly GroupKey[] = ['excluded', 'cannotAlign', 'outOfSync', 'rejected'];

/** The overview group a speaker's alignment falls in. Presentation only. */
export function speakerGroup(alignment: SpeakerAlignment | undefined): GroupKey {
  switch (alignment?.state) {
    case 'aligned':
    case 'wavefront':
    case 'relay':
      if (alignment.ackedVersion < alignment.planVersion) return 'waiting';
      return alignment.equalized === true ? 'equalized' : 'ready';
    case 'late': return 'covered';
    case 'excluded': return 'excluded';
    case 'infeasible': return 'cannotAlign';
    case 'incoherent': return 'outOfSync';
    case 'rejected': return 'rejected';
    default: return 'waiting';
  }
}

/** List order: speakers needing attention first, then those getting ready, then ready and covered ones. */
export function speakerRank(alignment: SpeakerAlignment | undefined): number {
  const group = speakerGroup(alignment);
  if (group === 'rejected') return 0;
  if (ATTENTION.includes(group)) return 1;
  if (group === 'waiting') return 2;
  return group === 'covered' ? 4 : 3;
}

/**
 * One line a DJ reads at a glance: how many speakers are ready out of how many joined, and how many are
 * silent for a reason worth a look. Null when no speaker has joined.
 */
export function speakerHeadline(counts: Record<GroupKey, number>): { ready: string; attention: string | null } | null {
  const total = SPEAKER_GROUPS.reduce((sum, group) => sum + counts[group.key], 0);
  if (total === 0) return null;
  const ready = counts.ready + counts.equalized;
  const attention = ATTENTION.reduce((sum, key) => sum + counts[key], 0);
  return {
    ready: `${ready} of ${total} ${total === 1 ? 'speaker' : 'speakers'} ready to play`,
    attention: attention ? `${attention} need${attention === 1 ? 's' : ''} attention` : null,
  };
}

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
    counts[speakerGroup(alignment)]++;
    // Excluded and stale members' old delays are not active plans for this overview.
    if ((alignment?.state === 'aligned' || alignment?.state === 'wavefront' || alignment?.state === 'relay')
      && alignment.delayNanos !== null && Number.isFinite(alignment.delayNanos)) {
      longestDelayNanos = longestDelayNanos === null ? alignment.delayNanos : Math.max(longestDelayNanos, alignment.delayNanos);
    }
  }
  return { counts, longestDelayNanos };
}
