import { normalizePeerMap } from './party.js';

/** Covered and standing-by phones are silent on purpose (someone else reaches their listeners), not busy. */
const syncTone = (sync) => sync === 'in_sync' ? 'live' : sync === 'covered' || sync === 'standby' ? 'neutral' : 'busy';

/** Schematic topology only: anonymous before joining; nearby detail and aggregates afterwards. */
export function mobileNetwork(snapshot, selectedCode = null) {
  const joined = snapshot?.joined;
  const selected = selectedParty(snapshot, selectedCode);
  const sets = joined ? [joined] : [...new Map((snapshot?.sets ?? []).map((set) => [set.sessionCode, set])).values()].slice(0, 4);
  if (!joined && selected && !sets.includes(selected)) sets[sets.length - 1] = selected;
  const nodes = [{ id: 'you', label: 'You', description: 'Your phone; positions are schematic', tone: 'neutral' }];
  const links = [];
  const count = (n) => Number.isSafeInteger(n) && n > 0 ? n : 0;
  for (const set of sets) {
    const id = `party:${set.sessionCode}`;
    nodes.push({ id, label: set.name,
      description: `${set.name}, ${set.speakerCount} speakers, ${joined ? 'connected' : set.reachable ? 'in reach' : 'out of reach'}`,
      tone: joined ? syncTone(joined.sync) : set.reachable ? 'live' : 'muted',
      selectable: !joined });
    if (joined || set.reachable) links.push({ source: 'you', target: id, kind: joined ? 'connected' : 'reachable' });
  }
  function group(id, label, description, parent, ring = 'outer') {
    nodes.push({ id, label, description, tone: 'muted', ring, aggregate: true });
    links.push({ source: parent, target: id, kind: 'connected' });
  }
  if (joined) {
    const parent = `party:${joined.sessionCode}`;
    if (joined.peerMap) {
      // Defence in depth for direct preview sources too. Never copy raw positions or far identities.
      const peers = normalizePeerMap(joined.peerMap, snapshot.location);
      for (const peer of peers.nearby.slice(0, 6)) {
        const id = `nearby:${peer.peerId}`;
        nodes.push({ id, label: peer.name || 'Nearby speaker', ring: 'inner',
          description: `${peer.name || 'Speaker'}, nearby, ${peer.sync.replaceAll('_', ' ')}`,
          tone: syncTone(peer.sync) });
        links.push({ source: parent, target: id, kind: 'connected' });
      }
      if (peers.nearby.length > 6) group('more-nearby', `+${peers.nearby.length - 6} nearby`, 'Additional nearby speakers; positions not shown', parent, 'inner');
      if (peers.fartherCount) group('farther', `${peers.fartherCount} farther`, 'Farther speakers grouped for privacy; identities and positions hidden', parent);
      if (peers.unlocatedCount) group('unlocated', `${peers.unlocatedCount} unlocated`, 'Speakers with unknown proximity; identities and positions hidden', parent);
    } else if (count(joined.speakerCount) > 1) {
      group('other-speakers', `${count(joined.speakerCount) - 1} other speakers`, 'Peer detail unavailable; anonymous count only', parent);
    }
  } else if (selected) {
    const parent = `party:${selected.sessionCode}`;
    const total = count(selected.speakerCount);
    // Count markers have no relationship to actual IDs, names, proximity or positions.
    for (let i = 0; i < Math.min(2, total); i++) group(`preview:${i}`, 'Speaker', 'Anonymous connected speaker; count illustration only', parent, 'inner');
    if (total > 2) group('preview:more', `+${total - 2} speakers`, 'More connected speakers; anonymous count only', parent, 'inner');
  }
  return { label: joined ? `Your connection to ${joined.name}. Farther peers are grouped for privacy.`
    : 'Nearby parties and an anonymous peer preview. Positions are schematic.', centerId: 'you', nodes, links };
}

export function selectedParty(snapshot, code) {
  return snapshot?.sets?.find((set) => set.sessionCode === code)
    ?? snapshot?.sets?.find((set) => set.reachable) ?? snapshot?.sets?.[0] ?? null;
}
