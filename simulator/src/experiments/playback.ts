// The playback experiment (PLAYBACK_EXPERIMENTS.md): the program as one phone receives and plays it. This file
// builds a seeded trace of datagrams, clock estimates, plans and output timestamps, and measures the audio that
// the phones' real playback code (PROTOCOL §4.1) makes of it against the appointments it should have met. Pure:
// playback-main.ts owns files, Electron and the native programs.
import type { Dsp } from 'projx-dsp';
import { DelayTrajectory } from '../party/trajectory.ts';
import { gaussian, mulberry32 } from '../world/random.ts';
import { sincRead } from './codec-bench.ts';

export const RATE = 48_000;
const SLOT = 480;
const SLOT_NANOS = 10_000_000;
const WAKE_NANOS = 5_000_000;
const BANK_LATENCY = 784;
const WINDOW = 9_600;

export interface PlaybackPlan {
  atS: number;
  delayMs: number;
  gainsDb: (number | null)[];
  /** Left and right. */
  mix: [number, number];
}

export interface PlaybackScenario {
  name: string;
  seed: number;
  seconds: number;
  /** How fast the output converter runs. */
  driftPpm: number;
  /** Standard deviations of each hardware timestamp and of each 2 s clock estimate. */
  timestampJitterUs: number;
  clockErrorUs: number;
  /** Fixed and mean exponential part of a datagram's latency. */
  networkMs: { fixed: number; jitter: number };
  loss: number;
  duplicates: number;
  /** Nothing arrives between these program times. */
  outageS?: [number, number];
  /** From the hardware timestamp to sound. */
  acousticMs: number;
  plans: PlaybackPlan[];
  /** The PA starts to wait longer, along its own ramp (§10.7). */
  lookahead?: { atS: number; ms: number };
}

const FLAT = [0, 0, 0, 0, 0, 0];

export const SCENARIOS: readonly PlaybackScenario[] = [
  {
    // Perfect clocks and network: what the code itself adds.
    name: 'Bench', seed: 10, seconds: 30, driftPpm: 100, timestampJitterUs: 0, clockErrorUs: 0,
    networkMs: { fixed: 5, jitter: 0 }, loss: 0, duplicates: 0, acousticMs: 0,
    plans: [{ atS: 0, delayMs: 100, gainsDb: FLAT, mix: [0.5, 0.5] }],
  },
  {
    name: 'Booth', seed: 11, seconds: 30, driftPpm: 60, timestampJitterUs: 20, clockErrorUs: 50,
    networkMs: { fixed: 8, jitter: 3 }, loss: 0, duplicates: 0, acousticMs: 4,
    plans: [{ atS: 0, delayMs: 130, gainsDb: FLAT, mix: [0.5, 0.5] }],
  },
  {
    name: 'Festival', seed: 12, seconds: 30, driftPpm: -90, timestampJitterUs: 60, clockErrorUs: 200,
    networkMs: { fixed: 40, jitter: 15 }, loss: 0.015, duplicates: 0.2, outageS: [21, 21.3], acousticMs: 12,
    plans: [
      { atS: 0, delayMs: 420, gainsDb: FLAT, mix: [0.8, 0.2] },
      { atS: 9, delayMs: 423, gainsDb: [-6, 0, -1.5, -3, 0, null], mix: [0.15, 0.85] },
    ],
  },
  {
    name: 'Relay', seed: 13, seconds: 30, driftPpm: 140, timestampJitterUs: 100, clockErrorUs: 400,
    networkMs: { fixed: 60, jitter: 30 }, loss: 0.03, duplicates: 0.1, acousticMs: 180,
    plans: [{ atS: 0, delayMs: 760, gainsDb: [-3, 0, 0, 0, -2, -4], mix: [0.35, 0.65] }],
    lookahead: { atS: 8, ms: 4 },
  },
];

/** Trials on this Mac's own output, whose route and render size need a longer delay than the booth's phone. */
export const LIVE_SCENARIOS: readonly PlaybackScenario[] = SCENARIOS.filter(({ plans }) => plans.length === 1 && plans[0]!.delayMs !== 100)
  .map((scenario) => ({ ...scenario, plans: scenario.plans.map((plan) => ({ ...plan, delayMs: Math.max(plan.delayMs, 260) })) }));

