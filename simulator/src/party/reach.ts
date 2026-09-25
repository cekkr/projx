// The docs/PROTOCOL.md §8 reach rule, as the simulated phones' native side computes it: a party's
// footprint is the union of circles of radius R around its DJ and every joined speaker.

export interface Placed {
  id: string;
  x: number;
  y: number;
}

export interface PartyFootprint {
  sessionCode: string;
  name: string;
  speakerCount: number;
  /** The DJ position and every joined speaker. */
  members: Placed[];
}

/** The planned bridge's set shape (docs/BRIDGE.md §4). */
export interface NearbySet {
  sessionCode: string;
  name: string;
  speakerCount: number;
  distanceMeters: number;
  reachable: boolean;
}

/**
 * Parties as seen from `phone`, nearest first. Distance is horizontal, to the nearest member other
 * than the phone itself; the party is in reach within `reachMeters` of any member.
 */
export function nearbySets(phone: Placed, parties: PartyFootprint[], reachMeters: number): NearbySet[] {
  return parties
    .map((party) => {
      const others = party.members.filter((member) => member.id !== phone.id);
      const distance = Math.min(...others.map((member) => Math.hypot(member.x - phone.x, member.y - phone.y)));
      return {
        sessionCode: party.sessionCode,
        name: party.name,
        speakerCount: party.speakerCount,
        distanceMeters: Math.round(distance * 10) / 10,
        reachable: distance <= reachMeters,
      };
    })
    .filter((set) => Number.isFinite(set.distanceMeters))
    .sort((a, b) => a.distanceMeters - b.distanceMeters);
}
