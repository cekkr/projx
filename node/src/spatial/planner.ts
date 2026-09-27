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

import { BAND_COUNT, MINIMUM_BAND_GAIN_DB, neutralBandControls, roundHalfAwayFromZero } from './bands.ts';
import { solveDifferenceGraph, type GraphNode, type GraphRow, type GraphSolution } from './graph.ts';
import type { AcousticAck, AcousticReport, SpeakerPlan } from './messages.ts';
import { DEFAULT_TRANSITION_LIMITS, minimumTransitionNanos, type TransitionLimits } from './transition.ts';

export type MemberRole = 'host' | 'speaker';

export type AlignmentState =
  | 'waiting'
  | 'unmeasured'
  | 'aligned'
  | 'wavefront'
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
  /** Version of the last plan entry sent to this member (0 = none). */
  planVersion: number;
  ackedVersion: number;
  /** Rejection code of the last plan entry, when rejected. */
  reason: string | null;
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
  maxExclusions: number;
  /**
   * Largest uncertainty of a masked observation of the host that still places a speaker on the host's
   * wavefront (docs/PROTOCOL.md §10.3). Masked, so not heard together: a few milliseconds are harmless.
   */
  wavefrontMaxSigmaNanos: number;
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
  wavefrontMaxSigmaNanos: 10_000_000,
  wavefrontMaxLeadNanos: 20_000_000,
  minRelevance: 0.25,
  equalize: true,
  maskMarginDb: 1,
  intruderMarginDb: 3,
  transition: DEFAULT_TRANSITION_LIMITS,
};

interface Member {
  readonly peerId: string;
  readonly role: MemberRole;
  report: AcousticReport | undefined;
  reportedAt: number;
  plan: SpeakerPlan | undefined;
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
  #changedAt = -Infinity;
  #solvedAt = -Infinity;
  #maxArrivalSpread: number | null = null;

  constructor(options: Partial<PlannerOptions> = {}) {
    this.#options = { ...DEFAULT_PLANNER_OPTIONS, ...options };
  }

  get planVersion(): number {
    return this.#version;
  }

