// One session's alignment planner (docs/PROTOCOL.md §9.4): keeps the members' latest reports, solves
// their common delays and band gains, and decides which plan entries to publish. Pure: the caller
// supplies the clock (monotonic nanoseconds), runs solve() when dueAt() says so, and sends the results.
// The helper and the DJ app (host-planner sessions) drive the same class.
//
// The appointment field (P2P §56, the "waving delay"): the host plays at once, and where it dominates the
// field is its sound cone. Elsewhere every microphone's appointment is the energy-weighted arrival of
// what it hears (its local "now"), and each speaker's emission is placed so that its sound meets those
// appointments wherever it goes, per band. What cannot be timed right at a point is equalized: that band
// of the intruding speaker is attenuated until masked there (never boosted; muted below −24 dB).
//
// The relay field (P2P §57): away from the host the delay grows on its wavefront only up to a plateau,
// the "right average delay" (600 ms, up to 1.5 s when delivery needs it). Groups beyond it where the
// host is faint relay at the plateau, so the local "now" waves around their speakers instead of growing
// with the distance; where the host still carries, a speaker plays at most 1.5 s late and its bands that
// the host still reaches are cut. Speakers in conflict are lowered per band before anyone is excluded.
//
// The DJ zone (§10.1, §10.7): the host plays at once unless it declares a look-ahead (its window's
// maximum). Then the host waits as long as its nearest speakers' delivery needs to meet its sound (the
// smallest delay that lets `hostLookaheadCoverage` of those it can help play), so the speakers around
// the DJ set play instead of standing in a dead zone. A speaker still too slow for the full program
// takes the lighter, band-limited one it offers (`bandLimited`) before it is `late`.

import { BAND_COUNT, MINIMUM_BAND_GAIN_DB, neutralBandControls, roundHalfAwayFromZero } from './bands.ts';
import {
  assignChannels, channelDelays, downmix, fitStageWidth, placeMembers, sameMix,
  type ChannelLayout, type ChannelMix, type ChannelSource, type MemberDistance,
} from './channels.ts';
import { solveDifferenceGraph, type GraphNode, type GraphRow, type GraphSolution } from './graph.ts';
import { edgeEchoGuard, quantileOf, regulateLevels, type EdgePoint, type LevelPoint } from './levels.ts';
import type { AcousticAck, AcousticReport, BandLimitedWindow, SpeakerPlan } from './messages.ts';
import { DEFAULT_TRANSITION_LIMITS, minimumTransitionNanos, type TransitionLimits } from './transition.ts';

export type MemberRole = 'host' | 'speaker';

export type AlignmentState =
  | 'waiting'
  | 'unmeasured'
  | 'aligned'
  | 'wavefront'
  | 'relay'
  | 'late'
  | 'excluded'
  | 'incoherent'
  | 'infeasible'
  | 'rejected';

export interface SpeakerAlignment {
  peerId: string;
  state: AlignmentState;
  /** Last planned common delay, or null before the first plan. */
  delayNanos: number | null;
  /** Last plan's six gains; absent before a plan or with an older helper. */
  bandGainDb?: Array<number | null>;
  /** Planner cuts beyond the selected program's supported bands; absent means unknown. */
  equalized?: boolean;
  /** Version of the last plan entry sent to this member (0 = none). */
  planVersion: number;
  ackedVersion: number;
  /** Rejection code of the last plan entry, when rejected. */
  reason: string | null;
  /** Planned on its band-limited program (§10.7): only its `bandLimited` bands play. Absent: false. */
  bandLimited?: boolean;
  /** Last plan's channel gains (§11.3); absent when it plays the downmix. */
  channelGain?: number[];
}

/** The `acoustic.status` body (docs/PROTOCOL.md §6). */
export interface AcousticStatus {
  planVersion: number;
  /** Some member is aligned and none is excluded, incoherent, or infeasible. */
  coherent: boolean;
  /** Largest arrival difference at any point of an aligned component after the last solve. */
  maxArrivalSpreadNanos: number | null;
  speakers: SpeakerAlignment[];
}

export interface PlannerOptions {
  /** ε_t: largest arrival difference, with its uncertainty margin, that counts as aligned. */
  toleranceNanos: number;
  /** κ: uncertainty multiplier in the coherence check. */
  kappa: number;
  /** σ₀: floor added to every observation variance. */
  sigmaFloorNanos: number;
  /** T_valid: age at which an observation's weight has decayed by 1/e. */
  validityNanos: number;
  deadbandNanos: number;
  /** Extra hold after a transition, for the next measurements to settle. */
  settleNanos: number;
  debounceNanos: number;
  minIntervalNanos: number;
  /** Exclusions per component (as first connected), at least: the budget is the larger of this and `maxExclusionShare`. */
  maxExclusions: number;
  /** Exclusions per component as a share of its speakers (P2P §57.4: most conflicts are lowered, not excluded). */
  maxExclusionShare: number;
  /**
   * Largest uncertainty of a masked observation of the host that still places a speaker on the host's
   * wavefront (docs/PROTOCOL.md §10.3). Masked, so not heard together: a few milliseconds are harmless.
   */
  wavefrontMaxSigmaNanos: number;
  /**
   * Largest uncertainty of an audible but unverifiable observation of the host (κσ > ε_t: clock sync
   * near the DJ set) that still places a speaker on its front (§10.7). Audible, so tighter than
   * `wavefrontMaxSigmaNanos`: the two copies stay within a few milliseconds, fused, rather than the
   * speaker waiting in silence for a verification no observation can give.
   */
  wavefrontAudibleMaxSigmaNanos: number;
  /**
   * Largest lead of a speaker timed where its sound goes over the host's front at its own position
   * (P2P §56.3): inside the precedence effect's fusion window, so the masked host still fuses with it.
   */
  wavefrontMaxLeadNanos: number;
  /**
   * Observations below this relevance (about 12 dB under the loudest contributor) are masked at their
   * point: they neither constrain the solution nor need to be coherent there (P2P model §8 zones).
   */
  minRelevance: number;
  /**
   * Resolve an incoherent point by attenuating the intruding speaker's band until it is masked there
   * (P2P §56.4), before excluding anyone. Off: delays only, neutral gains (the first §9 slice).
   */
  equalize: boolean;
  /** Extra margin under `minRelevance` an equalized band is taken to, dB (keeps it masked, not at the edge). */
  maskMarginDb: number;
  /**
   * Only an intruder is equalized: a contributor at least this much quieter than the other of an
   * incoherent pair, dB. Equally loud speakers in conflict are a timing conflict, resolved by thinning.
   */
  intruderMarginDb: number;
  /**
   * The relay field (P2P §57). Off: speakers far from the host follow its wavefront to the end of their
   * window (the budget), as the first §10 slice did.
   */
  relay: boolean;
  /**
   * The plateau's floor, the "right average delay": beyond the host's wavefront at this delay, groups
   * where the host is faint relay here. The plateau rises to the 90th percentile of their windows'
   * minimum (delivery), up to `relayMaxDelayNanos`.
   */
  relayDelayNanos: number;
  /** Longest delay a speaker follows the host's wavefront to; beyond, it relays with bands cut. */
  relayMaxDelayNanos: number;
  /**
   * The host is faint at a point below this relevance (as reported: relative to the loudest contributor,
   * for a listener 1 m from the reporter's loudspeaker). −40 dB: its late copy no longer echoes around
   * the speakers that relay there.
   */
  relayFaintRelevance: number;
  /**
   * Relayed speakers that hear each other at this relevance or more at any microphone (even masked) form
   * one relay zone on one shifted wavefront (P2P §57.1). −40 dB: two phones about 50 m apart.
   */
  relayZoneRelevance: number;
  /**
   * Resolve a conflict equalization cannot (equally loud speakers) by lowering the worst speaker's bands
   * until it is masked where it conflicts, before excluding it (P2P §57.4).
   */
  thinByLevel: boolean;
  /**
   * Level regulation (§9.4 step 10, P2P §19–§23): per band, gains come down towards the session's party
   * level at every microphone that reports band levels, never above what timing left (and never above
   * 0 dB). Off: gains come only from masking, the relay guard, and lowering.
   */
  regulate: boolean;
  /** The party level, dB SPL per band at a zone's edge; undefined derives it every solve (`levelTargetQuantile`). */
  levelTargetDb: number | undefined;
  /**
   * The derived party level: this quantile, over the playing speakers, of the level at their zone's edge
   * in the middle bands (2 and 3) at neutral gains, within [`levelFloorDb`, `levelCeilingDb` −
   * `levelToleranceDb`].
   */
  levelTargetQuantile: number;
  levelFloorDb: number;
  /** Hearing safety: a microphone's band level over this (dB SPL) costs, wherever it is. */
  levelCeilingDb: number;
  /** A zone's edge (or a silent listener's microphone) may be this much over the party level for free, dB. */
  levelToleranceDb: number;
  /** A zone's edge may be this much under the party level for free, dB. */
  levelCoverageDb: number;
  /** Weight of an edge under the party level against one over it (coverage against loudness). */
  levelCoverageWeight: number;
  /** Ties a speaker's adjacent bands together (P2P §20's spectral term). */
  levelSmoothing: number;
  /** What a cut costs against leaving the band neutral (P2P §20's change penalty): cut only as far as needed. */
  levelRestraint: number;
  /**
   * A speaker's zone reaches half-way to its nearest playing neighbour outside its group (those within
   * `levelGroupM` play together, like friends' phones), at most `levelZoneMaxM`, at least half a group.
   */
  levelZoneMaxM: number;
  levelGroupM: number;
  /**
   * The echo guard at zone edges: an arrival that may land more than `levelEchoNanos` off the loudest
   * one at a speaker's zone edge stays `levelEchoMarginDb` under it (a strong echo otherwise), per band.
   */
  levelEchoGuard: boolean;
  levelEchoMarginDb: number;
  levelEchoNanos: number;
  /**
   * The DJ zone's look-ahead (§10.7): a host whose window allows it waits for its nearest speakers'
   * delivery, up to its window's maximum. Off: the host keeps its previous delay or its window minimum
   * and the solve may move it within its window (the first §9 slice).
   */
  hostLookahead: boolean;
  /**
   * The host waits for this share of the speakers it can help: those that hear it (not faint) and whose
   * delivery needs a host delay within its window to meet its sound.
   */
  hostLookaheadCoverage: number;
  /** The host's delay comes down only when that frees at least this much (it rises at once). */
  hostLookaheadDeadbandNanos: number;
  /**
   * The channel field (§11): with a host whose program is stereo or surround, every speaker that times
   * the host's two sides gets a channel mix. Off: every speaker plays the downmix.
   */
  channels: boolean;
  transition: TransitionLimits;
}

