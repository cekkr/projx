// Oracle calibration, for venues too large to render (a hundred phones or more): the §9 observations a
// round would produce, taken from the true first arrivals plus the errors the rendered modes measure,
// without rendering or detecting anything. It is a stand-in for scale, not an estimator: it reads the
// truth by design, and says so in the report (`mode: 'oracle'`). Pure and seeded.
//
// - A device times itself (self), and phones range phones within `ORACLE_PHONE_RANGE_M` two-way, as
//   announces do (sigma 60 µs, clock errors cancel).
// - Every microphone times the PA one-way wherever the PA's program is above the ambient noise, as the
//   planned continuous refinement from the program would (docs/PROTOCOL.md §7); the time carries the
//   microphone's clock-sync residual, and its uncertainty the §2 estimate's.
// - Relevance is judged at 1 kHz: each emitter's program level at the microphone against the loudest,
//   the microphone's own loudspeaker referred to a listener 1 m away (as calibration/run.ts does).

import { speedOfSound } from '../world/atmosphere.ts';
import { PROGRAM_FREQUENCY_HZ } from '../world/field.ts';
import { devicePosition, micPosition, propagate, sourceOf, speakerResponseDb } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { bandLevelDb, type Device, type Scene } from '../world/scene.ts';
import { coarseLocation, firstArrival, type CalibrationReport, type DeviceResult, type Observation } from './run.ts';

/** Phones range each other up to this distance (a phone's announce carries about 60 m). */
export const ORACLE_PHONE_RANGE_M = 50;
/** The §9 band the oracle's observations describe: 800–2000 Hz, around the 1 kHz program level. */
export const ORACLE_BAND = 3;
const TWO_WAY_SIGMA_S = 60e-6;
const LISTENER_DISTANCE_M = 1;
/** The PA is timed where its program stands this far above the ambient noise at 1 kHz, dB. */
const PA_DETECTION_MARGIN_DB = 3;
/** A device's latency estimate error (its output check gives it within 0.1 ms). */
const LATENCY_SIGMA_S = 1e-4;

export function oracleCalibration(scene: Scene, options: { deviceIds?: readonly string[] } = {}): CalibrationReport {
  const started = performance.now();
  const devices = scene.devices.filter((device) => !options.deviceIds || options.deviceIds.includes(device.id));
  const normal = gaussian(mulberry32(hashSeed('oracle', scene.seed)));
  const cAssumed = speedOfSound(scene.estimator.temperatureC);
  const cTrue = speedOfSound(scene.air.temperatureC);
  const ambient = bandLevelDb(scene.ambient.levelDb, scene.ambient.slopeDbPerOctave, PROGRAM_FREQUENCY_HZ, 1_000);
  const assumedSelf = (device: Device) => device.kind === 'pa' ? scene.estimator.paSelfDistanceM : scene.estimator.phoneSelfDistanceM;
  const programAt = (emitter: Device, receiver: Device) => {
    const source = sourceOf(emitter);
    const first = firstArrival(propagate(scene, source, micPosition(scene, receiver), PROGRAM_FREQUENCY_HZ, {}));
    return first ? { delayS: first.delayS, levelDb: source.programLevelDb + speakerResponseDb(source, PROGRAM_FREQUENCY_HZ) + first.gainDb } : undefined;
  };

  const observations: Record<string, Observation[]> = {};
  const received = new Map<string, number>();
  let detections = 0;
  for (const receiver of devices) {
    const heard: Array<Omit<Observation, 'relevance'> & { levelDb: number }> = [];
    for (const emitter of devices) {
      if (emitter.kind === 'reference') continue;
      if (emitter === receiver) {
        const own = programAt(emitter, receiver);
        if (!own) continue;
        const self = assumedSelf(emitter);
        heard.push({
          emitterId: emitter.id, band: ORACLE_BAND, method: 'self', propagationS: self / cAssumed, sigmaS: TWO_WAY_SIGMA_S,
          // Its own loudspeaker, referred to a listener 1 m away (a Bluetooth speaker already is).
          levelDb: own.levelDb + (emitter.external ? 0 : 20 * Math.log10(Math.min(1, self / LISTENER_DISTANCE_M))),
        });
        detections++;
        continue;
      }
      const horizontal = Math.hypot(emitter.x - receiver.x, emitter.y - receiver.y);
      const pa = emitter.kind === 'pa';
      if (!pa && (horizontal > ORACLE_PHONE_RANGE_M || receiver.kind === 'pa')) continue;
      const path = programAt(emitter, receiver);
      if (!path || (pa && path.levelDb < ambient + PA_DETECTION_MARGIN_DB)) continue;
      // One-way from the PA: the microphone's clock residual enters with the opposite sign to its
      // playback error, so a phone that plays at the time it measured is still in step with the PA.
      const oneWay = pa || Boolean(emitter.external) || Boolean(receiver.external);
      const sigmaS = oneWay ? Math.hypot(TWO_WAY_SIGMA_S, receiver.clockUncertaintyS, emitter.clockUncertaintyS) : TWO_WAY_SIGMA_S;
      const bias = oneWay ? emitter.syncErrorS - receiver.syncErrorS : 0;
      heard.push({
        emitterId: emitter.id, band: ORACLE_BAND, method: oneWay ? 'one-way' : 'two-way',
        // Ranging returns path length over the assumed speed of sound.
        propagationS: Math.max(0, (path.delayS * cTrue) / cAssumed + bias + normal() * TWO_WAY_SIGMA_S),
        sigmaS,
        levelDb: path.levelDb,
      });
      received.set(emitter.id, (received.get(emitter.id) ?? 0) + 1);
      detections++;
    }
    const loudest = Math.max(...heard.map((entry) => entry.levelDb));
    observations[receiver.id] = heard.map(({ levelDb, ...entry }) => ({
      ...entry,
      propagationS: round(entry.propagationS, 9),
      sigmaS: round(entry.sigmaS, 9),
      relevance: round(10 ** ((levelDb - loudest) / 20), 4),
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
    const wavefront = pa && device !== pa ? programAt(pa, device)?.delayS ?? 0 : 0;
    playback.ideal[device.id] = { delayS: wavefront, gainDb: 0, timingErrorS: 0 };
    playback.estimated[device.id] = { delayS: wavefront, gainDb: 0, timingErrorS: device.syncErrorS };
    playback.none[device.id] = { delayS: 0, gainDb: 0, timingErrorS: device.syncErrorS };
  }

  return {
    mode: 'oracle',
    probe: 'Oracle (true first arrivals with measured errors)',
    temperatureC: scene.air.temperatureC,
    assumedTemperatureC: scene.estimator.temperatureC,
    deviceIds: devices.map((device) => device.id),
    devices: results,
    pairs: [],
    detectionRate: round(detections / Math.max(1, devices.length * devices.length), 3),
    slots: 0,
    announce: null,
    observations,
    listeningPointSpreadMs: 0,
    playback,
    computeMs: Math.round(performance.now() - started),
  };
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
