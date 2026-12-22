// Spatial-alignment message bodies (docs/PROTOCOL.md §9.3, §9.5) and plan acceptance. The parsers never
// throw and copy only known fields, so a forwarded message cannot smuggle extra data. Mirrors
// AcousticReport, SpeakerPlan and PlanAcceptance in the Swift and Kotlin cores.

import { BAND_COUNT, MINIMUM_BAND_GAIN_DB, MAXIMUM_BAND_GAIN_DB, bandControlsViolation, MAXIMUM_BAND_SPREAD_NANOS, type PlanRejection } from './bands.ts';
import { CHANNEL_LAYOUTS, CHANNELS, isChannelMix, MAX_CHANNEL_DELAY_NANOS, type ChannelLayout, type ChannelMix, type HostSides } from './channels.ts';
import type { AcousticStatus, AlignmentState, SpeakerAlignment } from './planner.ts';

export const MAX_OBSERVATIONS = 32;
export const MAX_DELAY_MAGNITUDE_NANOS = 60_000_000_000;
export const MAX_PROPAGATION_NANOS = 10_000_000_000;
export const MAX_SIGMA_NANOS = 1_000_000_000;
export const MAX_AGE_NANOS = 3_600_000_000_000;
export const MAX_PEER_ID_LENGTH = 64;
export const MAX_REASON_LENGTH = 40;
/** Range of a report's band levels, dB SPL (§9.3). */
export const MIN_BAND_LEVEL_DB = 0;
export const MAX_BAND_LEVEL_DB = 160;

/** Who solves a session's alignment (§9.1). */
export type PlannerKind = 'helper' | 'host';

export interface DelayWindow {
  minNanos: number;
  maxNanos: number;
}

/** First reliable arrival of `peerId`'s probe at the reporter's microphone, in one band. */
export interface ArrivalObservation {
  peerId: string;
  band: number;
  propagationNanos: number;
  sigmaNanos: number;
  ageNanos: number;
  relevance: number;
}

export interface AcousticReport {
  delayWindow: DelayWindow;
  /** Bands the member can reproduce. */
  bands: boolean[];
  maxBandSpreadNanos: number;
  observations: ArrivalObservation[];
  /**
   * The member listened for the host's program at its microphone (the continuous refinement of §7) and
   * found it under its noise: the host is inaudible there, not merely unmeasured (P2P §57.2). Only
   * meaningful without an observation of the host; absent means false.
   */
  hostInaudible?: boolean;
  /**
   * Per band, the level (dB SPL) at the member's listening point of the loudest contributor it observed
   * there (the level its observations' relevance is relative to), for the program at an equal level in
   * every band, at the members' set volumes and neutral band gains; null where it observed nothing. An
   * observation's level is `bandLevelDb[band] + 20·log10(relevance)`. Absent: the planner regulates no
   * level at this member's point (§9.4 step 10).
   */
  bandLevelDb?: Array<number | null>;
  /**
   * A lighter program the member could take instead (§10.2, §10.7): with only `bands` delivered (a
   * subset of its bands, the others muted), its delivery bound is shorter and its window starts at
   * `minNanos`, earlier than `delayWindow.minNanos`. The planner uses it only for a speaker that would
   * otherwise be `late`; a plan below the full window then mutes every other band. Absent: none.
   */
  bandLimited?: BandLimitedWindow;
  /** Host only: the program's layout (§11.1). Absent: mono. */
  channelLayout?: ChannelLayout;
  /**
   * Arrivals of the host's left and right loudspeakers at the member's microphone (§11.2). Sending it
   * says the member can play a channel mix. Absent: it plays the downmix.
   */
  hostSides?: HostSides;
}

/** A band-limited delivery option of a member (`AcousticReport.bandLimited`). */
export interface BandLimitedWindow {
  bands: boolean[];
  minNanos: number;
}

/** One member's entry of a session plan. */
export interface SpeakerPlan {
  version: number;
  delayNanos: number;
  bandGainDb: Array<number | null>;
  bandDelayNanos: number[];
  /** What it plays of a stereo or surround program (§11.3). Absent: the downmix, with no channel offsets. */
  channelGain?: number[];
  channelDelayNanos?: number[];
}

