// The output check: when a device joins, before it plays, it sounds one soft chirp per docs/PROTOCOL.md
// §9 band through the loudspeaker it will play through (its own, or the Bluetooth speaker the OS routes
// its audio to), and its own microphone and its neighbours' record them (P2P model §52). Nothing else
// can tell a phone what a Bluetooth speaker does, or which way a loudspeaker points:
//
// - Its own microphone gives the route's latency and which bands the route reproduces (the bands'
//   levels against each other, after the microphone's own known response): a codec's cut or a speaker
//   without bass shows up here.
// - Each neighbour gives the level of every band towards it. The planner weighs each band on its own
//   (a phone lying face up keeps its bass sideways but loses its treble), and the balance between the
//   bands across neighbours shows which way the loudspeaker points.
// - Arrival times in audible bands, for routes whose codec removes the near-ultrasonic announces.
//
// Each band is a Hann-tapered chirp across the band, 15 dB under the device's program level: a short,
// soft jingle under the music. Low bands get little time-bandwidth gain in 0.1 s (8 in band 0), so
// they are mostly heard by the device itself; that is where they matter.

import type { Dsp } from 'projx-dsp';
import { BAND_COUNT, BAND_EDGES_HZ } from 'projx-node-helper/spatial';
import { airAbsorptionDbPerMeter, speedOfSound } from '../world/atmosphere.ts';
import { axisOf, BLUETOOTH_DIRECTIVITY, devicePosition, directivityDb, directivityOf, micPosition, micResponseDb, sourceOf, speakerResponseDb } from '../world/propagation.ts';
import { hashSeed, mulberry32 } from '../world/random.ts';
import type { Device, Scene } from '../world/scene.ts';
import type { Vec3 } from '../world/terrain.ts';
import { ProbeDetector } from './detect.ts';
import { median, selfLatency } from './estimate.ts';
import { probeWaveform, type Waveform } from './probe.ts';
import { digitalToSpl, localTime, renderMix } from './render.ts';

/** Each band's chirp lasts this long, and the next starts after this gap. */
export const SOUNDING_S = 0.1;
const GAP_S = 0.15;
/** The chirps' level below the device's program level at full volume, dB. */
export const SOUNDING_BELOW_PROGRAM_DB = 15;
/** Recording window per band: covers 0.45 s of output latency (Bluetooth) plus about 120 m of travel. */
const WINDOW_S = 0.85;
const PRE_ROLL_S = 0.05;
/** One device sounds per slot, when it joins. */
const SLOT_S = BAND_COUNT * (SOUNDING_S + GAP_S) + WINDOW_S;
/**
 * A band counts as reproduced when its own microphone hears it within this of the route's loudest
 * band. The factory definition (within 6 dB of nominal at the band's centre) is stricter; the chirps
 * sweep the whole band, so an edge roll-off costs a band less here.
 */
export const SUPPORTED_WITHIN_DB = 9;
/** Neighbours further than this are not recorded (the chirps are soft). */
const MAX_RANGE_M = 120;

/** The chirp for `band`. */
export function soundingWaveform(band: number): Waveform {
  return probeWaveform({ name: `Output check, band ${band}`, lowHz: BAND_EDGES_HZ[band]!, highHz: BAND_EDGES_HZ[band + 1]!, durationS: SOUNDING_S });
}

/** Geometric centre of a band, Hz. */
export function bandCenterHz(band: number): number {
  return Math.sqrt(BAND_EDGES_HZ[band]! * BAND_EDGES_HZ[band + 1]!);
}

/** What one microphone heard of one band of a device's output check. */
export interface BandHeard {
  band: number;
  /** Arrival on the receiver's clock, seconds. */
  arrivalLocalS: number;
  /** Received level, dB SPL, after the receiver's known microphone response. */
  levelDb: number;
  snrDb: number;
}

export interface NeighbourBands {
  receiverId: string;
  /** Distance used to refer levels back to 1 m (announce ranging, else coarse location), metres. */
  distanceM: number;
  /**
   * Per band: the level heard there (`receivedDb`, dB SPL, null when not heard) and its margin over the
   * noise; that level referred back to 1 m in free field (`levelDb`, which includes whatever the path
   * did to it), and the loudspeaker's true level towards this microphone at 1 m (`trueDb`).
   */
  bands: Array<{ band: number; receivedDb: number | null; snrDb: number | null; levelDb: number | null; trueDb: number }>;
  /** Estimated one-way propagation time from the route to this microphone, from the band heard best, s. */
  propagationS: number | null;
}

