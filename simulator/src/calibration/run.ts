// One calibration round, end to end: every device emits the probe in its own time slot, every device
// records every slot on its own clock, the detector finds each arrival, and the estimators recover
// distances, latencies, levels, positions and the alignment. Everything is compared with the truth.

import type { Dsp } from 'appx-dsp';
import { airAbsorptionDbPerMeter, speedOfSound } from '../world/atmosphere.ts';
import { arrivalsAt, type Playback } from '../world/field.ts';
import { devicePosition, propagate } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { LISTENER_HEIGHT_M, type Device, type Scene } from '../world/scene.ts';
import { onGround } from '../world/terrain.ts';
import { ProbeDetector } from './detect.ts';
import {
  alignment, angleDifference, bearingDeg, localize, median, oneWayDistance, selfLatency, sourceLevel, twoWayDistance,
} from './estimate.ts';
import { PROBE_RMS, probeCenterHz } from './probe.ts';
import { digitalToSpl, localTime, probePaths, renderCapture } from './render.ts';

/** Recording window per slot: covers 0.3 s of output latency plus ~370 m of travel. */
const WINDOW_S = 1.5;
const PRE_ROLL_S = 0.05;
const SLOT_S = WINDOW_S + 0.2;

export interface PairResult {
  a: string;
  b: string;
  /** `two-way` when all four detections exist; otherwise one-way in one or both directions. */
  method: 'two-way' | 'one-way' | 'one-way-both' | null;
  /** The estimate disagreed with the coarse GPS distance and was discarded as a false detection. */
  rejected: boolean;
  /** First-arrival path length(s) the method measures (what ideal ranging returns), metres. */
  trueM: number;
  estimatedM: number | null;
  errorM: number | null;
  /** Weakest of the four detections' margins over the noise floor, dB; null if one is missing. */
  snrDb: number | null;
}

export interface DeviceResult {
  id: string;
  name: string;
  kind: Device['kind'];
  latency: { trueMs: number; estimatedMs: number | null; errorMs: number | null };
  level: { trueDb: number; estimatedDb: number | null; errorDb: number | null; receivers: number };
  position: { gpsErrorM: number; estimatedErrorM: number; estimated: { x: number; y: number } };
  /** Mean absolute error of this device's bearings to every other device, degrees. */
  bearingErrorDeg: number | null;
  /** Alignment towards the listening point, for devices that play music. */
  alignment: null | {
    calibrated: boolean;
    trueDistanceM: number;
    estimatedDistanceM: number | null;
    idealDelayMs: number;
    delayMs: number;
    delayErrorMs: number;
    idealGainDb: number;
    gainDb: number;
    /** Actual lateness when playing: sync residual plus latency-estimate error, ms. */
    timingErrorMs: number;
    /** Arrival at the listening point relative to the earliest speaker, ms; null when silent. */
    arrivalMs: number | null;
  };
}

export interface CalibrationReport {
  probe: string;
  temperatureC: number;
  assumedTemperatureC: number;
  deviceIds: string[];
  devices: DeviceResult[];
  pairs: PairResult[];
  /** Detected fraction of all emitter/receiver combinations. */
  detectionRate: number;
  /** Spread of every playing speaker's direct arrival at the listening point (estimated alignment), ms. */
  listeningPointSpreadMs: number;
  /** How the speakers play: estimated calibration, ideal (true) alignment, or no acoustic alignment. */
  playback: Record<'estimated' | 'ideal' | 'none', Record<string, Playback>>;
  computeMs: number;
}

export interface CalibrationOptions {
  /** Devices taking part; all scene devices by default. Must include one `reference` device to align. */
  deviceIds?: string[];
}

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;