export interface AcousticAck {
  version: number;
  accepted: boolean;
  /** Rejection code (§9.5); only when not accepted. */
  reason?: string;
}

/** What a member can execute: the capability half of its report. */
export type SpeakerCapabilities = Pick<AcousticReport, 'delayWindow' | 'bands' | 'maxBandSpreadNanos' | 'bandLimited'>;

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export function parseAcousticReport(value: unknown): Parsed<AcousticReport> {
  if (!isObject(value)) {
    return fail('report must be an object');
  }
  const window = value.delayWindow;
  if (
    !isObject(window) ||
    !isInteger(window.minNanos, -MAX_DELAY_MAGNITUDE_NANOS, MAX_DELAY_MAGNITUDE_NANOS) ||
    !isInteger(window.maxNanos, window.minNanos as number, MAX_DELAY_MAGNITUDE_NANOS)
  ) {
    return fail(`delayWindow must be { minNanos, maxNanos } integers within ±${MAX_DELAY_MAGNITUDE_NANOS}, min ≤ max`);
  }
  const bands = value.bands;
  if (!Array.isArray(bands) || bands.length !== BAND_COUNT || !bands.every((band) => typeof band === 'boolean')) {
    return fail(`bands must be ${BAND_COUNT} booleans`);
  }
  if (!isInteger(value.maxBandSpreadNanos, 0, MAXIMUM_BAND_SPREAD_NANOS)) {
    return fail(`maxBandSpreadNanos must be an integer from 0 to ${MAXIMUM_BAND_SPREAD_NANOS}`);
  }
  const list = value.observations;
  if (!Array.isArray(list) || list.length > MAX_OBSERVATIONS) {
    return fail(`observations must be an array of at most ${MAX_OBSERVATIONS} items`);
  }
  const observations: ArrivalObservation[] = [];
  const seen = new Set<string>();
  for (const [index, item] of list.entries()) {
    const observation = parseObservation(item);
    if (!observation) {
      return fail(`observations[${index}] is invalid`);
    }
    const key = `${observation.band}:${observation.peerId}`;
    if (seen.has(key)) {
      return fail(`observations[${index}] repeats peer and band`);
    }
    seen.add(key);
    observations.push(observation);
  }
  if (value.hostInaudible !== undefined && typeof value.hostInaudible !== 'boolean') {
    return fail('hostInaudible must be a boolean');
  }
  const levels = value.bandLevelDb;
  if (
    levels !== undefined &&
    (!Array.isArray(levels) ||
      levels.length !== BAND_COUNT ||
      !levels.every((level) => level === null || (typeof level === 'number' && level >= MIN_BAND_LEVEL_DB && level <= MAX_BAND_LEVEL_DB)))
  ) {
    return fail(`bandLevelDb must be ${BAND_COUNT} levels from ${MIN_BAND_LEVEL_DB} to ${MAX_BAND_LEVEL_DB} dB or nulls`);
  }
  const limited = value.bandLimited;
  if (limited !== undefined) {
    const limitedBands = isObject(limited) ? limited.bands : undefined;
    if (
      !isObject(limited) ||
      !Array.isArray(limitedBands) ||
      limitedBands.length !== BAND_COUNT ||
      !limitedBands.every((band, index) => typeof band === 'boolean' && (!band || bands[index] === true)) ||
      !limitedBands.some(Boolean) ||
      !isInteger(limited.minNanos, -MAX_DELAY_MAGNITUDE_NANOS, (window.minNanos as number) - 1)
    ) {
      return fail('bandLimited must be { bands, minNanos }: a non-empty subset of bands, minNanos an integer below delayWindow.minNanos');
    }
  }
  const layout = value.channelLayout;
  if (layout !== undefined && !CHANNEL_LAYOUTS.includes(layout as ChannelLayout)) {
    return fail(`channelLayout must be one of ${CHANNEL_LAYOUTS.join(', ')}`);
  }
  const sides = value.hostSides;
  if (
    sides !== undefined &&
    (!isObject(sides) ||
      !isInteger(sides.leftNanos, 0, MAX_PROPAGATION_NANOS) ||
      !isInteger(sides.rightNanos, 0, MAX_PROPAGATION_NANOS) ||
      !isInteger(sides.sigmaNanos, 0, MAX_SIGMA_NANOS))
  ) {
    return fail('hostSides must be { leftNanos, rightNanos, sigmaNanos } within the observation ranges');
  }
  return {
    ok: true,
    value: {
      delayWindow: { minNanos: window.minNanos as number, maxNanos: window.maxNanos as number },
      bands: [...(bands as boolean[])],
      maxBandSpreadNanos: value.maxBandSpreadNanos as number,
      observations,
      ...(value.hostInaudible === true ? { hostInaudible: true } : {}),
      ...(levels !== undefined ? { bandLevelDb: [...(levels as Array<number | null>)] } : {}),
      ...(limited !== undefined && isObject(limited)
        ? { bandLimited: { bands: [...(limited.bands as boolean[])], minNanos: limited.minNanos as number } }
        : {}),
      ...(layout !== undefined ? { channelLayout: layout as ChannelLayout } : {}),
      ...(isObject(sides)
        ? { hostSides: { leftNanos: sides.leftNanos as number, rightNanos: sides.rightNanos as number, sigmaNanos: sides.sigmaNanos as number } }
        : {}),
    },
  };
}