export const DEFAULT_PLANNER_OPTIONS: Readonly<PlannerOptions> = {
  toleranceNanos: 1_000_000,
  kappa: 2,
  sigmaFloorNanos: 100_000,
  validityNanos: 60_000_000_000,
  deadbandNanos: 100_000,
  settleNanos: 2_000_000_000,
  debounceNanos: 250_000_000,
  minIntervalNanos: 1_000_000_000,
  maxExclusions: 8,
  maxExclusionShare: 0.1,
  wavefrontMaxSigmaNanos: 10_000_000,
  wavefrontAudibleMaxSigmaNanos: 1_000_000,
  wavefrontMaxLeadNanos: 20_000_000,
  minRelevance: 0.25,
  equalize: true,
  maskMarginDb: 1,
  intruderMarginDb: 3,
  relay: true,
  relayDelayNanos: 600_000_000,
  relayMaxDelayNanos: 1_500_000_000,
  relayFaintRelevance: 0.01,
  relayZoneRelevance: 0.01,
  thinByLevel: true,
  regulate: true,
  levelTargetDb: undefined,
  levelTargetQuantile: 0.5,
  levelFloorDb: 50,
  levelCeilingDb: 96,
  levelToleranceDb: 3,
  levelCoverageDb: 6,
  levelCoverageWeight: 1,
  levelSmoothing: 0.1,
  levelRestraint: 0.1,
  levelZoneMaxM: 40,
  levelGroupM: 8,
  levelEchoGuard: false,
  levelEchoMarginDb: 10,
  levelEchoNanos: 50_000_000,
  hostLookahead: true,
  hostLookaheadCoverage: 0.9,
  hostLookaheadDeadbandNanos: 20_000_000,
  channels: true,
  transition: DEFAULT_TRANSITION_LIMITS,
};

interface Member {
  readonly peerId: string;
  readonly role: MemberRole;
  /** The report as the member sent it. */
  reported: AcousticReport | undefined;
  /** The report this solve plans with: as sent, or its band-limited program (§10.7). */
  report: AcousticReport | undefined;
  /** Planned on its band-limited program in the last solve. */
  limited: boolean;
  reportedAt: number;
  plan: SpeakerPlan | undefined;
  equalized?: boolean;
  holdUntil: number;
  ackedVersion: number;
  rejection: { version: number; reason: string } | undefined;
  state: AlignmentState;
}

/** A speaker's wavefront: where it plays in step with the host's sound passing it (§10.3). */
interface WavefrontHint {
  /** Host delay + host-to-microphone propagation − own loudspeaker-to-microphone propagation. */
  delayNanos: number;
  sigmaNanos: number;
  /**
   * The host is faint (under `relayFaintRelevance`) in most of the bands the speaker is heard in, at
   * every point it is heard: its late copy does not echo there, so the speaker may relay (P2P §57.2).
   */
  faint: boolean;
}

/** Where a speaker alone in its component plays: on the host's wavefront, relayed, or not at all. */
interface LonePlay {
  state: AlignmentState;
  delayNanos?: number;
}

/** A usable observation (a reporting emitter), tied to its (reporter, band) point node. */
interface Observation {
  emitter: number;
  reporter: number;
  band: number;
  point: number;
  propagationNanos: number;
  sigmaNanos: number;
  /** As reported: amplitude relative to the loudest contributor at the point, at neutral gains. */
  relevance: number;
  /** exp(−age / T_valid). */
  freshness: number;
  /** κσ ≤ ε_t: precise enough to verify an alignment, so it may constrain the solution. */
  precise: boolean;
}

/** An observation under the current band gains. */
interface WeightedObservation extends Observation {
  /** Relevance with the planned band gains applied (P2P §56.4). */
  effective: number;
  /** Its emitter still plays (not late or excluded). */
  playing: boolean;
  /** Playing and not masked: it constrains (precise) or guards (imprecise). */
  counts: boolean;
  /** Energy weight: effective² / (σ² + σ₀²) · freshness; 0 for guards and observations that do not count. */
  weight: number;
}

/** A pair of arrivals at one point that cannot be coherent. */
interface Violation {
  point: number;
  band: number;
  first: WeightedObservation;
  second: WeightedObservation;
}

/** Linear band gains per participant: 1 at neutral, 0 when muted or unsupported. */
type Gains = number[][];

export class AcousticPlanner {
  readonly #options: PlannerOptions;
  /** Insertion order is join order. */
  readonly #members = new Map<string, Member>();
  #version = 0;
  #dirty = false;
  #dirtySince = 0;
  #changedAt = -Infinity;
  #solvedAt = -Infinity;
  #maxArrivalSpread: number | null = null;
  #partyLevelDb: number | null = null;

  constructor(options: Partial<PlannerOptions> = {}) {
    this.#options = { ...DEFAULT_PLANNER_OPTIONS, ...options };
  }

  get planVersion(): number {
    return this.#version;
  }

  /** The party level of the last solve (§9.4 step 10), dB SPL per band at a zone's edge; null when nothing was regulated. */
  get partyLevelDb(): number | null {
    return this.#partyLevelDb;
  }

