// Speaker weights (P2P model §51): which speakers the planner has to solve for, and which can simply
// follow the sound that reaches them.
//
// - A speaker's weight at a point is its share of the power heard there, per band. A **leader**
//   carries sound to points other than its own (a share of at least `leaderShare` somewhere else), or
//   is the host's PA. The planner's graph needs only leaders.
// - A **follower** matters only next to itself. It needs no plan and no clock sync: it listens to the
//   leaders' wavefront (the program, which every device knows) at its microphone and plays in step with
//   it, so its own sound travels on with that wavefront. The first-arrival field of real sources grows
//   by at most 1/c per metre, so a follower's sound is never early anywhere: downstream it coincides
//   with the flow, and elsewhere it arrives late by at most twice its distance over c.
// - Followers that together outweigh the leaders at some point (`groupShare` of what it hears from
//   devices other than its own) are **promoted** as a group: many quiet speakers add up, and there they
//   hear each other more than the flow, so following would smear that point; they are planned instead
//   (in a dense crowd the planner may still find them incoherent, see P2P model §51.5).

import type { Observation } from '../calibration/run.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { arrivalsAt, type Playback } from '../world/field.ts';
import { devicePosition, isPrimary, micPosition, sourceOf, type Path } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { sumDb, type Device, type Scene } from '../world/scene.ts';
import { distance } from '../world/terrain.ts';

/**
 * `leader` and `group` are planned; a `follower` follows the leaders' flow. An `island` is a follower
 * whose flow is too weak to follow (see followFlow): it leads its own zone, so it is planned too.
 */
export type Role = 'leader' | 'follower' | 'group' | 'island';

export interface WeightOptions {
  /** A speaker with at least this share of the power at a point other than its own leads, 0–1. */
  leaderShare: number;
  /**
   * Followers audible at a point that make up this fraction of what the point hears from devices other
   * than its own are promoted together, 0–1.
   */
  groupShare: number;
  /** Below this relevance (amplitude ratio) a speaker is masked at a point, as in §9. */
  minRelevance: number;
}

export const DEFAULT_WEIGHT_OPTIONS: Readonly<WeightOptions> = { leaderShare: 0.5, groupShare: 0.5, minRelevance: 0.25 };

export interface SpeakerWeight {
  id: string;
  role: Role;
  /** Largest share of the power it has at a point other than its own (any band), 0–1. */
  share: number;
  /** Where that share was measured (the reporting device), or null. */
  at: string | null;
  /** For a promoted follower: the point where its group adds up. */
  groupAt?: string;
}

/**
 * Classifies every emitter that appears in `observations` (by reporting device). `hosts` always lead
 * (the DJ's PA: projX cannot make it follow anything). Deterministic.
 */
export function classifySpeakers(
  observations: Readonly<Record<string, readonly Observation[]>>,
  hosts: ReadonlySet<string>,
  options: WeightOptions = DEFAULT_WEIGHT_OPTIONS,
): Map<string, SpeakerWeight> {
  // Power shares per point and band.
  const shares = new Map<string, Map<number, Map<string, number>>>();
  const emitters = new Set<string>();
  for (const [point, list] of Object.entries(observations)) {
    const byBand = new Map<number, Map<string, number>>();
    for (const observation of list) {
      emitters.add(observation.emitterId);
      const band = byBand.get(observation.band) ?? new Map<string, number>();
      band.set(observation.emitterId, Math.max(band.get(observation.emitterId) ?? 0, observation.relevance ** 2));
      byBand.set(observation.band, band);
    }
    for (const band of byBand.values()) {
      const total = [...band.values()].reduce((sum, value) => sum + value, 0);
      for (const [id, power] of band) band.set(id, total > 0 ? power / total : 0);
    }
    shares.set(point, byBand);
  }

  const result = new Map<string, SpeakerWeight>();
  for (const id of [...emitters].sort()) {
    let share = 0;
    let at: string | null = null;
    for (const [point, byBand] of shares) {
      if (point === id) continue;
      for (const band of byBand.values()) {
        const value = band.get(id) ?? 0;
        if (value > share) {
          share = value;
          at = point;
        }
      }
    }
    const role: Role = hosts.has(id) || share >= options.leaderShare ? 'leader' : 'follower';
    result.set(id, { id, role, share: round(share), at });
  }

  // Groups: at a point, followers audible there (other than the point's own device, which always
  // dominates its own microphone) that together hold groupShare of what the point hears from others:
  // the crowd around it outweighs the leaders' flow there.
  for (const [point, byBand] of shares) {
    for (const [bandIndex, band] of byBand) {
      const audible = (observations[point] ?? [])
        .filter((observation) => observation.band === bandIndex && observation.relevance >= options.minRelevance)
        .map((observation) => observation.emitterId);
      const members = [...new Set(audible)].filter((id) => id !== point && result.get(id)?.role !== 'leader');
      const fromOthers = 1 - (band.get(point) ?? 0);
      const total = members.reduce((sum, id) => sum + (band.get(id) ?? 0), 0);
      if (members.length >= 2 && fromOthers > 0 && total >= options.groupShare * fromOthers) {
        for (const id of members) {
          const weight = result.get(id)!;
          if (weight.role === 'follower') result.set(id, { ...weight, role: 'group', groupAt: point });
        }
      }
    }
  }
  return result;
}

