// Helper wire protocol, version 0. Normative description: docs/PROTOCOL.md §6 (and §9 for acoustic.*).

import type { ProgramDelivery } from './datagrams.ts';
import {
  parseAcousticAck,
  parseAcousticReport,
  parseSpeakerPlan,
  parseSpeakerPlanningState,
  type AcousticAck,
  type AcousticReport,
  type AcousticStatus,
  type PlannerKind,
  type SpeakerPlan,
  type SpeakerPlanningState,
} from './spatial/index.ts';

export const PROTOCOL_VERSION = 0;
export const MAX_NAME_LENGTH = 40;
export const SESSION_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const SESSION_CODE_LENGTH = 6;

export type Role = 'host' | 'speaker';

export type ErrorCode =
  | 'bad_message'
  | 'unsupported_version'
  | 'already_in_session'
  | 'not_in_session'
  | 'session_not_found'
  | 'session_full'
  | 'server_full'
  | 'forbidden'
  | 'unknown_peer';

export type ClientMessage =
  | { type: 'session.create'; name: string; planner: PlannerKind }
  | { type: 'session.join'; sessionCode: string; name: string }
  | { type: 'session.leave' }
  | { type: 'clock.probe'; t0: number }
  | { type: 'relay'; to: string; payload: Record<string, unknown> }
  | ({ type: 'program.stream' } & ProgramStream)
  | { type: 'program.fallback'; from?: string }
  | ({ type: 'program.delivery' } & ProgramDelivery)
  | ({ type: 'acoustic.report' } & AcousticReport)
  | ({ type: 'acoustic.ack' } & AcousticAck)
  | ({ type: 'acoustic.plan'; to: string } & SpeakerPlan)
  | ({ type: 'acoustic.state'; to: string } & SpeakerPlanningState);

export interface PeerSummary {
  peerId: string;
  role: Role;
  name: string;
}

export interface ProgramStream {
  epoch: number;
  firstSequence: string;
  /** Mono or stereo. A surround epoch announces the header its three stereo packets share. */
  opusHead: string;
  /** Present only for surround (§11.1); otherwise the header's channel count gives the layout. */
  layout?: 'surround';
  /** From a frame's capture instant to its undelayed PA presentation; absent means 0 (§10.8). */
  paLatencyNanos?: number;
}

export const MAX_PA_LATENCY_NANOS = 1_000_000_000;

/** A speaker's datagram path on the helper's address (§10.8). */
export interface DatagramOffer {
  port: number;
  /** 16 random bytes in hex. */
  token: string;
  /** The helper packs frames into bundles for a speaker that asks with `program.delivery`. */
  bundles: true;
}

export type ServerMessage =
  | { type: 'welcome'; peerId: string; protocolVersion: number }
  | { type: 'session.created'; sessionCode: string; peerId: string; planner: PlannerKind; speakerState?: true; programStream?: true; channelLayouts?: true }
  | { type: 'session.joined'; sessionCode: string; peerId: string; hostPeerId: string; datagrams?: DatagramOffer }
  | { type: 'session.peers'; sessionCode: string; peers: PeerSummary[] }
  | { type: 'session.left'; sessionCode: string }
  | { type: 'session.closed'; sessionCode: string; reason: 'host_left' }
  | { type: 'clock.reply'; t0: number; t1: number; t2: number }
  | { type: 'relay'; from: string; payload: Record<string, unknown> }
  | ({ type: 'program.stream' } & ProgramStream)
  | ({ type: 'acoustic.plan' } & SpeakerPlan)
  | ({ type: 'acoustic.state' } & SpeakerPlanningState)
  | ({ type: 'acoustic.report'; from: string } & AcousticReport)
  | ({ type: 'acoustic.ack'; from: string } & AcousticAck)
  | ({ type: 'acoustic.status' } & AcousticStatus)
  | { type: 'error'; code: ErrorCode; message: string };

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: ErrorCode; message: string };

export function encode(message: ServerMessage): string {
  return JSON.stringify({ v: PROTOCOL_VERSION, ...message });
}