  addMember(peerId: string, role: MemberRole): void {
    if (!this.#members.has(peerId)) {
      this.#members.set(peerId, {
        peerId,
        role,
        reported: undefined,
        report: undefined,
        limited: false,
        reportedAt: 0,
        plan: undefined,
        holdUntil: -Infinity,
        ackedVersion: 0,
        rejection: undefined,
        state: 'waiting',
      });
    }
  }

  removeMember(peerId: string, nowNanos: number): void {
    const member = this.#members.get(peerId);
    this.#members.delete(peerId);
    if (member?.report) {
      this.#markDirty(nowNanos);
    }
  }

  /** Replaces the member's report. Returns false for an unknown member. */
  report(peerId: string, report: AcousticReport, nowNanos: number): boolean {
    const member = this.#members.get(peerId);
    if (!member) {
      return false;
    }
    member.reported = report;
    member.report = report;
    member.reportedAt = nowNanos;
    this.#markDirty(nowNanos);
    return true;
  }

  /** Records an acknowledgement of the member's latest plan entry; others are stale and ignored. */
  ack(peerId: string, ack: AcousticAck): boolean {
    const member = this.#members.get(peerId);
    if (!member?.plan || ack.version !== member.plan.version) {
      return false;
    }
    if (ack.accepted) {
      member.ackedVersion = ack.version;
      member.rejection = undefined;
    } else {
      member.rejection = { version: ack.version, reason: ack.reason ?? 'rejected' };
      // It did not start moving, so there is nothing to wait for.
      member.holdUntil = -Infinity;
    }
    return true;
  }

  /** Planner-clock instant at which solve() should run, or undefined when nothing changed. */
  dueAt(): number | undefined {
    if (!this.#dirty) {
      return undefined;
    }
    const { debounceNanos, minIntervalNanos } = this.#options;
    // A big party always has someone reporting, so waiting for a pause has a limit.
    const settledAt = Math.min(this.#changedAt + debounceNanos, this.#dirtySince + Math.max(debounceNanos, minIntervalNanos));
    return Math.max(settledAt, this.#solvedAt + minIntervalNanos);
  }

  /** Solves the current reports; returns the plan entries to send (empty when nothing changed). */
  solve(nowNanos: number): Map<string, SpeakerPlan> {
    const options = this.#options;
    this.#dirty = false;
    this.#solvedAt = nowNanos;

    const participants = [...this.#members.values()].filter((member) => member.reported !== undefined);
    for (const member of participants) {
      member.report = member.reported;
      member.limited = false;
    }
    const indexOf = new Map(participants.map((member, index) => [member.peerId, index]));
    const all = this.#observations(participants, indexOf, nowNanos);
    const pointCount = all.reduce((max, observation) => Math.max(max, observation.point + 1), participants.length);
    const nodes: GraphNode[] = participants.map((member) => this.#node(member, nowNanos));
    const hostIndex = participants.findIndex((member) => member.role === 'host');
    for (let point = participants.length; point < pointCount; point++) {
      nodes.push({});
    }
    // Band gains start neutral (0 dB for supported bands) and only ever come down.
    const gains: Gains = participants.map((member) => member.report!.bands.map((supported) => (supported ? 1 : 0)));
    const attenuable = (index: number) => participants[index]!.role !== 'host' && nodes[index]!.fixed === undefined;
    const host = participants[hostIndex];
    // The DJ zone's look-ahead (§10.7): where the host's window allows, it waits for its nearest
    // speakers' delivery, and holds there for the solve.
    const hostDelay = host ? this.#hostDelay(participants, all, hostIndex, nodes[hostIndex]!) : 0;
    if (host && options.hostLookahead && nodes[hostIndex]!.fixed === undefined) {
      nodes[hostIndex]!.fixed = hostDelay;
    }
    // A speaker that would be late takes its band-limited program instead, once (§10.7): its window
    // starts earlier and the bands that program lacks are muted.
    const limitedOf = (index: number): BandLimitedWindow | undefined => {
      const member = participants[index]!;
      return member.role === 'speaker' && !member.limited ? member.reported!.bandLimited : undefined;
    };
    const limit = (index: number): boolean => {
      const limited = limitedOf(index);
      if (!limited) return false;
      const member = participants[index]!;
      member.limited = true;
      member.report = {
        ...member.reported!,
        delayWindow: { minNanos: limited.minNanos, maxNanos: member.reported!.delayWindow.maxNanos },
        bands: member.reported!.bands.map((band, b) => band && limited.bands[b] === true),
      };
      nodes[index]!.min = limited.minNanos;
      // Its gains restart from neutral on the program it now plays: cuts made for the full one (a last
      // band kept at −24 dB that this program lacks) are derived again, so it never ends up with none.
      gains[index] = member.report.bands.map((band) => (band ? 1 : 0));
      return true;
    };

    // Speakers that would have to play earlier than their window allows (§10.2: delivery cannot keep
    // up with the wavefront there). They leave together, and do not count as exclusions.
    const late = new Set<number>();
    const excluded = new Set<number>();
    const out = new Set<number>();
    // Speakers lowered per band to resolve a conflict (P2P §57.4): they still play, masked where they
    // conflicted, and are timed by their masked observations so they stay with their neighbours.
    const thinned = new Set<number>();
    // Speakers that will get no plan for want of an appointment (adrift components, lone speakers
    // without a front in their window): silent, so they neither constrain nor mask anyone.
    const quiet = new Set<number>();
    // Exclusions are limited per component as first connected, so thinning one crowd leaves the
    // others their own budget.
    let origin: readonly number[] | undefined;
    const exclusionsIn = new Map<number, number>();
    // At least `maxExclusions`, and a share of the component's speakers: a relay zone of hundreds of
    // speakers has as many independent conflicts as a festival of small components.
    const speakersOfOrigin = new Map<number, number>();
    const exclusionBudget = (component: number) =>
      Math.max(options.maxExclusions, Math.ceil(options.maxExclusionShare * (speakersOfOrigin.get(component) ?? 0)));
    // A speaker that cannot promise any delay (§10.2: its delivery lost too much, so its window is a
    // single instant) is late: it waits for delivery rather than drag its neighbours to that instant.
    participants.forEach((member, index) => {
      const window = member.report!.delayWindow;
      if (member.role !== 'host' && window.minNanos === window.maxNanos && window.maxNanos > 0 && member.report!.bands.some(Boolean) && !limit(index)) {
        late.add(index);
        out.add(index);
      }
    });
    let solution: GraphSolution;
    let delays: Array<number | undefined>;
    let coherence: Coherence;
    let wavefront: Map<number, WavefrontHint>;
    let targets = new Map<number, number>();
    let relayed = new Set<number>();
    for (let pass = 0; ; pass++) {
      const observations = this.#weighted(all, gains, new Set([...out, ...quiet]), thinned);
      wavefront = this.#wavefrontHints(participants, observations, hostDelay);
      const plateau = this.#plateau(participants, wavefront, out);
      const rows: GraphRow[] = observations
        .filter((observation) => observation.weight > 0)
        // Band corrections are always zero in plans for now (§9.2), so ε drops out of the target.
        .map((observation) => ({ a: observation.emitter, b: observation.point, target: -observation.propagationNanos, weight: observation.weight }));
      // In a relay zone a masked neighbour still weighs by its energy (P2P §57.1): a quiet speaker leans
      // towards the louder ones it hears, without the pair being checked for coherence.
      if (options.relay) {
        for (const observation of observations) {
          const { emitter, reporter } = observation;
          if (
            observation.weight === 0 && observation.playing && observation.precise && !observation.counts && emitter !== reporter &&
            observation.relevance >= options.relayZoneRelevance && wavefront.get(emitter)?.faint && wavefront.get(reporter)?.faint
          ) {
            const weight = ((observation.effective * observation.effective) / (observation.sigmaNanos ** 2 + options.sigmaFloorNanos ** 2)) * observation.freshness;
            if (weight > 0) rows.push({ a: emitter, b: observation.point, target: -observation.propagationNanos, weight });
          }
        }
      }
      // The wavefront (or the relay plateau) anchors only components the host is not in; the host
      // anchors its own.
      const withHost = connectedTo(hostIndex, nodes.length, rows);
      targets = this.#anchorTargets(participants, wavefront, observations, rows, withHost, nodes.length, plateau, out);
      participants.forEach((_, index) => {
        const target = targets.get(index);
        const node = nodes[index]!;
        if (target !== undefined && Number.isFinite(target)) {
          node.target = target;
          node.targetWeight = 1 / (wavefront.get(index)!.sigmaNanos ** 2 + options.sigmaFloorNanos ** 2);
        } else {
          delete node.target;
          delete node.targetWeight;
        }
      });
      // Each pass changes a few gains or members: the previous pass's values are a close start.
      solution = solveDifferenceGraph(nodes, rows, pass > 0 ? { start: solution!.values } : {});
      const solved = solution;
      if (!origin) {
        origin = solved.componentOf;
        participants.forEach((member, index) => {
          if (member.role !== 'host') speakersOfOrigin.set(origin![index]!, (speakersOfOrigin.get(origin![index]!) ?? 0) + 1);
        });
      }
      delays = participants.map((member, index) => {
        const component = solved.components[solved.componentOf[index]!]!;
        return component.status === 'solved' ? this.#published(member, solved.values[index]!) : undefined;
      });
      const silent = this.#silent(participants, solved, wavefront, hostIndex, out, targets);
      // A lone speaker silent only because its window opens after its wavefront takes its band-limited
      // program, if it offers one (§10.7).
      const rescued = [...silent].filter((index) => !quiet.has(index) && limitedOf(index) !== undefined &&
        this.#lone(participants[index]!, wavefront.get(index), targets.get(index)).state === 'late' && limit(index));
      if (rescued.length > 0 && pass <= 64 + 8 * participants.length) {
        continue;
      }
      if ([...silent].some((index) => !quiet.has(index)) && pass <= 64 + 8 * participants.length) {
        for (const index of silent) quiet.add(index);
        continue;
      }
      // Who plays ahead of (or after) the host's front, and at which delay: lone speakers from their
      // hint, components from the solve.
      const played = this.#played(participants, solved, delays, wavefront, targets, hostIndex, new Set([...out, ...quiet]));
      relayed = played.relayed;
      coherence = this.#coherence(observations, solved.componentOf, delays);
      if (pass > 64 + 8 * participants.length) {
        break;
      }
      // A lowered speaker whose masked appointments are only met before its window opens (its sound goes
      // upstream, towards the host) is late like any other (§10.2), rather than play out of step.
      const loweredLate = participants.map((_, index) => index).filter((index) => thinned.has(index) && !out.has(index) && solved.pinnedAtMin[index]);
      if (loweredLate.length > 0) {
        for (const index of loweredLate) {
          if (limit(index)) continue;
          late.add(index);
          out.add(index);
        }
        continue;
      }
      // A relayed speaker is off the host's front: its bands that the host still reaches are cut until
      // the host masks them there (P2P §57.3).
      if (options.relay && this.#guard(relayed, played.delays, observations, gains, gains, hostIndex, hostDelay, attenuable)) {
        continue;
      }
      if (coherence.incoherent.size === 0) {
        break;
      }
      if (options.equalize && this.#equalize(coherence.violations, observations, gains, gains, attenuable, hostIndex)) {
        continue;
      }
      const tooLate = participants
        .map((member, index) => ({ member, index }))
        .filter(
          ({ member, index }) =>
            solved.pinnedAtMin[index] &&
            member.role !== 'host' &&
            nodes[index]!.fixed === undefined &&
            !out.has(index) &&
            (coherence.violation.get(index) ?? 0) > 0 &&
            coherence.incoherent.has(solved.componentOf[index]!),
        );
      if (tooLate.length > 0) {
        for (const { index } of tooLate) {
          if (limit(index)) continue;
          late.add(index);
          out.add(index);
        }
        continue;
      }
      const firstComponent = origin;
      const violationsBySpeaker = new Map<number, Violation[]>();
      for (const violation of coherence.violations) {
        addToIndex(violationsBySpeaker, violation.first.emitter, violation);
        if (violation.second.emitter !== violation.first.emitter) {
          addToIndex(violationsBySpeaker, violation.second.emitter, violation);
        }
      }
      const worst = this.#worstSpeakers(participants, nodes, solved.componentOf, coherence, violationsBySpeaker, out, options.thinByLevel)
        .filter((index) => (exclusionsIn.get(firstComponent[index]!) ?? 0) < exclusionBudget(firstComponent[index]!));
      if (worst.length === 0) {
        break;
      }
      // Lower the worst speaker of each separate conflict before excluding it: it keeps playing, masked
      // where it conflicts (P2P §57.4). Only a component's worst that cannot be lowered any further is
      // excluded (one per component per pass); the others wait for a later pass.
      const lowered = options.thinByLevel ? this.#lowerWorst(worst, violationsBySpeaker, observations, gains) : [];
      for (const index of lowered) thinned.add(index);
      const excludedIn = new Set<number>();
      for (const index of worst.filter((entry) => !lowered.includes(entry))) {
        const component = solved.componentOf[index]!;
        if (excludedIn.has(component) || lowered.some((entry) => solved.componentOf[entry] === component)) continue;
        excludedIn.add(component);
        excluded.add(index);
        out.add(index);
        exclusionsIn.set(firstComponent[index]!, (exclusionsIn.get(firstComponent[index]!) ?? 0) + 1);
      }
    }

    // Aligning needs a second speaker: a component whose only speaker is this one aligns nothing. It
    // can still play on the host's wavefront, where the host is masked (§10.3), or relay (P2P §57).
    const speakersIn = new Map<number, number>();
    participants.forEach((_, index) => {
      const component = solution.componentOf[index]!;
      speakersIn.set(component, (speakersIn.get(component) ?? 0) + 1);
    });
    // The delay each member's plan carries, by participant index; members without one get no plan.
    const planned = new Map<number, number>();
    const plan = (member: Member, delayNanos: number) => planned.set(indexOf.get(member.peerId)!, delayNanos);
    // A component that neither holds the host nor hears its sound (no wavefront) has no appointment to
    // meet (P2P §56.5): it waits, rather than anchoring at 0 ahead of the host's sound. Without a host in
    // the session, the tightest-member anchor stands (§9.4 step 3).
    const hostComponent = hostIndex >= 0 ? solution.componentOf[hostIndex] : undefined;
    const onFront = new Set<number>();
    for (const index of wavefront.keys()) {
      onFront.add(solution.componentOf[index]!);
    }
    participants.forEach((member, index) => {
      const component = solution.components[solution.componentOf[index]!]!;
      const adrift = hostIndex >= 0 && solution.componentOf[index] !== hostComponent && !onFront.has(solution.componentOf[index]!);
      if (late.has(index)) {
        member.state = 'late';
      } else if (excluded.has(index)) {
        member.state = 'excluded';
      } else if (component.status === 'isolated' || speakersIn.get(solution.componentOf[index]!) === 1) {
        const lone = member.role === 'host' ? { state: 'unmeasured' as const } : this.#lone(member, wavefront.get(index), targets.get(index));
        member.state = lone.state;
        if (lone.delayNanos !== undefined) {
          plan(member, this.#published(member, lone.delayNanos));
        }
      } else if (adrift) {
        member.state = 'unmeasured';
      } else if (component.status === 'infeasible') {
        member.state = 'infeasible';
      } else if (coherence.incoherent.has(solution.componentOf[index]!)) {
        member.state = 'incoherent';
      } else {
        member.state = relayed.has(index) ? 'relay' : 'aligned';
        plan(member, delays[index]!);
      }
    });
    this.#maxArrivalSpread = coherence.maxAlignedSpread;

    // Level regulation (step 10), once timing is settled: the delays and states stay, the gains of every
    // speaker that gets a plan come down towards the party level, and under the loudest arrival at its
    // zone's edge where it would echo, never unmasking an arrival timing left masked.
    const unplanned = new Set(participants.map((_, index) => index).filter((index) => !planned.has(index)));
    const partyLevel = options.regulate ? this.#partyLevel(participants, all, unplanned) : undefined;
    this.#partyLevelDb = partyLevel ?? null;
    const effective: Gains = partyLevel === undefined ? gains
      : this.#regulated(participants, all, gains, unplanned, thinned, attenuable, partyLevel, solution.componentOf, delays, planned);
    // The channel field (step 11), last: it moves no delay and no band gain.
    const channels = options.channels ? this.#channels(participants, all, effective, planned) : new Map<number, ChannelMix>();
    const publish: Array<[Member, Omit<SpeakerPlan, 'version'>]> = [];
    for (const [index, delayNanos] of planned) {
      const member = participants[index]!;
      const controls = neutralBandControls(member.report!.bands);
      const linear = effective[index]!;
      const bandGainDb = controls.gainsDb.map((gain, band) => (gain === null ? null : gainDb(linear[band]!)));
      const mix = channels.get(index);
      const entry = {
        delayNanos, bandGainDb, bandDelayNanos: [...controls.delaysNanos],
        ...(mix ? { channelGain: mix.gains, channelDelayNanos: mix.delaysNanos } : {}),
      };
      if (!member.plan || !sameEntry(member.plan, entry)) {
        publish.push([member, entry]);
      }
    }

    const plans = new Map<string, SpeakerPlan>();
    if (publish.length > 0) {
      this.#version++;
      for (const [member, entry] of publish) {
        // The host already plays before its first plan, at its window minimum (§10.7): it ramps from there.
        const previousDelay = member.plan?.delayNanos ?? (member.role === 'host' ? member.report!.delayWindow.minNanos : undefined);
        member.plan = { version: this.#version, ...entry };
        member.equalized = entry.bandGainDb.some((gain, band) => member.report!.bands[band] && (gain === null || gain < 0));
        member.rejection = undefined;
        member.holdUntil =
          nowNanos +
          options.settleNanos +
          (previousDelay === undefined ? 0 : minimumTransitionNanos(entry.delayNanos - previousDelay, options.transition));
        plans.set(member.peerId, member.plan);
      }
    }
    return plans;
  }

  status(): AcousticStatus {
    const speakers = [...this.#members.values()].map((member): SpeakerAlignment => {
      const rejected = member.rejection !== undefined && member.rejection.version === member.plan?.version;
      return {
        peerId: member.peerId,
        state: rejected ? 'rejected' : member.reported ? member.state : 'waiting',
        delayNanos: member.plan?.delayNanos ?? null,
        ...(member.plan ? { bandGainDb: [...member.plan.bandGainDb], equalized: member.equalized ?? false } : {}),
        planVersion: member.plan?.version ?? 0,
        ackedVersion: member.ackedVersion,
        reason: rejected ? member.rejection!.reason : null,
        ...(member.limited && member.plan ? { bandLimited: true } : {}),
        ...(member.plan?.channelGain ? { channelGain: [...member.plan.channelGain] } : {}),
      };
    });
    // A late speaker is expected (the live zone around the host, §10.2), not trouble.
    const troubled = speakers.some((speaker) => ['excluded', 'incoherent', 'infeasible', 'rejected'].includes(speaker.state));
    return {
      planVersion: this.#version,
      coherent: !troubled && speakers.some((speaker) => speaker.state === 'aligned' || speaker.state === 'wavefront' || speaker.state === 'relay'),
      maxArrivalSpreadNanos: this.#maxArrivalSpread,
      speakers,
    };
  }

  /**
   * The channel field (§11): places the members that time the host's two sides in the stage's frame,
   * chooses each one's channel gains, and offsets its channels onto their own fronts. Speakers without
   * a usable place still get their offsets, with the downmix's gains.
   */
  #channels(
    participants: readonly Member[], all: readonly Observation[], gains: Gains,
    planned: ReadonlyMap<number, number>,
  ): Map<number, ChannelMix> {
    const result = new Map<number, ChannelMix>();
    const hostIndex = participants.findIndex((member) => member.role === 'host');
    const layout: ChannelLayout = participants[hostIndex]?.report?.channelLayout ?? 'mono';
    if (layout === 'mono') return result;
    const sidesOf = participants.map((member) => (member.role === 'speaker' ? member.report!.hostSides : undefined));

    // The stage's width from the members' distances to each other, one per pair.
    const distances = new Map<string, MemberDistance & { sigmaNanos: number }>();
    // Each loudspeaker's energy at 1 m in the middle bands, from every microphone that levels it.
    const power = participants.map((): number[] => []);
    const hostPower: number[] = [];
    const own = participants.map(() => 0);
    for (const { emitter, reporter, band, propagationNanos, sigmaNanos, relevance } of all) {
      const distanceM = (propagationNanos * NOMINAL_SPEED_OF_SOUND) / 1e9;
      if (emitter !== reporter && sidesOf[emitter] && sidesOf[reporter]) {
        const [a, b] = emitter < reporter ? [emitter, reporter] : [reporter, emitter];
        const known = distances.get(`${a}:${b}`);
        if (!known || sigmaNanos < known.sigmaNanos) distances.set(`${a}:${b}`, { a, b, distanceM, sigmaNanos });
      }
      const reference = participants[reporter]!.report!.bandLevelDb?.[band];
      if (typeof reference !== 'number' || band < 2 || band > 4) continue;
      const energy = 10 ** (reference / 10) * relevance ** 2 * Math.max(0.3, distanceM) ** 2;
      if (emitter === hostIndex) hostPower.push(energy);
      else if (emitter === reporter) {
        power[emitter]!.push(energy);
        own[emitter]! += energy * gains[emitter]![band]! ** 2;
      }
    }
    const pairs = [...distances.values()];
    const stageM = fitStageWidth(sidesOf, pairs);
    const places = placeMembers(sidesOf, pairs, stageM);

    const placed: number[] = [];
    const typical = quantileOf(power.flat(), 0.5) ?? 1;
    const sources: ChannelSource[] = [];
    for (const index of [...planned.keys()].sort((a, b) => a - b)) {
      const place = places[index];
      if (!place) continue;
      const member = participants[index]!;
      placed.push(index);
      sources.push({
        ...place,
        // Unlevelled: a typical loudspeaker under this plan's gains.
        power: (power[index]!.length > 0 ? own[index]! / power[index]!.length : typical * (gains[index]!.slice(2, 5).reduce((sum, gain) => sum + gain * gain, 0) / 3)) || typical * 1e-6,
        previous: member.plan?.channelGain,
        fixed: member.limited,
      });
    }
    const mixes = assignChannels(layout, sources, { power: (quantileOf(hostPower, 0.5) ?? typical) / 2, stageM });
    const mixOf = new Map(placed.map((index, at) => [index, mixes[at]!]));
    const neutral = downmix(layout);
    for (const index of planned.keys()) {
      const sides = sidesOf[index];
      const member = participants[index]!;
      if (!sides || member.limited) continue;
      const mix = mixOf.get(index) ?? neutral;
      // A side difference too uncertain to verify moves nothing.
      let delaysNanos = channelDelays(layout, sides.sigmaNanos <= this.#options.toleranceNanos ? sides : { ...sides, rightNanos: sides.leftNanos });
      const previous = member.plan?.channelDelayNanos;
      if (previous?.length === delaysNanos.length && previous.every((delay, channel) => Math.abs(delay - delaysNanos[channel]!) < this.#options.deadbandNanos)) {
        delaysNanos = [...previous];
      }
      if (sameMix(mix, neutral) && delaysNanos.every((delay) => delay === 0)) continue;
      result.set(index, { gains: [...mix], delaysNanos });
    }
    return result;
  }

  #markDirty(nowNanos: number): void {
    if (!this.#dirty) this.#dirtySince = nowNanos;
    this.#dirty = true;
    this.#changedAt = nowNanos;
  }

  /**
   * Every observation of a reporting emitter, each tied to its (reporter, band) point node. Masked and
   * imprecise ones (κσ > ε_t) are kept: gains can unmask a contributor, and an imprecise observation
   * cannot verify an alignment but still proves a gross misalignment (the echo guard, §9.4 step 5).
   */
  #observations(participants: readonly Member[], indexOf: ReadonlyMap<string, number>, nowNanos: number): Observation[] {
    const { kappa, toleranceNanos, validityNanos } = this.#options;
    const points = new Map<number, number>();
    const result: Observation[] = [];
    participants.forEach((member, reporter) => {
      const sinceReport = Math.max(0, nowNanos - member.reportedAt);
      for (const observation of member.report!.observations) {
        const emitter = indexOf.get(observation.peerId);
        const freshness = Math.exp(-(observation.ageNanos + sinceReport) / validityNanos);
        if (emitter === undefined || !(freshness > 0) || !(observation.relevance > 0)) {
          continue;
        }
        const key = reporter * BAND_COUNT + observation.band;
        let point = points.get(key);
        if (point === undefined) {
          point = participants.length + points.size;
          points.set(key, point);
        }
        result.push({
          emitter,
          reporter,
          band: observation.band,
          point,
          propagationNanos: observation.propagationNanos,
          sigmaNanos: observation.sigmaNanos,
          relevance: observation.relevance,
          freshness,
          precise: kappa * observation.sigmaNanos <= toleranceNanos,
        });
      }
    });
    return result;
  }

  /**
   * Speakers that will get no plan however the rest is solved, so they play nothing (P2P §56.5): with a
   * host in the session, a component that neither holds the host nor has a wavefront; and a speaker
   * alone in its component with nowhere to play inside its window (`#lone`).
   */
  #silent(participants: readonly Member[], solved: GraphSolution, wavefront: ReadonlyMap<number, WavefrontHint>, hostIndex: number, out: ReadonlySet<number>, targets: ReadonlyMap<number, number>): Set<number> {
    const silent = new Set<number>();
    const hostComponent = hostIndex >= 0 ? solved.componentOf[hostIndex] : undefined;
    const onFront = new Set<number>();
    const speakersIn = new Map<number, number>();
    participants.forEach((_, index) => {
      if (wavefront.has(index)) onFront.add(solved.componentOf[index]!);
      if (!out.has(index)) speakersIn.set(solved.componentOf[index]!, (speakersIn.get(solved.componentOf[index]!) ?? 0) + 1);
    });
    participants.forEach((member, index) => {
      if (index === hostIndex || out.has(index)) {
        return;
      }
      const component = solved.componentOf[index]!;
      const alone = solved.components[component]!.status === 'isolated' || speakersIn.get(component) === 1;
      if (alone ? this.#lone(member, wavefront.get(index), targets.get(index)).delayNanos === undefined : hostIndex >= 0 && component !== hostComponent && !onFront.has(component)) {
        silent.add(index);
      }
    });
    return silent;
  }

  /**
   * Every observation under the planned gains, relative to the loudest contributor that still plays at
   * its point (listeners there hear whoever plays: a silent or attenuated speaker makes the others
   * relatively louder). An observation `counts` when its emitter plays and it stays at or above
   * `minRelevance`: precise ones then weigh effective² / (σ² + σ₀²) · freshness (energy, P2P §56.2),
   * imprecise ones are guards (weight 0). A thinned speaker's masked observations weigh too, without
   * counting.
   */
  #weighted(all: readonly Observation[], gains: Gains, silent: ReadonlySet<number>, thinned: ReadonlySet<number>): WeightedObservation[] {
    const { sigmaFloorNanos, minRelevance } = this.#options;
    const loudest = new Map<number, number>();
    for (const observation of all) {
      if (!silent.has(observation.emitter)) {
        const level = observation.relevance * gains[observation.emitter]![observation.band]!;
        loudest.set(observation.point, Math.max(loudest.get(observation.point) ?? 0, level));
      }
    }
    return all.map((observation) => {
      const played = loudest.get(observation.point) ?? 0;
      const effective = played > 0 ? (observation.relevance * gains[observation.emitter]![observation.band]!) / played : 0;
      const playing = !silent.has(observation.emitter);
      const counts = playing && effective >= minRelevance;
      // A lowered speaker's masked observations still time it (with its small energy), so it stays with
      // the neighbours it was lowered for; they never enter the coherence check.
      const weighs = counts || (playing && thinned.has(observation.emitter) && effective > 0);
      const weight = weighs && observation.precise
        ? ((effective * effective) / (observation.sigmaNanos ** 2 + sigmaFloorNanos ** 2)) * observation.freshness
        : 0;
      return { ...observation, effective, playing, counts, weight };
    });
  }

  /**
   * Each speaker's wavefront (§10.3), when the host is masked at its own microphone: the host's delay
   * plus the host's time to a microphone minus the speaker's own time to it, averaged over every
   * microphone that hears the speaker and the host in the same band, weighted by the speaker's energy
   * there. With its own microphone alone this is the host's front passing it; a speaker aimed away from
   * its microphone is timed where its sound goes (P2P §56.3), at most `wavefrontMaxLeadNanos` ahead of
   * its own front. A point where both are audible and precise is §9's to verify, not an average's.
   */
  #wavefrontHints(participants: readonly Member[], observations: readonly WeightedObservation[], hostDelay: number): Map<number, WavefrontHint> {
    const hints = new Map<number, WavefrontHint>();
    const hostIndex = participants.findIndex((member) => member.role === 'host');
    if (hostIndex < 0) {
      return hints;
    }
    const { minRelevance, wavefrontMaxSigmaNanos, sigmaFloorNanos } = this.#options;
    const hostAt = new Map<number, WeightedObservation>();
    const hostAnywhere = new Map<number, WeightedObservation>();
    // Indexed once per call: by emitter (where each speaker is heard) and the host's by reporter.
    const byEmitter = participants.map((): WeightedObservation[] => []);
    const hostBy = participants.map((): WeightedObservation[] => []);
    for (const observation of observations) {
      byEmitter[observation.emitter]!.push(observation);
      if (observation.emitter === hostIndex) {
        hostBy[observation.reporter]!.push(observation);
        hostAnywhere.set(observation.point, observation);
        if (observation.sigmaNanos <= wavefrontMaxSigmaNanos) hostAt.set(observation.point, observation);
      }
    }
    participants.forEach((member, index) => {
      if (index === hostIndex) {
        return;
      }
      // Eligibility: a host observation at its own microphone, masked there and precise enough; or
      // audible but too uncertain for §9 to verify, within `wavefrontAudibleMaxSigmaNanos` (the DJ zone,
      // §10.7); in the band where it is most precise.
      let own: WeightedObservation | undefined;
      for (const observation of hostBy[index]!) {
        const masked = observation.relevance < minRelevance && observation.sigmaNanos <= wavefrontMaxSigmaNanos;
        const unverifiable = !observation.precise && observation.sigmaNanos <= this.#options.wavefrontAudibleMaxSigmaNanos;
        if ((masked || unverifiable) && (!own || observation.sigmaNanos < own.sigmaNanos)) {
          own = observation;
        }
      }
      if (!own) {
        // Inaudible, not merely unmeasured (P2P §57.2): with the relay field it may relay, with no front
        // to follow.
        if (this.#options.relay && member.report!.hostInaudible && hostBy[index]!.length === 0) {
          hints.set(index, { delayNanos: Number.POSITIVE_INFINITY, sigmaNanos: wavefrontMaxSigmaNanos, faint: true });
        }
        return;
      }
      const heardAt = byEmitter[index]!;
      const selves = heardAt.filter((observation) => observation.reporter === index);
      const self = selves.find((observation) => observation.band === own!.band) ?? selves[0];
      const ownVariance = own.sigmaNanos ** 2 + (self?.sigmaNanos ?? 0) ** 2;
      const terms = [{ target: hostDelay + own.propagationNanos - (self?.propagationNanos ?? 0), variance: ownVariance, weight: 1 / (ownVariance + sigmaFloorNanos ** 2) }];
      for (const heard of heardAt) {
        if (heard.reporter === index || heard.sigmaNanos > wavefrontMaxSigmaNanos) {
          continue;
        }
        const hostThere = hostAt.get(heard.point);
        if (!hostThere || (hostThere.relevance >= minRelevance && heard.effective >= minRelevance && hostThere.precise && heard.precise)) {
          continue;
        }
        const variance = hostThere.sigmaNanos ** 2 + heard.sigmaNanos ** 2;
        terms.push({
          target: hostDelay + hostThere.propagationNanos - heard.propagationNanos,
          variance,
          weight: (heard.effective * heard.effective) / (variance + sigmaFloorNanos ** 2),
        });
      }
      const total = terms.reduce((sum, term) => sum + term.weight, 0);
      const averaged = terms.reduce((sum, term) => sum + term.weight * term.target, 0) / total;
      // Faint (P2P §57.2): per band it is heard in (at neutral gains), the host's loudest relevance at
      // those points; unobserved there counts as inaudible (a report lists the host first).
      const hostInBand = new Map<number, number>();
      for (const observation of heardAt) {
        if (observation.relevance >= minRelevance) {
          hostInBand.set(observation.band, Math.max(hostInBand.get(observation.band) ?? 0, hostAnywhere.get(observation.point)?.relevance ?? 0));
        }
      }
      const faintBands = [...hostInBand.values()].filter((relevance) => relevance < this.#options.relayFaintRelevance).length;
      hints.set(index, {
        // By the triangle inequality the average is never later than the front at its own position.
        delayNanos: Math.max(averaged, terms[0]!.target - this.#options.wavefrontMaxLeadNanos),
        sigmaNanos: Math.sqrt(terms.reduce((sum, term) => sum + term.weight * term.variance, 0) / total),
        faint: hostInBand.size > 0 && 2 * faintBands >= hostInBand.size,
      });
    });
    return hints;
  }

  /**
   * One equalization step (P2P §56.4): at every incoherent pair, the intruder is attenuated until it is
   * masked at that point (under `minRelevance`, less the margin). Against the host, the speaker is the
   * intruder, however loud (the host's zero-latency cone is the reference field); between two speakers,
   * the one at least `intruderMarginDb` quieter than the other there (equally loud speakers are a timing
   * conflict, thinned instead). It must be one the planner may attenuate (not the host, not one held in
   * a transition), the point must not be its own microphone (its own listeners' now), and it must not
   * be
   * incoherent against another speaker at its own microphone in that band (two friends' phones, each
   * loudest at its own microphone and late at the other's, would only cut each other down together: one
   * is thinned instead).
   * A cut below −24 dB mutes the band, as long as the speaker keeps another. Returns whether any gain came
   * down.
   */
  #equalize(violations: readonly Violation[], observations: readonly WeightedObservation[], gains: Gains, effective: Gains, attenuable: (index: number) => boolean, hostIndex: number): boolean {
    const { minRelevance, maskMarginDb, intruderMarginDb } = this.#options;
    const quieter = 10 ** (-intruderMarginDb / 20);
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (observation.effective > 0) {
        addToIndex(byPoint, observation.point, observation);
      }
    }
    // Speakers incoherent against another speaker at their own microphone, per band: never attenuated
    // in that band.
    const blocked = new Set<string>();
    for (const violation of violations) {
      if (violation.first.emitter === hostIndex || violation.second.emitter === hostIndex) {
        continue;
      }
      for (const member of [violation.first, violation.second]) {
        if (member.emitter === member.reporter) {
          blocked.add(`${member.emitter}:${violation.band}`);
        }
      }
    }
    const target = minRelevance * 10 ** (-maskMarginDb / 20);
    const cuts = new Map<string, Cut>();
    for (const violation of violations) {
      const here = byPoint.get(violation.point)!;
      let best: { emitter: number; gain: number } | undefined;
      for (const [candidate, other] of [[violation.first, violation.second], [violation.second, violation.first]] as const) {
        const key = `${candidate.emitter}:${violation.band}`;
        if (
          !attenuable(candidate.emitter) ||
          blocked.has(key) ||
          candidate.reporter === candidate.emitter ||
          (other.emitter !== hostIndex && candidate.effective > other.effective * quieter)
        ) {
          continue;
        }
        // Masked when its level falls under the target times the loudest other playing contributor.
        const others = Math.max(0, ...here.filter((o) => o.playing && o.emitter !== candidate.emitter).map((o) => o.relevance * effective[o.emitter]![o.band]!));
        const gain = Math.min(gains[candidate.emitter]![violation.band]!, (target * others) / candidate.relevance);
        if (!best || gain > best.gain) {
          best = { emitter: candidate.emitter, gain };
        }
      }
      if (best) {
        const key = `${best.emitter}:${violation.band}`;
        const current = cuts.get(key);
        if (!current || best.gain < current.gain) {
          cuts.set(key, { emitter: best.emitter, band: violation.band, gain: best.gain });
        }
      }
    }
    return applyCuts(cuts.values(), gains, false);
  }

  /**
   * The relay plateau (P2P §57.1): `relayDelayNanos`, or the 90th percentile of the window minimum of
   * the speakers that would relay (faint host, wavefront beyond the floor) when delivery needs more, at
   * most `relayMaxDelayNanos`. One plateau per session, so neighbouring groups that no microphone hears
   * together still meet on it.
   */
  #plateau(participants: readonly Member[], hints: ReadonlyMap<number, WavefrontHint>, out: ReadonlySet<number>): number {
    const { relayDelayNanos, relayMaxDelayNanos } = this.#options;
    const minimums = [...hints]
      .filter(([index, hint]) => !out.has(index) && hint.faint && hint.delayNanos > relayDelayNanos)
      .map(([index]) => participants[index]!.report!.delayWindow.minNanos)
      .sort((a, b) => a - b);
    const needed = minimums.length > 0 ? minimums[Math.min(minimums.length - 1, Math.floor(0.9 * minimums.length))]! : relayDelayNanos;
    return Math.min(relayMaxDelayNanos, Math.max(relayDelayNanos, needed));
  }

  /**
   * Target delays of the speakers with a wavefront in components without the host (§10.3). With the
   * relay field (P2P §57), speakers that hear the host faint and hear each other at all (an observation
   * of `relayZoneRelevance` or more at a microphone, even masked) form one **relay zone**, which plays on
   * the host's wavefront shifted as a whole: its average at the plateau (or at its own front when that
   * is earlier), and later only as far as its members' windows need, up to `relayMaxDelayNanos`. One
   * consistent cone per zone, so listeners downstream hear its speakers together, while the delay waves
   * from zone to zone around the plateau instead of growing with the distance. Any other component
   * stops following the wavefront at `relayMaxDelayNanos`. Relative delays within a component stay the
   * solve's; windows may still push a component later.
   */
  #anchorTargets(
    participants: readonly Member[],
    hints: ReadonlyMap<number, WavefrontHint>,
    observations: readonly WeightedObservation[],
    rows: readonly GraphRow[],
    withHost: ReadonlySet<number>,
    size: number,
    plateau: number,
    out: ReadonlySet<number>,
  ): Map<number, number> {
    const { relay, relayMaxDelayNanos, relayZoneRelevance, sigmaFloorNanos } = this.#options;
    const speakers = [...hints.keys()].filter((index) => !withHost.has(index) && !out.has(index));
    if (!relay) {
      return new Map(speakers.map((index) => [index, hints.get(index)!.delayNanos]));
    }
    const label = componentLabels(size, rows);
    const parent = new Map(speakers.map((index) => [index, index]));
    const find = (index: number): number => {
      while (parent.get(index) !== index) index = parent.get(index)!;
      return index;
    };
    const union = (a: number, b: number) => parent.set(find(a), find(b));
    const firstOf = new Map<number, number>();
    for (const index of speakers) {
      const first = firstOf.get(label[index]!);
      if (first === undefined) firstOf.set(label[index]!, index);
      else union(index, first);
    }
    for (const observation of observations) {
      const { emitter, reporter } = observation;
      if (
        emitter !== reporter && observation.playing && observation.relevance >= relayZoneRelevance &&
        parent.has(emitter) && parent.has(reporter) && hints.get(emitter)!.faint && hints.get(reporter)!.faint
      ) {
        union(emitter, reporter);
      }
    }
    const zones = new Map<number, number[]>();
    for (const index of speakers) zones.set(find(index), [...(zones.get(find(index)) ?? []), index]);
    const targets = new Map<number, number>();
    for (const members of zones.values()) {
      const faint = members.every((index) => hints.get(index)!.faint);
      const weightOf = (index: number) => 1 / (hints.get(index)!.sigmaNanos ** 2 + sigmaFloorNanos ** 2);
      // Members that heard no host at all have no front: they only join the zone's anchor.
      const timed = members.filter((index) => Number.isFinite(hints.get(index)!.delayNanos));
      const front = timed.length === 0 ? Number.POSITIVE_INFINITY
        : timed.reduce((sum, index) => sum + weightOf(index) * hints.get(index)!.delayNanos, 0) / timed.reduce((sum, index) => sum + weightOf(index), 0);
      let anchor = Math.min(front, faint ? plateau : relayMaxDelayNanos);
      if (faint && Number.isFinite(front)) {
        // As late as the members' windows need, as long as the zone's latest stays under the maximum.
        const lo = Math.max(...timed.map((index) => participants[index]!.report!.delayWindow.minNanos - (hints.get(index)!.delayNanos - front)));
        const hi = Math.min(...timed.map((index) => Math.max(relayMaxDelayNanos, participants[index]!.report!.delayWindow.minNanos) - (hints.get(index)!.delayNanos - front)));
        anchor = Math.min(Math.max(anchor, Math.min(lo, hi)), Math.max(lo, hi));
      }
      for (const index of members) {
        const hint = hints.get(index)!.delayNanos;
        targets.set(index, Number.isFinite(hint) && Number.isFinite(front) ? hint + anchor - front : anchor);
      }
    }
    return targets;
  }

  /**
   * Where a speaker alone in its component plays (§9.4 step 9, P2P §57). On the host's wavefront when
   * that fits its window; with the relay field at its `target` (`#anchorTargets`): a speaker hearing the
   * host faint at its target or its window minimum if that is later (a faint host's late copy is
   * harmless, so it is never `late`), at most `relayMaxDelayNanos` unless its window starts later; any
   * other at most `relayMaxDelayNanos`, or at its window minimum when that is later, never after its
   * wavefront. It is `relay` when that is off its wavefront by more than the lead cap.
   */
  #lone(member: Member, hint: WavefrontHint | undefined, target: number | undefined): LonePlay {
    if (!hint) {
      return { state: 'unmeasured' };
    }
    const { relay, relayMaxDelayNanos, wavefrontMaxLeadNanos } = this.#options;
    const window = member.report!.delayWindow;
    let delay = hint.delayNanos;
    if (relay) {
      const anchored = target ?? hint.delayNanos;
      delay = hint.faint
        ? Math.min(Math.max(anchored, window.minNanos), Math.max(relayMaxDelayNanos, window.minNanos))
        : Math.min(hint.delayNanos, Math.max(anchored, window.minNanos));
    }
    if (delay < window.minNanos) {
      return { state: 'late' };
    }
    if (delay > window.maxNanos) {
      return { state: 'infeasible' };
    }
    return { state: Math.abs(delay - hint.delayNanos) > wavefrontMaxLeadNanos ? 'relay' : 'wavefront', delayNanos: delay };
  }

  /**
   * The delay every playing speaker outside the host's component gets this pass (lone speakers from
   * `#lone`, the others from the solve), and which of them relay: lone speakers in the `relay` state,
   * and every speaker of a component whose delays are off a member's wavefront by more than the lead cap.
   */
  #played(
    participants: readonly Member[],
    solved: GraphSolution,
    delays: ReadonlyArray<number | undefined>,
    hints: ReadonlyMap<number, WavefrontHint>,
    targets: ReadonlyMap<number, number>,
    hostIndex: number,
    out: ReadonlySet<number>,
  ): { delays: Map<number, number>; relayed: Set<number> } {
    const played = new Map<number, number>();
    const relayed = new Set<number>();
    const hostComponent = hostIndex >= 0 ? solved.componentOf[hostIndex] : undefined;
    const speakersIn = new Map<number, number>();
    participants.forEach((_, index) => speakersIn.set(solved.componentOf[index]!, (speakersIn.get(solved.componentOf[index]!) ?? 0) + 1));
    const relayedComponents = new Set<number>();
    const members: number[] = [];
    participants.forEach((member, index) => {
      const component = solved.componentOf[index]!;
      if (member.role === 'host' || out.has(index) || component === hostComponent) {
        return;
      }
      if (solved.components[component]!.status === 'isolated' || speakersIn.get(component) === 1) {
        const lone = this.#lone(member, hints.get(index), targets.get(index));
        if (lone.delayNanos !== undefined) {
          played.set(index, lone.delayNanos);
          if (lone.state === 'relay') relayed.add(index);
        }
        return;
      }
      const delay = delays[index];
      if (delay === undefined) {
        return;
      }
      played.set(index, delay);
      members.push(index);
      const hint = hints.get(index);
      if (this.#options.relay && hint && Math.abs(delay - hint.delayNanos) > this.#options.wavefrontMaxLeadNanos) {
        relayedComponents.add(component);
      }
    });
    for (const index of members) {
      if (relayedComponents.has(solved.componentOf[index]!)) relayed.add(index);
    }
    return { delays: played, relayed };
  }

  /**
   * The relay guard (P2P §57.3): a relayed speaker is off the host's front, so wherever it is heard and
   * the host is still audible there (not faint, yet masked, so §9's pairs do not see it), and the two
   * certainly miss each other, that band of the speaker is cut until the host masks it there. Bands the
   * host no longer reaches (the treble it lost to the air far out) keep playing. A cut below −24 dB mutes
   * the band; the speaker's last band stays at −24 dB, lowered rather than silenced.
   */
  #guard(
    relayed: ReadonlySet<number>,
    delays: ReadonlyMap<number, number>,
    observations: readonly WeightedObservation[],
    gains: Gains,
    effective: Gains,
    hostIndex: number,
    hostDelay: number,
    attenuable: (index: number) => boolean,
  ): boolean {
    if (hostIndex < 0 || relayed.size === 0) {
      return false;
    }
    const { kappa, toleranceNanos, relayFaintRelevance, minRelevance, maskMarginDb } = this.#options;
    const hostAt = new Map<number, WeightedObservation>();
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (observation.emitter === hostIndex) hostAt.set(observation.point, observation);
      if (observation.playing && observation.effective > 0) addToIndex(byPoint, observation.point, observation);
    }
    const target = minRelevance * 10 ** (-maskMarginDb / 20);
    const cuts = new Map<string, Cut>();
    for (const observation of observations) {
      const delay = delays.get(observation.emitter);
      const heard = hostAt.get(observation.point);
      if (
        delay === undefined ||
        !relayed.has(observation.emitter) ||
        !observation.counts ||
        !attenuable(observation.emitter) ||
        !heard ||
        heard.relevance < relayFaintRelevance ||
        heard.counts
      ) {
        continue;
      }
      const miss =
        Math.abs(delay + observation.propagationNanos - (hostDelay + heard.propagationNanos)) -
        kappa * Math.hypot(observation.sigmaNanos, heard.sigmaNanos) -
        toleranceNanos;
      if (miss <= 0) {
        continue;
      }
      const others = Math.max(0, ...byPoint.get(observation.point)!.filter((o) => o.emitter !== observation.emitter).map((o) => o.relevance * effective[o.emitter]![o.band]!));
      recordCut(cuts, observation.emitter, observation.band, Math.min(gains[observation.emitter]![observation.band]!, (target * others) / observation.relevance));
    }
    return applyCuts(cuts.values(), gains, true);
  }

  /**
   * Thinning by level (P2P §57.4): the worst speaker of an incoherent component is lowered, in every
   * band where it fails a pair, until it is masked at each failing point (its own microphone included:
   * its listeners then hear the neighbour it conflicted with). It keeps playing; its last band stays at
   * −24 dB. Returns the speakers whose gains came down.
   */
  #lowerWorst(
    worst: readonly number[],
    violationsBySpeaker: ReadonlyMap<number, readonly Violation[]>,
    observations: readonly WeightedObservation[],
    gains: Gains,
  ): number[] {
    const { minRelevance, maskMarginDb } = this.#options;
    const target = minRelevance * 10 ** (-maskMarginDb / 20);
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (observation.playing && observation.effective > 0) addToIndex(byPoint, observation.point, observation);
    }
    return worst.filter((index) => {
      const cuts = new Map<string, Cut>();
      for (const violation of violationsBySpeaker.get(index)!) {
        const mine = violation.first.emitter === index ? violation.first : violation.second;
        let others = 0;
        for (const observation of byPoint.get(violation.point) ?? []) {
          if (observation.emitter !== index) {
            others = Math.max(others, observation.relevance * gains[observation.emitter]![observation.band]!);
          }
        }
        recordCut(cuts, index, violation.band, Math.min(gains[index]![violation.band]!, (target * others) / mine.relevance));
      }
      return applyCuts(cuts.values(), gains, true);
    });
  }

  /**
   * The listening points of level regulation (§9.4 step 10), with absolute energies (10^(L/10), L in dB
   * SPL) per contributor, from the reports that carry band levels. For a playing speaker's microphone:
   * its **zone's edge** (every arrival there referred from the microphone to the edge of the speaker's
   * zone, `zoneRadii`: spreading over √(d² + r²) instead of d, each distance from its propagation time,
   * so its own loudspeaker and its group's fall by about 20·log10(r) and far sources barely change),
   * held to the party level, and the microphone itself under the hearing ceiling. A silent member's
   * microphone (a listener, a late or waiting speaker) is a listener's point held to the party level.
   */
  #levelPoints(participants: readonly Member[], all: readonly Observation[], silent: ReadonlySet<number>): RawLevelPoint[] {
    const { levelGroupM, levelZoneMaxM } = this.#options;
    const plays = (index: number) => !silent.has(index) && participants[index]!.role !== 'host' && participants[index]!.report!.bands.some(Boolean);
    // Each playing speaker's nearest playing neighbour outside its group, heard either way.
    const nearest = participants.map(() => Number.POSITIVE_INFINITY);
    for (const observation of all) {
      const { emitter, reporter } = observation;
      if (emitter === reporter || !plays(emitter) || !plays(reporter)) continue;
      const distance = (observation.propagationNanos * NOMINAL_SPEED_OF_SOUND) / 1e9;
      if (distance <= levelGroupM) continue;
      nearest[emitter] = Math.min(nearest[emitter]!, distance);
      nearest[reporter] = Math.min(nearest[reporter]!, distance);
    }
    const radius = nearest.map((distance) => Math.min(levelZoneMaxM, Math.max(levelGroupM / 2, distance / 2)));
    const points = new Map<string, RawLevelPoint>();
    const at = (key: string, band: number, kind: RawLevelPoint['kind'], radiusM: number, reporter: number) => {
      let point = points.get(key);
      if (!point) {
        point = { band, kind, reporter, radiusM, terms: [] };
        points.set(key, point);
      }
      return point;
    };
    for (const observation of all) {
      const { emitter, reporter, band } = observation;
      const reference = participants[reporter]!.report!.bandLevelDb?.[band];
      if (typeof reference !== 'number' || silent.has(emitter) || participants[reporter]!.role === 'host') continue;
      const energy = 10 ** (reference / 10) * observation.relevance ** 2;
      const distanceM = (observation.propagationNanos * NOMINAL_SPEED_OF_SOUND) / 1e9;
      const term = { index: emitter, energy, propagationNanos: observation.propagationNanos, distanceM };
      if (plays(reporter)) {
        const distance = Math.max(1, distanceM);
        const r = radius[reporter]!;
        at(`e${observation.point}`, band, 'edge', r, reporter).terms.push({ ...term, energy: (energy * distance * distance) / (distance * distance + r * r) });
        at(`m${observation.point}`, band, 'ceiling', 0, reporter).terms.push(term);
      } else {
        at(`m${observation.point}`, band, 'listener', 0, reporter).terms.push(term);
      }
    }
    return [...points.values()];
  }

  /**
   * The party level (§9.4 step 10), dB SPL per band at a zone's edge: `levelTargetDb`, or the
   * `levelTargetQuantile` over the playing speakers of their own level at their zone's edge in bands 2
   * and 3 at neutral gains (the typical speaker's reach: louder ones come down to it), within
   * [`levelFloorDb`, `levelCeilingDb` − `levelToleranceDb`]. Undefined when no report carries band
   * levels: nothing is regulated.
   */
  #partyLevel(participants: readonly Member[], all: readonly Observation[], silent: ReadonlySet<number>): number | undefined {
    const { levelTargetDb, levelTargetQuantile, levelFloorDb, levelCeilingDb, levelToleranceDb } = this.#options;
    if (!participants.some((member) => member.report!.bandLevelDb?.some((level) => typeof level === 'number'))) return undefined;
    if (levelTargetDb !== undefined) return levelTargetDb;
    const edges = this.#levelPoints(participants, all, silent)
      .filter((point) => point.kind === 'edge' && (point.band === 2 || point.band === 3))
      .flatMap((point) => point.terms.filter((term) => term.index === point.reporter).map((term) => 10 * Math.log10(term.energy)));
    const level = quantileOf(edges, levelTargetQuantile);
    return level === undefined ? undefined : Math.min(levelCeilingDb - levelToleranceDb, Math.max(levelFloorDb, level));
  }

  /**
   * Level regulation (§9.4 step 10, P2P §19–§23) over `#levelPoints`: zone edges and silent listeners'
   * microphones held to the party level (`levelToleranceDb` over, `levelCoverageDb` under, the latter
   * weighted `levelCoverageWeight`), every microphone under `levelCeilingDb`. The host's and held
   * members' energy is fixed; every other playing speaker's band moves between −24 dB and its cap
   * (`regulateLevels`). Returns dB per participant and band.
   */
  #regulate(
    participants: readonly Member[],
    all: readonly Observation[],
    caps: Gains,
    silent: ReadonlySet<number>,
    attenuable: (index: number) => boolean,
    partyLevel: number,
    start: number[][] | undefined,
  ): number[][] {
    const options = this.#options;
    const variable = (index: number, band: number) => attenuable(index) && !silent.has(index) && caps[index]![band]! > 0;
    const scale = 10 ** (-partyLevel / 10);
    const points = this.#levelPoints(participants, all, silent).map((raw): LevelPoint => {
      // The hearing ceiling weighs ten party levels: it holds against a cut's restraint.
      const point: LevelPoint = raw.kind === 'ceiling'
        ? { band: raw.band, overDb: options.levelCeilingDb - partyLevel, underDb: Number.POSITIVE_INFINITY, underWeight: 0, weight: 10, fixed: 0, terms: [] }
        : { band: raw.band, overDb: options.levelToleranceDb, underDb: raw.kind === 'edge' ? options.levelCoverageDb : Number.POSITIVE_INFINITY, underWeight: options.levelCoverageWeight, weight: 1, fixed: 0, terms: [] };
      for (const term of raw.terms) {
        const cap = caps[term.index]![raw.band]!;
        if (variable(term.index, raw.band)) point.terms.push({ index: term.index, energy: term.energy * scale });
        else point.fixed += term.energy * scale * cap * cap;
      }
      return point;
    });
    return regulateLevels(points, caps, variable, { smoothing: options.levelSmoothing, restraint: options.levelRestraint, sweeps: 200 }, start);
  }

  /**
   * The regulated gains (§9.4 step 10): `#regulate` from the caps timing left, then checked like step 5
   * with the delays timing chose. A regulated cut can unmask an arrival that the loudest contributor at
   * a point masked there (it came down). Where such a pair fails, the arrivals other than that loudest
   * one come down with it in that band until masked again (`maskMarginDb` under `minRelevance`): what a
   * speaker masked stays masked, so regulation lowers the level without adding echoes. One that cannot
   * come down (the host, a held member, or already at −24 dB) raises the loudest one back instead,
   * towards its cap. Without a fix in sight the caps stand: at the caps every pair passed.
   */
  #regulated(
    participants: readonly Member[],
    all: readonly Observation[],
    caps: Gains,
    silent: ReadonlySet<number>,
    thinned: ReadonlySet<number>,
    attenuable: (index: number) => boolean,
    partyLevel: number,
    componentOf: readonly number[],
    delays: ReadonlyArray<number | undefined>,
    planned: ReadonlyMap<number, number>,
  ): Gains {
    const { minRelevance, maskMarginDb, levelEchoGuard, levelEchoMarginDb, levelEchoNanos } = this.#options;
    const db = this.#regulate(participants, all, caps, silent, attenuable, partyLevel, undefined);
    if (levelEchoGuard) {
      const edges: EdgePoint[] = this.#levelPoints(participants, all, silent)
        .filter((point) => point.kind === 'edge')
        .map((point) => ({
          band: point.band,
          radiusM: point.radiusM,
          sources: point.terms.filter((term) => planned.has(term.index))
            .map((term) => ({ index: term.index, energy: term.energy, arrivalNanos: planned.get(term.index)! + term.propagationNanos, distanceM: term.distanceM })),
        }));
      edgeEchoGuard(edges, db, (index, band) => attenuable(index) && !silent.has(index) && caps[index]![band]! > 0, {
        marginDb: levelEchoMarginDb, echoNanos: levelEchoNanos, speedOfSound: NOMINAL_SPEED_OF_SOUND,
      });
    }
    const gains: Gains = db.map((row, index) => row.map((value, band) => (!(caps[index]![band]! > 0) ? caps[index]![band]! : value === Number.NEGATIVE_INFINITY ? 0 : Math.min(caps[index]![band]!, linearGain(value)))));
    const masked = minRelevance * 10 ** (-maskMarginDb / 20);
    const loudestAtCaps = new Map<number, WeightedObservation>();
    for (const observation of this.#weighted(all, caps, silent, thinned)) {
      const current = loudestAtCaps.get(observation.point);
      if (observation.playing && (!current || observation.relevance * caps[observation.emitter]![observation.band]! > current.relevance * caps[current.emitter]![current.band]!)) {
        loudestAtCaps.set(observation.point, observation);
      }
    }
    // Raised to keep an arrival masked: never lowered again, so the checks cannot undo each other.
    const pinned = new Set<string>();
    for (let round = 0; round < 4 * participants.length + 16; round++) {
      const coherence = this.#coherence(this.#weighted(all, gains, silent, thinned), componentOf, delays);
      if (coherence.violations.length === 0) return gains;
      let changed = false;
      for (const violation of coherence.violations) {
        const dominant = loudestAtCaps.get(violation.point);
        if (!dominant) continue;
        const { emitter, band } = dominant;
        for (const entry of [violation.first, violation.second]) {
          if (entry.emitter === emitter) continue;
          const wanted = (masked * dominant.relevance * gains[emitter]![band]!) / entry.relevance;
          const current = gains[entry.emitter]![band]!;
          if (!(wanted < current)) continue;
          const lowerable = attenuable(entry.emitter) && !pinned.has(`${entry.emitter}:${band}`);
          if (lowerable && wanted >= FLOOR_GAIN) {
            gains[entry.emitter]![band] = wanted;
            changed = true;
            continue;
          }
          // It cannot come down that far: down to the floor if it may, and the loudest back up until
          // it masks it there (at most to its cap, where every pair passed).
          if (lowerable && current > FLOOR_GAIN) {
            gains[entry.emitter]![band] = FLOOR_GAIN;
            changed = true;
          }
          const raisedTo = Math.min(caps[emitter]![band]!, ((entry.relevance * gains[entry.emitter]![band]!) / (masked * dominant.relevance)) * (1 + 1e-9));
          pinned.add(`${emitter}:${band}`);
          if (raisedTo > gains[emitter]![band]!) {
            gains[emitter]![band] = raisedTo;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    return caps.map((row) => [...row]);
  }

  /**
   * The host's delay this solve (§10.7). Held in a transition: its plan. Without a look-ahead (its window
   * a single instant, or the option off): its previous plan or its window minimum, as before. Otherwise
   * the DJ zone's look-ahead: for every speaker that hears the host at its own microphone (not faint),
   * the host delay its delivery needs to meet the host's sound there (its window minimum − the host's
   * time to its microphone + its own loudspeaker's); of those within the host's window, the smallest
   * delay that lets `hostLookaheadCoverage` of them play. It comes down only by more than the deadband.
   */
  #hostDelay(participants: readonly Member[], all: readonly Observation[], hostIndex: number, node: GraphNode): number {
    const options = this.#options;
    const host = participants[hostIndex]!;
    const window = host.report!.delayWindow;
    if (node.fixed !== undefined) return node.fixed;
    const previous = host.plan && host.rejection?.version !== host.plan.version ? host.plan.delayNanos : undefined;
    if (!options.hostLookahead || window.maxNanos <= window.minNanos) {
      return previous ?? window.minNanos;
    }
    // Each speaker's own front: the host's arrival at its microphone less its own loudspeaker's, in the
    // most precise band where it hears the host.
    const hostAt = new Map<number, Observation>();
    const selfAt = new Map<string, Observation>();
    for (const observation of all) {
      if (observation.reporter === hostIndex) continue;
      if (observation.emitter === hostIndex && observation.relevance >= options.relayFaintRelevance) {
        const best = hostAt.get(observation.reporter);
        if (!best || observation.sigmaNanos < best.sigmaNanos) hostAt.set(observation.reporter, observation);
      } else if (observation.emitter === observation.reporter) {
        selfAt.set(`${observation.reporter}:${observation.band}`, observation);
      }
    }
    const needs: number[] = [];
    for (const [index, heard] of hostAt) {
      const report = participants[index]!.report!;
      if (participants[index]!.role === 'host' || !report.bands.some(Boolean) || report.delayWindow.minNanos >= report.delayWindow.maxNanos) continue;
      const self = selfAt.get(`${index}:${heard.band}`)?.propagationNanos ?? 0;
      const need = report.delayWindow.minNanos - (heard.propagationNanos - self);
      if (need > window.minNanos && need <= window.maxNanos) needs.push(need);
    }
    needs.sort((a, b) => a - b);
    let delay = needs.length > 0 ? Math.ceil(needs[Math.max(0, Math.ceil(options.hostLookaheadCoverage * needs.length) - 1)]!) : window.minNanos;
    if (previous !== undefined && previous >= delay && previous <= window.maxNanos && previous - delay < options.hostLookaheadDeadbandNanos) {
      delay = previous;
    }
    return delay;
  }

  #node(member: Member, nowNanos: number): GraphNode {
    const window = member.report!.delayWindow;
    // With the relay field no speaker plays later than `relayMaxDelayNanos` (or its window minimum when
    // that is later): past it, a pair with the host fails and is equalized per band (P2P §57.3).
    const max = this.#options.relay && member.role === 'speaker'
      ? Math.min(window.maxNanos, Math.max(this.#options.relayMaxDelayNanos, window.minNanos))
      : window.maxNanos;
    const node: GraphNode = { min: window.minNanos, max };
    const plan = member.plan;
    if (!plan || member.rejection?.version === plan.version) {
      return node;
    }
    const inWindow = plan.delayNanos >= window.minNanos && plan.delayNanos <= max;
    if (inWindow && nowNanos < member.holdUntil) {
      node.fixed = plan.delayNanos;
    } else if (member.ackedVersion >= plan.version) {
      node.prior = plan.delayNanos;
    }
    return node;
  }

  /** Rounded delay to publish; a change within the deadband keeps the planned delay if it still fits. */
  #published(member: Member, value: number): number {
    const rounded = roundHalfAwayFromZero(value) || 0;
    const planned = member.plan?.delayNanos;
    const window = member.report!.delayWindow;
    const keep =
      planned !== undefined &&
      Math.abs(rounded - planned) < this.#options.deadbandNanos &&
      planned >= window.minNanos &&
      planned <= window.maxNanos;
    return keep ? planned : rounded;
  }

  /**
   * Pairwise arrival check at every point (§9.4 step 5), over the observations that count. Two precise
   * arrivals must agree within ε_t with their uncertainty margin. A pair with an imprecise arrival (a
   * guard) is incoherent only when it certainly misses: |Δt| − κσ > ε_t (an echo a coarse observation
   * still proves).
   */
  #coherence(observations: readonly WeightedObservation[], componentOf: readonly number[], delays: ReadonlyArray<number | undefined>): Coherence {
    const { kappa, toleranceNanos } = this.#options;
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (observation.counts && delays[observation.emitter] !== undefined) {
        addToIndex(byPoint, observation.point, observation);
      }
    }
    const violation = new Map<number, number>();
    const violations: Violation[] = [];
    const incoherent = new Set<number>();
    const spreadByComponent = new Map<number, number>();
    for (const list of byPoint.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const first = list[i]!;
          const second = list[j]!;
          const difference = Math.abs(
            delays[first.emitter]! + first.propagationNanos - (delays[second.emitter]! + second.propagationNanos),
          );
          const margin = kappa * Math.hypot(first.sigmaNanos, second.sigmaNanos);
          const precise = first.precise && second.precise;
          const excess = precise ? difference + margin - toleranceNanos : difference - margin - toleranceNanos;
          const component = componentOf[first.emitter]!;
          if (precise) {
            spreadByComponent.set(component, Math.max(spreadByComponent.get(component) ?? 0, difference));
          }
          if (excess > 0) {
            incoherent.add(component);
            incoherent.add(componentOf[second.emitter]!);
            violation.set(first.emitter, Math.max(violation.get(first.emitter) ?? 0, excess));
            violation.set(second.emitter, Math.max(violation.get(second.emitter) ?? 0, excess));
            violations.push({ point: first.point, band: first.band, first, second });
          }
        }
      }
    }
    let maxAlignedSpread: number | null = null;
    for (const [component, spread] of spreadByComponent) {
      if (!incoherent.has(component)) {
        maxAlignedSpread = Math.max(maxAlignedSpread ?? 0, spread);
      }
    }
    return { violation, violations, incoherent, maxAlignedSpread };
  }

  /**
   * Per incoherent component, the excludable speaker with the largest violation; ties go to the most
   * recent joiner. Components are independent, so each loses its worst speaker in the same pass.
   */
  /**
   * The worst speaker of each incoherent component, by its largest pair violation. With `separate`, also
   * the worst of every other conflict in the component that shares no speaker and no point with those
   * already chosen (so a party of many independent conflicts is lowered in parallel, P2P §57.4); a
   * component with one conflict gives the same single speaker either way. Worst first per component.
   */
  #worstSpeakers(
    participants: readonly Member[],
    nodes: readonly GraphNode[],
    componentOf: readonly number[],
    coherence: Coherence,
    violationsBySpeaker: ReadonlyMap<number, readonly Violation[]>,
    out: ReadonlySet<number>,
    separate: boolean,
  ): number[] {
    const candidates = participants
      .map((member, index) => ({ member, index, violation: coherence.violation.get(index) ?? 0 }))
      .filter(({ member, index, violation }) =>
        member.role !== 'host' && nodes[index]!.fixed === undefined && !out.has(index) &&
        coherence.incoherent.has(componentOf[index]!) && violation > 0)
      // Ties go to the later member, as a single pick per component always did.
      .sort((a, b) => b.violation - a.violation || b.index - a.index);
    const chosen: number[] = [];
    const first = new Set<number>();
    // What each chosen conflict touches: its speakers and its points.
    const speakers = new Set<number>();
    const points = new Set<number>();
    for (const { index } of candidates) {
      const component = componentOf[index]!;
      if (!first.has(component)) {
        first.add(component);
      } else if (!separate || speakers.has(index)) {
        continue;
      }
      const mine = violationsBySpeaker.get(index)!;
      const overlaps = mine.some((entry) => points.has(entry.point) || speakers.has(entry.first.emitter) || speakers.has(entry.second.emitter));
      if (overlaps && chosen.some((other) => componentOf[other] === component)) continue;
      chosen.push(index);
      speakers.add(index);
      for (const entry of mine) {
        points.add(entry.point);
        speakers.add(entry.first.emitter);
        speakers.add(entry.second.emitter);
      }
    }
    return chosen;
  }
}

