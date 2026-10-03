// Simulated native-side privacy boundary. Only this derived projection reaches the phone bridge.
export const NEARBY_PEER_METERS = 25;

export interface LocatedPeer {
  peerId: string;
  name: string;
  sync: 'joining' | 'calibrating' | 'in_sync' | 'covered' | 'standby' | 'no_signal';
  x: number;
  y: number;
}

export function privatePeerMap(
  viewer: { x: number; y: number; locationOff?: boolean },
  peers: LocatedPeer[],
  otherSpeakerCount: number,
) {
  const nearby: Array<Pick<LocatedPeer, 'peerId' | 'name' | 'sync'>> = [];
  let fartherCount = 0;
  let unlocatedCount = Math.max(0, otherSpeakerCount - peers.length);
  for (const peer of peers) {
    if (viewer.locationOff || ![viewer.x, viewer.y, peer.x, peer.y].every(Number.isFinite)) {
      unlocatedCount++;
    } else if (Math.hypot(peer.x - viewer.x, peer.y - viewer.y) <= NEARBY_PEER_METERS) {
      nearby.push({ peerId: peer.peerId, name: peer.name.slice(0, 40), sync: peer.sync });
    } else {
      fartherCount++;
    }
  }
  return { nearby, fartherCount, unlocatedCount };
}
