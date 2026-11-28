import type { NetworkModel, NetworkNode } from 'projx-mobile-ui/network-graph';
import type { PartyStatus } from '../../shared/ipc.ts';

/** The helper's membership topology. These links do not claim acoustic or direct P2P paths. */
export function partyNetwork(status: PartyStatus): NetworkModel {
  if (status.state !== 'live') return { nodes: [], links: [], centerId: 'helper', label: 'No live party' };
  const peers = status.peers;
  const nodes: NetworkNode[] = [{ id: 'helper', label: status.mode?.kind === 'remote' ? 'Remote helper' : 'LAN helper', tone: 'live', selectable: true }];
  for (const peer of peers) {
    const alignment = status.alignment?.speakers.find((entry) => entry.peerId === peer.peerId);
    const tone = alignment?.state === 'rejected' ? 'danger'
      : (alignment?.state === 'aligned' || alignment?.state === 'wavefront' || alignment?.state === 'relay') && alignment.ackedVersion >= alignment.planVersion ? 'live'
      // A late speaker is in the live zone around the PA: expected, not a fault (docs/PROTOCOL.md §10).
      : alignment?.state === 'late' ? 'neutral' : 'busy';
    nodes.push({ id: `peer:${peer.peerId}`, label: peer.role === 'host' ? 'DJ computer' : peer.name || 'Speaker',
      description: `${peer.name || peer.role}, ${peer.peerId}, ${alignment?.state ?? 'waiting for measurement'}`,
      tone: peer.role === 'host' ? 'neutral' : tone, selectable: true });
  }
  return { nodes, links: peers.map((peer) => ({ source: 'helper', target: `peer:${peer.peerId}`, kind: 'connected' })),
    centerId: 'helper', label: 'Current party network. Each member connects through the helper.' };
}