interface Coherence {
  /** Largest pair violation per speaker index. */
  violation: Map<number, number>;
  /** Every incoherent pair, for equalization. */
  violations: Violation[];
  /** Components with at least one violating pair. */
  incoherent: Set<number>;
  maxAlignedSpread: number | null;
}

/** A listening point of level regulation before it is scaled to the party level (`#levelPoints`). */
interface RawLevelPoint {
  band: number;
  /** A playing speaker's zone edge, the hearing ceiling at a microphone, or a silent listener's microphone. */
  kind: 'edge' | 'ceiling' | 'listener';
  /** Whose microphone it is (participant index). */
  reporter: number;
  /** The zone's radius (edges), metres. */
  radiusM: number;
  terms: Array<{ index: number; energy: number; propagationNanos: number; distanceM: number }>;
}

/** Distances from propagation times, for the spreading of level regulation only (m/s; nothing is timed with it). */
const NOMINAL_SPEED_OF_SOUND = 343;

/** A band cut: the linear gain one speaker's band should come down to. */
interface Cut {
  emitter: number;
  band: number;
  gain: number;
}

function addToIndex<T>(index: Map<number, T[]>, key: number, entry: T): void {
  const entries = index.get(key);
  if (entries) entries.push(entry);
  else index.set(key, [entry]);
}

