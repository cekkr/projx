// What a listener at one point hears, as sound: every playing speaker's paths to that point (direct,
// diffracted, through and around structures, the ground bounce, and echoes off walls and facades),
// each with its delay and its level in each docs/PROTOCOL.md §9 band after the loudspeaker's response,
// its codec, air, obstacles and pattern, rendered as a stereo impulse response per speaker. The
// dashboard plays a track through them, so the simulator's delays, levels and echoes can be heard.
// Pure: the acoustics are propagation.ts's; this only turns its paths into filters.

import { BAND_COUNT, BAND_EDGES_HZ } from 'appx-node-helper/spatial';
import type { Playback } from './field.ts';
import { propagate, sourceOf, speakerResponseDb, type Path } from './propagation.ts';
import type { Scene } from './scene.ts';
import type { Vec3 } from './terrain.ts';

/** Sample rate of the impulse responses, Hz. */
export const AURAL_SAMPLE_RATE = 48_000;
/** Length of each band's linear-phase filter, samples (85 ms: 64 Hz transitions at the lowest edges). */
export const BAND_KERNEL_LENGTH = 4_095;
/** Half a head's width over c: the largest interaural delay, seconds. */
const MAX_ITD_S = 0.00066;
/** A sound from behind is a little duller and quieter at the ears; one broadband figure, dB. */
const BEHIND_DB = -2;
/** The loudest arrival in band 3 plays at this amplitude; the dashboard's limiter catches the sums. */
const REFERENCE_AMPLITUDE = 0.7;
/** Paths quieter than this under the loudest are left out, dB. */
const AUDIBLE_RANGE_DB = 70;

/** One path of one speaker at the listener: when it arrives and how loud it is in each band. */
export interface Tap {
  kind: Path['kind'];
  /** Arrival after the program's reference instant (playback delay, timing error, travel), seconds. */
  timeS: number;
  /** Level per §9 band for a program at the speaker's full level, dB SPL. */
  bandLevelsDb: number[];
  /** Phase shift per band, radians (the ground bounce returns nearly inverted); rendered as its sign. */
  bandPhasesRad: number[];
  /** Where it comes from, degrees clockwise from north. */
  azimuthDeg: number;
}

export interface SpeakerTaps {
  deviceId: string;
  taps: Tap[];
}

/** Geometric centre of a §9 band, Hz. */
export function bandCentreHz(band: number): number {
  return Math.sqrt(BAND_EDGES_HZ[band]! * BAND_EDGES_HZ[band + 1]!);
}

/**
 * Every playing speaker's paths to `point`. Paths are computed at each band's centre (diffraction,
 * air, walls, the ground and patterns all depend on frequency) and matched by kind and structure; a
 * path that exists in only some bands is silent in the others.
 */
export function listenerTaps(scene: Scene, playback: ReadonlyMap<string, Playback>, point: Vec3): SpeakerTaps[] {
  const range = scene.phoneAudibleRangeM;
  const result: SpeakerTaps[] = [];
  for (const device of scene.devices) {
    const play = playback.get(device.id);
    if (!play) continue;
    if (range !== undefined && device.kind === 'phone' && Math.hypot(device.x - point.x, device.y - point.y) > range) continue;
    const source = sourceOf(device);
    const byKey = new Map<string, Tap>();
    for (let band = 0; band < BAND_COUNT; band++) {
      const frequency = bandCentreHz(band);
      const bandGain = play.bandGainsDb?.[band];
      if (bandGain === null) continue; // a muted band plays nothing
      const level = source.programLevelDb + play.gainDb + (bandGain ?? 0) + speakerResponseDb(source, frequency);
      const seen = new Map<string, number>();
      for (const path of propagate(scene, source, point, frequency, { ground: true, reflections: true })) {
        const base = `${path.kind}:${path.via ?? ''}`;
        const index = seen.get(base) ?? 0;
        seen.set(base, index + 1);
        const key = `${base}:${index}`;
        let tap = byKey.get(key);
        if (!tap) {
          tap = {
            kind: path.kind,
            timeS: play.delayS + play.timingErrorS + path.delayS,
            bandLevelsDb: new Array<number>(BAND_COUNT).fill(-Infinity),
            bandPhasesRad: new Array<number>(BAND_COUNT).fill(0),
            azimuthDeg: path.azimuthDeg,
          };
          byKey.set(key, tap);
        }
        tap.bandLevelsDb[band] = level + path.gainDb;
        tap.bandPhasesRad[band] = path.phaseRad;
      }
    }
    result.push({ deviceId: device.id, taps: [...byKey.values()] });
  }
  return result;
}

/** One speaker's stereo impulse response, starting at its own first arrival. */
export interface SpeakerResponse {
  deviceId: string;
  /** Its first arrival after the earliest of all speakers', seconds. */
  offsetS: number;
  /** Its overall level at the listener (all paths, all bands), dB SPL. */
  levelDb: number;
  left: Float32Array;
  right: Float32Array;
}