export function parseSpeakerPlan(value: unknown): Parsed<SpeakerPlan> {
  if (!isObject(value)) {
    return fail('plan must be an object');
  }
  if (!isInteger(value.version, 1, Number.MAX_SAFE_INTEGER)) {
    return fail('version must be a positive integer');
  }
  if (!isInteger(value.delayNanos, -MAX_DELAY_MAGNITUDE_NANOS, MAX_DELAY_MAGNITUDE_NANOS)) {
    return fail(`delayNanos must be an integer within ±${MAX_DELAY_MAGNITUDE_NANOS}`);
  }
  const gains = value.bandGainDb;
  if (
    !Array.isArray(gains) ||
    gains.length !== BAND_COUNT ||
    !gains.every((gain) => gain === null || (typeof gain === 'number' && Number.isFinite(gain)))
  ) {
    return fail(`bandGainDb must be ${BAND_COUNT} numbers or nulls`);
  }
  const delays = value.bandDelayNanos;
  if (
    !Array.isArray(delays) ||
    delays.length !== BAND_COUNT ||
    !delays.every((delay) => isInteger(delay, -MAX_DELAY_MAGNITUDE_NANOS, MAX_DELAY_MAGNITUDE_NANOS))
  ) {
    return fail(`bandDelayNanos must be ${BAND_COUNT} integers`);
  }
  const channels = parseChannelMix(value);
  if (channels === undefined) {
    return fail('channelGain and channelDelayNanos must come together, with one number and one integer per channel of a stereo or surround program');
  }
  return {
    ok: true,
    value: {
      version: value.version as number,
      delayNanos: value.delayNanos as number,
      bandGainDb: [...(gains as Array<number | null>)],
      bandDelayNanos: [...(delays as number[])],
      ...(channels ? { channelGain: channels.gains, channelDelayNanos: channels.delaysNanos } : {}),
    },
  };
}

/** A plan's channel mix: null when it carries none, undefined when malformed. Its safety is `acceptPlan`'s to judge. */
function parseChannelMix({ channelGain, channelDelayNanos }: Record<string, unknown>): ChannelMix | null | undefined {
  if (channelGain === undefined && channelDelayNanos === undefined) {
    return null;
  }
  if (
    !Array.isArray(channelGain) || !Array.isArray(channelDelayNanos) || channelGain.length !== channelDelayNanos.length ||
    !(channelGain.length === CHANNELS.stereo.length || channelGain.length === CHANNELS.surround.length) ||
    !Array.from(channelGain).every((gain) => typeof gain === 'number' && Number.isFinite(gain)) ||
    !Array.from(channelDelayNanos).every((delay) => isInteger(delay, -MAX_DELAY_MAGNITUDE_NANOS, MAX_DELAY_MAGNITUDE_NANOS))
  ) {
    return undefined;
  }
  return { gains: [...channelGain], delaysNanos: [...channelDelayNanos] };
}