/** Keeps the deepest cut per (speaker, band). */
function recordCut(cuts: Map<string, Cut>, emitter: number, band: number, gain: number): void {
  const key = `${emitter}:${band}`;
  const current = cuts.get(key);
  if (!current || gain < current.gain) {
    cuts.set(key, { emitter, band, gain });
  }
}

/** The −24 dB floor as a linear gain, a hair above so that it rounds to −24.0 dB, never below. */
const FLOOR_GAIN = 10 ** (MINIMUM_BAND_GAIN_DB / 20) * (1 + 1e-6);

/** A regulated gain in dB as a linear gain; at the floor, `FLOOR_GAIN` (it publishes as −24.0, not muted). */
function linearGain(db: number): number {
  return db <= MINIMUM_BAND_GAIN_DB + 1e-6 ? FLOOR_GAIN : 10 ** (db / 20);
}

/**
 * Applies cuts: a gain only ever comes down. Below the −24 dB floor a band is muted as long as the
 * speaker keeps another; its last band is left alone, or, with `floorLast`, lowered to the floor (the
 * speaker is lowered, not silenced). Returns whether any gain came down.
 */
function applyCuts(cuts: Iterable<Cut>, gains: Gains, floorLast: boolean): boolean {
  let changed = false;
  for (const { emitter, band, gain } of cuts) {
    const current = gains[emitter]![band]!;
    const db = gainDb(gain);
    if (db === null) {
      const keepsAnother = gains[emitter]!.some((value, other) => other !== band && value > 0);
      if (keepsAnother && current > 0) {
        gains[emitter]![band] = 0;
        changed = true;
      } else if (!keepsAnother && floorLast && current > FLOOR_GAIN) {
        gains[emitter]![band] = FLOOR_GAIN;
        changed = true;
      }
    } else if (10 ** (db / 20) < current) {
      gains[emitter]![band] = 10 ** (db / 20);
      changed = true;
    }
  }
  return changed;
}

