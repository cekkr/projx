// One session's alignment planner (docs/PROTOCOL.md §9.4): keeps the members' latest reports, solves
// their common delays, and decides which plan entries to publish. Pure: the caller supplies the clock
// (monotonic nanoseconds), runs solve() when dueAt() says so, and sends the results. The helper and the
// DJ app (host-planner sessions) drive the same class.

import { BAND_COUNT, neutralBandControls, roundHalfAwayFromZero } from './bands.ts';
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
   * Observations below this relevance (about 12 dB under the loudest contributor) are masked at their
   * point: they neither constrain the solution nor need to be coherent there (P2P model §8 zones).
   */
  minRelevance: number;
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
  minRelevance: 0.25,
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

interface WeightedObservation {
  emitter: number;
  point: number;
  propagationNanos: number;
  sigmaNanos: number;
  relevance: number;
  weight: number;
}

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
    const observations = this.#weightedObservations(participants, indexOf, nowNanos);
    const wavefront = this.#wavefrontHints(participants, indexOf);
    const pointCount = observations.reduce((max, observation) => Math.max(max, observation.point + 1), participants.length);
    const nodes: GraphNode[] = participants.map((member) => this.#node(member, nowNanos));
    const hostIndex = participants.findIndex((member) => member.role === 'host');
    for (let point = participants.length; point < pointCount; point++) {
      nodes.push({});
    }

    // Speakers that would have to play earlier than their window allows (§10.2: delivery cannot keep
    // up with the wavefront there). They leave together, and do not count as exclusions.
    const late = new Set<number>();
    const excluded = new Set<number>();
    const out = new Set<number>();
    // Exclusions are limited per component as first connected, so thinning one crowd leaves the
    // others their own budget.
    let origin: readonly number[] | undefined;
    const exclusionsIn = new Map<number, number>();
    let solution: GraphSolution;
    let delays: Array<number | undefined>;
    let coherence: Coherence;
    for (;;) {
      const rows: GraphRow[] = observations
        .filter((observation) => !out.has(observation.emitter))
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
      coherence = this.#coherence(observations, out, solved.componentOf, delays);
      if (coherence.incoherent.size === 0) {
        break;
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
      const entry = { delayNanos, bandGainDb: [...controls.gainsDb], bandDelayNanos: [...controls.delaysNanos] };
      if (!member.plan || !sameEntry(member.plan, entry)) {
        publish.push([member, entry]);
      }
    };
    participants.forEach((member, index) => {
      const component = solution.components[solution.componentOf[index]!]!;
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

  /** Observations with a usable weight, each tied to its (reporter, band) point node. */
  #weightedObservations(participants: readonly Member[], indexOf: ReadonlyMap<string, number>, nowNanos: number): WeightedObservation[] {
    const { kappa, toleranceNanos, sigmaFloorNanos, validityNanos, minRelevance } = this.#options;
    const points = new Map<number, number>();
    const result: WeightedObservation[] = [];
    participants.forEach((member, reporter) => {
      const sinceReport = Math.max(0, nowNanos - member.reportedAt);
      for (const observation of member.report!.observations) {
        const emitter = indexOf.get(observation.peerId);
        if (emitter === undefined || kappa * observation.sigmaNanos > toleranceNanos || observation.relevance < minRelevance) {
          continue;
        }
        const variance = observation.sigmaNanos ** 2 + sigmaFloorNanos ** 2;
        const weight = (observation.relevance / variance) * Math.exp(-(observation.ageNanos + sinceReport) / validityNanos);
        if (!(weight > 0)) {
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
          point,
          propagationNanos: observation.propagationNanos,
          sigmaNanos: observation.sigmaNanos,
          relevance: observation.relevance,
          weight,
        });
      }
    });
    return result;
  }

  /**
   * Each speaker's wavefront from its observation of the host where the host is masked there (below
   * `minRelevance`) and precise enough (§10.3), in the host's band nearest in precision: the host's
   * delay plus the host-to-microphone time, minus the speaker's own loudspeaker-to-microphone time.
   */
  #wavefrontHints(participants: readonly Member[], indexOf: ReadonlyMap<string, number>): Map<number, WavefrontHint> {
    const hints = new Map<number, WavefrontHint>();
    const host = participants.find((member) => member.role === 'host');
    if (!host) {
      return hints;
    }
    const hostDelay = host.plan?.delayNanos ?? host.report!.delayWindow.minNanos;
    participants.forEach((member, index) => {
      if (member === host) {
        return;
      }
      let best: { propagationNanos: number; sigmaNanos: number; band: number } | undefined;
      for (const observation of member.report!.observations) {
        if (
          observation.peerId === host.peerId &&
          observation.relevance < this.#options.minRelevance &&
          observation.sigmaNanos <= this.#options.wavefrontMaxSigmaNanos &&
          (!best || observation.sigmaNanos < best.sigmaNanos)
        ) {
          best = observation;
        }
      }
      if (!best || !indexOf.has(host.peerId)) {
        return;
      }
      const own = member.report!.observations.filter((observation) => observation.peerId === member.peerId);
      const self = own.find((observation) => observation.band === best!.band) ?? own[0];
      hints.set(index, {
        delayNanos: hostDelay + best.propagationNanos - (self?.propagationNanos ?? 0),
        sigmaNanos: Math.hypot(best.sigmaNanos, self?.sigmaNanos ?? 0),
      });
    });
    return hints;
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

  /** Pairwise arrival check at every point (§9.4 step 5); masked contributors are already out. */
  #coherence(
    observations: readonly WeightedObservation[],
    excluded: ReadonlySet<number>,
    componentOf: readonly number[],
    delays: ReadonlyArray<number | undefined>,
  ): Coherence {
    const { kappa, toleranceNanos } = this.#options;
    const byPoint = new Map<number, WeightedObservation[]>();
    for (const observation of observations) {
      if (!excluded.has(observation.emitter) && delays[observation.emitter] !== undefined) {
        byPoint.set(observation.point, [...(byPoint.get(observation.point) ?? []), observation]);
      }
    }
    const violation = new Map<number, number>();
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
          const excess = difference + kappa * Math.hypot(first.sigmaNanos, second.sigmaNanos) - toleranceNanos;
          const component = componentOf[first.emitter]!;
          spreadByComponent.set(component, Math.max(spreadByComponent.get(component) ?? 0, difference));
          if (excess > 0) {
            incoherent.add(component);
            violation.set(first.emitter, Math.max(violation.get(first.emitter) ?? 0, excess));
            violation.set(second.emitter, Math.max(violation.get(second.emitter) ?? 0, excess));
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
    return { violation, incoherent, maxAlignedSpread };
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

function sameEntry(plan: SpeakerPlan, entry: Omit<SpeakerPlan, 'version'>): boolean {
  return (
    plan.delayNanos === entry.delayNanos &&
    plan.bandGainDb.every((gain, band) => gain === entry.bandGainDb[band]) &&
    plan.bandDelayNanos.every((delay, band) => delay === entry.bandDelayNanos[band])
  );
}
