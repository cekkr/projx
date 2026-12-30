// The program's datagram path to speakers (docs/PROTOCOL.md §10.8): wire formats, address validation, clock
// replies, recent frames, what each speaker is due, and repairs. No sockets or timers: the caller passes datagrams and the clock in, and
// sends what `receive` and `pathOf` tell it to.

import { createHmac, randomBytes } from 'node:crypto';
import { bundleFrames, programFrame } from './program.ts';

/** "PXP", "PXQ" and "PXN", each followed by version 1. */
const PROBE_FORMAT = 0x50585001;
const REPLY_FORMAT = 0x50585101;
const REPAIR_FORMAT = 0x50584e01;

const TOKEN_BYTES = 16;
/** A probe is as long as its reply, so the helper never amplifies traffic towards an unvalidated address. */
export const PROBE_BYTES = 36;
export const REPAIR_BYTES = 40;
export const REPAIR_SLOTS = 64;

/** Frames kept for repair: 3 s, the longest any speaker waits (§10.1). */
export const HELD_FRAMES = 300;
/** A path without a valid probe for this long goes back to the control connection. */
export const PATH_TIMEOUT_NANOS = 5e9;
/** Repairs at most double what a speaker receives, with a second's burst. */
const REPAIRS_PER_SECOND = 100;

export interface DatagramAddress {
  address: string;
  port: number;
}

/** What a speaker asked for with `program.delivery`. */
export interface ProgramDelivery {
  framesPerDatagram: 1 | 2 | 4 | 8;
  /** Only every other block of 8 slots, the even or the odd ones. A neighbour brings the rest over Bluetooth. */
  half?: 0 | 1;
}

const HALF_SLOTS = 8n;

interface SpeakerPath {
  peerId: string;
  token: string;
  /** The last address that echoed its cookie, and when it last did. */
  active: (DatagramAddress & { probedAt: number }) | undefined;
  repairs: number;
  repairsAt: number;
  delivery: ProgramDelivery;
  /** Spreads the speakers' bundles over the slots, so that they do not all leave at once. */
  stagger: bigint;
  /** The first slot not sent yet, in the epoch being sent. */
  next: { epoch: number; sequence: bigint } | undefined;
}

/** The latest frames of one epoch, for repairs. */
export class HeldFrames {
  readonly epoch: number;
  readonly #frames = new Map<bigint, Uint8Array>();
  #newest = -1n;

  constructor(epoch: number) {
    this.epoch = epoch;
  }

