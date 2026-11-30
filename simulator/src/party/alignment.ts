// A simulated device's side of spatial alignment (docs/PROTOCOL.md §9): it turns its calibration
// observations into an `acoustic.report`, verifies each `acoustic.plan` the way the native cores do
// (with the TypeScript twin, acceptPlan), acknowledges it, and executes an accepted delay as a
// jump-free trajectory.

import {
  acceptPlan,
  BAND_COUNT,
  BAND_EDGES_HZ,
  isPlayingAlignmentState,
  MAX_OBSERVATIONS,
  parseSpeakerPlan,
  parseSpeakerPlanningState,
  sameSpeakerPlanningState,
  type ArrivalObservation,
  type SpeakerCapabilities,
  type SpeakerPlan,
  type SpeakerPlanningState,
} from 'projx-node-helper/spatial';
import { PROTOCOL_VERSION } from 'projx-node-helper/protocol';
import type { Observation } from '../calibration/run.ts';
import { speakerResponseDb } from '../world/propagation.ts';
import type { Device } from '../world/scene.ts';
import type { HelperPeer } from './helper-peer.ts';
import { DelayTrajectory } from './trajectory.ts';

/**
 * How far ahead a phone buffers the program: the latest common delay it can execute, the §10.1 budget
 * (docs/PROTOCOL.md): a speaker 700 m out plays about 2 s after the PA, with room to spare.
 */
export const PHONE_BUFFER_S = 3;

/** A phone's §10.2 delivery bound: the earliest delay it can promise (null: nothing reaches it). */
export interface DeliveryWindow {
  minDelayS: number | null;
  maxDelayS: number;
  /** Its band-limited program (PROTOCOL §10.7): the bands it carries and the earlier bound; absent: none. */
  limited?: { bands: readonly boolean[]; minDelayS: number } | null;
}

/**
 * Bands a device reproduces through its own loudspeaker (factory data): within 6 dB of nominal at the
 * band's centre.
 */
export function supportedBands(device: Pick<Device, 'speaker'>): boolean[] {
  return Array.from({ length: BAND_COUNT }, (_, band) =>
    speakerResponseDb(device, Math.sqrt(BAND_EDGES_HZ[band]! * BAND_EDGES_HZ[band + 1]!)) >= -6);
}

/**
 * What a device can execute. The floor reference plays nothing; the PA's window is its look-ahead. A
 * phone playing through a Bluetooth speaker knows nothing of that speaker's response, so it declares
 * the bands its output check measured (`measuredBands`), or all six before one. A phone's window starts
 * at its delivery bound (§10.2) when delivery is simulated, and at 0 otherwise; a phone nothing
 * reaches can only offer its last instant.
 */
export function capabilitiesOf(
  device: Device,
  paLookaheadS: number,
  measuredBands?: readonly boolean[],
  delivery?: DeliveryWindow,
): SpeakerCapabilities {
  const seconds = device.kind === 'reference' ? 0 : device.kind === 'pa' ? paLookaheadS : delivery?.maxDelayS ?? PHONE_BUFFER_S;
  const earliest = device.kind === 'phone' && delivery ? Math.min(seconds, delivery.minDelayS ?? seconds) : 0;
  const bands = device.kind === 'reference' ? new Array<boolean>(BAND_COUNT).fill(false)
    : measuredBands ? [...measuredBands]
    : device.external ? new Array<boolean>(BAND_COUNT).fill(true)
    : supportedBands(device);
  const minNanos = Math.round(earliest * 1e9);
  // The band-limited program, where it is earlier and keeps a band this device plays.
  const limited = device.kind === 'phone' ? delivery?.limited : undefined;
  const limitedBands = limited ? bands.map((band, b) => band && limited.bands[b] === true) : [];
  const limitedNanos = limited ? Math.round(Math.min(seconds, limited.minDelayS) * 1e9) : 0;
  return {
    delayWindow: { minNanos, maxNanos: Math.round(seconds * 1e9) },
    bands,
    maxBandSpreadNanos: 0,
    ...(limited && limitedBands.some(Boolean) && limitedNanos < minNanos ? { bandLimited: { bands: limitedBands, minNanos: limitedNanos } } : {}),
  };
}

