// One calibration round, end to end. Devices sound known signals, every device records on its own
// clock, the detector finds each arrival, and the estimators recover distances, latencies, levels,
// positions, the alignment, and the docs/PROTOCOL.md §9 observations each microphone would report.
// Everything is compared with the truth.
//
// Two ways to sound (scene.calibrationMode):
// - `probe`: one device per time slot, all with the same chirp. Unambiguous, but a round takes N slots.
// - `announce`: coded announces (announce.ts). Devices share a few slots, each with its own code, and a
//   microphone tells them apart by code. A device that sounds in a slot cancels its own announce before
//   listening for the others.

import type { Dsp } from 'appx-dsp';
import { airAbsorptionDbPerMeter, speedOfSound } from '../world/atmosphere.ts';
import { arrivalsAt, PROGRAM_FREQUENCY_HZ, type Playback } from '../world/field.ts';
import { devicePosition, isPrimary, propagate, type Path } from '../world/propagation.ts';
import { gaussian, hashSeed, mulberry32 } from '../world/random.ts';
import { LISTENER_HEIGHT_M, type Device, type Scene } from '../world/scene.ts';
import { onGround } from '../world/terrain.ts';
import { ANNOUNCE, announceWaveform, assignAnnounceColors, type AnnounceColor } from './announce.ts';
import { AnnounceDetector, ProbeDetector, SELF_ECHO_S, SELF_LEAK_RATIO, subtractCopy, type KnownSignal } from './detect.ts';
import {
  alignment, angleDifference, bearingDeg, localize, median, oneWayDistance, selfLatency, sourceLevel, twoWayDistance,
} from './estimate.ts';
import { probeWaveform, type Waveform } from './probe.ts';
import { digitalToSpl, localTime, renderMix, signalPaths } from './render.ts';

/** Recording window per slot: covers 0.3 s of output latency plus ~370 m of travel. */
const WINDOW_S = 1.5;
const PRE_ROLL_S = 0.05;
const SLOT_S = WINDOW_S + 0.2;
/**
 * How far a device's announce carries, from its level: about 60 m for a phone's 72 dB, plus 2.5 m per
 * extra dB (air takes about 0.4 dB/m near 19 kHz). Two devices closer than the sum of their ranges
 * could be heard by one microphone, so they must not share a code in a slot.
 */
export function announceRangeM(levelDb: number): number {
  return Math.max(30, 60 + 2.5 * (levelDb - 72));
}
/** A detection within this of one of the emitter's true paths names the right speaker. */
const IDENTITY_TOLERANCE_S = 0.001;
/** Floor of a two-way propagation time's uncertainty: a couple of centimetres of ranging error. */
const TWO_WAY_SIGMA_S = 60e-6;
/** Relevance is judged for a listener this far from the reporting device, not at its microphone. */
const LISTENER_DISTANCE_M = 1;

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

/** How the coded announces fared (announce mode only). */
export interface AnnounceStats {
  slots: number;
  colors: Record<string, AnnounceColor>;
  /** Detections attributed to a device that match none of its sound paths: the wrong speaker. */
  misidentified: number;
  /** Detections left unattributed because two devices in the slot shared the code. */
  ambiguous: number;
  /** Candidate detections dropped as another code's cross-talk. */
  crossTalkRejected: number;
  /** How far devices cancelled their own announce before listening (median), dB. */
  selfCancellationDb: number | null;
}

/**
 * What a microphone would report for docs/PROTOCOL.md §9: the propagation time from a playing device's
 * loudspeaker (possibly its own) to this microphone, its uncertainty, and its relevance (the emitter's
 * amplitude here relative to the loudest one heard).
 */
export interface Observation {
  emitterId: string;
  method: 'self' | 'two-way' | 'one-way';
  propagationS: number;
  sigmaS: number;
  relevance: number;
}