  addMember(peerId: string, role: MemberRole): void {
    if (!this.#members.has(peerId)) {
      this.#members.set(peerId, {
        peerId,
        role,
        report: undefined,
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
    return Math.max(this.#changedAt + this.#options.debounceNanos, this.#solvedAt + this.#options.minIntervalNanos);
  }

  /** Solves the current reports; returns the plan entries to send (empty when nothing changed). */
  solve(nowNanos: number): Map<string, SpeakerPlan> {
    const options = this.#options;
    this.#dirty = false;
    this.#solvedAt = nowNanos;

    const participants = [...this.#members.values()].filter((member) => member.report !== undefined);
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

    // Speakers that would have to play earlier than their window allows (§10.2: delivery cannot keep
    // up with the wavefront there). They leave together, and do not count as exclusions.
    const late = new Set<number>();
    const excluded = new Set<number>();
    const out = new Set<number>();
    // Speakers that will get no plan for want of an appointment (adrift components, lone speakers
    // without a front in their window): silent, so they neither constrain nor mask anyone.
    const quiet = new Set<number>();
    // Exclusions are limited per component as first connected, so thinning one crowd leaves the
    // others their own budget.
    let origin: readonly number[] | undefined;
    const exclusionsIn = new Map<number, number>();
    let solution: GraphSolution;
    let delays: Array<number | undefined>;
    let coherence: Coherence;
    let wavefront: Map<number, WavefrontHint>;
    for (let pass = 0; ; pass++) {
      const observations = this.#weighted(all, gains, new Set([...out, ...quiet]));
      wavefront = this.#wavefrontHints(participants, observations);
      const rows: GraphRow[] = observations
        .filter((observation) => observation.weight > 0)
        // Band corrections are always zero in plans for now (§9.2), so ε drops out of the target.
        .map((observation) => ({ a: observation.emitter, b: observation.point, target: -observation.propagationNanos, weight: observation.weight }));
      // The wavefront anchors only components the host is not in; the host anchors its own.
      const withHost = connectedTo(hostIndex, nodes.length, rows);
      participants.forEach((_, index) => {
        const hint = wavefront.get(index);
        const node = nodes[index]!;
        if (hint && !withHost.has(index)) {
          node.target = hint.delayNanos;
          node.targetWeight = 1 / (hint.sigmaNanos ** 2 + options.sigmaFloorNanos ** 2);
        } else {
          delete node.target;
          delete node.targetWeight;
        }
      });
      solution = solveDifferenceGraph(nodes, rows);
      const solved = solution;
      origin ??= solved.componentOf;
      delays = participants.map((member, index) => {
        const component = solved.components[solved.componentOf[index]!]!;
        return component.status === 'solved' ? this.#published(member, solved.values[index]!) : undefined;
      });
      const silent = this.#silent(participants, solved, wavefront, hostIndex, out);
      if ([...silent].some((index) => !quiet.has(index)) && pass <= 64 + 8 * participants.length) {
        for (const index of silent) quiet.add(index);
        continue;
      }
      coherence = this.#coherence(observations, solved.componentOf, delays);
      if (coherence.incoherent.size === 0 || pass > 64 + 8 * participants.length) {
        break;
      }
      if (options.equalize && this.#equalize(coherence.violations, observations, gains, attenuable, hostIndex)) {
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
          late.add(index);
          out.add(index);
        }
        continue;
      }
      const firstComponent = origin;
      const worst = this.#worstSpeakers(participants, nodes, solved.componentOf, coherence, out)
        .filter((index) => (exclusionsIn.get(firstComponent[index]!) ?? 0) < options.maxExclusions);
      if (worst.length === 0) {
        break;
      }
      for (const index of worst) {
        excluded.add(index);
        out.add(index);
        exclusionsIn.set(firstComponent[index]!, (exclusionsIn.get(firstComponent[index]!) ?? 0) + 1);
      }
    }

    // Aligning needs a second speaker: a component whose only speaker is this one aligns nothing. It
    // can still play on the host's wavefront, where the host is masked (§10.3).
    const speakersIn = new Map<number, number>();
    participants.forEach((_, index) => {
      const component = solution.componentOf[index]!;
      speakersIn.set(component, (speakersIn.get(component) ?? 0) + 1);
    });
    const publish: Array<[Member, Omit<SpeakerPlan, 'version'>]> = [];
    const plan = (member: Member, delayNanos: number) => {
      const controls = neutralBandControls(member.report!.bands);
      const linear = gains[indexOf.get(member.peerId)!]!;
      const bandGainDb = controls.gainsDb.map((gain, band) => (gain === null ? null : gainDb(linear[band]!)));
      const entry = { delayNanos, bandGainDb, bandDelayNanos: [...controls.delaysNanos] };
      if (!member.plan || !sameEntry(member.plan, entry)) {
        publish.push([member, entry]);
      }
    };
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
        const hint = member.role === 'host' ? undefined : wavefront.get(index);
        const window = member.report!.delayWindow;
        if (!hint) {
          member.state = 'unmeasured';
        } else if (hint.delayNanos < window.minNanos) {
          member.state = 'late';
        } else if (hint.delayNanos > window.maxNanos) {
          member.state = 'infeasible';
        } else {
          member.state = 'wavefront';
          plan(member, this.#published(member, hint.delayNanos));
        }
      } else if (adrift) {
        member.state = 'unmeasured';
      } else if (component.status === 'infeasible') {
        member.state = 'infeasible';
      } else if (coherence.incoherent.has(solution.componentOf[index]!)) {
        member.state = 'incoherent';
      } else {
        member.state = 'aligned';
        plan(member, delays[index]!);
      }
    });
    this.#maxArrivalSpread = coherence.maxAlignedSpread;

    const plans = new Map<string, SpeakerPlan>();
    if (publish.length > 0) {
      this.#version++;
      for (const [member, entry] of publish) {
        const previousDelay = member.plan?.delayNanos;
        member.plan = { version: this.#version, ...entry };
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
        state: rejected ? 'rejected' : member.report ? member.state : 'waiting',
        delayNanos: member.plan?.delayNanos ?? null,
        planVersion: member.plan?.version ?? 0,
        ackedVersion: member.ackedVersion,
        reason: rejected ? member.rejection!.reason : null,
      };
    });
    // A late speaker is expected (the live zone around the host, §10.2), not trouble.
    const troubled = speakers.some((speaker) => ['excluded', 'incoherent', 'infeasible', 'rejected'].includes(speaker.state));
    return {
      planVersion: this.#version,
      coherent: !troubled && speakers.some((speaker) => speaker.state === 'aligned' || speaker.state === 'wavefront'),
      maxArrivalSpreadNanos: this.#maxArrivalSpread,
      speakers,
    };
  }