  hold(sequence: bigint, frame: Uint8Array): void {
    if (sequence <= this.#newest - BigInt(HELD_FRAMES)) return;
    this.#frames.set(sequence, frame);
    if (sequence <= this.#newest) return;
    this.#newest = sequence;
    // Sequences may jump over a capture gap, so the oldest are dropped by number, in insertion order.
    for (const held of this.#frames.keys()) {
      if (held > sequence - BigInt(HELD_FRAMES)) break;
      this.#frames.delete(held);
    }
  }

  frame(sequence: bigint): Uint8Array | undefined {
    return this.#frames.get(sequence);
  }

  get newest(): bigint { return this.#newest; }

  /** The frames from `sequence` on, in order. */
  from(sequence: bigint): Uint8Array[] {
    const frames: Uint8Array[] = [], oldest = this.#newest - BigInt(HELD_FRAMES) + 1n;
    for (let s = sequence > oldest ? sequence : oldest; s <= this.#newest; s++) {
      const frame = this.#frames.get(s);
      if (frame) frames.push(frame);
    }
    return frames;
  }
}

export interface DatagramRelayOptions {
  /** Helper monotonic clock in nanoseconds. */
  now: () => number;
  send: (bytes: Uint8Array, to: DatagramAddress) => void;
  /** The frames of the session a speaker is in. */
  heldFor: (peerId: string) => HeldFrames | undefined;
}

export class DatagramRelay {
  readonly #options: DatagramRelayOptions;
  readonly #byToken = new Map<string, SpeakerPath>();
  readonly #byPeer = new Map<string, SpeakerPath>();
  readonly #secret = randomBytes(32);
  #registered = 0n;
  repairedFrames = 0;

  constructor(options: DatagramRelayOptions) {
    this.#options = options;
  }

  /** Speakers currently served by datagram. */
  get activePaths(): number {
    let count = 0;
    for (const peerId of this.#byPeer.keys()) if (this.pathOf(peerId)) count++;
    return count;
  }

  /** Issues a joined speaker's secret, sent once over its control connection. */
  register(peerId: string): string {
    this.unregister(peerId);
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    const path: SpeakerPath = {
      peerId, token, active: undefined, repairs: REPAIRS_PER_SECOND, repairsAt: this.#options.now(),
      delivery: { framesPerDatagram: 1 }, stagger: this.#registered++, next: undefined,
    };
    this.#byToken.set(token, path);
    this.#byPeer.set(peerId, path);
    return token;
  }

  unregister(peerId: string): void {
    const path = this.#byPeer.get(peerId);
    if (!path) return;
    this.#byPeer.delete(peerId);
    this.#byToken.delete(path.token);
  }

  /** Changes how a speaker gets the program from the next frame on. */
  deliver(peerId: string, delivery: ProgramDelivery): void {
    const path = this.#byPeer.get(peerId);
    if (path) path.delivery = delivery;
  }

  framesPerDatagram(peerId: string): number {
    return this.#byPeer.get(peerId)?.delivery.framesPerDatagram ?? 1;
  }

  /**
   * What to send a speaker now that the newest frame is held, over its path or its connection. Speakers that are due
   * the same frames share one set of bytes through `made`, which lives as long as one frame is sent on.
   */
  due(peerId: string, held: HeldFrames, made: Map<string, Uint8Array[]>): Uint8Array[] {
    const path = this.#byPeer.get(peerId), { newest, epoch } = held;
    if (!path) return [held.frame(newest)!];
    // Without a path the whole program goes over the connection.
    const half = this.pathOf(peerId) && path.delivery.half, frames = BigInt(path.delivery.framesPerDatagram);
    const stagger = half === undefined ? path.stagger : 0n;
    if ((newest + stagger) % frames !== frames - 1n) return [];
    const from = path.next?.epoch === epoch ? path.next.sequence : newest - frames + 1n;
    path.next = { epoch, sequence: newest + 1n };
    const key = `${from} ${frames} ${half}`;
    let datagrams = made.get(key);
    if (!datagrams) {
      const all = held.from(from);
      const due = half === undefined ? all : all.filter((frame) => (programFrame(frame)!.sequence / HALF_SLOTS) % 2n === BigInt(half));
      made.set(key, datagrams = frames > 1n ? bundleFrames(due) : due);
    }
    return datagrams;
  }

  /** The held frames from `sequence` on, for a speaker whose path died. The frames after them follow as they come. */
  resume(peerId: string, held: HeldFrames, sequence: bigint): Uint8Array[] {
    const path = this.#byPeer.get(peerId), frames = held.from(sequence);
    if (path) path.next = { epoch: held.epoch, sequence: held.newest + 1n };
    return this.framesPerDatagram(peerId) > 1 ? bundleFrames(frames) : frames;
  }

  /** Where to send a speaker's program, or undefined while it has no live path. */
  pathOf(peerId: string): DatagramAddress | undefined {
    const active = this.#byPeer.get(peerId)?.active;
    return active && this.#options.now() - active.probedAt < PATH_TIMEOUT_NANOS ? active : undefined;
  }

  /** Ends a path that the speaker says is dead. Returns whether it was live. A probe with the cookie opens it again. */
  close(peerId: string): boolean {
    const live = this.pathOf(peerId) !== undefined;
    if (live) this.#byPeer.get(peerId)!.active = undefined;
    return live;
  }

  /** Handles one datagram from the network. Anything malformed or unknown is dropped without a reply. */
  receive(bytes: Uint8Array, from: DatagramAddress, receivedAt: number): void {
    if (bytes.byteLength !== PROBE_BYTES && bytes.byteLength !== REPAIR_BYTES) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const format = view.getUint32(0);
    const path = this.#byToken.get(Buffer.from(bytes.buffer, bytes.byteOffset + 4, TOKEN_BYTES).toString('hex'));
    if (!path) return;
    if (format === PROBE_FORMAT && bytes.byteLength === PROBE_BYTES) this.#answerProbe(path, view, from, receivedAt);
    else if (format === REPAIR_FORMAT && bytes.byteLength === REPAIR_BYTES) this.#repair(path, view, from, receivedAt);
  }

  /**
   * Every probe is answered with clock timestamps and the address's cookie. Only an address that echoes the
   * cookie receives the program, so a member cannot point the stream at someone else's machine.
   */
  #answerProbe(path: SpeakerPath, view: DataView, from: DatagramAddress, receivedAt: number): void {
    const cookie = this.#cookie(path.token, from);
    if (view.getBigUint64(28) === cookie) path.active = { address: from.address, port: from.port, probedAt: receivedAt };
    const reply = new DataView(new ArrayBuffer(PROBE_BYTES));
    reply.setUint32(0, REPLY_FORMAT);
    reply.setBigInt64(4, view.getBigInt64(20));
    reply.setBigInt64(12, BigInt(receivedAt));
    reply.setBigUint64(28, cookie);
    // Last, so the reply's own preparation is not counted as network time.
    reply.setBigInt64(20, BigInt(this.#options.now()));
    this.#options.send(new Uint8Array(reply.buffer), from);
  }

  #repair(path: SpeakerPath, view: DataView, from: DatagramAddress, receivedAt: number): void {
    const to = this.pathOf(path.peerId);
    const held = this.#options.heldFor(path.peerId);
    if (!to || to.address !== from.address || to.port !== from.port || held?.epoch !== view.getUint32(20)) return;
    path.repairs = Math.min(REPAIRS_PER_SECOND, path.repairs + ((receivedAt - path.repairsAt) * REPAIRS_PER_SECOND) / 1e9);
    path.repairsAt = receivedAt;
    const first = view.getBigInt64(24), missing = view.getBigUint64(32);
    const frames: Uint8Array[] = [];
    for (let slot = 0n; slot < BigInt(REPAIR_SLOTS) && path.repairs >= 1; slot++) {
      const frame = (missing >> slot) & 1n ? held.frame(first + slot) : undefined;
      if (!frame) continue;
      path.repairs--;
      frames.push(frame);
    }
    this.repairedFrames += frames.length;
    for (const bytes of path.delivery.framesPerDatagram > 1 ? bundleFrames(frames) : frames) this.#options.send(bytes, to);
  }

  /** Never zero, which is what a speaker sends before it has one. */
  #cookie(token: string, { address, port }: DatagramAddress): bigint {
    return createHmac('sha256', this.#secret).update(`${token} ${address} ${port}`).digest().readBigUInt64BE() | 1n;
  }
}
