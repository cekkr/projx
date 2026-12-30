import type { DjApi } from '../../shared/ipc.ts';
import { encodeProgramDatagram } from '../../shared/program-datagram.ts';
import type { AudioEngine } from './engine.ts';
import type { ProgramPacket } from './program-encoder.ts';

const RETRY_MS = 1_000;

/** Sends the DJ set's encoded program to the live party (docs/PROTOCOL.md §10.8), restarting it when its clock or encoder fails. */
export class ProgramSender {
  readonly #engine: AudioEngine;
  readonly #api: DjApi;
  readonly #onError: (error: Error) => void;
  #hostPeerId: string | null = null;
  #stopEncoding: (() => void) | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** Announcements and frames leave in the order they were encoded. */
  #queue: Promise<unknown> = Promise.resolve();
  #epoch: number | null = null;

  constructor(engine: AudioEngine, api: DjApi, onError: (error: Error) => void) {
    this.#engine = engine;
    this.#api = api;
    this.#onError = onError;
  }

  /** Starts sending for the party this app hosts as `hostPeerId`. The DJ set must be playing through projX. */
  start(hostPeerId: string): void {
    if (this.#hostPeerId === hostPeerId) return;
    this.stop();
    this.#hostPeerId = hostPeerId;
    void this.#encode(hostPeerId);
  }

  stop(): void {
    clearTimeout(this.#retry);
    this.#hostPeerId = null;
    this.#epoch = null;
    this.#stopEncoding?.();
    this.#stopEncoding = undefined;
  }

  async #encode(hostPeerId: string): Promise<void> {
    const fail = (error: Error) => {
      if (this.#hostPeerId !== hostPeerId) return;
      this.#stopEncoding = undefined;
      this.#onError(error);
      this.#retry = setTimeout(() => void this.#encode(hostPeerId), RETRY_MS);
    };
    try {
      const stop = await this.#engine.startProgramEncoding(this.#api.clock.probe, (packet) => this.#enqueue(hostPeerId, packet), fail);
      if (this.#hostPeerId === hostPeerId) this.#stopEncoding = stop;
      else stop();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #enqueue(hostPeerId: string, packet: ProgramPacket): void {
    this.#queue = this.#queue.then(async () => {
      if (this.#hostPeerId !== hostPeerId) return;
      if (packet.decoderConfig) {
        this.#epoch = null;
        const opusHead = Array.from(packet.decoderConfig.description, (byte) => byte.toString(16).padStart(2, '0')).join('');
        this.#epoch = await this.#api.program.announceStream(hostPeerId, String(packet.sequence), opusHead, packet.paLatencyNanos);
      }
      if (this.#epoch === null || this.#hostPeerId !== hostPeerId) return;
      const datagram = encodeProgramDatagram({
        epoch: this.#epoch, sequence: BigInt(packet.sequence), payload: packet.payload,
        captureReferenceNanos: packet.referenceNanos - BigInt(packet.paLatencyNanos),
        presentationReferenceNanos: packet.outputReferenceNanos,
      });
      if (datagram) this.#api.program.send(hostPeerId, datagram);
    }).catch((error: unknown) => {
      // The party ended between the packet and its announcement, or the helper refused the stream.
      if (this.#hostPeerId === hostPeerId) this.#onError(error instanceof Error ? error : new Error(String(error)));
    });
  }
}