export function runCalibration(scene: Scene, dsp: Dsp, options: CalibrationOptions = {}): CalibrationReport {
  const started = performance.now();
  const devices = scene.devices.filter((device) => !options.deviceIds || options.deviceIds.includes(device.id));
  const n = devices.length;
  const fs = scene.sampleRate;
  const cTrue = speedOfSound(scene.air.temperatureC);
  const cAssumed = speedOfSound(scene.estimator.temperatureC);
  const alphaAssumed = airAbsorptionDbPerMeter(probeCenterHz(scene.probe), scene.estimator.temperatureC, scene.air.humidityPercent);
  const assumedSelf = (device: Device) => device.kind === 'pa' ? scene.estimator.paSelfDistanceM : scene.estimator.phoneSelfDistanceM;
  const detector = new ProbeDetector(dsp, scene.probe, fs, scene.estimator.detector);
  const windowLength = Math.round(WINDOW_S * fs);

  // arrival[r][e]: local time at which receiver r heard emitter e; gain and confidence alongside.
  const arrival: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const gain: number[][] = devices.map(() => devices.map(() => 0));
  const margin: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const commandLocal: number[] = [];

  devices.forEach((emitter, e) => {
    const slot = 1 + e * SLOT_S;
    // The emitter commands playback at the reference instant as it knows it (off by its sync error);
    // sound leaves the loudspeaker one output latency later.
    const commandTrue = slot + emitter.syncErrorS;
    commandLocal[e] = localTime(emitter, commandTrue);
    const emissionS = commandTrue + emitter.outputLatencyS;
    devices.forEach((receiver, r) => {
      const windowStartS = slot - PRE_ROLL_S;
      const recording = renderCapture(scene, {
        emitter, receiver, emissionS, windowStartS, length: windowLength,
        random: mulberry32(hashSeed(`${emitter.id}>${receiver.id}`, scene.seed)),
      });
      const detection = detector.detect(recording);
      if (detection) {
        arrival[r]![e] = localTime(receiver, windowStartS) + detection.lagSamples / fs;
        gain[r]![e] = detection.gain;
        margin[r]![e] = detection.snrDb;
      }
    });
  });

  // Coarse position and altitude, as GPS and a barometer would report them.
  const normal = gaussian(mulberry32(hashSeed('gps', scene.seed)));
  const truth = devices.map((device) => devicePosition(scene, device));
  const gps = truth.map((p) => ({ x: p.x + normal() * scene.estimator.gpsSigmaM, y: p.y + normal() * scene.estimator.gpsSigmaM }));
  const altitude = truth.map((p) => p.z + normal() * scene.estimator.altitudeSigmaM);
  // Location seeds the acoustic search (docs/PROTOCOL.md §7): a range that disagrees with the coarse
  // GPS distance by more than four combined standard deviations is a false detection.
  const gateM = Math.max(15, 4 * Math.SQRT2 * scene.estimator.gpsSigmaM);
  const gpsDistance = (i: number, j: number) =>
    Math.hypot(gps[i]!.x - gps[j]!.x, gps[i]!.y - gps[j]!.y, altitude[i]! - altitude[j]!);

  const latencyEstimate = devices.map((device, e) => {
    const heard = arrival[e]![e];
    return heard === null || heard === undefined ? null : selfLatency(heard, commandLocal[e]!, assumedSelf(device), cAssumed);
  });
  // A receiver converts its local arrival time to the reference clock with its §2 clock estimate,
  // which is off by its residual sync error.
  const referenceTime = (receiver: Device, local: number) =>
    (local - receiver.clockOffsetS) / (1 + receiver.clockDriftPpm * 1e-6) - receiver.syncErrorS;
  // First-arrival path length from a's loudspeaker to b's microphone: what ideal ranging returns.
  const truePath = (a: Device, b: Device) => probePaths(scene, a, b)[0]?.lengthM ?? NaN;

  const estimatedM: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const pairs: PairResult[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = devices[i]!;
      const b = devices[j]!;
      const times = [arrival[i]![i], arrival[i]![j], arrival[j]![j], arrival[j]![i]];
      let estimate: number | null = null;
      let method: PairResult['method'] = null;
      let trueM = (truePath(a, b) + truePath(b, a)) / 2;
      let margins: Array<number | null> = [];
      // The DJ app's microphone is not at the PA, so two-way ranging would average in a different
      // path; the DJ app holds the reference clock anyway, so PA pairs use one-way from the PA.
      const paSide = a.kind === 'pa' ? i : b.kind === 'pa' ? j : -1;
      if (paSide < 0 && times.every((time) => time !== null && time !== undefined)) {
        const [tAA, tAB, tBB, tBA] = times as number[];
        estimate = twoWayDistance(tAA!, tAB!, tBB!, tBA!, assumedSelf(a), assumedSelf(b), cAssumed);
        method = 'two-way';
        margins = [margin[i]![i]!, margin[i]![j]!, margin[j]![j]!, margin[j]![i]!];
      } else {
        // One-way fallback in each direction the probe was heard, averaged when both exist.
        const ways: Array<{ distance: number; truth: number; margins: Array<number | null> }> = [];
        const directions = paSide < 0 ? [[i, j], [j, i]] as const : [[paSide, paSide === i ? j : i]] as const;
        for (const [e, r] of directions) {
          const heard = arrival[r]![e];
          const latency = latencyEstimate[e];
          if (heard === null || heard === undefined || latency === null || latency === undefined) continue;
          const emission = 1 + e * SLOT_S + latency;
          ways.push({
            distance: oneWayDistance(referenceTime(devices[r]!, heard), emission, cAssumed),
            truth: truePath(devices[e]!, devices[r]!),
            margins: [margin[r]![e]!, margin[e]![e]!],
          });
        }
        if (ways.length) {
          estimate = ways.reduce((total, way) => total + way.distance, 0) / ways.length;
          trueM = ways.reduce((total, way) => total + way.truth, 0) / ways.length;
          method = ways.length === 2 ? 'one-way-both' : 'one-way';
          margins = ways.flatMap((way) => way.margins);
        }
      }
      const rejected = estimate !== null && Math.abs(estimate - gpsDistance(i, j)) > gateM;
      if (estimate !== null && !rejected) {
        estimatedM[i]![j] = estimate;
        estimatedM[j]![i] = estimate;
      }
      const finite = margins.filter((value): value is number => value !== null);
      pairs.push({
        a: a.id, b: b.id, method, rejected, trueM: round(trueM),
        estimatedM: estimate === null ? null : round(estimate),
        errorM: estimate === null ? null : round(estimate - trueM),
        snrDb: finite.length ? round(Math.min(...finite), 1) : null,
      });
    }
  }

  const horizontal = estimatedM.map((row, i) => row.map((d, j) => {
    if (d === null || i === j) return NaN;
    return Math.sqrt(Math.max(0, d * d - (altitude[i]! - altitude[j]!) ** 2));
  }));
  const positions = localize(horizontal, gps);

  const referenceIndex = devices.findIndex((device) => device.kind === 'reference');
  const listening = onGround(scene.terrain, scene.listeningPoint.x, scene.listeningPoint.y, LISTENER_HEIGHT_M);
  const players = devices.map((device, index) => ({ device, index })).filter(({ device }) => device.kind !== 'reference');

  // Estimated alignment: distance to the listening point = ranged distance to the reference device.
  const calibrated = players.filter(({ index }) => referenceIndex >= 0 && estimatedM[index]![referenceIndex] !== null);
  const estimatedAlignment = new Map<string, { delayS: number; gainDb: number; distanceM: number }>();
  if (calibrated.length) {
    const distances = calibrated.map(({ index }) => estimatedM[index]![referenceIndex]!);
    alignment(distances, cAssumed).forEach((result, k) => {
      estimatedAlignment.set(calibrated[k]!.device.id, { ...result, distanceM: distances[k]! });
    });
  }
  // Ideal alignment: from the true first-arrival delays at the listening point.
  const trueDelay = new Map(players.map(({ device }) => [device.id, propagate(scene, device, listening, probeCenterHz(scene.probe))[0]!.delayS]));
  const latestTrue = Math.max(...trueDelay.values());
  // The estimated delays can only be judged against the ideal among the same calibrated speakers.
  const latestCalibrated = Math.max(...calibrated.map(({ device }) => trueDelay.get(device.id)!));
  const idealGains = alignment(players.map(({ device }) => trueDelay.get(device.id)! * cTrue), cTrue);

  const playback: CalibrationReport['playback'] = { estimated: {}, ideal: {}, none: {} };
  players.forEach(({ device, index }, k) => {
    const latencyError = device.outputLatencyS - (latencyEstimate[index] ?? 0);
    const estimated = estimatedAlignment.get(device.id);
    // A speaker that could not be calibrated stays silent rather than adding an echo.
    if (estimated) {
      playback.estimated[device.id] = {
        delayS: estimated.delayS,
        gainDb: estimated.gainDb,
        timingErrorS: device.syncErrorS + latencyError,
      };
    }
    playback.ideal[device.id] = { delayS: latestTrue - trueDelay.get(device.id)!, gainDb: idealGains[k]!.gainDb, timingErrorS: 0 };
    playback.none[device.id] = { delayS: 0, gainDb: 0, timingErrorS: device.syncErrorS };
  });

  const listenerArrivals = arrivalsAt(scene, new Map(Object.entries(playback.estimated)), listening)
    .filter((entry) => entry.kind === 'direct' || entry.kind === 'diffracted');
  const earliest = Math.min(...listenerArrivals.map((entry) => entry.timeS));

  const results: DeviceResult[] = devices.map((device, index) => {
    const latency = latencyEstimate[index] ?? null;
    const levels: number[] = [];
    devices.forEach((_, r) => {
      const d = estimatedM[r]![index];
      if (r === index || d === null || d === undefined || !gain[r]![index]) return;
      const received = digitalToSpl(scene, gain[r]![index]! * PROBE_RMS);
      levels.push(sourceLevel(received, d, alphaAssumed));
    });
    const level = levels.length ? median(levels) : null;
    const bearingErrors: number[] = [];
    devices.forEach((_, j) => {
      if (j === index) return;
      const trueBearing = bearingDeg(truth[index]!, truth[j]!);
      bearingErrors.push(Math.abs(angleDifference(bearingDeg(positions[index]!, positions[j]!), trueBearing)));
    });
    const estimated = estimatedAlignment.get(device.id);
    const ideal = playback.ideal[device.id];
    const play = playback.estimated[device.id] ?? { delayS: 0, gainDb: 0, timingErrorS: 0 };
    const arrivalAtListener = listenerArrivals.find((entry) => entry.deviceId === device.id);
    return {
      id: device.id,
      name: device.name,
      kind: device.kind,
      latency: {
        trueMs: round(device.outputLatencyS * 1000),
        estimatedMs: latency === null ? null : round(latency * 1000),
        errorMs: latency === null ? null : round((latency - device.outputLatencyS) * 1000),
      },
      level: {
        trueDb: device.probeLevelDb,
        estimatedDb: level === null ? null : round(level, 1),
        errorDb: level === null ? null : round(level - device.probeLevelDb, 1),
        receivers: levels.length,
      },
      position: {
        gpsErrorM: round(Math.hypot(gps[index]!.x - truth[index]!.x, gps[index]!.y - truth[index]!.y), 2),
        estimatedErrorM: round(Math.hypot(positions[index]!.x - truth[index]!.x, positions[index]!.y - truth[index]!.y), 2),
        estimated: { x: round(positions[index]!.x, 2), y: round(positions[index]!.y, 2) },
      },
      bearingErrorDeg: bearingErrors.length ? round(bearingErrors.reduce((a, b) => a + b, 0) / bearingErrors.length, 1) : null,
      alignment: !ideal ? null : {
        calibrated: Boolean(estimated),
        trueDistanceM: round(trueDelay.get(device.id)! * cTrue, 2),
        estimatedDistanceM: estimated ? round(estimated.distanceM, 2) : null,
        idealDelayMs: round(ideal.delayS * 1000),
        delayMs: round(play.delayS * 1000),
        delayErrorMs: estimated ? round((play.delayS - (latestCalibrated - trueDelay.get(device.id)!)) * 1000) : 0,
        idealGainDb: round(ideal.gainDb, 1),
        gainDb: round(play.gainDb, 1),
        timingErrorMs: round(play.timingErrorS * 1000),
        arrivalMs: arrivalAtListener ? round((arrivalAtListener.timeS - earliest) * 1000) : null,
      },
    };
  });

  const detections = arrival.flat().filter((time) => time !== null).length;
  return {
    probe: scene.probe.name,
    temperatureC: scene.air.temperatureC,
    assumedTemperatureC: scene.estimator.temperatureC,
    deviceIds: devices.map((device) => device.id),
    devices: results,
    pairs,
    detectionRate: round(detections / (n * n), 3),
    listeningPointSpreadMs: listenerArrivals.length
      ? round((Math.max(...listenerArrivals.map((entry) => entry.timeS)) - earliest) * 1000) : 0,
    playback,
    computeMs: Math.round(performance.now() - started),
  };
}
