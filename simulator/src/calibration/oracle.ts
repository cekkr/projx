// Oracle calibration, for venues too large to render (a hundred phones or more): the §9 observations a
// round would produce, taken from the true first arrivals plus the errors the rendered modes measure,
// without rendering or detecting anything. It is a stand-in for scale, not an estimator: it reads the
// truth by design, and says so in the report (`mode: 'oracle'`). Pure and seeded.
//
// - Every observation is per §9 band: paths are propagated at each band's centre, so air absorption
//   (the treble lost far out), diffraction over hills and through walls (the bass that carries) and
//   each loudspeaker's response give every band its own level and first arrival (P2P §56.4, §57).
// - A device times itself (self), phones range phones within `ORACLE_PHONE_RANGE_M` two-way, as
//   announces do (sigma 60 µs, clock errors cancel), and guests' loudspeakers (external routes) are
//   ranged one-way within `ORACLE_SPEAKER_RANGE_M`.
// - Every microphone times the PA one-way wherever the PA's program in a band is no more than
//   `PROGRAM_CORRELATION_DB` under the ambient noise, as the planned continuous refinement from the
//   program would (docs/PROTOCOL.md §7: seconds of the known program correlated); the time carries the
//   microphone's clock-sync residual, and its uncertainty the §2 estimate's, growing as the program sinks
//   into the noise.
// - A microphone that finds the PA in no band has listened and found it inaudible (`hostInaudible`,
//   P2P §57.2), which a phone correlating the program knows; the rendered modes cannot tell.
// - Relevance is per band: each emitter's program level at the microphone against the loudest in that
//   band, the microphone's own loudspeaker referred to a listener 1 m away (as calibration/run.ts does).
//   A band an emitter does not reproduce (more than 20 dB under nominal) is not reported for it.

import { BAND_COUNT, BAND_EDGES_HZ, DEFAULT_PLANNER_OPTIONS } from 'projx-node-helper/spatial';
import { speedOfSound } from '../world/atmosphere.ts';
import { PROGRAM_FREQUENCY_HZ } from '../world/field.ts';
import { devicePosition, micPosition, propagate, sourceOf, speakerResponseDb } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { bandLevelDb, type Device, type Scene } from '../world/scene.ts';
import { bandLevels, coarseLocation, firstArrival, type CalibrationReport, type DeviceResult, type Observation } from './run.ts';

/** Phones range each other up to this distance (a phone's announce carries about 60 m). */
export const ORACLE_PHONE_RANGE_M = 50;
/** Guests' loudspeakers are ranged one-way up to this distance (their announces are 10–30 dB louder). */
export const ORACLE_SPEAKER_RANGE_M = 150;
/** Centre (geometric mean) of each §9 band, where the oracle propagates that band. */
export const ORACLE_BAND_HZ: readonly number[] = Array.from({ length: BAND_COUNT }, (_, band) => Math.sqrt(BAND_EDGES_HZ[band]! * BAND_EDGES_HZ[band + 1]!));
/** An emitter reproduces a band within this of its nominal level at the band's centre, dB. */
const REPRODUCED_DB = -20;
const TWO_WAY_SIGMA_S = 60e-6;
const LISTENER_DISTANCE_M = 1;
/** Correlating seconds of the known program times the PA this far under the ambient noise, dB. */
export const PROGRAM_CORRELATION_DB = 20;
/** At this signal-to-noise ratio and above, the PA's program times as precisely as ranging; below, σ grows as 1/SNR. */
const PRECISE_SNR_DB = 10;
/** A device's latency estimate error (its output check gives it within 0.1 ms). */
const LATENCY_SIGMA_S = 1e-4;

/** The PA as one microphone measured it per band (calibration/capture.ts), in place of the assumed program correlation. */
export interface MeasuredHost {
  propagationS: number;
  sigmaS: number;
  levelDb: number;
}