/** What the trace's clocks and network hide from the phone. Reference nanoseconds unless named otherwise. */
export interface PlaybackTruth {
  /** When the PA presents each slot, one more than there are packets. */
  presentationNanos: Float64Array;
  /** Reference clock minus the phone's. */
  offsetNanos: number;
  /** Phone time of output frame 0, and of each frame after it. */
  outputStartNanos: number;
  outputFrameNanos: number;
  acousticNanos: number;
  lost: number;
  /** Slots in or next to a gap of three or more, which fades to silence (§10.2). */
  faded: Uint8Array;
}

/** The trace's lines, ordered by the phone's clock, and what is true about them. */
export function buildTrace(packets: readonly string[], opusHead: string, scenario: PlaybackScenario): { text: string; truth: PlaybackTruth } {
  const uniform = mulberry32(scenario.seed), normal = gaussian(uniform);
  const offsetNanos = 7_000_000_123, origin = 20_000_000_000, epoch = 7;
  const paLatency = 5_000_000;
  const lookahead = new DelayTrajectory(0, origin);
  if (scenario.lookahead) lookahead.retarget(scenario.lookahead.ms * 1e6, origin + scenario.lookahead.atS * 1e9);
  const presentationNanos = Float64Array.from({ length: packets.length + 1 }, (_, s) => {
    const undelayed = origin + s * SLOT_NANOS;
    return undelayed + paLatency + lookahead.delayNanos(undelayed);
  });

  const events: { at: number; line: string }[] = [];
  const add = (at: number, kind: string, ...fields: (string | number)[]) => events.push({ at, line: [kind, at, ...fields].join('\t') });
  const estimates: number[] = [];
  const estimate = () => offsetNanos + Math.round(normal() * scenario.clockErrorUs * 1_000);
  const start = origin - offsetNanos;
  for (let second = 0; second < scenario.seconds; second += 2) {
    const offset = estimate();
    estimates.push(offset);
    add(start + second * 1e9 - 400_000_000, 'clock', offset);
  }

  let lost = 0;
  const missing = new Uint8Array(packets.length);
  for (const [s, payload] of packets.entries()) {
    const captured = origin + s * SLOT_NANOS;
    const out = scenario.outageS && s >= scenario.outageS[0] * 100 && s < scenario.outageS[1] * 100;
    if (out || uniform() < scenario.loss) {
      lost++;
      missing[s] = 1;
      continue;
    }
    const header = new DataView(new ArrayBuffer(32));
    header.setUint32(0, 0x50584101);
    header.setUint32(4, epoch);
    header.setBigInt64(8, BigInt(s));
    header.setBigInt64(16, BigInt(captured));
    header.setBigInt64(24, BigInt(presentationNanos[s]!));
    const datagram = Buffer.from(header.buffer).toString('hex') + payload;
    for (let copies = uniform() < scenario.duplicates ? 2 : 1; copies > 0; copies--) {
      const latency = (scenario.networkMs.fixed - scenario.networkMs.jitter * Math.log(1 - uniform())) * 1e6;
      add(Math.round(captured - offsetNanos + SLOT_NANOS + latency), 'packet', estimates[Math.floor(s / 200)]!, datagram);
    }
  }
  for (const [index, plan] of scenario.plans.entries()) {
    add(start + plan.atS * 1e9 - (index === 0 ? 200_000_000 : 0), 'plan', index + 1, Math.round(plan.delayMs * 1e6),
      plan.gainsDb.map((gain) => gain ?? 'null').join(','), '0,0,0,0,0,0', plan.mix.join(','), '0,0');
  }

  const outputStartNanos = start - 300_000_000, outputFrameNanos = 1e9 / (RATE * (1 + scenario.driftPpm * 1e-6));
  const acousticNanos = scenario.acousticMs * 1e6;
  // Stops with the music: the last slot is written about 60 ms before it is heard.
  const end = start + scenario.seconds * 1e9 + Math.max(...scenario.plans.map((plan) => plan.delayMs)) * 1e6 - acousticNanos - 80_000_000;
  for (let now = outputStartNanos + 20_000_000; now < end; now += WAKE_NANOS) {
    // Hardware reports a frame that already played, and takes frames 20 ms ahead.
    const played = Math.floor((now - 3_000_000 - outputStartNanos) / outputFrameNanos);
    const timestamp = Math.round(outputStartNanos + played * outputFrameNanos + Math.max(-2.5e6, Math.min(2.5e6, normal() * scenario.timestampJitterUs * 1_000)));
    add(now, 'wake', played, timestamp, Math.ceil((now - outputStartNanos) / outputFrameNanos) + 960, acousticNanos);
  }
  events.sort((a, b) => a.at - b.at);
  const text = [`stream\t${epoch}\t0\t${opusHead}`, ...events.map(({ line }) => line)].join('\n');
  const faded = missing.map((_, s) => {
    for (let first = s - 4; first <= s + 2; first++) if (missing[first] && missing[first + 1] && missing[first + 2]) return 1;
    return 0;
  });
  return { text, truth: { presentationNanos, offsetNanos, outputStartNanos, outputFrameNanos, acousticNanos, lost, faded } };
}

