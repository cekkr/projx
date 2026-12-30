// In-memory session registry. Pure state: no sockets, no I/O, so it is unit-testable in isolation.

import { randomInt } from 'node:crypto';
import type { PlannerKind } from './spatial/index.ts';
import {
  SESSION_CODE_ALPHABET,
  SESSION_CODE_LENGTH,
  type ErrorCode,
  type PeerSummary,
  type ProgramStream,
  type Role,
} from './protocol.ts';

export interface Session {
  readonly code: string;
  readonly hostPeerId: string;
  /** Who plans spatial alignment (docs/PROTOCOL.md §9.1). */
  readonly planner: PlannerKind;
  /** Members in join order; the host is always first. */
  readonly members: Map<string, PeerSummary>;
  programStream?: ProgramStream;
}

/** Plain copy of a session, detached from the registry's live state. */
export interface SessionSnapshot {
  code: string;
  hostPeerId: string;
  planner: PlannerKind;
  members: PeerSummary[];
}

export type RegistryResult =
  | { ok: true; session: Session }
  | { ok: false; code: ErrorCode; message: string };

export interface RegistryLimits {
  maxSessions: number;
  maxPeersPerSession: number;
}

export interface LeaveOutcome {
  session: Session;
  role: Role;
  /** True when the host left: the session no longer exists and every remaining member was removed. */
  closed: boolean;
}

const MAX_CODE_ATTEMPTS = 16;

export function randomSessionCode(): string {
  let code = '';
  for (let i = 0; i < SESSION_CODE_LENGTH; i++) {
    code += SESSION_CODE_ALPHABET[randomInt(SESSION_CODE_ALPHABET.length)];
  }
  return code;
}

export class SessionRegistry {
  readonly #sessions = new Map<string, Session>();
  readonly #peerSessions = new Map<string, string>();
  readonly #limits: RegistryLimits;
  readonly #generateCode: () => string;

  constructor(limits: RegistryLimits, generateCode: () => string = randomSessionCode) {
    this.#limits = limits;
    this.#generateCode = generateCode;
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  /** Snapshot of every session and its members (host first), for in-process observers. */
  list(): SessionSnapshot[] {
    return [...this.#sessions.values()].map((session) => ({
      code: session.code,
      hostPeerId: session.hostPeerId,
      planner: session.planner,
      members: [...session.members.values()].map((member) => ({ ...member })),
    }));
  }

  session(code: string): Session | undefined {
    return this.#sessions.get(code);
  }

  sessionOf(peerId: string): Session | undefined {
    const code = this.#peerSessions.get(peerId);
    return code === undefined ? undefined : this.#sessions.get(code);
  }

  /** Creates a session with `peerId` as its host. `planner` records the choice signaling made. */
  create(peerId: string, name: string, planner: PlannerKind = 'host'): RegistryResult {
    if (this.#peerSessions.has(peerId)) {
      return { ok: false, code: 'already_in_session', message: 'leave the current session first' };
    }
    if (this.#sessions.size >= this.#limits.maxSessions) {
      return { ok: false, code: 'server_full', message: 'the helper has reached its session limit' };
    }
    const code = this.#uniqueCode();
    if (code === undefined) {
      return { ok: false, code: 'server_full', message: 'could not allocate a session code' };
    }
    const session: Session = {
      code,
      hostPeerId: peerId,
      planner,
      members: new Map([[peerId, { peerId, role: 'host', name }]]),
    };
    this.#sessions.set(code, session);
    this.#peerSessions.set(peerId, code);
    return { ok: true, session };
  }

  /** Adds `peerId` as a speaker. */
  join(code: string, peerId: string, name: string): RegistryResult {
    if (this.#peerSessions.has(peerId)) {
      return { ok: false, code: 'already_in_session', message: 'leave the current session first' };
    }
    const session = this.#sessions.get(code);
    if (!session) {
      return { ok: false, code: 'session_not_found', message: `no session ${code}` };
    }
    if (session.members.size >= this.#limits.maxPeersPerSession) {
      return { ok: false, code: 'session_full', message: `session ${code} is full` };
    }
    session.members.set(peerId, { peerId, role: 'speaker', name });
    this.#peerSessions.set(peerId, code);
    return { ok: true, session };
  }

  /** Removes `peerId` from its session. Removing the host closes the session for everyone. */
  leave(peerId: string): LeaveOutcome | undefined {
    const session = this.sessionOf(peerId);
    const member = session?.members.get(peerId);
    if (!session || !member) {
      return undefined;
    }
    if (member.role === 'host') {
      for (const memberId of session.members.keys()) {
        this.#peerSessions.delete(memberId);
      }
      this.#sessions.delete(session.code);
      return { session, role: 'host', closed: true };
    }
    session.members.delete(peerId);
    this.#peerSessions.delete(peerId);
    return { session, role: 'speaker', closed: false };
  }

  #uniqueCode(): string | undefined {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const code = this.#generateCode();
      if (!this.#sessions.has(code)) {
        return code;
      }
    }
    return undefined;
  }
}
