// The program as data (docs/PROTOCOL.md §10, Planned): encoded into packets, carried to every phone by
// the delivery model (a crowded cell, the Bluetooth mesh, or both), and decoded on the phone with
// concealment where a packet was not there by the phone's deadline. The delivery model times frames; this
// module puts real packets in them, so a stream's bitrate, its packet sizes, the mesh's air time, and
// what a lost frame does to the sound are measured rather than assumed.
//
// Profiles: Opus (the planned codec) is a transport model only, CBR at its bitrate, because Node has no
// Opus (the codec experiment runs it in Electron). SWC, the experimental `projx-dsp` codec, is encoded and
// decoded for real: its packets vary in size, and its decoder conceals a missing frame. Each frame decodes
// on its own, so a phone's output is compared with the lossless decode of the same packets.
//
// Pure and seeded: the delivery run is deterministic, and the codec is deterministic WebAssembly.

import type { Dsp } from 'projx-dsp';
import type { CalibrationReport } from '../calibration/run.ts';
import type { Device, Scene } from '../world/scene.ts';
import { planInProcess } from './compare.ts';
import { BLUETOOTH_HEADER_BYTES, HOST_NODE, programRun, type DeliveryMode, type DeliveryRun, type Transport } from './delivery.ts';

export interface StreamProfile {
  name: string;
  /** Frame length, seconds (10 or 20 ms). */
  frameS: number;
  /**
   * From a frame's capture start to its packet leaving the DJ app: the frame plus the encoder's
   * look-ahead (Opus 6.5 ms; SWC its filter and SinWhisky delay), seconds.
   */
  encodeS: number;
  /** Opus: a CBR bitrate, kbit/s (transport only). SWC: the encoder's settings (encoded for real). */
  opusKbps?: number;
  swc?: { rate: number; snrDb: number; shaping: number };
  /** Concealment hides gaps up to this long; longer ones are dropouts (Opus PLC: 40 ms). */
  concealS: number;
}

/** Opus at today's model and at the codec experiment's suggestion; SWC at its two useful settings. */
export const STREAM_PROFILES: readonly StreamProfile[] = [
  { name: 'Opus 128 kbit/s, 20 ms (the delivery model today)', frameS: 0.02, encodeS: 0.0265, opusKbps: 128, concealS: 0.04 },
  { name: 'Opus 64 kbit/s, 10 ms (CODEC_EXPERIMENTS.md)', frameS: 0.01, encodeS: 0.0165, opusKbps: 64, concealS: 0.04 },
  { name: 'SWC 16 kHz core, white 30 dB, 10 ms', frameS: 0.01, encodeS: 0.0111, swc: { rate: 3, snrDb: 30, shaping: 0 }, concealS: 0.04 },
  { name: 'SWC 48 kHz, shaped 12 dB, 10 ms', frameS: 0.01, encodeS: 0.0104, swc: { rate: 1, snrDb: 12, shaping: 0.9 }, concealS: 0.04 },
];


const FS = 48_000;

export interface EncodedProgram {
  profile: StreamProfile;
  /** One packet per frame; null for Opus (sizes only). */
  packets: Uint8Array[] | null;
  /** Mean and largest packet, bytes. */
  meanBytes: number;
  maxBytes: number;
  kbps: number;
  /** The lossless decode (SWC), aligned with the input frame by frame. */
  lossless: Float32Array | null;
  frameSamples: number;
}

/** Encodes `program` (mono, 48 kHz) in the profile's frames. Opus is sized, not encoded. */
export function encodeProgram(dsp: Dsp, program: Float32Array, profile: StreamProfile): EncodedProgram {
  const frameSamples = Math.round(profile.frameS * FS);
  const frames = Math.floor(program.length / frameSamples);
  if (!profile.swc) {
    const bytes = Math.round((profile.opusKbps! * 1000 * profile.frameS) / 8);
    return { profile, packets: null, meanBytes: bytes, maxBytes: bytes, kbps: profile.opusKbps!, lossless: null, frameSamples };
  }
  const input = dsp.configureSwcEncoder({ ...profile.swc, frame: frameSamples });
  const output = dsp.configureSwcDecoder(profile.swc.rate, frameSamples);
  const packets: Uint8Array[] = [];
  const lossless = new Float32Array(frames * frameSamples);
  let total = 0;
  let max = 0;
  for (let n = 0; n < frames; n++) {
    input.set(program.subarray(n * frameSamples, (n + 1) * frameSamples));
    const packet = dsp.encodeSwc().slice();
    packets.push(packet);
    total += packet.length;
    max = Math.max(max, packet.length);
    dsp.decodeSwc(packet);
    lossless.set(output, n * frameSamples);
  }
  return {
    profile, packets, meanBytes: round(total / frames, 1), maxBytes: max,
    kbps: round((total * 8) / (frames * profile.frameS) / 1000, 1), lossless, frameSamples,
  };
}