export function parseAcousticAck(value: unknown): Parsed<AcousticAck> {
  if (!isObject(value)) {
    return fail('ack must be an object');
  }
  if (!isInteger(value.version, 1, Number.MAX_SAFE_INTEGER)) {
    return fail('version must be a positive integer');
  }
  if (typeof value.accepted !== 'boolean') {
    return fail('accepted must be a boolean');
  }
  if (value.accepted || value.reason === undefined) {
    return { ok: true, value: { version: value.version as number, accepted: value.accepted } };
  }
  if (typeof value.reason !== 'string' || !/^[a-z_]+$/.test(value.reason) || value.reason.length > MAX_REASON_LENGTH) {
    return fail(`reason must be a code of at most ${MAX_REASON_LENGTH} characters from a-z and _`);
  }
  return { ok: true, value: { version: value.version as number, accepted: false, reason: value.reason } };
}

const ALIGNMENT_STATES: readonly AlignmentState[] = [
  'waiting',
  'unmeasured',
  'aligned',
  'wavefront',
  'relay',
  'late',
  'excluded',
  'incoherent',
  'infeasible',
  'rejected',
];

/** The only planner data published to a speaker independently of its plan. */
export type SpeakerPlanningState = Pick<SpeakerAlignment, 'state' | 'planVersion'> & { bandLimited?: true };

export function isPlayingAlignmentState(state: AlignmentState): boolean {
  return state === 'aligned' || state === 'wavefront' || state === 'relay';
}

export function speakerPlanningState(entry: SpeakerAlignment): SpeakerPlanningState {
  const { state, planVersion } = entry;
  return { state, planVersion, ...(entry.bandLimited && isPlayingAlignmentState(state) ? { bandLimited: true } : {}) };
}

export function sameSpeakerPlanningState(previous: SpeakerPlanningState | undefined, current: SpeakerPlanningState): boolean {
  return previous?.state === current.state && previous.planVersion === current.planVersion && previous.bandLimited === current.bandLimited;
}

export function parseSpeakerPlanningState(value: unknown): Parsed<SpeakerPlanningState> {
  if (!isObject(value) || !ALIGNMENT_STATES.includes(value.state as AlignmentState) ||
      !isInteger(value.planVersion, 0, Number.MAX_SAFE_INTEGER)) {
    return fail('speaker state must have a known state and a non-negative integer planVersion');
  }
  const state = value.state as AlignmentState;
  const planVersion = value.planVersion as number;
  if (value.bandLimited !== undefined &&
      (value.bandLimited !== true || planVersion === 0 || !isPlayingAlignmentState(state))) {
    return fail('bandLimited may be true only for a playing plan');
  }
  return { ok: true, value: { state, planVersion, ...(value.bandLimited === true ? { bandLimited: true } : {}) } };
}

/** Validates an `acoustic.status` body from the helper (the host treats the helper as untrusted). */
export function parseAcousticStatus(value: unknown): Parsed<AcousticStatus> {
  if (!isObject(value) || !Array.isArray(value.speakers)) {
    return fail('status must be an object with speakers');
  }
  if (!isInteger(value.planVersion, 0, Number.MAX_SAFE_INTEGER) || typeof value.coherent !== 'boolean') {
    return fail('planVersion must be an integer and coherent a boolean');
  }
  const spread = value.maxArrivalSpreadNanos;
  if (spread !== null && !(typeof spread === 'number' && spread >= 0 && Number.isFinite(spread))) {
    return fail('maxArrivalSpreadNanos must be a non-negative number or null');
  }
  const speakers: SpeakerAlignment[] = [];
  for (const item of value.speakers) {
    if (
      !isObject(item) ||
      typeof item.peerId !== 'string' ||
      item.peerId.length === 0 ||
      item.peerId.length > MAX_PEER_ID_LENGTH ||
      !ALIGNMENT_STATES.includes(item.state as AlignmentState) ||
      !(item.delayNanos === null || isInteger(item.delayNanos, -MAX_DELAY_MAGNITUDE_NANOS, MAX_DELAY_MAGNITUDE_NANOS)) ||
      !isInteger(item.planVersion, 0, Number.MAX_SAFE_INTEGER) ||
      !isInteger(item.ackedVersion, 0, Number.MAX_SAFE_INTEGER) ||
      !(item.reason === null || (typeof item.reason === 'string' && item.reason.length <= MAX_REASON_LENGTH)) ||
      !(item.bandLimited === undefined || typeof item.bandLimited === 'boolean') ||
      !(item.equalized === undefined || typeof item.equalized === 'boolean') ||
      !(item.bandGainDb === undefined || (Array.isArray(item.bandGainDb) && item.bandGainDb.length === BAND_COUNT &&
        Array.from(item.bandGainDb).every((gain) => gain === null || (typeof gain === 'number' && Number.isFinite(gain) &&
          gain >= MINIMUM_BAND_GAIN_DB && gain <= MAXIMUM_BAND_GAIN_DB)))) ||
      !(item.channelGain === undefined || (Array.isArray(item.channelGain) &&
        (item.channelGain.length === CHANNELS.stereo.length || item.channelGain.length === CHANNELS.surround.length) &&
        Array.from(item.channelGain).every((gain) => typeof gain === 'number') && isChannelMix(item.channelGain)))
    ) {
      return fail('speakers entries must be { peerId, state, delayNanos, planVersion, ackedVersion, reason }');
    }
    speakers.push({
      peerId: item.peerId,
      state: item.state as AlignmentState,
      delayNanos: item.delayNanos as number | null,
      planVersion: item.planVersion as number,
      ackedVersion: item.ackedVersion as number,
      reason: item.reason as string | null,
      ...(item.bandGainDb !== undefined ? { bandGainDb: [...item.bandGainDb as Array<number | null>] } : {}),
      ...(typeof item.equalized === 'boolean' ? { equalized: item.equalized } : {}),
      ...(item.bandLimited === true ? { bandLimited: true } : {}),
      ...(item.channelGain !== undefined ? { channelGain: [...item.channelGain as number[]] } : {}),
    });
  }
  return {
    ok: true,
    value: { planVersion: value.planVersion as number, coherent: value.coherent, maxArrivalSpreadNanos: spread, speakers },
  };
}

