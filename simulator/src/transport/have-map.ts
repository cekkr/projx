import { hashSeed, mulberry32 } from '../world/random.ts';

/** Have-map v1 payload, before Bluetooth overhead. */
export const HAVE_MAP_BYTES = 54;
const MAX_AGE_S = 0.1;

export interface SnapshotPolicy {
  intervalS: number;
  lossFraction: number;
}

/** Each direction of a stable link sends periodic snapshots with an independent seeded phase. */
export function snapshotLink(policy: SnapshotPolicy, seed: number, durationS: number) {
  const phaseS = mulberry32(seed)() * policy.intervalS;
  const attempts = Math.max(0, Math.ceil((durationS - phaseS) / policy.intervalS));
  return {
    attempts,
    knows(receivedS: number, sentS: number, transitS: number, admission: number): boolean {
      // Check the next slot too so subtraction roundoff cannot hide a snapshot arriving exactly at send time.
      const slotAtSend = Math.floor((sentS - transitS - phaseS) / policy.intervalS) + 1;
      for (let slot = Math.min(attempts - 1, slotAtSend); slot >= 0; slot--) {
        const sampledS = phaseS + slot * policy.intervalS;
        const arrivalS = sampledS + transitS;
        if (arrivalS > sentS) continue;
        if (sampledS < receivedS || arrivalS + MAX_AGE_S < sentS) return false;
        // This is the same snapshot loss for every frame whose bit it could carry.
        const draw = mulberry32(hashSeed(String(slot), seed))();
        if (draw < (1 - policy.lossFraction) * admission) return true;
      }
      return false;
    },
  };
}