export interface PhoneStream {
  deviceId: string;
  /** Planned delay after the PA, ms; null when the phone does not play. */
  delayMs: number | null;
  state: string | null;
  route: string;
  /** Share of played frames whose first copy came over Bluetooth, %. */
  viaBluetoothPercent: number;
  /** Delivery bound (99.5 % of frames within), ms. */
  boundMs: number | null;
  /** Neither the full nor the lighter program has a delivery bound. */
  undelivered: boolean;
  /** Played frames missing at their deadline (concealed or not), and dropouts longer than concealment hides. */
  missedPercent: number;
  dropoutsPerMinute: number;
  /** SWC only: the decoded output against the lossless decode, dB (Infinity with nothing missed). */
  snrDb: number | null;
  /** SWC only: the worst second's SNR, dB. */
  worstSecondSnrDb: number | null;
}

export interface StreamRun {
  profile: StreamProfile;
  encoded: Omit<EncodedProgram, 'packets' | 'lossless'>;
  mode: DeliveryMode;
  transport: Transport;
  phones: PhoneStream[];
  /**
   * Air time per mesh node: the stream it sends over Bluetooth, kbit/s; the radios whose offered load
   * exceeded their capacity (they drop the excess), and the largest offered load.
   */
  bluetooth: { medianKbps: number; maxKbps: number; maxNode: string | null; overCapacity: number; maxLoad: number; nodes: number };
}

/**
 * Delivers `encoded` to the party's phones in a mode and plans them as the helper would (`planInProcess`
 * with the profile's frames and bitrate), then plays each phone at its planned delay: frames past its
 * deadline are concealed, and SWC frames are decoded for real (the program loops over the played part;
 * `decode: false` skips decoding and leaves SNRs null).
 */
export function streamToPhones(
  dsp: Dsp,
  scene: Scene,
  report: CalibrationReport,
  phoneIds: readonly string[],
  encoded: EncodedProgram,
  mode: DeliveryMode,
  transport: Transport,
  options: { decode?: boolean } = {},
): StreamRun {
  const { profile } = encoded;
  // One stream at the profile's bitrate: adaptive bitrate is compared in its own right (PHONE_EXPERIMENTS.md).
  const network = { ...scene.network, frameS: profile.frameS, encodeS: profile.encodeS, bitrateKbps: encoded.kbps, adaptive: null };
  const streamed: Scene = { ...scene, network };
  const { run, delays, status } = planInProcess(streamed, report, phoneIds, mode, transport);
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const plans = new Map(status.speakers.map((speaker) => [speaker.peerId, speaker]));
  const phones: PhoneStream[] = [];
  let reference: Float32Array | undefined;
  for (const entry of run.devices) {
    const device = scene.devices.find((candidate) => candidate.id === entry.deviceId)!;
    const delay = delays.get(device.id);
    const plan = plans.get(device.id);
    const playing = delay !== undefined && ['aligned', 'wavefront', 'relay'].includes(plan?.state ?? '');
    const selected = programRun(run, playing && plan?.bandLimited);
    const delivered = selected === run ? entry : selected.devices.find((candidate) => candidate.deviceId === device.id)!;
    const base = {
      deviceId: device.id, delayMs: playing ? round(delay! * 1000, 1) : null, state: plan?.state ?? null,
      route: delivered.route, viaBluetoothPercent: round(delivered.viaBluetooth * 100, 1),
      boundMs: delivered.boundS === null ? null : round(delivered.boundS * 1000, 1),
      undelivered: entry.boundS === null && entry.limitedBoundS === null,
    };
    if (!playing) {
      phones.push({ ...base, missedPercent: 0, dropoutsPerMinute: 0, snrDb: null, worstSecondSnrDb: null });
      continue;
    }
    const missed = missedFrames(selected, network, device, delay!, pa?.outputLatencyS ?? 0);
    const concealFrames = Math.round(profile.concealS / profile.frameS);
    let dropouts = 0;
    let gap = 0;
    for (const miss of [...missed, false]) {
      if (miss) gap++;
      else {
        if (gap > concealFrames) dropouts++;
        gap = 0;
      }
    }
    const missedCount = missed.filter(Boolean).length;
    let sound: { snrDb: number; worstSecondSnrDb: number } | null = null;
    // The lighter program is sized by the network model. Only the full stream has encoded packets.
    if (selected === run && encoded.packets && options.decode !== false) {
      reference ??= decodeLooped(dsp, encoded, missed.length);
      sound = decodeAt(dsp, encoded, reference, missed);
    }
    phones.push({
      ...base,
      missedPercent: round((100 * missedCount) / Math.max(1, missed.length), 2),
      dropoutsPerMinute: missed.length ? round(dropouts / ((missed.length * selected.frameS) / 60), 2) : 0,
      snrDb: sound ? sound.snrDb : null,
      worstSecondSnrDb: sound ? sound.worstSecondSnrDb : null,
    });
  }
  return { profile, encoded: summary(encoded), mode, transport, phones, bluetooth: bluetoothLoad(run, encoded) };
}