/** The first §9.5 check a well-formed plan fails on this member, or `undefined` to accept it. */
export function acceptPlan(
  plan: SpeakerPlan,
  currentVersion: number,
  capabilities: SpeakerCapabilities,
): PlanRejection | undefined {
  if (plan.version <= currentVersion) {
    return 'stale_version';
  }
  if (plan.delayNanos > capabilities.delayWindow.maxNanos || (plan.delayNanos < capabilities.delayWindow.minNanos && !bandLimitedFits(plan, capabilities))) {
    return 'out_of_window';
  }
  const bands = bandControlsViolation(
    { gainsDb: plan.bandGainDb, delaysNanos: plan.bandDelayNanos },
    capabilities.bands,
    capabilities.maxBandSpreadNanos,
  );
  if (bands) {
    return bands;
  }
  const safe = isChannelMix(plan.channelGain ?? []) && (plan.channelDelayNanos ?? []).every((delay) => Math.abs(delay) <= MAX_CHANNEL_DELAY_NANOS);
  return safe ? undefined : 'channel_mix';
}

/**
 * A plan earlier than the full window fits the band-limited one (§9.5): at or after its minimum, with
 * every band outside its bands muted (that program does not carry them).
 */
function bandLimitedFits(plan: SpeakerPlan, capabilities: SpeakerCapabilities): boolean {
  const limited = capabilities.bandLimited;
  return limited !== undefined && plan.delayNanos >= limited.minNanos &&
    plan.bandGainDb.every((gain, band) => limited.bands[band] === true || gain === null);
}

function parseObservation(value: unknown): ArrivalObservation | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { peerId, band, propagationNanos, sigmaNanos, ageNanos, relevance } = value;
  if (
    typeof peerId !== 'string' ||
    peerId.length === 0 ||
    peerId.length > MAX_PEER_ID_LENGTH ||
    !isInteger(band, 0, BAND_COUNT - 1) ||
    !isInteger(propagationNanos, 0, MAX_PROPAGATION_NANOS) ||
    !isInteger(sigmaNanos, 0, MAX_SIGMA_NANOS) ||
    !isInteger(ageNanos, 0, MAX_AGE_NANOS) ||
    typeof relevance !== 'number' ||
    !(relevance >= 0 && relevance <= 1)
  ) {
    return undefined;
  }
  return {
    peerId,
    band: band as number,
    propagationNanos: propagationNanos as number,
    sigmaNanos: sigmaNanos as number,
    ageNanos: ageNanos as number,
    relevance,
  };
}

function isInteger(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}
