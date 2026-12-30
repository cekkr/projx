// The transport experiment (TRANSPORT_EXPERIMENTS.md): one phone's network, between it and a real helper on this
// machine (PROTOCOL §10.8). `FaultyLink` forwards its control connection and its datagrams with seeded latency,
// loss and outages. transport-main.ts owns the party, the phones and the measurement.
import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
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
}

export const PHONES: readonly LinkFaults[] = [
  { name: 'Booth Wi-Fi', seed: 31, latencyMs: { fixed: 1, jitter: 1 }, loss: 0 },
  { name: 'Busy Wi-Fi', seed: 32, latencyMs: { fixed: 3, jitter: 6 }, loss: 0.05 },
  { name: 'Roaming, 0.4 s without datagrams', seed: 33, latencyMs: { fixed: 2, jitter: 3 }, loss: 0.01, outageS: [14, 14.4] },
  { name: 'Datagrams blocked', seed: 34, latencyMs: { fixed: 2, jitter: 3 }, loss: 0, outageS: [0, Infinity] },
  { name: 'Datagrams blocked after 14 s', seed: 35, latencyMs: { fixed: 2, jitter: 3 }, loss: 0, outageS: [14, Infinity] },
];

const PROGRAM_FORMAT = 0x50584101;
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

/** Stands where the helper does for one phone. The helper's own port must have as many digits as this one's. */
export class FaultyLink {
  /** Sequences the phone was sent, over either path, and how many datagrams the link lost. */
  readonly delivered = new Set<number>();
  lost = 0;
  /** Bytes towards the phone by datagram. */
  datagramBytes = 0;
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
    link.#back.on('message', (bytes) => link.#pass(() => {
      if (!link.#phone) return;
      link.datagramBytes += bytes.length;
      if (bytes.length > 32 && bytes.readUInt32BE(0) === PROGRAM_FORMAT) link.delivered.add(Number(bytes.readBigInt64BE(8)));
      link.#front.send(bytes, link.#phone.port, link.#phone.address);
    }));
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

  #pass(send: () => void): void {
    const at = (performance.now() - this.#openedAt) / 1_000, [from, to] = this.#faults.outageS ?? [0, 0];
    if ((at >= from && at < to) || this.#random() < this.#faults.loss) {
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
        if (from === helper && at >= 0) chunk.write(own, at);
        if (from === helper) for (const sequence of frameSequences(chunk)) this.delivered.add(sequence);
        last = Math.max(last, performance.now() + this.#delayMs());
        schedule.at(last, () => { if (to.writable) to.write(chunk); });
      });
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    }
  }
}

/** Program frames in a piece of the control connection's bytes. */
function* frameSequences(chunk: Buffer): Generator<number> {
  const format = Buffer.alloc(4);
  format.writeUInt32BE(PROGRAM_FORMAT);
  for (let at = chunk.indexOf(format); at >= 0 && at + 16 <= chunk.length; at = chunk.indexOf(format, at + 4)) yield Number(chunk.readBigInt64BE(at + 8));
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