export interface FollowOptions {
  /** Standard deviation of a follower's measurement of the flow's arrival (program correlation), s. */
  sigmaS: number;
  /** A follower aims this much late: a small late error is a harmless echo, an early one is not, s. */
  lateBiasS: number;
  /** The farthest a Bluetooth speaker is assumed from its phone, metres (see followFlow). */
  maxRemoteM: number;
  /** A leader's arrival counts as the flow if it is within this of the loudest leader there, dB. */
  significantDb: number;
  /** The flow must stand this far above the local noise to be measured at all, dB. */
  minFlowOverNoiseDb: number;
  /**
   * A follower plays at most this much above the flow's level at its microphone (its own level at
   * 1 m), dB. Upstream, towards the leaders, its copy arrives late by 2r/c; 30 ms late (r = 5.1 m, the
   * end of the precedence effect's fusion) it is 14 dB down, so 4 dB keeps it 10 dB under the flow.
   */
  levelMarginDb: number;
  /**
   * A follower whose flow is too weak for that even at −24 dB is an island: its own zone's leader.
   * `silent` leaves it out (as §9 leaves a lone speaker unmeasured); `play` lets it play at full level,
   * still in step with the faint flow.
   */
  islands: 'silent' | 'play';
}

export const DEFAULT_FOLLOW_OPTIONS: Readonly<FollowOptions> = {
  sigmaS: 50e-6,
  lateBiasS: 100e-6,
  maxRemoteM: 3,
  significantDb: 10,
  minFlowOverNoiseDb: 0,
  levelMarginDb: 4,
  islands: 'silent',
};

export interface Following {
  playback: Playback;
  /** It could not keep under the flow even at −24 dB: it plays as its own zone's leader. */
  island: boolean;
  /** The leader whose arrival it follows. */
  flowFrom: string;
  /** When the flow reaches its microphone, s (same time frame as the leaders' playback). */
  flowArrivalS: number;
}

/**
 * Plays each follower in step with the leaders' flow at its microphone (P2P model §51.3). It hears the
 * earliest significant leader arrival there (the first path within `significantDb` of the loudest
 * leader) and makes its own sound reach its microphone at the same moment; the device needs no clock
 * sync for this, only its own microphone. What it cannot know is the true loudspeaker-to-microphone
 * distance: a phone assumes the nominal `selfNominalM` (the leftover is a fraction of a millisecond),
 * and a phone playing through a Bluetooth speaker, whose distance could be anything up to
 * `maxRemoteM`, aims 2·maxRemoteM/c late so that it is never early. Followers never follow each other.
 * A follower that cannot hear any leader over its local noise gets no playback (it stays silent).
 */
export function followFlow(
  scene: Scene,
  leaders: ReadonlyMap<string, Playback>,
  followers: readonly Device[],
  noiseDbAt: (device: Device) => number,
  selfNominalM: number,
  options: FollowOptions = DEFAULT_FOLLOW_OPTIONS,
): Map<string, Following> {
  const c = speedOfSound(scene.air.temperatureC);
  const result = new Map<string, Following>();
  for (const follower of followers) {
    const mic = micPosition(scene, follower);
    const arrivals = arrivalsAt(scene, leaders, mic, undefined, {}).filter((arrival) => isPrimary(arrival.kind as Path['kind']));
    if (arrivals.length === 0) continue;
    const loudest = Math.max(...arrivals.map((arrival) => arrival.levelDb));
    if (sumDb(arrivals.map((arrival) => arrival.levelDb)) < noiseDbAt(follower) + options.minFlowOverNoiseDb) continue;
    const source = sourceOf(follower);
    const first = arrivals
      .filter((arrival) => arrival.levelDb >= loudest - options.significantDb)
      .sort((a, b) => a.timeS - b.timeS)[0]!;
    const noise = gaussian(mulberry32(hashSeed(`follow:${follower.id}`, scene.seed)))();
    // It hears its own sound one true loudspeaker-to-microphone path after emitting, and aims to hear
    // it one nominal self path after the flow (as if its loudspeaker sat where the flow was measured).
    const ownPathS = (source.external ? distance(devicePosition(scene, source), mic) : follower.selfDistanceM) / c;
    const remoteBias = source.external ? (2 * options.maxRemoteM) / c : 0;
    const emissionS = first.timeS + selfNominalM / c - ownPathS + options.lateBiasS + remoteBias + options.sigmaS * noise;
    // It follows the flow in level too: at most levelMarginDb above the flow it hears (it measures the
    // flow's level with the same correlation, and knows its own from its output check).
    const flowDb = sumDb(arrivals.map((arrival) => arrival.levelDb));
    const wantedDb = flowDb + options.levelMarginDb - source.programLevelDb;
    const island = wantedDb < MINIMUM_GAIN_DB;
    if (island && options.islands === 'silent') continue;
    result.set(follower.id, {
      playback: { delayS: emissionS, gainDb: island ? 0 : Math.min(0, wantedDb), timingErrorS: 0 },
      island,
      flowFrom: first.deviceId,
      flowArrivalS: first.timeS,
    });
  }
  return result;
}

/** Hearing safety (docs/PROTOCOL.md §9.2): compensation never goes below this, and never above 0. */
const MINIMUM_GAIN_DB = -24;

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}