/** A phone's delivery window from its delivery run entry (PROTOCOL §10.2, §10.7). */
export function deliveryWindow(
  entry: { minDelayS: number | null; limitedMinDelayS: number | null } | undefined,
  maxDelayS: number,
  limitedBands: readonly boolean[] | undefined,
): DeliveryWindow {
  return {
    minDelayS: entry?.minDelayS ?? null,
    maxDelayS,
    ...(entry?.limitedMinDelayS != null && limitedBands ? { limited: { bands: limitedBands, minDelayS: entry.limitedMinDelayS } } : {}),
  };
}

/** A report's observations: the host's first, then by relevance, at most 32, mapped to peer ids. */
export function arrivalObservations(
  observations: readonly Observation[],
  peerIdOf: (deviceId: string) => string | undefined,
  hostId?: string,
): ArrivalObservation[] {
  const arrivals: ArrivalObservation[] = [];
  const order = [...observations].sort((a, b) => Number(b.emitterId === hostId) - Number(a.emitterId === hostId) || b.relevance - a.relevance);
  for (const observation of order) {
    const peerId = peerIdOf(observation.emitterId);
    if (!peerId || arrivals.length >= MAX_OBSERVATIONS) continue;
    arrivals.push({
      peerId,
      band: observation.band,
      propagationNanos: Math.round(observation.propagationS * 1e9),
      sigmaNanos: Math.max(1, Math.round(observation.sigmaS * 1e9)),
      ageNanos: 0,
      relevance: Math.min(1, Math.max(0, observation.relevance)),
    });
  }
  return arrivals;
}

export type PlanState = 'none' | 'accepted' | 'rejected';

export interface DeviceAlignment {
  planVersion: number;
  state: PlanState;
  reason: string | null;
  /** Where its delay is heading, milliseconds; null before a plan. */
  targetDelayMs: number | null;
  /** Its delay now (it may be ramping), milliseconds. */
  delayMs: number | null;
  /** The accepted plan's band gains (dB, null muted or unreproduced); null before a plan. */
  bandGainsDb: Array<number | null> | null;
}

export class AlignmentClient {
  readonly #peer: HelperPeer;
  readonly #now: () => number;
  #capabilities: SpeakerCapabilities;
  #acceptedVersion = 0;
  #acceptedBelowFullWindow = false;
  #lastPlan: SpeakerPlan | null = null;
  #plannerState: SpeakerPlanningState | undefined;
  #acceptedGainsDb: Array<number | null> | null = null;
  #rejection: string | null = null;
  #trajectory: DelayTrajectory | null = null;
  readonly #unsubscribe: () => void;

  readonly #onChange: () => void;

  /** `now` is a monotonic clock in nanoseconds; `onChange` runs after each plan it answers. */
  constructor(peer: HelperPeer, capabilities: SpeakerCapabilities, now: () => number, onChange: () => void = () => {}) {
    this.#peer = peer;
    this.#capabilities = capabilities;
    this.#now = now;
    this.#onChange = onChange;
    this.#unsubscribe = peer.onMessage((message) => {
      if (message.type === 'acoustic.plan') this.#onPlan(message);
      if (message.type === 'acoustic.state' && message.v === PROTOCOL_VERSION) {
        const parsed = parseSpeakerPlanningState(message);
        if (parsed.ok && parsed.value.planVersion >= Math.max(this.#plannerState?.planVersion ?? 0, this.#acceptedVersion) &&
            !sameSpeakerPlanningState(this.#plannerState, parsed.value)) {
          this.#plannerState = parsed.value;
          this.#onChange();
        }
      }
    });
  }

  get peer(): HelperPeer {
    return this.#peer;
  }

  set capabilities(capabilities: SpeakerCapabilities) {
    this.#capabilities = capabilities;
  }

