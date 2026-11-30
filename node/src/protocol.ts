// Helper wire protocol, version 0. Normative description: docs/PROTOCOL.md §6 (and §9 for acoustic.*).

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
  | ({ type: 'acoustic.report' } & AcousticReport)
  | ({ type: 'acoustic.ack' } & AcousticAck)
  | ({ type: 'acoustic.plan'; to: string } & SpeakerPlan)
  | ({ type: 'acoustic.state'; to: string } & SpeakerPlanningState);

export interface PeerSummary {
  peerId: string;
  role: Role;
  name: string;
}

export type ServerMessage =
  | { type: 'welcome'; peerId: string; protocolVersion: number }
  | { type: 'session.created'; sessionCode: string; peerId: string; planner: PlannerKind; speakerState?: true }
  | { type: 'session.joined'; sessionCode: string; peerId: string; hostPeerId: string }
  | { type: 'session.peers'; sessionCode: string; peers: PeerSummary[] }
  | { type: 'session.left'; sessionCode: string }
  | { type: 'session.closed'; sessionCode: string; reason: 'host_left' }
  | { type: 'clock.reply'; t0: number; t1: number; t2: number }
  | { type: 'relay'; from: string; payload: Record<string, unknown> }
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
