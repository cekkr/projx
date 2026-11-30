import { isInt64 } from './clock-sync.ts';

const FORMAT = 0x50584101; // ASCII PXA followed by the version.
const HEADER_BYTES = 32;
const MAX_DATAGRAM_BYTES = 1_024;
const MAX_EPOCH = 0xffff_ffff;

export interface ProgramDatagram {
  epoch: number;
  sequence: bigint;
  captureReferenceNanos: bigint;
  presentationReferenceNanos: bigint;
  payload: Uint8Array<ArrayBuffer>;
}

/** Serializes a 10 ms Opus frame once both reference-clock instants are known. */
export function encodeProgramDatagram(frame: ProgramDatagram): Uint8Array<ArrayBuffer> | undefined {
  const { epoch, sequence, captureReferenceNanos, presentationReferenceNanos, payload } = frame;
  if (!Number.isInteger(epoch) || epoch <= 0 || epoch > MAX_EPOCH
    || sequence < 0n || !isInt64(sequence)
    || !isInt64(captureReferenceNanos) || !isInt64(presentationReferenceNanos)
    || presentationReferenceNanos < captureReferenceNanos
    || payload.byteLength === 0 || payload.byteLength > MAX_DATAGRAM_BYTES - HEADER_BYTES) return undefined;
  const datagram = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(datagram.buffer);
  view.setUint32(0, FORMAT);
  view.setUint32(4, epoch);
  view.setBigInt64(8, sequence);
  view.setBigInt64(16, captureReferenceNanos);
  view.setBigInt64(24, presentationReferenceNanos);
  datagram.set(payload, HEADER_BYTES);
  return datagram;
}

export function parseProgramDatagram(datagram: Uint8Array): ProgramDatagram | undefined {
  if (datagram.byteLength <= HEADER_BYTES || datagram.byteLength > MAX_DATAGRAM_BYTES) return undefined;
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  if (view.getUint32(0) !== FORMAT) return undefined;
  const epoch = view.getUint32(4);
  const sequence = view.getBigInt64(8);
  const captureReferenceNanos = view.getBigInt64(16);
  const presentationReferenceNanos = view.getBigInt64(24);
  if (epoch === 0 || sequence < 0n || presentationReferenceNanos < captureReferenceNanos) return undefined;
  const payload = new Uint8Array(datagram.subarray(HEADER_BYTES));
  return { epoch, sequence, captureReferenceNanos, presentationReferenceNanos, payload };
}