  /**
   * Sends the device's observations; `peerIdOf` maps scene device ids to session peer ids, and the
   * host's (`hostId`) go first, so the wavefront (§10.3) survives the 32-observation limit.
   */
  report(
    observations: readonly Observation[],
    peerIdOf: (deviceId: string) => string | undefined,
    hostId?: string,
    hostInaudible = false,
    bandLevelDb?: ReadonlyArray<number | null>,
  ): void {
    this.#peer.send({
      type: 'acoustic.report', ...this.#capabilities, observations: arrivalObservations(observations, peerIdOf, hostId),
      ...(hostInaudible ? { hostInaudible: true } : {}),
      ...(bandLevelDb ? { bandLevelDb: [...bandLevelDb] } : {}),
    });
  }

  #onPlan(message: Record<string, unknown>): void {
    const parsed = parseSpeakerPlan(message);
    if (!parsed.ok) {
      if (typeof message.version === 'number' && Number.isSafeInteger(message.version) && message.version >= 1) {
        this.#peer.send({ type: 'acoustic.ack', version: message.version, accepted: false, reason: 'bad_plan' });
      }
      return;
    }
    const plan = parsed.value;
    this.#lastPlan = plan;
    const rejection = acceptPlan(plan, this.#acceptedVersion, this.#capabilities);
    if (rejection) {
      this.#rejection = rejection;
      this.#peer.send({ type: 'acoustic.ack', version: plan.version, accepted: false, reason: rejection });
      this.#onChange();
      return;
    }
    this.#rejection = null;
    this.#acceptedVersion = plan.version;
    this.#acceptedBelowFullWindow = plan.delayNanos < this.#capabilities.delayWindow.minNanos;
    this.#acceptedGainsDb = [...plan.bandGainDb];
    const now = this.#now();
    // Not playing yet: start at the target. Playing: ramp there without a jump.
    if (this.#trajectory) this.#trajectory.retarget(plan.delayNanos, now);
    else this.#trajectory = new DelayTrajectory(plan.delayNanos, now);
    this.#peer.send({ type: 'acoustic.ack', version: plan.version, accepted: true });
    this.#onChange();
  }

  /** The common delay it is heading to, seconds; null before an accepted plan. */
  targetDelayS(): number | null {
    return this.#trajectory ? this.#trajectory.targetDelayNanos / 1e9 : null;
  }

  get plannerState(): SpeakerPlanningState | undefined {
    return this.#plannerState;
  }

  /** The accepted target, gated by the speaker's current planner state when supplied. */
  playableDelayS(): number | null {
    const state = this.#plannerState;
    if (state && (!isPlayingAlignmentState(state.state) || state.planVersion !== this.#acceptedVersion)) return null;
    return this.targetDelayS();
  }

  /** A matching helper status can mark lighter plans even inside the full window. */
  usesBandLimited(): boolean {
    return this.#acceptedBelowFullWindow || this.#plannerState?.bandLimited === true;
  }

  /** The band gains of the plan it accepted last (dB, null when muted); null before one. */
  targetBandGainsDb(): Array<number | null> | null {
    return this.#acceptedGainsDb ? [...this.#acceptedGainsDb] : null;
  }

  status(): DeviceAlignment {
    const now = this.#now();
    return {
      planVersion: this.#lastPlan?.version ?? 0,
      state: this.#rejection ? 'rejected' : this.#trajectory ? 'accepted' : 'none',
      reason: this.#rejection,
      targetDelayMs: this.#trajectory ? this.#trajectory.targetDelayNanos / 1e6 : null,
      delayMs: this.#trajectory ? this.#trajectory.delayNanos(now) / 1e6 : null,
      bandGainsDb: this.targetBandGainsDb(),
    };
  }

  close(): void {
    this.#unsubscribe();
  }
}

/**
 * The playing speakers audible together at a reporting microphone under their planned band gains, as
 * the planner judges it (P2P §56.4): in some band, a speaker's reported relevance times its linear band
 * gain, relative to the loudest playing contributor there, reaches `minRelevance`. `gainsOf` gives a
 * speaker's band gains (dB, null muted; undefined neutral), or null when it does not play.
 */
export function audibleTogether(
  observations: readonly Observation[],
  gainsOf: (deviceId: string) => ReadonlyArray<number | null> | undefined | null,
  minRelevance: number,
): string[] {
  const audible = new Set<string>();
  for (let band = 0; band < BAND_COUNT; band++) {
    const played = observations
      .filter((observation) => observation.band === band && gainsOf(observation.emitterId) !== null)
      .map((observation) => {
        const gain = gainsOf(observation.emitterId)?.[band];
        const linear = gain === null ? 0 : 10 ** ((gain ?? 0) / 20);
        return { id: observation.emitterId, level: observation.relevance * linear };
      });
    const loudest = Math.max(0, ...played.map((entry) => entry.level));
    for (const entry of played) {
      if (loudest > 0 && entry.level / loudest >= minRelevance) audible.add(entry.id);
    }
  }
  return [...audible];
}