export interface SoundingResult {
  deviceId: string;
  /** The loudspeaker it played through: its own, or an external one over Bluetooth or a cable. */
  route: 'own' | 'bluetooth' | 'wired';
  latency: { estimatedMs: number | null; trueMs: number };
  /** What its own microphone heard per band, dB SPL (null: not heard). */
  own: Array<{ band: number; receivedDb: number | null }>;
  /** Per band: level its own microphone heard, relative to the loudest band (null: not heard), and the truth. */
  response: Array<{ band: number; heardDb: number | null; trueDb: number }>;
  supportedBands: { estimated: boolean[]; true: boolean[] };
  neighbours: NeighbourBands[];
  /**
   * The loudspeaker's axis estimated from how the bands' balance changes between neighbours (at least
   * three hearing bands 3 to 5). `errorDeg` is simulator truth for scoring.
   */
  axis: null | {
    azimuthDeg: number;
    elevationDeg: number;
    errorDeg: number;
    neighbours: number;
    /** Farthest axis among candidates within 0.5 dB RMS of the best fit. */
    ambiguityDeg: number;
    fitErrorDb: number;
    /** Effective radius of the fitted portable-speaker pattern, for an external route. */
    radiusM: number | null;
  };
}

export interface SoundingReport {
  devices: SoundingResult[];
  computeMs: number;
}

