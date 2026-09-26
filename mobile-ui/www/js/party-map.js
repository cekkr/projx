/** A discovery diagram, not a geographic map. Never invent bearings, members or private sets. */
export function mobileNetwork(snapshot, selectedCode = null) {
  const joined = snapshot?.joined;
  const sets = joined ? [joined] : [...new Map((snapshot?.sets ?? []).map((set) => [set.sessionCode, set])).values()].slice(0, 8);
  const selected = snapshot?.sets?.find((set) => set.sessionCode === selectedCode);
  if (!joined && selected && !sets.includes(selected)) sets[sets.length - 1] = selected;
  return {
    label: joined ? `Your connection to ${joined.name}` : 'Nearby parties around you. Positions are schematic.',
    centerId: 'you',
    nodes: [{ id: 'you', label: 'You', description: 'Your phone; positions are schematic', tone: 'neutral' },
      ...sets.map((set) => ({
        id: `party:${set.sessionCode}`, label: set.name,
        description: `${set.name}, ${set.speakerCount} speakers, ${joined ? 'connected' : set.reachable ? 'in reach' : 'out of reach'}`,
        tone: joined ? joined.sync === 'in_sync' ? 'live' : 'busy' : set.reachable ? 'live' : 'muted',
        selectable: !joined,
      }))],
    links: sets.filter((set) => joined || set.reachable).map((set) => ({ source: 'you', target: `party:${set.sessionCode}`, kind: joined ? 'connected' : 'reachable' })),
  };
}

export function selectedParty(snapshot, code) {
  return snapshot?.sets.find((set) => set.sessionCode === code)
    ?? snapshot?.sets.find((set) => set.reachable) ?? snapshot?.sets[0] ?? null;
}
