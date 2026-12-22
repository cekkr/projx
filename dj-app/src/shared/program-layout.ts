// How a program's channels are laid out and carried (docs/PROTOCOL.md §11.1). Pure.

/** `surround` is 5.1. Channel order, as in Web Audio: M; L R; L R C LFE Ls Rs. */
export type ProgramLayout = 'mono' | 'stereo' | 'surround';

export interface ProgramFormat {
  channels: number;
  /** Channels in each Opus packet. A 10 ms slot carries one packet per entry of `bitrates`. */
  channelsPerStream: 1 | 2;
  bitrates: readonly number[];
}

export const PROGRAM_FORMATS: Readonly<Record<ProgramLayout, ProgramFormat>> = {
  mono: { channels: 1, channelsPerStream: 1, bitrates: [64_000] },
  stereo: { channels: 2, channelsPerStream: 2, bitrates: [96_000] },
  // L R, then C LFE, then Ls Rs: platform Opus codecs take at most two channels.
  surround: { channels: 6, channelsPerStream: 2, bitrates: [96_000, 64_000, 64_000] },
};

export function isProgramLayout(value: unknown): value is ProgramLayout {
  return typeof value === 'string' && Object.hasOwn(PROGRAM_FORMATS, value);
}

/** One slot's payload: a lone packet as it is, or every packet but the last after its 16-bit length. */
export function joinPackets(packets: ReadonlyArray<Uint8Array<ArrayBuffer>>): Uint8Array<ArrayBuffer> {
  if (packets.length === 1) return packets[0]!;
  if (packets.some(({ byteLength }) => byteLength === 0 || byteLength > 0xffff)) throw new RangeError('Every channel pair needs a packet');
  const payload = new Uint8Array(packets.reduce((size, packet) => size + 2 + packet.byteLength, -2));
  const view = new DataView(payload.buffer);
  let at = 0;
  packets.forEach((packet, index) => {
    if (index < packets.length - 1) {
      view.setUint16(at, packet.byteLength);
      at += 2;
    }
    payload.set(packet, at);
    at += packet.byteLength;
  });
  return payload;
}