export interface CalibrationReport {
  mode: Scene['calibrationMode'];
  /** The calibration signal. */
  probe: string;
  temperatureC: number;
  assumedTemperatureC: number;
  deviceIds: string[];
  devices: DeviceResult[];
  pairs: PairResult[];
  /** Detected fraction of all emitter/receiver combinations. */
  detectionRate: number;
  /** Time slots the round used. */
  slots: number;
  announce: AnnounceStats | null;
  /** §9 observations by receiving device. */
  observations: Record<string, Observation[]>;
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

/** The path an ideal detector reports first: the earliest within 10 dB of the strongest. */
export function firstArrival(paths: readonly Path[]): Path | undefined {
  if (paths.length === 0) return undefined;
  const loudest = Math.max(...paths.map((path) => path.gainDb));
  return paths.filter((path) => path.gainDb >= loudest - 10).sort((a, b) => a.delayS - b.delayS)[0];
}

export function runCalibration(scene: Scene, dsp: Dsp, options: CalibrationOptions = {}): CalibrationReport {
  const started = performance.now();
  const devices = scene.devices.filter((device) => !options.deviceIds || options.deviceIds.includes(device.id));
  const n = devices.length;
  const fs = scene.sampleRate;
  const announcing = scene.calibrationMode === 'announce';
  const signal: Waveform = announcing ? announceWaveform(1) : probeWaveform(scene.probe);
  const center = (signal.lowHz + signal.highHz) / 2;
  const cTrue = speedOfSound(scene.air.temperatureC);
  const cAssumed = speedOfSound(scene.estimator.temperatureC);
  const alphaAssumed = airAbsorptionDbPerMeter(center, scene.estimator.temperatureC, scene.air.humidityPercent);
  const assumedSelf = (device: Device) => device.kind === 'pa' ? scene.estimator.paSelfDistanceM : scene.estimator.phoneSelfDistanceM;
  const windowLength = Math.round(WINDOW_S * fs);

  // Coarse position and altitude, as GPS and a barometer would report them.
  const normal = gaussian(mulberry32(hashSeed('gps', scene.seed)));
  const truth = devices.map((device) => devicePosition(scene, device));
  const gps = truth.map((p) => ({ x: p.x + normal() * scene.estimator.gpsSigmaM, y: p.y + normal() * scene.estimator.gpsSigmaM }));
  const altitude = truth.map((p) => p.z + normal() * scene.estimator.altitudeSigmaM);
  const gpsDistance = (i: number, j: number) =>
    Math.hypot(gps[i]!.x - gps[j]!.x, gps[i]!.y - gps[j]!.y, altitude[i]! - altitude[j]!);

  // arrival[r][e]: local time at which receiver r heard emitter e; gain and confidence alongside.
  const arrival: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const gain: number[][] = devices.map(() => devices.map(() => 0));
  const margin: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const commandLocal: number[] = [];
  /** Reference-clock instant each emitter was told to sound at. */
  const commandReference: number[] = [];
  const emissionTrue: number[] = [];
  const pathsAt = (e: number, r: number) => signalPaths(scene, devices[e]!, devices[r]!, center);

  // Each emitter commands playback at the slot's reference instant as it knows it (off by its sync
  // error); sound leaves the loudspeaker one output latency later.
  const sound = (e: number, slotStart: number) => {
    const emitter = devices[e]!;
    const commandTrue = slotStart + emitter.syncErrorS;
    commandLocal[e] = localTime(emitter, commandTrue);
    commandReference[e] = slotStart;
    emissionTrue[e] = commandTrue + emitter.outputLatencyS;
  };
  const record = (r: number, e: number, windowStartS: number, lagSamples: number, detectionGain: number, snrDb: number) => {
    arrival[r]![e] = localTime(devices[r]!, windowStartS) + lagSamples / fs;
    gain[r]![e] = detectionGain;
    margin[r]![e] = snrDb;
  };

  let slots: number;
  let announceStats: AnnounceStats | null = null;
  if (!announcing) {
    const detector = new ProbeDetector(dsp, scene.probe, fs, scene.estimator.detector);
    slots = n;
    devices.forEach((emitter, e) => {
      const slotStart = 1 + e * SLOT_S;
      sound(e, slotStart);
      devices.forEach((receiver, r) => {
        const windowStartS = slotStart - PRE_ROLL_S;
        const recording = renderMix(scene, {
          receiver, windowStartS, length: windowLength,
          emissions: [{ emitter, waveform: signal, emissionS: emissionTrue[e]! }],
          random: mulberry32(hashSeed(`${emitter.id}>${receiver.id}`, scene.seed)),
        });
        const detection = detector.detect(recording);
        if (detection) record(r, e, windowStartS, detection.lagSamples, detection.gain, detection.snrDb);
      });
    });
  } else {
    // Announce resources by graph colouring over devices that could reach a common microphone.
    const neighbours = new Map(devices.map((device, i) => [device.id, new Set(devices
      .filter((other, j) => j !== i && gpsDistance(i, j) < announceRangeM(device.probeLevelDb) + announceRangeM(other.probeLevelDb))
      .map((other) => other.id))]));
    slots = Math.max(1, Math.min(scene.announce.slots, n));
    const levels = new Map(devices.map((device) => [device.id, device.probeLevelDb]));
    const colors = assignAnnounceColors(devices.map((device) => device.id), neighbours, slots, levels);
    const colorOf = (i: number) => colors.get(devices[i]!.id)!;
    const detector = new AnnounceDetector(dsp, fs);
    let misidentified = 0;
    let ambiguous = 0;
    let crossTalkRejected = 0;
    const cancellations: number[] = [];
    let slotStart = 1;
    for (let slot = 0; slot < slots; slot++) {
      const emitters = devices.map((_, e) => e).filter((e) => colorOf(e).slot === slot);
      const lastOffset = Math.max(0, ...emitters.map((e) => colorOf(e).offsetS));
      const length = Math.round((WINDOW_S + lastOffset) * fs);
      for (const e of emitters) sound(e, slotStart + colorOf(e).offsetS);
      const windowStartS = slotStart - PRE_ROLL_S;
      devices.forEach((receiver, r) => {
        let recording = renderMix(scene, {
          receiver, windowStartS, length,
          emissions: emitters.map((e) => ({ emitter: devices[e]!, waveform: announceWaveform(colorOf(e).code), emissionS: emissionTrue[e]! })),
          random: mulberry32(hashSeed(`${slot}>${receiver.id}`, scene.seed)),
        });
        const sounding = emitters.includes(r);
        const own = colorOf(r).code;
        let ownGain = 0;
        const known: KnownSignal[] = [];
        if (sounding) {
          // Hear yourself first (for your output latency), then cancel yourself to hear the others.
          const self = detector.detect(recording, [own]).detections.get(own);
          if (self) {
            record(r, r, windowStartS, self.lagSamples, self.gain, self.snrDb);
            ownGain = self.gain;
            recording = subtractCopy(recording, announceWaveform(own), self.lagSamples, self.gain, fs);
            known.push({ lagSamples: self.lagSamples, gain: self.gain, ratio: SELF_LEAK_RATIO, code: own, tailSamples: SELF_ECHO_S * fs });
          }
        }
        const others = emitters.filter((e) => e !== r);
        const codes = [...others.map((e) => colorOf(e).code), ...(sounding ? [own] : [])];
        if (codes.length === 0) return;
        const result = detector.detect(recording, codes, known);
        crossTalkRejected += result.crossTalk.filter((code) => !(sounding && code === own)).length;
        if (sounding && ownGain > 0) {
          // What the canceller left of the device's own announce (scoring only).
          const residual = detector.detect(recording, [own]).candidates.get(own)?.peak.gain;
          if (residual) cancellations.push(20 * Math.log10(ownGain / residual));
        }
        for (const e of others) {
          const color = colorOf(e);
          const detection = result.detections.get(color.code);
          // Devices far apart may share a code in a slot; coarse location tells which one this
          // microphone can be hearing. If more than one is within range, it cannot tell.
          const inRange = (x: number) => gpsDistance(r, x) < announceRangeM(devices[x]!.probeLevelDb);
          const sharing = emitters.filter((x) => x !== r && colorOf(x).code === color.code);
          if (sharing.length > 1 && (!inRange(e) || sharing.some((x) => x !== e && inRange(x)))) {
            if (detection && inRange(e)) ambiguous++;
            continue;
          }
          if (!detection) continue;
          const heardAt = windowStartS + detection.lagSamples / (fs * (1 + receiver.clockDriftPpm * 1e-6));
          const truePaths = pathsAt(e, r).map((path) => emissionTrue[e]! + path.delayS);
          if (!truePaths.some((time) => Math.abs(time - heardAt) <= IDENTITY_TOLERANCE_S)) misidentified++;
          record(r, e, windowStartS, detection.lagSamples, detection.gain, detection.snrDb);
        }
      });
      slotStart += WINDOW_S + lastOffset + (SLOT_S - WINDOW_S);
    }
    announceStats = {
      slots,
      colors: Object.fromEntries(colors),
      misidentified,
      ambiguous,
      crossTalkRejected,
      selfCancellationDb: cancellations.length ? round(median(cancellations), 1) : null,
    };
  }

  // Location seeds the acoustic search (docs/PROTOCOL.md §7): a range that disagrees with the coarse
  // GPS distance by more than four combined standard deviations is a false detection.
  const gateM = Math.max(15, 4 * Math.SQRT2 * scene.estimator.gpsSigmaM);
  const latencyEstimate = devices.map((device, e) => {
    const heard = arrival[e]![e];
    return heard === null || heard === undefined ? null : selfLatency(heard, commandLocal[e]!, assumedSelf(device), cAssumed);
  });
  // A receiver converts its local arrival time to the reference clock with its §2 clock estimate,
  // which is off by its residual sync error.
  const referenceTime = (receiver: Device, local: number) =>
    (local - receiver.clockOffsetS) / (1 + receiver.clockDriftPpm * 1e-6) - receiver.syncErrorS;
  // First-arrival path length from a's loudspeaker to b's microphone: what ideal ranging returns.
  const truePath = (a: number, b: number) => firstArrival(pathsAt(a, b))?.lengthM ?? NaN;

  const estimatedM: Array<Array<number | null>> = devices.map(() => devices.map(() => null));
  const methodOf: Array<Array<PairResult['method']>> = devices.map(() => devices.map(() => null));
  const pairs: PairResult[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = devices[i]!;
      const b = devices[j]!;
      const times = [arrival[i]![i], arrival[i]![j], arrival[j]![j], arrival[j]![i]];
      let estimate: number | null = null;
      let method: PairResult['method'] = null;
      let trueM = (truePath(i, j) + truePath(j, i)) / 2;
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
        // One-way fallback in each direction the signal was heard, averaged when both exist.
        const ways: Array<{ distance: number; truth: number; margins: Array<number | null> }> = [];
        const directions = paSide < 0 ? [[i, j], [j, i]] as const : [[paSide, paSide === i ? j : i]] as const;
        for (const [e, r] of directions) {
          const heard = arrival[r]![e];
          const latency = latencyEstimate[e];
          if (heard === null || heard === undefined || latency === null || latency === undefined) continue;
          ways.push({
            distance: oneWayDistance(referenceTime(devices[r]!, heard), commandReference[e]! + latency, cAssumed),
            truth: truePath(e, r),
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
        methodOf[i]![j] = method;
        methodOf[j]![i] = method;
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
  const trueDelay = new Map(players.map(({ device }) => [device.id,
    firstArrival(propagate(scene, device, listening, center).filter((path) => isPrimary(path.kind)))!.delayS]));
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
    .filter((entry) => isPrimary(entry.kind as Path['kind']));
  const earliest = Math.min(...listenerArrivals.map((entry) => entry.timeS));

  // §9 observations: every playing device each microphone ranged (and itself), as propagation times.
  // Relevance is how loud each is for the music, for a listener next to the device: its own
  // loudspeaker is referred from its microphone to LISTENER_DISTANCE_M, and the others get back the air
  // absorption the near-ultrasonic signal suffers beyond what the music does.
  const extraAirDbPerM = alphaAssumed - airAbsorptionDbPerMeter(PROGRAM_FREQUENCY_HZ, scene.estimator.temperatureC, scene.air.humidityPercent);
  const observations: Record<string, Observation[]> = {};
  devices.forEach((receiver, r) => {
    const heard: Array<Omit<Observation, 'relevance'> & { amplitude: number }> = [];
    devices.forEach((emitter, e) => {
      if (emitter.kind === 'reference') return;
      if (e === r) {
        if (arrival[r]![r] === null) return;
        heard.push({
          emitterId: emitter.id, method: 'self', propagationS: assumedSelf(emitter) / cAssumed, sigmaS: TWO_WAY_SIGMA_S,
          amplitude: gain[r]![r]! * Math.min(1, assumedSelf(emitter) / LISTENER_DISTANCE_M),
        });
        return;
      }
      const d = estimatedM[r]![e];
      if (d === null || d === undefined || !gain[r]![e]) return;
      const snr = 10 ** ((margin[r]![e] ?? 0) / 10);
      // Timing jitter of a matched filter: 1 / (2π · rms bandwidth · √(2·SNR)).
      const jitter = 1 / (2 * Math.PI * ((signal.highHz - signal.lowHz) / Math.sqrt(12)) * Math.sqrt(2 * snr));
      const twoWay = methodOf[r]![e] === 'two-way';
      const sigmaS = twoWay
        ? Math.hypot(TWO_WAY_SIGMA_S, jitter)
        : Math.hypot(jitter, receiver.clockUncertaintyS, emitter.clockUncertaintyS);
      heard.push({
        emitterId: emitter.id, method: twoWay ? 'two-way' : 'one-way', propagationS: d / cAssumed, sigmaS,
        amplitude: gain[r]![e]! * 10 ** ((extraAirDbPerM * d) / 20),
      });
    });
    const loudest = Math.max(0, ...heard.map((entry) => entry.amplitude));
    observations[receiver.id] = heard.map(({ amplitude, ...entry }) => ({
      ...entry,
      propagationS: round(entry.propagationS, 9),
      sigmaS: round(entry.sigmaS, 9),
      relevance: loudest > 0 ? round(amplitude / loudest, 4) : 0,
    }));
  });

  const results: DeviceResult[] = devices.map((device, index) => {
    const latency = latencyEstimate[index] ?? null;
    const levels: number[] = [];
    devices.forEach((_, r) => {
      const d = estimatedM[r]![index];
      if (r === index || d === null || d === undefined || !gain[r]![index]) return;
      const received = digitalToSpl(scene, gain[r]![index]! * signal.rms);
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
    mode: scene.calibrationMode,
    probe: announcing ? ANNOUNCE.name : scene.probe.name,
    temperatureC: scene.air.temperatureC,
    assumedTemperatureC: scene.estimator.temperatureC,
    deviceIds: devices.map((device) => device.id),
    devices: results,
    pairs,
    detectionRate: round(detections / (n * n), 3),
    slots,
    announce: announceStats,
    observations,
    listeningPointSpreadMs: listenerArrivals.length
      ? round((Math.max(...listenerArrivals.map((entry) => entry.timeS)) - earliest) * 1000) : 0,
    playback,
    computeMs: Math.round(performance.now() - started),
  };
}