/** Which played frames miss a phone's deadline at `delayS` (as `playbackStats` judges them). */
function missedFrames(run: DeliveryRun, network: Scene['network'], device: Device, delayS: number, paLatencyS: number): boolean[] {
  const series = run.availability.get(device.id);
  if (!series || run.mode === 'ideal') return new Array<boolean>(run.playFrames).fill(false);
  const deadline = delayS + paLatencyS - device.outputLatencyS - (device.external?.latencyS ?? 0) - network.decodeS;
  const missed: boolean[] = [];
  for (let n = run.measureFrames; n < run.measureFrames + run.playFrames; n++) missed.push(series[n]! > deadline);
  return missed;
}

/**
 * The lossless decode of `frames` frames of the looped program, as a phone that missed nothing plays it
 * (the decoder's filters carry across the loop, so the program's own decode is not the reference there).
 */
function decodeLooped(dsp: Dsp, encoded: EncodedProgram, frames: number): Float32Array {
  const packets = encoded.packets!;
  const frame = encoded.frameSamples;
  const output = dsp.configureSwcDecoder(encoded.profile.swc!.rate, frame);
  const decoded = new Float32Array(frames * frame);
  for (let n = 0; n < frames; n++) {
    dsp.decodeSwc(packets[n % packets.length]!);
    decoded.set(output, n * frame);
  }
  return decoded;
}

/** Decodes the played part with the phone's missing frames concealed, against the lossless decode. */
function decodeAt(dsp: Dsp, encoded: EncodedProgram, lossless: Float32Array, missed: readonly boolean[]): { snrDb: number; worstSecondSnrDb: number } {
  const packets = encoded.packets!;
  const frame = encoded.frameSamples;
  if (!missed.some(Boolean)) return { snrDb: Infinity, worstSecondSnrDb: Infinity };
  const output = dsp.configureSwcDecoder(encoded.profile.swc!.rate, frame);
  const perSecond = Math.round(1 / encoded.profile.frameS);
  let signal = 0, error = 0, secondSignal = 0, secondError = 0, worst = Infinity;
  for (let n = 0; n < missed.length; n++) {
    const index = n % packets.length;
    dsp.decodeSwc(missed[n] ? null : packets[index]!);
    const reference = lossless.subarray(n * frame, (n + 1) * frame);
    for (let i = 0; i < frame; i++) {
      const s = reference[i]! * reference[i]!;
      const e = (reference[i]! - output[i]!) ** 2;
      signal += s;
      error += e;
      secondSignal += s;
      secondError += e;
    }
    if ((n + 1) % perSecond === 0 || n === missed.length - 1) {
      if (secondError > 0) worst = Math.min(worst, 10 * Math.log10(secondSignal / secondError));
      secondSignal = 0;
      secondError = 0;
    }
  }
  return { snrDb: round(10 * Math.log10(signal / error), 1), worstSecondSnrDb: round(worst, 1) };
}

/** Each mesh node's Bluetooth air time for the stream, kbit/s (packets plus headers), and its radio's load. */
export function bluetoothLoad(run: DeliveryRun, encoded: Pick<EncodedProgram, 'meanBytes'>): StreamRun['bluetooth'] {
  const seconds = (run.measureFrames + run.playFrames) * run.frameS;
  const loads = [...run.bluetoothSends]
    .filter(([, sends]) => sends > 0)
    .map(([node, sends]) => ({ node, kbps: (sends * (encoded.meanBytes + BLUETOOTH_HEADER_BYTES) * 8) / seconds / 1000 }))
    .sort((a, b) => a.kbps - b.kbps);
  const max = loads.at(-1);
  return {
    medianKbps: loads.length ? round(loads[Math.floor(loads.length / 2)]!.kbps, 0) : 0,
    maxKbps: max ? round(max.kbps, 0) : 0,
    maxNode: max ? (max.node === HOST_NODE ? 'DJ laptop' : max.node) : null,
    overCapacity: [...run.bluetoothLoad.values()].filter((load) => load > 1).length,
    maxLoad: Math.max(0, ...run.bluetoothLoad.values()),
    nodes: loads.length,
  };
}

function summary(encoded: EncodedProgram): StreamRun['encoded'] {
  const { packets: _packets, lossless: _lossless, ...rest } = encoded;
  return rest;
}

function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
