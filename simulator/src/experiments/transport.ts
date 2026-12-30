// The transport experiment (TRANSPORT_EXPERIMENTS.md): one phone's network, between it and a real helper on this
// machine (PROTOCOL §10.8). `FaultyLink` forwards its control connection and its datagrams with seeded latency,
// loss and outages. `BluetoothLink` joins two phones' radios (§10.9). transport-main.ts owns the party, the phones and the measurement.
import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { programFrame, programFrames } from 'projx-node-helper/program';
import { mulberry32 } from '../world/random.ts';

export interface LinkFaults {
  name: string;
  seed: number;
  /** Each way: fixed, and the mean of an exponential part. */
  latencyMs: { fixed: number; jitter: number };
  /** Share of datagrams lost, each way. */
  loss: number;
  /** No datagram passes between these seconds after the link opened. */
  outageS?: [number, number];
  /** The outage holds up the control connection too. */
  outageOfAll?: boolean;
  /** Hides that the helper can bundle, as if it were an older one. */
  singleFrames?: boolean;
}

export const PHONES: readonly LinkFaults[] = [
  { name: 'Booth Wi-Fi', seed: 31, latencyMs: { fixed: 1, jitter: 1 }, loss: 0 },
  { name: 'Busy Wi-Fi', seed: 32, latencyMs: { fixed: 3, jitter: 6 }, loss: 0.05 },
  { name: 'Roaming, 0.4 s without datagrams', seed: 33, latencyMs: { fixed: 2, jitter: 3 }, loss: 0.01, outageS: [14, 14.4] },
  { name: 'Datagrams blocked', seed: 34, latencyMs: { fixed: 2, jitter: 3 }, loss: 0, outageS: [0, Infinity] },
  { name: 'Datagrams blocked after 14 s', seed: 35, latencyMs: { fixed: 2, jitter: 3 }, loss: 0, outageS: [14, Infinity] },
];

/** A phone reached over the internet rather than the booth's Wi-Fi. */
const INTERNET = { latencyMs: { fixed: 20, jitter: 8 }, loss: 0.02 };
const RADIO: Omit<RadioFaults, 'seed'> = { kbps: 400, intervalMs: 30, retry: 0.05 };
const OUTAGE: [number, number] = [14, 18];

/** One phone alone, or two joined by Bluetooth. */
export const MIXED: readonly { phones: readonly LinkFaults[]; radio?: RadioFaults }[] = [
  { phones: [{ name: 'Internet only', seed: 41, ...INTERNET }] },
  { phones: [{ name: 'Internet and Bluetooth, a', seed: 42, ...INTERNET }, { name: 'Internet and Bluetooth, b', seed: 43, ...INTERNET }], radio: { seed: 51, ...RADIO } },
  { phones: [{ name: 'Internet out for 4 s, no Bluetooth', seed: 44, ...INTERNET, outageS: OUTAGE, outageOfAll: true }] },
  {
    phones: [{ name: 'Internet out for 4 s, with Bluetooth', seed: 45, ...INTERNET, outageS: OUTAGE, outageOfAll: true }, { name: 'Its neighbour', seed: 46, ...INTERNET }],
    radio: { seed: 52, ...RADIO },
  },
  {
    phones: [{ name: 'Bluetooth lost for 3 s, a', seed: 47, ...INTERNET }, { name: 'Bluetooth lost for 3 s, b', seed: 48, ...INTERNET }],
    radio: { seed: 53, ...RADIO, outageS: [12, 15], drops: true },
  },
  {
    phones: [{ name: 'Bluetooth too slow, a', seed: 49, ...INTERNET }, { name: 'Bluetooth too slow, b', seed: 50, ...INTERNET }],
    radio: { seed: 54, ...RADIO, kbps: 60 },
  },
];

const PROGRAM_FORMAT = 0x50584101, BUNDLE_FORMAT = 0x50584201;
export const SLOT_NANOS = 10_000_000;
/** From capture to the encoder's packet, and to the PA. */
const ENCODER_NANOS = 26_500_000;
export const PA_LATENCY_NANOS = 5_000_000;

/**
 * Runs work at an instant of `performance.now()`. A Node timer counts whole milliseconds, which on a steady stream of
 * probes makes one direction slower than the other by a constant part of one, so the last 2 ms are polled.
 */
class Schedule {
  #due: { at: number; work: () => void }[] = [];
  #waiting = false;