/** When the player took up a plan, on the PA's timeline. */
export interface AdoptedPlan {
  version: number;
  fromPresentation: string;
}

export interface PlaybackWindow {
  /** Program time heard, in seconds. */
  atS: number;
  /** How late the window played, in microseconds. */
  lateUs: number;
  correlation: number;
  /** Against the level the plan asks for. */
  levelDb: number;
}

/**
 * Compares played audio with what the plans ask for, in 200 ms windows: the encoder's input, mixed, filtered by
 * the `dsp` reference bank, and read where each output frame's true instant falls between the appointments.
 * Skips the second after a plan, while gains move, and gaps that fade.
 */
export function measurePlayback(
  dsp: Dsp, input: { left: Float32Array; right: Float32Array }, plans: readonly PlaybackPlan[], adopted: readonly AdoptedPlan[],
  truth: Pick<PlaybackTruth, 'presentationNanos' | 'faded'>, played: ArrayLike<number>, heardAtNanos: (frame: number) => number,
): PlaybackWindow[] {
  const { presentationNanos, faded } = truth;
  const delay = new DelayTrajectory(plans[0]!.delayMs * 1e6, 0);
  const starts = plans.map((plan, index) => {
    const from = adopted[index]?.fromPresentation;
    if (from === undefined || from === 'start') return -Infinity;
    delay.retarget(plan.delayMs * 1e6, Number(from));
    return Number(from);
  });
  // The trajectory keeps only its last ramps, so it is read after every retarget: plans must not overlap.
  const appointments = presentationNanos.map((nanos) => nanos + (nanos < (starts[1] ?? Infinity) ? plans[0]!.delayMs * 1e6 : delay.delayNanos(nanos)));
  const programs = plans.map((plan) => plannedProgram(dsp, input, plan));

  const windows: PlaybackWindow[] = [];
  let slot = 0;
  for (let from = 0; from + WINDOW <= played.length; from += WINDOW / 2) {
    const expected = new Float64Array(WINDOW);
    let plan = -1, complete = true;
    for (let at = 0; at < WINDOW && complete; at += 48) {
      const begin = heardAtNanos(from + at), end = heardAtNanos(from + at + 48);
      while (slot > 0 && appointments[slot]! > begin) slot--;
      while (slot + 2 < appointments.length && appointments[slot + 1]! <= begin) slot++;
      const nanosPerFrame = (appointments[slot + 1]! - appointments[slot]!) / SLOT;
      const position = slot * SLOT + (begin - appointments[slot]!) / nanosPerFrame;
      const presented = presentationNanos[slot]!;
      const current = starts.findLastIndex((start) => presented >= start);
      complete = position >= 0 && position + 48 < (appointments.length - 1) * SLOT && !faded[slot]
        && (at === 0 || current === plan) && !(presented < starts[current]! + 1.05e9);
      plan = current;
      if (complete) expected.set(sincRead(programs[plan]!, 48, position, (end - begin) / 48 / nanosPerFrame), at);
    }
    if (!complete) continue;
    const actual = Float64Array.from({ length: WINDOW }, (_, i) => played[from + i]!);
    const energy = expected.reduce((sum, value) => sum + value * value, 0);
    // Too quiet to time: 60 dB under full scale.
    if (Math.sqrt(energy / WINDOW) < 32) continue;
    const { lag, correlation } = alignment(expected, actual);
    windows.push({
      atS: slot / 100, lateUs: (lag / RATE) * 1e6, correlation,
      levelDb: 10 * Math.log10(actual.reduce((sum, value) => sum + value * value, 1e-9) / energy),
    });
  }
  return windows;
}

