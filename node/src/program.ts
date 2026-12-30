// The program's wire formats (docs/PROTOCOL.md §10.4 and §10.8): one 10 ms frame in a datagram, or a bundle of
// consecutive frames under one header. Both carry the same frames, so a receiver takes either at any time.

/** "PXA" and "PXB", each followed by version 1. */
const PROGRAM_FORMAT = 0x50584101;
const BUNDLE_FORMAT = 0x50584201;

const HEADER_BYTES = 32;
const MAX_FRAME_BYTES = 1_024;
/** With IP and UDP headers this stays under IPv6's smallest link, 1,280 bytes, so no network splits it. */
export const MAX_BUNDLE_BYTES = 1_200;
export const MAX_BUNDLE_FRAMES = 8;
const SLOT_NANOS = 10_000_000n;

/** A program frame's place in its stream, or undefined for bytes that are not a program datagram v1. */
export function programFrame(bytes: Uint8Array): { epoch: number; sequence: bigint } | undefined {
  if (bytes.byteLength <= HEADER_BYTES || bytes.byteLength > MAX_FRAME_BYTES) return undefined;
  const view = viewOf(bytes);
  const epoch = view.getUint32(4), sequence = view.getBigInt64(8);
  if (view.getUint32(0) !== PROGRAM_FORMAT || epoch === 0 || sequence < 0n || view.getBigInt64(24) < view.getBigInt64(16)) return undefined;
  return { epoch, sequence };
}

/**
 * Packs valid frames, given in order, into as few datagrams as hold them. Only consecutive frames of one epoch share
 * a datagram, and one that shares with none is sent as it is.
 */
export function bundleFrames(frames: readonly Uint8Array[]): Uint8Array[] {
  const datagrams: Uint8Array[] = [];
  let run: Uint8Array[] = [], bytes = 0;
  const close = () => {
    if (run.length) datagrams.push(run.length === 1 ? run[0]! : bundle(run, bytes));
    run = [];
  };
  for (const frame of frames) {
    const added = frame.byteLength - HEADER_BYTES + 6;
    if (run.length === MAX_BUNDLE_FRAMES || bytes + added > MAX_BUNDLE_BYTES || (run.length && !follows(run.at(-1)!, frame))) close();
    // The first frame needs no steps, only its length.
    bytes = run.length ? bytes + added : frame.byteLength + 2;
    run.push(frame);
  }
  close();
  return datagrams;
}

/** The frames in a datagram as program datagrams v1, byte for byte what was bundled. Empty when it is not valid. */
export function programFrames(bytes: Uint8Array): Uint8Array[] {
  if (programFrame(bytes)) return [bytes];
  if (bytes.byteLength <= HEADER_BYTES || bytes.byteLength > MAX_BUNDLE_BYTES) return [];
  const view = viewOf(bytes), frames: Uint8Array[] = [];
  if (view.getUint32(0) !== BUNDLE_FORMAT) return [];
  let sequence = view.getBigInt64(8), capture = view.getBigInt64(16), presentation = view.getBigInt64(24), at = HEADER_BYTES;
  while (at < bytes.byteLength) {
    if (frames.length) {
      if (at + 6 > bytes.byteLength) return [];
      sequence++;
      capture += SLOT_NANOS + BigInt(view.getInt16(at));
      presentation += SLOT_NANOS + BigInt(view.getInt16(at + 2));
      at += 4;
    }
    if (at + 2 > bytes.byteLength) return [];
    const length = view.getUint16(at), payload = at + 2;
    at = payload + length;
    if (at > bytes.byteLength || BigInt.asIntN(64, sequence) !== sequence || BigInt.asIntN(64, capture) !== capture || BigInt.asIntN(64, presentation) !== presentation) return [];
    const frame = new Uint8Array(HEADER_BYTES + length), header = viewOf(frame);
    header.setUint32(0, PROGRAM_FORMAT);
    header.setUint32(4, view.getUint32(4));
    header.setBigInt64(8, sequence);
    header.setBigInt64(16, capture);
    header.setBigInt64(24, presentation);
    frame.set(bytes.subarray(payload, at), HEADER_BYTES);
    if (!programFrame(frame)) return [];
    frames.push(frame);
  }
  return frames.length >= 2 && frames.length <= MAX_BUNDLE_FRAMES ? frames : [];
}

function bundle(frames: readonly Uint8Array[], byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength), view = viewOf(bytes);
  bytes.set(frames[0]!.subarray(0, HEADER_BYTES));
  view.setUint32(0, BUNDLE_FORMAT);
  let at = HEADER_BYTES;
  for (const [index, frame] of frames.entries()) {
    if (index) {
      view.setInt16(at, Number(step(frames[index - 1]!, frame, 16)));
      view.setInt16(at + 2, Number(step(frames[index - 1]!, frame, 24)));
      at += 4;
    }
    view.setUint16(at, frame.byteLength - HEADER_BYTES);
    bytes.set(frame.subarray(HEADER_BYTES), at + 2);
    at += 2 + frame.byteLength - HEADER_BYTES;
  }
  return bytes;
}

/** Whether a frame can share a datagram with the one before it. */
function follows(previous: Uint8Array, next: Uint8Array): boolean {
  const [a, b] = [viewOf(previous), viewOf(next)];
  return a.getUint32(4) === b.getUint32(4) && a.getBigInt64(8) + 1n === b.getBigInt64(8)
    && [16, 24].every((offset) => BigInt.asIntN(16, step(previous, next, offset)) === step(previous, next, offset));
}

/** How far an instant moved beyond one slot: the clock's drift and the PA's ramps, microseconds at most. */
function step(previous: Uint8Array, next: Uint8Array, offset: number): bigint {
  return viewOf(next).getBigInt64(offset) - viewOf(previous).getBigInt64(offset) - SLOT_NANOS;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