export function oracleCalibration(
  scene: Scene,
  options: {
    deviceIds?: readonly string[];
    host?: ReadonlyMap<string, ReadonlyArray<MeasuredHost | undefined>>;
    hostLabel?: string;
    /** Compare synchronized phone arrivals with the default two-way estimates in the simulator. */
    phoneRanging?: 'one-way' | 'two-way' | 'precision-gated';
  } = {},
): CalibrationReport {
  const started = performance.now();
  const devices = scene.devices.filter((device) => !options.deviceIds || options.deviceIds.includes(device.id));
  const normal = gaussian(mulberry32(hashSeed('oracle', scene.seed)));
  const cAssumed = speedOfSound(scene.estimator.temperatureC);
  const cTrue = speedOfSound(scene.air.temperatureC);
  const ambient = ORACLE_BAND_HZ.map((hz) => bandLevelDb(scene.ambient.levelDb, scene.ambient.slopeDbPerOctave, hz, 1_000));
  const assumedSelf = (device: Device) => device.kind === 'pa' ? scene.estimator.paSelfDistanceM : scene.estimator.phoneSelfDistanceM;
  /** Per band: the first arrival and program level, or undefined where it does not reproduce the band. */
  const programAt = (emitter: Device, receiver: Device) => {
    const source = sourceOf(emitter);
    const at = micPosition(scene, receiver);
    return ORACLE_BAND_HZ.map((hz) => {
      const response = speakerResponseDb(source, hz);
      if (response < REPRODUCED_DB) return undefined;
      const first = firstArrival(propagate(scene, source, at, hz, {}));
      return first ? { delayS: first.delayS, lengthM: first.lengthM, levelDb: source.programLevelDb + response + first.gainDb } : undefined;
    });
  };

  const observations: Record<string, Observation[]> = {};
  const referenceLevels: Record<string, Array<number | null>> = {};
  const received = new Map<string, number>();
  let detections = 0;
  for (const receiver of devices) {
    const heard: Array<Omit<Observation, 'relevance'> & { levelDb: number }> = [];
    for (const emitter of devices) {
      if (emitter.kind === 'reference') continue;
      if (emitter === receiver) {
        const self = assumedSelf(emitter);
        programAt(emitter, receiver).forEach((own, band) => {
          if (!own) return;
          heard.push({
            emitterId: emitter.id, band, method: 'self', propagationS: self / cAssumed, sigmaS: TWO_WAY_SIGMA_S,
            // Its own loudspeaker, referred to a listener 1 m away (a Bluetooth speaker already is).
            levelDb: own.levelDb + (emitter.external ? 0 : 20 * Math.log10(Math.min(1, self / LISTENER_DISTANCE_M))),
          });
          detections++;
        });
        continue;
      }
      const horizontal = Math.hypot(emitter.x - receiver.x, emitter.y - receiver.y);
      const pa = emitter.kind === 'pa';
      const range = emitter.external ? ORACLE_SPEAKER_RANGE_M : ORACLE_PHONE_RANGE_M;
      if (!pa && (horizontal > range || receiver.kind === 'pa')) continue;
      // One-way from the PA: the microphone's clock residual enters with the opposite sign to its
      // playback error, so a phone that plays at the time it measured is still in step with the PA.
      const gated = options.phoneRanging === 'precision-gated';
      // Reserve half the pair's uncertainty variance for the other arrival being compared.
      const precise = gated && Math.SQRT2 * DEFAULT_PLANNER_OPTIONS.kappa * Math.round(
        Math.hypot(TWO_WAY_SIGMA_S, receiver.clockUncertaintyS, emitter.clockUncertaintyS) * 1e9
      ) <= DEFAULT_PLANNER_OPTIONS.toleranceNanos;
      const oneWay = pa || Boolean(emitter.external) || Boolean(receiver.external)
        || options.phoneRanging === 'one-way' || precise;
      let heardAny = false;
      // The PA measured by this microphone's own capture of the program, when given: used as measured.
      const measured = pa ? options.host?.get(receiver.id) : undefined;
      if (pa && options.host) {
        measured?.forEach((entry, band) => {
          if (!entry) return;
          heard.push({ emitterId: emitter.id, band, method: 'one-way', propagationS: entry.propagationS, sigmaS: entry.sigmaS, levelDb: entry.levelDb });
          heardAny = true;
          detections++;
        });
        if (heardAny) received.set(emitter.id, (received.get(emitter.id) ?? 0) + 1);
        continue;
      }
      programAt(emitter, receiver).forEach((path, band) => {
        if (!path) return;
        const snr = path.levelDb - ambient[band]!;
        if (pa && snr < -PROGRAM_CORRELATION_DB) return;
        const timing = pa ? TWO_WAY_SIGMA_S * Math.max(1, 10 ** ((PRECISE_SNR_DB - snr) / 20)) : TWO_WAY_SIGMA_S;
        // Uniform wind cancels on the same path. With shear, return paths can bend differently
        // or fall in a shadow, so average both arrivals only when both directions are heard.
        let rangedM = path.delayS * cTrue;
        let directed = oneWay;
        const shear = scene.air.windShearPerS;
        if (!oneWay && shear && (shear.x !== 0 || shear.y !== 0)) {
          const reverse = firstArrival(propagate(scene, sourceOf(receiver), micPosition(scene, emitter), ORACLE_BAND_HZ[band]!));
          if (reverse) rangedM = (path.delayS + reverse.delayS) / 2 * cTrue;
          else if (gated) directed = true; // A shadow leaves only the forward observation and its clock uncertainty.
          else return;
        } else if (!oneWay && scene.air.windMps) {
          rangedM = path.lengthM;
        }
        const bias = directed ? emitter.syncErrorS - receiver.syncErrorS : 0;
        heard.push({
          emitterId: emitter.id, band, method: directed ? 'one-way' : 'two-way',
          propagationS: Math.max(0, rangedM / cAssumed + bias + normal() * timing),
          sigmaS: directed ? Math.hypot(timing, receiver.clockUncertaintyS, emitter.clockUncertaintyS) : timing,
          levelDb: path.levelDb,
        });
        heardAny = true;
        detections++;
      });
      if (heardAny) received.set(emitter.id, (received.get(emitter.id) ?? 0) + 1);
    }
    const loudest = new Map<number, number>();
    for (const entry of heard) loudest.set(entry.band, Math.max(loudest.get(entry.band) ?? -Infinity, entry.levelDb));
    referenceLevels[receiver.id] = bandLevels((band) => loudest.get(band));
    observations[receiver.id] = heard.map(({ levelDb, ...entry }) => ({
      ...entry,
      propagationS: round(entry.propagationS, 9),
      sigmaS: round(entry.sigmaS, 9),
      relevance: round(10 ** ((levelDb - loudest.get(entry.band)!) / 20), 5),
    }));
  }

  const { gps } = coarseLocation(scene, devices);
  const results: DeviceResult[] = devices.map((device, index) => {
    const truth = devicePosition(scene, device);
    const latency = sourceOf(device).outputLatencyS;
    const error = normal() * LATENCY_SIGMA_S;
    const gpsError = Math.hypot(gps[index]!.x - truth.x, gps[index]!.y - truth.y);
    return {
      id: device.id,
      name: device.name,
      kind: device.kind,
      latency: { trueMs: round(latency * 1000), estimatedMs: round((latency + error) * 1000), errorMs: round(error * 1000) },
      level: { onAxisDb: device.probeLevelDb, trueDb: device.probeLevelDb, estimatedDb: device.probeLevelDb, errorDb: 0, receivers: received.get(device.id) ?? 0 },
      position: { gpsErrorM: round(gpsError, 2), estimatedErrorM: round(gpsError, 2), estimated: { x: round(gps[index]!.x, 2), y: round(gps[index]!.y, 2) } },
      bearingErrorDeg: null,
      alignment: null,
    };
  });

  // Ideal playback on the PA's wavefront (§10.3): each phone plays when the PA's sound passes it.
  const pa = devices.find((device) => device.kind === 'pa');
  const playback: CalibrationReport['playback'] = { estimated: {}, ideal: {}, none: {} };
  for (const device of devices) {
    if (device.kind === 'reference') continue;
    const wavefront = pa && device !== pa ? paFront(scene, pa, device) : 0;
    playback.ideal[device.id] = { delayS: wavefront, gainDb: 0, timingErrorS: 0 };
    playback.estimated[device.id] = { delayS: wavefront, gainDb: 0, timingErrorS: device.syncErrorS };
    playback.none[device.id] = { delayS: 0, gainDb: 0, timingErrorS: device.syncErrorS };
  }

  return {
    mode: 'oracle',
    probe: options.hostLabel ?? 'Oracle (true first arrivals with measured errors)',
    temperatureC: scene.air.temperatureC,
    assumedTemperatureC: scene.estimator.temperatureC,
    deviceIds: devices.map((device) => device.id),
    devices: results,
    pairs: [],
    detectionRate: round(detections / Math.max(1, devices.length * devices.length), 3),
    slots: 0,
    announce: null,
    observations,
    bandLevelDb: referenceLevels,
    hostInaudible: pa ? devices.filter((device) => device.kind === 'phone' && !observations[device.id]!.some((entry) => entry.emitterId === pa.id)).map((device) => device.id) : [],
    listeningPointSpreadMs: 0,
    playback,
    computeMs: Math.round(performance.now() - started),
  };
}

/** When the PA's program (at 1 kHz) first reaches a device's microphone, seconds. */
function paFront(scene: Scene, pa: Device, device: Device): number {
  return firstArrival(propagate(scene, sourceOf(pa), micPosition(scene, device), PROGRAM_FREQUENCY_HZ, {}))?.delayS ?? 0;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