export interface SoundingOptions {
  /** Devices taking part; all scene devices that play by default. */
  deviceIds?: string[];
  /** Coarse positions (GPS) and altitudes of the scene's devices, by id. */
  coarse?: ReadonlyMap<string, { x: number; y: number; z: number }>;
  /** Ranged distances from announces, `${emitterId}>${receiverId}` → metres, preferred to coarse ones. */
  rangedM?: ReadonlyMap<string, number>;
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * Runs every device's output check, one device per slot (as they join), and estimates what each
 * device's route does. Estimators use only recordings, the device's own factory data (its microphone's
 * response, its own loudspeaker's response and pattern), whether its route is Bluetooth, coarse
 * locations, and ranged distances; `true…` fields are for scoring.
 */
export function runSoundings(scene: Scene, dsp: Dsp, options: SoundingOptions = {}): SoundingReport {
  const started = performance.now();
  const devices = scene.devices.filter((device) => (!options.deviceIds || options.deviceIds.includes(device.id)));
  const players = devices.filter((device) => device.kind !== 'reference');
  const fs = scene.sampleRate;
  const cTrue = speedOfSound(scene.air.temperatureC);
  const cAssumed = speedOfSound(scene.estimator.temperatureC);
  const coarse = options.coarse ?? new Map(devices.map((device) => [device.id, devicePosition(scene, device)]));
  const coarseDistance = (a: Device, b: Device) => {
    const p = coarse.get(a.id)!;
    const q = coarse.get(b.id)!;
    return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
  };
  const assumedSelf = (device: Device) => (device.kind === 'pa' ? scene.estimator.paSelfDistanceM : scene.estimator.phoneSelfDistanceM);
  const windowLength = Math.round(WINDOW_S * fs);

  // heard[e][r][band]
  const heard = new Map<string, Map<string, BandHeard[]>>();
  const commandLocal = new Map<string, number>();
  /** Reference-clock instant each device was told to start its check at. */
  const commandReference = new Map<string, number>();
  for (let band = 0; band < BAND_COUNT; band++) {
    const waveform = soundingWaveform(band);
    const detector = new ProbeDetector(dsp, { name: waveform.name, lowHz: waveform.lowHz, highHz: waveform.highHz, durationS: SOUNDING_S }, fs);
    players.forEach((emitter, e) => {
      const source = sourceOf(emitter);
      const slotStart = 1 + e * SLOT_S;
      const commandTrue = slotStart + emitter.syncErrorS;
      commandLocal.set(emitter.id, localTime(emitter, commandTrue));
      commandReference.set(emitter.id, slotStart);
      const offset = band * (SOUNDING_S + GAP_S);
      const emissionS = commandTrue + offset + source.outputLatencyS;
      const byReceiver = heard.get(emitter.id) ?? new Map<string, BandHeard[]>();
      heard.set(emitter.id, byReceiver);
      for (const receiver of devices) {
        if (receiver.id !== emitter.id && coarseDistance(emitter, receiver) > MAX_RANGE_M) continue;
        const windowStartS = slotStart + offset - PRE_ROLL_S;
        const recording = renderMix(scene, {
          receiver, windowStartS, length: windowLength,
          emissions: [{ emitter, waveform, emissionS, levelDb: source.programLevelDb - SOUNDING_BELOW_PROGRAM_DB }],
          random: mulberry32(hashSeed(`sounding${band}:${emitter.id}>${receiver.id}`, scene.seed)),
        });
        const detection = detector.detect(recording);
        if (!detection) continue;
        const list = byReceiver.get(receiver.id) ?? [];
        list.push({
          band,
          // The command for this band went out `offset` after the check's first one.
          arrivalLocalS: localTime(receiver, windowStartS) + detection.lagSamples / fs - offset,
          levelDb: digitalToSpl(scene, detection.gain * waveform.rms) - micResponseDb(receiver, bandCenterHz(band)),
          snrDb: detection.snrDb,
        });
        byReceiver.set(receiver.id, list);
      }
    });
  }

  const results = players.map((device): SoundingResult => {
    const source = sourceOf(device);
    const level = source.programLevelDb - SOUNDING_BELOW_PROGRAM_DB;
    const own = heard.get(device.id)?.get(device.id) ?? [];
    // Latency: its own microphone hears each band one latency and one (assumed) self path after the command.
    const latencies = own.map((entry) => selfLatency(entry.arrivalLocalS, commandLocal.get(device.id)!, assumedSelf(device), cAssumed));
    const latency = latencies.length ? median(latencies) : null;
    const trueResponse = Array.from({ length: BAND_COUNT }, (_, band) => speakerResponseDb(source, bandCenterHz(band)));
    const trueBest = Math.max(...trueResponse);
    const loudest = Math.max(-Infinity, ...own.map((entry) => entry.levelDb));
    const response = trueResponse.map((trueDb, band) => {
      const entry = own.find((item) => item.band === band);
      return { band, heardDb: entry ? round(entry.levelDb - loudest) : null, trueDb: round(trueDb - trueBest) };
    });

    const from = devicePosition(scene, source);
    const neighbours: NeighbourBands[] = [];
    for (const receiver of devices) {
      if (receiver.id === device.id) continue;
      const bands = heard.get(device.id)?.get(receiver.id) ?? [];
      const distanceM = options.rangedM?.get(`${device.id}>${receiver.id}`) ?? coarseDistance(device, receiver);
      const mic = micPosition(scene, receiver);
      const entries = Array.from({ length: BAND_COUNT }, (_, band) => {
        const entry = bands.find((item) => item.band === band);
        const alpha = airAbsorptionDbPerMeter(bandCenterHz(band), scene.estimator.temperatureC, scene.air.humidityPercent);
        return {
          band,
          receivedDb: entry ? round(entry.levelDb) : null,
          snrDb: entry ? round(entry.snrDb) : null,
          levelDb: entry ? round(entry.levelDb + 20 * Math.log10(Math.max(distanceM, 0.5)) + alpha * distanceM) : null,
          trueDb: round(level + speakerResponseDb(source, bandCenterHz(band)) + directivityDb(source, from, mic, bandCenterHz(band), cTrue)),
        };
      });
      if (!bands.length) continue;
      // One-way time from the route in the band heard best (the receiver converts with its §2 estimate;
      // the device's latency estimate carries the same bias as its playback, as for announces).
      const best = [...bands].sort((a, b) => b.snrDb - a.snrDb)[0]!;
      const referenceArrival = (best.arrivalLocalS - receiver.clockOffsetS) / (1 + receiver.clockDriftPpm * 1e-6) - receiver.syncErrorS;
      const propagationS = latency === null ? null : referenceArrival - (commandReference.get(device.id)! + latency);
      neighbours.push({ receiverId: receiver.id, distanceM: round(distanceM, 2), bands: entries, propagationS });
    }

    return {
      deviceId: device.id,
      route: device.external?.kind ?? 'own',
      latency: {
        estimatedMs: latency === null ? null : round(latency * 1000, 2),
        trueMs: round(source.outputLatencyS * 1000, 2),
      },
      own: Array.from({ length: BAND_COUNT }, (_, band) => {
        const entry = own.find((item) => item.band === band);
        return { band, receivedDb: entry ? round(entry.levelDb) : null };
      }),
      response,
      supportedBands: {
        // Its own microphone may sit off the loudspeaker's axis (a phone behind its Bluetooth speaker
        // hears little treble), so a band also counts when any neighbour hears it near its best band.
        estimated: response.map((entry, band) => (entry.heardDb !== null && entry.heardDb >= -SUPPORTED_WITHIN_DB)
          || neighbours.some((neighbour) => {
            const levels = neighbour.bands.map((item) => item.receivedDb ?? -Infinity);
            return levels[band]! >= Math.max(...levels) - SUPPORTED_WITHIN_DB;
          })),
        true: trueResponse.map((value) => value >= trueBest - SUPPORTED_WITHIN_DB),
      },
      neighbours,
      axis: estimateAxis(scene, device, neighbours, coarse),
    };
  });
  return { devices: results, computeMs: Math.round(performance.now() - started) };
}

/** Candidate axes for the fit: every 15° of azimuth at five elevations, and straight up and down. */
const AXES: Array<{ facingDeg: number; tiltDeg: number }> = [
  { facingDeg: 0, tiltDeg: 90 },
  { facingDeg: 0, tiltDeg: -90 },
  ...[-50, -25, 0, 25, 50].flatMap((tiltDeg) => Array.from({ length: 24 }, (_, k) => ({ facingDeg: k * 15, tiltDeg }))),
];
/** Bands whose balance against band 3 (800–2000 Hz) reveals the pattern. */
const PATTERN_BANDS = [4, 5] as const;
/** Search a range of effective apertures, independent of the scene's external speaker model. */
const EXTERNAL_RADII_M = [0.015, 0.025, 0.04, 0.06, 0.09, 0.13, 0.2, 0.3];
const FIT_TOLERANCE_DB = 0.5;

function angleBetween(a: Vec3, b: Vec3): number {
  const cos = Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  return Math.acos(cos) * 180 / Math.PI;
}

/**
 * The axis that best explains how bands 4 and 5 fall against band 3 at each neighbour, from the
 * directions to the neighbours' coarse positions. An internal route uses its factory response and
 * pattern. An external route fits the radius of a rotationally symmetric pattern and removes the
 * per-band mean residual to account for its unknown frequency response. An omnidirectional fit
 * provides the baseline for whether those measurements support a direction at all.
 */
function estimateAxis(
  scene: Scene,
  device: Device,
  neighbours: readonly NeighbourBands[],
  coarse: ReadonlyMap<string, { x: number; y: number; z: number }>,
): SoundingResult['axis'] {
  const source = sourceOf(device);
  const usable = neighbours.filter((neighbour) => [3, ...PATTERN_BANDS].every((band) => neighbour.bands[band]!.levelDb !== null));
  if (usable.length < 3) return null;
  const at = coarse.get(device.id)!;
  const known = !source.external;
  const referenceHz = bandCenterHz(3);
  const directions = usable.map((neighbour) => coarse.get(neighbour.receiverId)!);
  const observations = PATTERN_BANDS.map((band) => {
    const frequencyHz = bandCenterHz(band);
    const response = known ? speakerResponseDb(source, frequencyHz) - speakerResponseDb(source, referenceHz) : 0;
    return { frequencyHz, levels: usable.map(({ bands }) => bands[band]!.levelDb! - bands[3]!.levelDb! - response) };
  });
  const rmsError = (axis: (typeof AXES)[number], directivity: ReturnType<typeof directivityOf>) => {
    const candidate = { kind: source.kind, ...axis, directivity };
    const reference = directions.map((toward) => directivityDb(candidate, at, toward, referenceHz));
    const squared = observations.reduce((total, { frequencyHz, levels }) => {
      const residuals = levels.map((level, index) => level - directivityDb(candidate, at, directions[index]!, frequencyHz) + reference[index]!);
      const mean = known ? 0 : residuals.reduce((a, b) => a + b, 0) / residuals.length;
      return total + residuals.reduce((sum, value) => sum + (value - mean) ** 2, 0);
    }, 0);
    return Math.sqrt(squared / (usable.length * observations.length));
  };
  const patterns = known ? [directivityOf(source)] : EXTERNAL_RADII_M.map((radiusM) => ({ ...BLUETOOTH_DIRECTIVITY, radiusM }));
  const fits = AXES.map((axis) => patterns.map((pattern) => ({ axis, radiusM: pattern.radiusM, errorDb: rmsError(axis, pattern) }))
    .reduce((best, fit) => fit.errorDb < best.errorDb - 1e-9 ? fit : best));
  const best = fits.reduce((first, fit) => fit.errorDb < first.errorDb - 1e-9 ? fit : first);
  if (!known && rmsError(best.axis, { ...BLUETOOTH_DIRECTIVITY, radiusM: 0 }) <= best.errorDb + FIT_TOLERANCE_DB) return null;
  const estimated = axisOf(best.axis);
  const ambiguityDeg = Math.max(...fits.filter((fit) => fit.errorDb <= best.errorDb + FIT_TOLERANCE_DB)
    .map((fit) => angleBetween(estimated, axisOf(fit.axis))));
  return {
    azimuthDeg: best.axis.facingDeg,
    elevationDeg: best.axis.tiltDeg,
    errorDeg: round(angleBetween(estimated, axisOf(source))),
    neighbours: usable.length,
    ambiguityDeg: round(ambiguityDeg),
    fitErrorDb: round(best.errorDb),
    radiusM: known ? null : best.radiusM,
  };
}
