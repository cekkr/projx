// A single AudioWorklet producer and a single encoder worker consumer share complete frames, one plane per channel.
import type { ProgramLayout } from '../../shared/program-layout.ts';

export const PROGRAM_FRAME_US = 10_000;
const SLOTS = 8;
/** Complete frames the buffer holds before the writer drops whole frames. */
export const PROGRAM_BUFFER_CAPACITY = SLOTS - 1;
const READ = 0;
const WRITE = 1;

export interface ProgramBuffer {
  framesPerPacket: number;
  channels: number;
  cursors: SharedArrayBuffer;
  sequences: SharedArrayBuffer;
  samples: SharedArrayBuffer;
  packetsInFlight: SharedArrayBuffer;
}

export interface OpusStreamConfig {
  codec: 'opus';
  sampleRate: number;
  /** The program's layout. For surround the header describes each of the three stereo streams. */
  layout: ProgramLayout;
  numberOfChannels: 1 | 2;
  description: Uint8Array<ArrayBuffer>;
}

export type ProgramEncoderMessage =
  | { type: 'packet'; sequence: number; payload: Uint8Array<ArrayBuffer>; decoderConfig?: OpusStreamConfig }
  | { type: 'error'; message: string };

export function createProgramBuffer(sampleRate: number, channels: number): ProgramBuffer {
  const framesPerPacket = sampleRate * PROGRAM_FRAME_US / 1_000_000;
  if (!Number.isSafeInteger(framesPerPacket) || framesPerPacket <= 0) {
    throw new Error('The PA sample rate cannot be divided into 10 ms frames');
  }
  return {
    framesPerPacket,
    channels,
    cursors: new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT),
    sequences: new SharedArrayBuffer(SLOTS * Float64Array.BYTES_PER_ELEMENT),
    samples: new SharedArrayBuffer(SLOTS * framesPerPacket * channels * Float32Array.BYTES_PER_ELEMENT),
    packetsInFlight: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  };
}

export class ProgramBufferWriter {
  readonly #framesPerPacket: number;
  readonly #channels: number;
  readonly #cursors: Int32Array;
  readonly #sequences: Float64Array;
  readonly #samples: Float32Array;
  #slot = -1;
  #nextFrame = -1;

  constructor(buffer: ProgramBuffer) {
    this.#framesPerPacket = buffer.framesPerPacket;
    this.#channels = buffer.channels;
    this.#cursors = new Int32Array(buffer.cursors);
    this.#sequences = new Float64Array(buffer.sequences);
    this.#samples = new Float32Array(buffer.samples);
  }

  /** Rendering-thread path: one array per channel, missing ones silent. Frames start on the context's 10 ms boundaries. */
  write(input: readonly Float32Array[] | undefined, firstFrame: number, frameCount: number): void {
    const size = this.#framesPerPacket;
    if (firstFrame !== this.#nextFrame) this.#slot = -1;
    this.#nextFrame = firstFrame + frameCount;
    for (let consumed = 0; consumed < frameCount;) {
      const frame = firstFrame + consumed;
      const offset = frame % size;
      if (offset === 0) {
        const write = Atomics.load(this.#cursors, WRITE);
        this.#slot = (write + 1) % SLOTS === Atomics.load(this.#cursors, READ) ? -1 : write;
      }
      const count = Math.min(size - offset, frameCount - consumed);
      if (this.#slot !== -1) {
        for (let channel = 0; channel < this.#channels; channel++) {
          const plane = input?.[channel];
          const start = (this.#slot * this.#channels + channel) * size + offset;
          for (let i = 0; i < count; i++) this.#samples[start + i] = plane?.[consumed + i] ?? 0;
        }
        if (offset + count === size) {
          this.#sequences[this.#slot] = Math.floor(frame / size);
          Atomics.store(this.#cursors, WRITE, (this.#slot + 1) % SLOTS);
          Atomics.notify(this.#cursors, WRITE, 1);
          this.#slot = -1;
        }
      }
      consumed += count;
    }
  }
}

export class ProgramBufferReader {
  readonly #cursors: Int32Array;
  readonly #sequences: Float64Array;
  readonly #samples: Float32Array<SharedArrayBuffer>[];

  constructor(buffer: ProgramBuffer) {
    this.#cursors = new Int32Array(buffer.cursors);
    this.#sequences = new Float64Array(buffer.sequences);
    this.#samples = Array.from({ length: SLOTS }, (_, slot) => new Float32Array(
      buffer.samples, slot * buffer.framesPerPacket * buffer.channels * Float32Array.BYTES_PER_ELEMENT,
      buffer.framesPerPacket * buffer.channels,
    ));
  }

  /** The channels follow one another. The samples belong to the reader until the synchronous callback returns. */
  read(consume: (sequence: number, samples: Float32Array<SharedArrayBuffer>) => void): boolean {
    const read = Atomics.load(this.#cursors, READ);
    if (read === Atomics.load(this.#cursors, WRITE)) return false;
    consume(this.#sequences[read]!, this.#samples[read]!);
    Atomics.store(this.#cursors, READ, (read + 1) % SLOTS);
    return true;
  }

  async waitForFrame(): Promise<void> {
    const write = Atomics.load(this.#cursors, WRITE);
    if (Atomics.load(this.#cursors, READ) === write) {
      const waiter = Atomics.waitAsync(this.#cursors, WRITE, write);
      if (waiter.async) await waiter.value;
    }
  }
}