/** Parses and validates one text frame from a peer. Never throws. */
export function parseClientMessage(text: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('bad_message', 'frame is not valid JSON');
  }
  if (!isObject(value)) {
    return fail('bad_message', 'message must be a JSON object');
  }
  if (value.v !== PROTOCOL_VERSION) {
    return fail('unsupported_version', `protocol version must be ${PROTOCOL_VERSION}`);
  }

  switch (value.type) {
    case 'session.create': {
      const name = parseName(value.name);
      if (name === undefined) {
        return fail('bad_message', nameError);
      }
      const planner = value.planner ?? 'helper';
      if (planner !== 'helper' && planner !== 'host') {
        return fail('bad_message', 'planner must be "helper" or "host"');
      }
      return ok({ type: 'session.create', name, planner });
    }
    case 'session.join': {
      const name = parseName(value.name);
      if (name === undefined) {
        return fail('bad_message', nameError);
      }
      const sessionCode = typeof value.sessionCode === 'string' ? value.sessionCode.trim().toUpperCase() : '';
      if (!isSessionCode(sessionCode)) {
        return fail('bad_message', `sessionCode must be ${SESSION_CODE_LENGTH} characters from ${SESSION_CODE_ALPHABET}`);
      }
      return ok({ type: 'session.join', sessionCode, name });
    }
    case 'session.leave':
      return ok({ type: 'session.leave' });
    case 'clock.probe':
      return Number.isSafeInteger(value.t0)
        ? ok({ type: 'clock.probe', t0: value.t0 as number })
        : fail('bad_message', 't0 must be an integer number of nanoseconds');
    case 'relay':
      if (typeof value.to !== 'string' || value.to.length === 0) {
        return fail('bad_message', 'to must be a peer id, "host" or "all"');
      }
      if (!isObject(value.payload)) {
        return fail('bad_message', 'payload must be a JSON object');
      }
      return ok({ type: 'relay', to: value.to, payload: value.payload });
    case 'program.stream': {
      const stream = parseProgramStream(value);
      return stream ? ok({ type: 'program.stream', ...stream }) : fail('bad_message', 'invalid program stream announcement');
    }
    case 'program.fallback': {
      if (value.from === undefined) return ok({ type: 'program.fallback' });
      return isSequence(value.from) ? ok({ type: 'program.fallback', from: value.from }) : fail('bad_message', 'from must be a frame sequence');
    }
    case 'program.delivery': {
      const { framesPerDatagram: frames, half } = value;
      if (frames !== 1 && frames !== 2 && frames !== 4 && frames !== 8) return fail('bad_message', 'framesPerDatagram must be 1, 2, 4 or 8');
      if (half !== undefined && half !== 0 && half !== 1) return fail('bad_message', 'half must be 0 or 1');
      return ok({ type: 'program.delivery', framesPerDatagram: frames, ...(half === undefined ? {} : { half }) });
    }
    case 'acoustic.report': {
      const report = parseAcousticReport(value);
      return report.ok ? ok({ type: 'acoustic.report', ...report.value }) : fail('bad_message', report.message);
    }
    case 'acoustic.ack': {
      const ack = parseAcousticAck(value);
      return ack.ok ? ok({ type: 'acoustic.ack', ...ack.value }) : fail('bad_message', ack.message);
    }
    case 'acoustic.plan': {
      if (typeof value.to !== 'string' || value.to.length === 0) {
        return fail('bad_message', 'to must be a peer id');
      }
      const plan = parseSpeakerPlan(value);
      return plan.ok ? ok({ type: 'acoustic.plan', to: value.to, ...plan.value }) : fail('bad_message', plan.message);
    }
    case 'acoustic.state': {
      if (typeof value.to !== 'string' || value.to.length === 0) {
        return fail('bad_message', 'to must be a peer id');
      }
      const state = parseSpeakerPlanningState(value);
      return state.ok ? ok({ type: 'acoustic.state', to: value.to, ...state.value }) : fail('bad_message', state.message);
    }
    default:
      return fail('bad_message', `unknown message type ${JSON.stringify(value.type)}`);
  }
}

export function parseProgramStream(value: unknown): ProgramStream | undefined {
  if (!isObject(value)) return undefined;
  const { epoch, firstSequence, opusHead, layout, paLatencyNanos } = value;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > 0xffff_ffff) return undefined;
  if (!isSequence(firstSequence)) return undefined;
  // Magic, version 1 and one or two channels, then pre-skip and input rate, then zero gain and mapping family 0.
  if (typeof opusHead !== 'string' || opusHead.length !== 38 || !/^4f7075734865616401(01|02)[0-9a-f]{12}000000$/.test(opusHead)) {
    return undefined;
  }
  if (paLatencyNanos !== undefined && !(Number.isInteger(paLatencyNanos) && (paLatencyNanos as number) >= 0 && (paLatencyNanos as number) <= MAX_PA_LATENCY_NANOS)) return undefined;
  if (layout !== undefined && (layout !== 'surround' || opusHead.slice(18, 20) !== '02')) return undefined;
  return { epoch, firstSequence, opusHead, ...(layout ? { layout } : {}), ...(paLatencyNanos !== undefined ? { paLatencyNanos: paLatencyNanos as number } : {}) };
}

/** A frame sequence as an exact decimal string, 0 to 2^63 − 1. */
function isSequence(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 19 && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= 0x7fff_ffff_ffff_ffffn;
}

export function isSessionCode(code: string): boolean {
  return code.length === SESSION_CODE_LENGTH && [...code].every((char) => SESSION_CODE_ALPHABET.includes(char));
}

const nameError = `name must be a string of at most ${MAX_NAME_LENGTH} characters`;

/** Optional display name: trimmed, at most MAX_NAME_LENGTH characters. `undefined` means invalid. */
function parseName(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const name = value.trim();
  return name.length <= MAX_NAME_LENGTH ? name : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ok(message: ClientMessage): ParseResult {
  return { ok: true, message };
}

function fail(code: ErrorCode, message: string): ParseResult {
  return { ok: false, code, message };
}