  #markDirty(nowNanos: number): void {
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
   * alone in its component without a wavefront inside its window.
   */
  #silent(participants: readonly Member[], solved: GraphSolution, wavefront: ReadonlyMap<number, WavefrontHint>, hostIndex: number, out: ReadonlySet<number>): Set<number> {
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
      const hint = wavefront.get(index);
      const window = member.report!.delayWindow;
      if (alone ? !hint || hint.delayNanos < window.minNanos || hint.delayNanos > window.maxNanos : hostIndex >= 0 && component !== hostComponent && !onFront.has(component)) {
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
   * imprecise ones are guards (weight 0).
   */
  #weighted(all: readonly Observation[], gains: Gains, silent: ReadonlySet<number>): WeightedObservation[] {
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
      const weight = counts && observation.precise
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
  #wavefrontHints(participants: readonly Member[], observations: readonly WeightedObservation[]): Map<number, WavefrontHint> {
    const hints = new Map<number, WavefrontHint>();
    const hostIndex = participants.findIndex((member) => member.role === 'host');
    if (hostIndex < 0) {
      return hints;
    }
    const host = participants[hostIndex]!;
    const { minRelevance, wavefrontMaxSigmaNanos, sigmaFloorNanos } = this.#options;
    const hostDelay = host.plan?.delayNanos ?? host.report!.delayWindow.minNanos;
    const usable = observations.filter((observation) => observation.sigmaNanos <= wavefrontMaxSigmaNanos);
    const hostAt = new Map<number, WeightedObservation>();
    for (const observation of usable) {
      if (observation.emitter === hostIndex) {
        hostAt.set(observation.point, observation);
      }
    }
    participants.forEach((member, index) => {
      if (index === hostIndex) {
        return;
      }
      // Eligibility: a host observation at its own microphone, masked there, precise enough; in the
      // band where it is most precise.
      let own: WeightedObservation | undefined;
      for (const observation of usable) {
        if (
          observation.emitter === hostIndex &&
          observation.reporter === index &&
          observation.relevance < minRelevance &&
          (!own || observation.sigmaNanos < own.sigmaNanos)
        ) {
          own = observation;
        }
      }
      if (!own) {
        return;
      }
      const selves = observations.filter((observation) => observation.reporter === index && observation.emitter === index);
      const self = selves.find((observation) => observation.band === own!.band) ?? selves[0];
      const ownVariance = own.sigmaNanos ** 2 + (self?.sigmaNanos ?? 0) ** 2;
      const terms = [{ target: hostDelay + own.propagationNanos - (self?.propagationNanos ?? 0), variance: ownVariance, weight: 1 / (ownVariance + sigmaFloorNanos ** 2) }];
      for (const heard of usable) {
        if (heard.emitter !== index || heard.reporter === index) {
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
      hints.set(index, {
        // By the triangle inequality the average is never later than the front at its own position.
        delayNanos: Math.max(averaged, terms[0]!.target - this.#options.wavefrontMaxLeadNanos),
        sigmaNanos: Math.sqrt(terms.reduce((sum, term) => sum + term.weight * term.variance, 0) / total),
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
  #equalize(violations: readonly Violation[], observations: readonly WeightedObservation[], gains: Gains, attenuable: (index: number) => boolean, hostIndex: number): boolean {
    const { minRelevance, maskMarginDb, intruderMarginDb } = this.#options;
    const quieter = 10 ** (-intruderMarginDb / 20);
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (observation.effective > 0) {
        byPoint.set(observation.point, [...(byPoint.get(observation.point) ?? []), observation]);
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
    const cuts = new Map<string, { emitter: number; band: number; gain: number }>();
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
        const others = Math.max(0, ...here.filter((o) => o.playing && o.emitter !== candidate.emitter).map((o) => o.relevance * gains[o.emitter]![o.band]!));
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
    let changed = false;
    for (const { emitter, band, gain } of cuts.values()) {
      const current = gains[emitter]![band]!;
      const db = gainDb(gain);
      if (db === null) {
        // Below the floor: mute the band, unless it is the speaker's last one.
        if (gains[emitter]!.filter((value, other) => other !== band && value > 0).length > 0 && current > 0) {
          gains[emitter]![band] = 0;
          changed = true;
        }
      } else if (10 ** (db / 20) < current) {
        gains[emitter]![band] = 10 ** (db / 20);
        changed = true;
      }
    }
    return changed;
  }

  #node(member: Member, nowNanos: number): GraphNode {
    const window = member.report!.delayWindow;
    const node: GraphNode = { min: window.minNanos, max: window.maxNanos };
    const plan = member.plan;
    if (!plan || member.rejection?.version === plan.version) {
      return node;
    }
    const inWindow = plan.delayNanos >= window.minNanos && plan.delayNanos <= window.maxNanos;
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
        byPoint.set(observation.point, [...(byPoint.get(observation.point) ?? []), observation]);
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
  #worstSpeakers(
    participants: readonly Member[],
    nodes: readonly GraphNode[],
    componentOf: readonly number[],
    coherence: Coherence,
    out: ReadonlySet<number>,
  ): number[] {
    const worst = new Map<number, { index: number; violation: number }>();
    participants.forEach((member, index) => {
      const violation = coherence.violation.get(index) ?? 0;
      const component = componentOf[index]!;
      const current = worst.get(component);
      if (
        member.role === 'host' ||
        nodes[index]!.fixed !== undefined ||
        out.has(index) ||
        !coherence.incoherent.has(component) ||
        violation === 0 ||
        (current !== undefined && violation < current.violation)
      ) {
        return;
      }
      worst.set(component, { index, violation });
    });
    return [...worst.values()].map((entry) => entry.index);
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

/** Nodes that `rows` connect to `start` (none when `start` is negative). */
function connectedTo(start: number, size: number, rows: readonly GraphRow[]): Set<number> {
  const reached = new Set<number>();
  if (start < 0) {
    return reached;
  }
  const neighbours = Array.from({ length: size }, () => [] as number[]);
  for (const row of rows) {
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
    plan.bandDelayNanos.every((delay, band) => delay === entry.bandDelayNanos[band])
  );
}