/** The program on 16-bit scale as `plan` has it played, on the encoder input's timeline. */
function plannedProgram(dsp: Dsp, { left, right }: { left: Float32Array; right: Float32Array }, plan: PlaybackPlan): Float32Array {
  const [l, r] = plan.mix;
  const { input, output } = dsp.bandBank;
  dsp.bandBankReset();
  dsp.bandBankRetarget(plan.gainsDb);
  const filtered = new Float32Array(left.length + 2 * BANK_LATENCY);
  for (let at = 0; at + SLOT <= filtered.length; at += SLOT) {
    for (let i = 0; i < SLOT; i++) input[i] = 32_768 * (l * (left[at + i] ?? 0) + r * (right[at + i] ?? 0));
    dsp.bandBankProcess();
    filtered.set(output, at);
  }
  return filtered.subarray(BANK_LATENCY, BANK_LATENCY + left.length);
}

/** Lag of `actual` behind `expected` in samples, at the peak of their normalized correlation within ±2 ms. */
export function alignment(expected: Float64Array, actual: Float64Array): { lag: number; correlation: number } {
  const reach = 96, from = reach, to = expected.length - reach - 1;
  let energy = 0, actualEnergy = 0;
  for (let i = from; i < to; i++) {
    energy += expected[i]! ** 2;
    actualEnergy += actual[i]! ** 2;
  }
  const at = (lag: number) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += expected[i]! * actual[i + lag]!;
    return sum;
  };
  let best = 0, peak = -Infinity;
  for (let lag = -reach; lag <= reach; lag++) {
    const value = at(lag);
    if (value > peak) [best, peak] = [lag, value];
  }
  // Interpolate the correlation as a band-limited signal around its peak, then fit a parabola to a fine grid.
  const around = Float64Array.from({ length: 65 }, (_, i) => (Math.abs(best + i - 32) <= reach ? at(best + i - 32) : 0));
  const fine = sincRead(around, 41, 32 - 1, 0.05, 16);
  let top = 1;
  for (let i = 1; i < 40; i++) if (fine[i]! > fine[top]!) top = i;
  const [a, b, c] = [fine[top - 1]!, fine[top]!, fine[top + 1]!];
  const curve = a - 2 * b + c;
  const lag = best - 1 + 0.05 * (top + (curve < 0 ? (0.5 * (a - c)) / curve : 0));
  return { lag, correlation: energy > 0 && actualEnergy > 0 ? b / Math.sqrt(energy * actualEnergy) : 0 };
}

/**
 * Output frame times from the hardware: a straight line through a run of tap buffers. AVFoundation dates a buffer's
 * start back from its end at the nominal rate, so the end is the true instant (measured: a converter 1,294 ppm fast
 * shifts the start by 129 µs for each 100 ms of buffer).
 */
export function fitFrameTimes(buffers: readonly { nanos: number; count: number }[]): { nanosAt: (frame: number) => number; driftPpm: number; worstUs: number } {
  const origin = buffers[0]!.nanos;
  let frame = 0, sn = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  const points = buffers.map(({ nanos, count }) => {
    frame += count;
    return { x: frame, y: nanos - origin + (count * 1e9) / RATE };
  });
  for (const { x, y } of points) {
    sn++;
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }
  const slope = (sn * sxy - sx * sy) / (sn * sxx - sx * sx), intercept = (sy - slope * sx) / sn;
  return {
    nanosAt: (n) => origin + intercept + slope * n,
    driftPpm: (1e9 / RATE / slope - 1) * 1e6,
    worstUs: Math.max(...points.map(({ x, y }) => Math.abs(y - intercept - slope * x))) / 1_000,
  };
}

export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
}