  at(at: number, work: () => void): void {
    let index = this.#due.length;
    while (index > 0 && this.#due[index - 1]!.at > at) index--;
    this.#due.splice(index, 0, { at, work });
    this.#wait();
  }

  #wait(): void {
    if (this.#waiting || !this.#due.length) return;
    this.#waiting = true;
    const left = this.#due[0]!.at - performance.now();
    const next = () => {
      this.#waiting = false;
      while (this.#due.length && this.#due[0]!.at <= performance.now()) this.#due.shift()!.work();
      this.#wait();
    };
    // New work may come before the first in line, so a timer never sleeps for longer than the shortest trip.
    if (left > 3) setTimeout(next, 1);
    else setImmediate(next);
  }
}

const schedule = new Schedule();

/** An IP and a UDP header. */
const DATAGRAM_HEADERS = 28;

/** Stands where the helper does for one phone. The helper's own port must have as many digits as this one's. */
export class FaultyLink {
  /** Sequences the phone was sent, over either path, and how many datagrams the link lost. */
  readonly delivered = new Set<number>();
  lost = 0;
  /** What the helper sent by datagram, clock replies left out, with IP and UDP headers. */
  programDatagrams = 0;
  programBytes = 0;
  readonly #faults: LinkFaults;
  readonly #random: () => number;
  readonly #helperPort: number;
  readonly #openedAt = performance.now();
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #front: DatagramSocket;
  #back: DatagramSocket;
  #phone: AddressInfo | undefined;

  private constructor(helperPort: number, faults: LinkFaults) {
    this.#helperPort = helperPort;
    this.#faults = faults;
    this.#random = mulberry32(faults.seed);
    this.#front = createSocket('udp4');
    this.#back = createSocket('udp4');
    this.#server = createServer((phone) => this.#join(phone));
  }

  static async open(helperPort: number, faults: LinkFaults): Promise<FaultyLink> {
    const link = new FaultyLink(helperPort, faults);
    link.#server.listen(0, '127.0.0.1');
    await once(link.#server, 'listening');
    link.#front.bind(0, '127.0.0.1');
    await once(link.#front, 'listening');
    link.#back.connect(helperPort, '127.0.0.1');
    await once(link.#back, 'connect');
    if (String(link.#front.address().port).length !== String(helperPort).length) throw new Error('ports of different lengths');
    link.#front.on('message', (bytes, from) => {
      link.#phone = from as unknown as AddressInfo;
      link.#pass(() => link.#back.send(bytes));
    });
    link.#back.on('message', (bytes) => {
      const sequences = sequencesIn(bytes);
      if (sequences.length) {
        link.programDatagrams++;
        link.programBytes += bytes.length + DATAGRAM_HEADERS;
      }
      link.#pass(() => {
        if (!link.#phone) return;
        for (const sequence of sequences) link.delivered.add(sequence);
        link.#front.send(bytes, link.#phone.port, link.#phone.address);
      });
    });
    for (const socket of [link.#front, link.#back]) socket.on('error', () => {});
    return link;
  }

  get controlPort(): number { return (this.#server.address() as AddressInfo).port; }

  close(): void {
    this.#server.close();
    for (const socket of this.#sockets) socket.destroy();
    this.#front.close();
    this.#back.close();
  }

  #delayMs(): number {
    const { fixed, jitter } = this.#faults.latencyMs;
    return fixed - jitter * Math.log(1 - this.#random());
  }

  /** Milliseconds until the outage ends, or 0 outside it. */
  #outage(): number {
    const at = (performance.now() - this.#openedAt) / 1_000, [from, to] = this.#faults.outageS ?? [0, 0];
    return at >= from && at < to ? 1_000 * (to - at) : 0;
  }

  #pass(send: () => void): void {
    if (this.#outage() || this.#random() < this.#faults.loss) {
      this.lost++;
      return;
    }
    schedule.at(performance.now() + this.#delayMs(), () => {
      try {
        send();
      } catch {
        // Closed meanwhile.
      }
    });
  }

  /** The control connection keeps its order. The helper's offer is rewritten to this link's datagram port. */
  #join(phone: Socket): void {
    const helper = connect(this.#helperPort, '127.0.0.1');
    const offered = `"port":${this.#helperPort}`, own = `"port":${this.#front.address().port}`;
    for (const [from, to] of [[phone, helper], [helper, phone]] as const) {
      this.#sockets.add(from);
      from.setNoDelay(true);
      let last = 0;
      from.on('data', (chunk: Buffer) => {
        const at = chunk.indexOf(offered);
        if (from === helper && at >= 0) {
          chunk.write(own, at);
          const bundles = this.#faults.singleFrames ? chunk.indexOf('"bundles":true') : -1;
          if (bundles >= 0) chunk.write('"bundles":null', bundles);
        }
        last = Math.max(last, performance.now() + this.#delayMs() + (this.#faults.outageOfAll ? this.#outage() : 0));
        schedule.at(last, () => {
          if (!to.writable) return;
          if (from === helper) for (const sequence of frameSequences(chunk)) this.delivered.add(sequence);
          to.write(chunk);
        });
      });
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    }
  }
}

function sequencesIn(message: Uint8Array): number[] {
  return programFrames(message).map((frame) => Number(programFrame(frame)!.sequence));
}

/** Program frames in a piece of the control connection's bytes, where nothing marks a frame's end but its successor. */
function* frameSequences(chunk: Buffer): Generator<number> {
  for (const [format, isBundle] of [[PROGRAM_FORMAT, false], [BUNDLE_FORMAT, true]] as const) {
    const mark = Buffer.alloc(4);
    mark.writeUInt32BE(format);
    for (let at = chunk.indexOf(mark); at >= 0 && at + 34 <= chunk.length; at = chunk.indexOf(mark, at + 4)) {
      const first = Number(chunk.readBigInt64BE(at + 8));
      if (!isBundle) {
        yield first;
        continue;
      }
      // The WebSocket header before it holds the length.
      const length = at >= 2 && chunk[at - 2] === 0x82 ? chunk[at - 1]! : at >= 4 ? chunk.readUInt16BE(at - 2) : 0;
      for (const sequence of sequencesIn(chunk.subarray(at, at + length))) yield sequence;
    }
  }
}

export interface RadioFaults {
  seed: number;
  /** Both directions share this, headers included. */
  kbps: number;
  /** Data waits for the next connection event, and for another one when it has to be sent again. */
  intervalMs: number;
  retry: number;
  /** Seconds after the link opened in which nothing gets through. */
  outageS?: [number, number];
  /** Whether the link is lost in the outage, and found again after it. Otherwise its messages wait. */
  drops?: boolean;
}

const SEGMENT_BYTES = 244, SEGMENT_HEADERS = 14;

/** A Bluetooth connection between two phones: ordered, lossless and slow. The phones' `SimulatedRadio`s use its ports. */
export class BluetoothLink {
  /** Program frames each phone got here before its own network brought them, its messages' bytes, and those of them that are program. */
  readonly ends = [0, 1].map(() => ({ first: 0, messages: 0, bytes: 0, programBytes: 0 }));
  readonly #faults: RadioFaults;
  readonly #delivered: readonly Set<number>[];
  readonly #random: () => number;
  readonly #servers: Server[] = [];
  readonly #sockets: (Socket | undefined)[] = [undefined, undefined];
  #openedAt = Infinity;
  #busyUntil = 0;
  #isUp = false;
  readonly #timers: ReturnType<typeof setTimeout>[] = [];

  private constructor(faults: RadioFaults, delivered: readonly Set<number>[]) {
    this.#faults = faults;
    this.#delivered = delivered;
    this.#random = mulberry32(faults.seed);
  }

  /** `delivered` are the frames each phone has, by either way. */
  static async open(faults: RadioFaults, delivered: readonly [Set<number>, Set<number>]): Promise<BluetoothLink> {
    const link = new BluetoothLink(faults, delivered);
    for (const end of [0, 1]) {
      const server = createServer((socket) => link.#join(end, socket));
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      link.#servers.push(server);
    }
    return link;
  }

  port(end: number): number { return (this.#servers[end]!.address() as AddressInfo).port; }

  close(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    for (const server of this.#servers) server.close();
    for (const socket of this.#sockets) socket?.destroy();
  }

  #join(end: number, socket: Socket): void {
    this.#sockets[end] = socket;
    socket.setNoDelay(true);
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {
        const size = pending.readUInt32BE();
        this.#carry(end, pending.subarray(6, 4 + size));
        pending = pending.subarray(4 + size);
      }
    });
    if (!this.#sockets[1 - end]) return;
    this.#openedAt = performance.now();
    this.#set(true);
    if (!this.#faults.drops || !this.#faults.outageS) return;
    for (const [i, at] of this.#faults.outageS.entries()) this.#timers.push(setTimeout(() => this.#set(i === 1), 1_000 * at));
  }

  #set(isUp: boolean): void {
    this.#isUp = isUp;
    for (const end of [0, 1]) this.#tell(end, isUp ? 0 : 1, Buffer.alloc(0));
  }

  #tell(end: number, kind: number, body: Uint8Array): void {
    const header = Buffer.alloc(6);
    header.writeUInt32BE(body.length + 2);
    header[4] = kind;
    header[5] = 1 - end;
    this.#sockets[end]?.write(Buffer.concat([header, body]));
  }

  #carry(from: number, message: Buffer): void {
    if (!this.#isUp) return;
    const bytes = message.length + Math.ceil(message.length / SEGMENT_BYTES) * SEGMENT_HEADERS, { outageS, drops, intervalMs, kbps, retry } = this.#faults;
    let start = Math.max(performance.now(), this.#busyUntil);
    const [outageFrom, outageTo] = (outageS ?? [Infinity, Infinity]).map((s) => this.#openedAt + 1_000 * s) as [number, number];
    if (start >= outageFrom && start < outageTo) start = outageTo;
    this.#busyUntil = start + (8 * bytes) / kbps;
    let at = this.#busyUntil + intervalMs * this.#random();
    while (this.#random() < retry) at += intervalMs;
    const sequences = sequencesIn(message), to = this.ends[1 - from]!, own = this.ends[from]!;
    own.messages++;
    own.bytes += bytes;
    if (sequences.length) own.programBytes += bytes;
    const sent = Buffer.alloc(4);
    sent.writeUInt32BE(message.length);
    schedule.at(this.#busyUntil, () => this.#tell(from, 3, sent));
    // Later messages do not overtake one that is sent again.
    at = this.#arrives[from] = Math.max(at, this.#arrives[from]!);
    schedule.at(at, () => {
      if (drops && !this.#isUp) return;
      for (const sequence of sequences) {
        if (!this.#delivered[1 - from]!.has(sequence)) to.first++;
        this.#delivered[1 - from]!.add(sequence);
      }
      this.#tell(1 - from, 2, message);
    });
  }

  readonly #arrives = [0, 0];
}

/** The DJ app's side of the control connection. */
export class ProgramHost {
  readonly sessionCode: string;
  readonly #socket: WebSocket;
  #timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(socket: WebSocket, sessionCode: string) {
    this.#socket = socket;
    this.sessionCode = sessionCode;
  }

  static async open(port: number): Promise<ProgramHost> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const sessionCode = await new Promise<string>((resolve, reject) => {
      socket.addEventListener('error', () => reject(new Error('no helper')));
      socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(String(data)) as { type: string; sessionCode: string };
        if (message.type === 'welcome') socket.send(JSON.stringify({ v: 0, type: 'session.create', name: 'Beethoven', planner: 'helper' }));
        if (message.type === 'session.created') resolve(message.sessionCode);
      });
    });
    return new ProgramHost(socket, sessionCode);
  }

  /** Streams from now on, each frame when its encoder would have it. Returns the first capture instant. */
  stream(packets: readonly Buffer[], opusHead: string, referenceNow: () => number): number {
    this.#socket.send(JSON.stringify({
      v: 0, type: 'acoustic.report', delayWindow: { minNanos: 0, maxNanos: 0 }, bands: [true, true, true, true, true, true], maxBandSpreadNanos: 0, observations: [],
    }));
    this.#socket.send(JSON.stringify({ v: 0, type: 'program.stream', epoch: 1, firstSequence: '0', opusHead, paLatencyNanos: PA_LATENCY_NANOS }));
    const first = referenceNow();
    let sequence = 0;
    const step = () => {
      while (sequence < packets.length && first + sequence * SLOT_NANOS + ENCODER_NANOS <= referenceNow()) {
        const header = Buffer.alloc(32), capture = BigInt(first + sequence * SLOT_NANOS);
        header.writeUInt32BE(PROGRAM_FORMAT, 0);
        header.writeUInt32BE(1, 4);
        header.writeBigInt64BE(BigInt(sequence), 8);
        header.writeBigInt64BE(capture, 16);
        header.writeBigInt64BE(capture + BigInt(PA_LATENCY_NANOS), 24);
        this.#socket.send(Buffer.concat([header, packets[sequence]!]));
        sequence++;
      }
      this.#timer = setTimeout(step, 2);
    };
    step();
    return first;
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#socket.close();
  }
}
