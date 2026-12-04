import { hashSeed, mulberry32 } from '../world/random.ts';

/** Have-map v1 payload, before Bluetooth overhead. */
export const HAVE_MAP_BYTES = 54;
const MAX_AGE_S = 0.1;

export interface SnapshotPolicy {
  intervalS: number;
  lossFraction: number;
}

export interface LinkOutage {
  /** Existing mesh edge, undirected. Use `host` for the laptop. */
  peers: readonly [string, string];
  startS: number;
  endS: number;
}

export type LinkAvailability = (fromS: number, throughS: number) => boolean;

/** Index only the interrupted edges. A transfer or inventory must stay in one connection. */
export function interruptedLinks(nodes: readonly { id: string }[], outages: readonly LinkOutage[]) {
  const indices = new Map(nodes.map(({ id }, index) => [id, index]));
  const windows = new Map<number, LinkOutage[]>();
  const key = (a: number, b: number) => Math.min(a, b) * nodes.length + Math.max(a, b);
  for (const outage of outages) {
    const { peers: [a, b], startS, endS } = outage;
    if (!a || !b || a === b || !Number.isFinite(endS) || !(startS >= 0 && startS < endS)) {
      throw new RangeError('a link outage needs two distinct peers and a finite, non-empty time window');
    }
    const from = indices.get(a);
    const to = indices.get(b);
    // Either member may be absent from this delivery run's subset of the venue.
    if (from === undefined || to === undefined) continue;
    const edge = key(from, to);
    const intervals = windows.get(edge) ?? [];
    intervals.push(outage);
    windows.set(edge, intervals);
  }
  const links = new Map([...windows].map(([edge, intervals]) => [edge,
    (fromS: number, throughS: number) => !intervals.some(({ startS, endS }) => throughS >= startS && fromS < endS),
  ]));
  return (a: number, b: number): LinkAvailability | undefined => links.get(key(a, b));
}

/** Each direction sends periodic snapshots with an independent seeded phase while connected. */
export function snapshotLink(policy: SnapshotPolicy, seed: number, durationS: number, connected?: LinkAvailability) {
  const phaseS = mulberry32(seed)() * policy.intervalS;
  const slots = Math.max(0, Math.ceil((durationS - phaseS) / policy.intervalS));
  let attempts = slots;
  if (connected) {
    for (let slot = 0; slot < slots; slot++) {
      const sampledS = phaseS + slot * policy.intervalS;
      if (!connected(sampledS, sampledS)) attempts--;
    }
  }
  return {
    attempts,
    knows(receivedS: number, sentS: number, transitS: number, admission: number): boolean {
      // Check the next slot too so subtraction roundoff cannot hide a snapshot arriving exactly at send time.
      const slotAtSend = Math.floor((sentS - transitS - phaseS) / policy.intervalS) + 1;
      for (let slot = Math.min(slots - 1, slotAtSend); slot >= 0; slot--) {
        const sampledS = phaseS + slot * policy.intervalS;
        const arrivalS = sampledS + transitS;
        if (arrivalS > sentS) continue;
        if (sampledS < receivedS || arrivalS + MAX_AGE_S < sentS || (connected && !connected(sampledS, sentS))) return false;
        // This is the same snapshot loss for every frame whose bit it could carry.
        const draw = mulberry32(hashSeed(String(slot), seed))();
        if (draw < (1 - policy.lossFraction) * admission) return true;
      }
      return false;
    },
  };
}