/** Connected-component label of every node under `rows` (union-find). */
function componentLabels(size: number, rows: readonly GraphRow[]): number[] {
  const parent = Array.from({ length: size }, (_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  for (const row of rows) {
    if (row.weight > 0 && row.a < size && row.b < size) parent[find(row.a)] = find(row.b);
  }
  return parent.map((_, index) => find(index));
}

/** Nodes that `rows` connect to `start` (none when `start` is negative). */
function connectedTo(start: number, size: number, rows: readonly GraphRow[]): Set<number> {
  const reached = new Set<number>();
  if (start < 0) {
    return reached;
  }
  const neighbours = Array.from({ length: size }, () => [] as number[]);
  for (const row of rows) {
    // As the solver: a row without weight connects nothing.
    if (!(row.weight > 0)) continue;
    neighbours[row.a]?.push(row.b);
    neighbours[row.b]?.push(row.a);
  }
  const queue = [start];
  reached.add(start);
  while (queue.length > 0) {
    for (const next of neighbours[queue.pop()!]!) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }
  return reached;
}

/**
 * A linear band gain as a plan's dB value: rounded down to 0.1 dB (never louder than computed), 0 at or
 * above neutral, null (muted) below the −24 dB floor or at 0.
 */
function gainDb(linear: number): number | null {
  if (!(linear > 0)) {
    return null;
  }
  const db = Math.floor(20 * Math.log10(linear) * 10 + 1e-9) / 10;
  if (db >= 0) {
    return 0;
  }
  return db < MINIMUM_BAND_GAIN_DB ? null : db;
}

function sameEntry(plan: SpeakerPlan, entry: Omit<SpeakerPlan, 'version'>): boolean {
  return (
    plan.delayNanos === entry.delayNanos &&
    plan.bandGainDb.every((gain, band) => gain === entry.bandGainDb[band]) &&
    plan.bandDelayNanos.every((delay, band) => delay === entry.bandDelayNanos[band]) &&
    sameNumbers(plan.channelGain, entry.channelGain) &&
    sameNumbers(plan.channelDelayNanos, entry.channelDelayNanos)
  );
}

function sameNumbers(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => value === b[index]));
}