export interface ListenerResponses {
  sampleRate: number;
  /** The earliest arrival of any speaker after the program's reference instant, seconds. */
  firstArrivalS: number;
  /** Which way the listener faces (towards the PA by default), degrees clockwise from north. */
  facingDeg: number;
  speakers: SpeakerResponse[];
}

let kernels: Float64Array[] | null = null;

/** Linear-phase band filters that add up to a unit impulse: low-pass, band-passes, high-pass. */
export function bandKernels(): Float64Array[] {
  if (kernels) return kernels;
  const n = BAND_KERNEL_LENGTH;
  const half = (n - 1) / 2;
  const window = (i: number) => 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
  const lowPass = (cutHz: number) => {
    const fc = cutHz / AURAL_SAMPLE_RATE;
    const h = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = i - half;
      h[i] = (x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x)) * window(i);
      sum += h[i]!;
    }
    for (let i = 0; i < n; i++) h[i]! /= sum;
    return h;
  };
  const edges = BAND_EDGES_HZ.slice(1, BAND_COUNT).map(lowPass);
  const impulse = new Float64Array(n);
  impulse[half] = 1;
  const bands: Float64Array[] = [];
  for (let band = 0; band < BAND_COUNT; band++) {
    const upper = band === BAND_COUNT - 1 ? impulse : edges[band]!;
    const lower = band === 0 ? null : edges[band - 1]!;
    bands.push(upper.map((value, i) => value - (lower ? lower[i]! : 0)));
  }
  kernels = bands;
  return bands;
}

/**
 * Renders each speaker's taps as a stereo impulse response for a listener facing `facingDeg`: each
 * tap is its band filters weighted by its band levels, panned by where it comes from (equal power,
 * the far ear delayed by up to 0.66 ms, a little quieter from behind). Levels are relative to the
 * loudest band-3 arrival, so speakers keep their true balance.
 */
export function renderResponses(speakers: readonly SpeakerTaps[], facingDeg: number): ListenerResponses {
  const fs = AURAL_SAMPLE_RATE;
  const bands = bandKernels();
  const n = BAND_KERNEL_LENGTH;
  const all = speakers.flatMap((speaker) => speaker.taps);
  const loudest = Math.max(-Infinity, ...all.flatMap((tap) => tap.bandLevelsDb));
  const reference = Math.max(-Infinity, ...all.map((tap) => tap.bandLevelsDb[3]!));
  const audible = (tap: Tap) => Math.max(...tap.bandLevelsDb) >= loudest - AUDIBLE_RANGE_DB;
  const first = Math.min(Infinity, ...all.filter(audible).map((tap) => tap.timeS));
  const responses: SpeakerResponse[] = [];
  for (const speaker of speakers) {
    const taps = speaker.taps.filter(audible);
    if (!taps.length) continue;
    const start = Math.min(...taps.map((tap) => tap.timeS));
    const span = Math.max(...taps.map((tap) => tap.timeS)) - start;
    const length = Math.ceil((span + 2 * MAX_ITD_S) * fs) + n;
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    let power = 0;
    for (const tap of taps) {
      const gains = tap.bandLevelsDb.map((level, band) => (Number.isFinite(level)
        ? REFERENCE_AMPLITUDE * 10 ** ((level - reference) / 20) * Math.cos(tap.bandPhasesRad[band]!) : 0));
      for (const level of tap.bandLevelsDb) if (Number.isFinite(level)) power += 10 ** (level / 10) / BAND_COUNT;
      const kernel = new Float64Array(n);
      gains.forEach((gain, band) => {
        if (gain === 0) return;
        const filter = bands[band]!;
        for (let i = 0; i < n; i++) kernel[i]! += gain * filter[i]!;
      });
      const relative = ((tap.azimuthDeg - facingDeg) * Math.PI) / 180;
      const side = Math.sin(relative);
      const behind = Math.cos(relative) < 0 ? 10 ** ((BEHIND_DB * -Math.cos(relative)) / 20) : 1;
      const angle = ((side + 1) * Math.PI) / 4;
      const toLeft = Math.cos(angle) * behind;
      const toRight = Math.sin(angle) * behind;
      const itd = Math.round(Math.abs(side) * MAX_ITD_S * fs);
      const at = Math.round((tap.timeS - start) * fs);
      const leftAt = at + (side > 0 ? itd : 0);
      const rightAt = at + (side < 0 ? itd : 0);
      for (let i = 0; i < n; i++) {
        left[leftAt + i]! += toLeft * kernel[i]!;
        right[rightAt + i]! += toRight * kernel[i]!;
      }
    }
    responses.push({
      deviceId: speaker.deviceId,
      offsetS: start - first,
      levelDb: Math.round(10 * Math.log10(Math.max(power, 1e-30)) * 10) / 10,
      left: trim(left),
      right: trim(right),
    });
  }
  return { sampleRate: fs, firstArrivalS: Number.isFinite(first) ? first : 0, facingDeg, speakers: responses };
}

/** Drops a response's silent tail (below 10⁻⁵ of its peak). */
function trim(samples: Float32Array): Float32Array {
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  let end = samples.length;
  while (end > 1 && Math.abs(samples[end - 1]!) < peak * 1e-5) end--;
  return samples.slice(0, end);
}
