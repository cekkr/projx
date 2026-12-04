import type { Dsp } from 'projx-dsp';
import { ProgramCapture, type HostTiming } from '../calibration/capture.ts';
import { captureRateRatio, MAX_CAPTURE_RATE_OFFSET, type CaptureClockAnchor } from '../calibration/capture-clock.ts';
import { ORACLE_BAND_HZ } from '../calibration/oracle.ts';
import { ProgramRenderer } from '../calibration/program.ts';
import { signalPaths, splToDigital } from '../calibration/render.ts';
import { coarseLocation, firstArrival } from '../calibration/run.ts';
import { speedOfSound } from '../world/atmosphere.ts';
import { boothScene } from '../world/booth.ts';
import { hashSeed, mulberry32 } from '../world/random.ts';
import { scaleClockSync } from '../world/scene.ts';
import { calibrationDisturbance } from './calibration-stress.ts';

const CASES = [
  { name: 'Clean', drift: false, mixed: false, narrow: false },
  { name: 'Clock drift', drift: true, mixed: false, narrow: false },
  { name: 'Clock drift and mixed faults', drift: true, mixed: true, narrow: false },
  { name: 'Clock drift, mixed faults and restricted bandwidth', drift: true, mixed: true, narrow: true },
] as const;
const DRIFT_PPM = [350, -350, 250, -250];
const TIMESTAMP_UNCERTAINTY_NS = 25_000;
const MATCH_S = 0.001;

/** Forward model of periodic ADC frame positions bracketed by a local clock observation. */
function captureAnchors(receiver: { id: string; clockDriftPpm: number }, sampleRate: number, length: number, startS: number, seed: number): CaptureClockAnchor[] {
  const random = mulberry32(hashSeed(`capture-clock:${receiver.id}`, seed));
  const anchors: CaptureClockAnchor[] = [];
  for (let frame = 0; frame < length; frame += sampleRate / 2) {
    const elapsedS = frame / (sampleRate * (1 + receiver.clockDriftPpm * 1e-6));
    const errorNanos = (2 * random() - 1) * TIMESTAMP_UNCERTAINTY_NS;
    anchors.push({
      frame,
      referenceNanos: BigInt(Math.round((startS + elapsedS) * 1e9 + errorNanos)),
      uncertaintyNanos: BigInt(TIMESTAMP_UNCERTAINTY_NS + 1),
    });
  }
  return anchors;
}

/** A phone uses its most precise detected band. Truth is consulted only after that choice. */
function score(bands: ReadonlyArray<HostTiming | undefined>, travel: readonly (number | undefined)[]) {
  let best: HostTiming | undefined;
  let band = -1;
  for (const [index, timing] of bands.entries()) {
    if (timing && (!best || timing.sigmaS < best.sigmaS)) {
      best = timing;
      band = index;
    }
  }
  if (!best) return null;
  const expected = travel[band];
  const errorMs = expected === undefined ? null : Math.abs(best.propagationS - expected) * 1000;
  return { band, errorMs, within1Ms: expected !== undefined && Math.abs(best.propagationS - expected) <= MATCH_S };
}

/**
 * Paired recordings of the known PA program and room noise alone, through the same booth paths and
 * microphone disturbances. Neither the program estimator nor its band selection receives path truth.
 */
export function runPassiveCalibration(dsp: Dsp, pcm: Float32Array, seed: number) {
  return CASES.map(({ name, drift, mixed, narrow }) => {
    const scene = scaleClockSync(boothScene(), 0.35);
    scene.seed = seed;
    scene.musicDuringCalibration = true;
    const pa = scene.devices.find((device) => device.kind === 'pa')!;
    if (mixed) pa.speaker = { ...pa.speaker, drive: 8 };
    if (narrow) pa.speaker = { ...pa.speaker, lowCutHz: 120, highCutHz: 800 };
    const phones = scene.devices.filter((device) => device.kind === 'phone');
    const { gps } = coarseLocation(scene, [pa, ...phones]);
    const hostGps = gps[0]!;
    const c = speedOfSound(scene.estimator.temperatureC);
    const detector = new ProgramCapture(scene, dsp, pcm);
    const disturbMicrophone = calibrationDisturbance(mixed ? 'mixed' : 'clean', seed, splToDigital(scene, 65), { lowHz: 300, highHz: 5_000 });
    const renderer = new ProgramRenderer(scene, dsp, pcm, {
      playback: new Map([[pa.id, { delayS: 0, gainDb: 0, timingErrorS: 0 }]]),
      disturbMicrophone,
    });
    const control = new ProgramRenderer(scene, dsp, pcm, { playback: new Map(), disturbMicrophone });
    const receivers = phones.map((phone, index) => {
      const actualPpm = drift ? DRIFT_PPM[index]! : 0;
      const receiver = { ...phone, clockDriftPpm: actualPpm };
      const position = gps[index + 1]!;
      const predictedS = Math.hypot(position.x - hostGps.x, position.y - hostGps.y) / c;
      const { lagFromS, startS, length } = ProgramCapture.hostWindow(predictedS);
      const captureLength = Math.ceil(length * (1 + MAX_CAPTURE_RATE_OFFSET)) + 32;
      const record = (source: ProgramRenderer) => source.render(scene, {
        receiver,
        // Model the residual of the first sample's clock conversion separately from the sample rate.
        windowStartS: startS + receiver.syncErrorS,
        length: captureLength,
        emissions: [],
        random: mulberry32(hashSeed(receiver.id, seed)),
      });
      const recording = record(renderer);
      const silence = record(control);
      const travel = ORACLE_BAND_HZ.map((frequency) => firstArrival(signalPaths(scene, pa, receiver, frequency))?.delayS);
      const anchors = captureAnchors(receiver, scene.sampleRate, recording.length, startS, seed);
      const rate = captureRateRatio(anchors, scene.sampleRate);
      const estimate = (samples: Float32Array, ratio: number, correlationRateHz: 6_000 | 48_000) => detector.estimateHost(samples, lagFromS, {
        programLevelDb: pa.programLevelDb,
        receiverClockUncertaintyS: receiver.clockUncertaintyS,
        hostClockUncertaintyS: pa.clockUncertaintyS,
        sampleRateRatio: ratio,
        correlationRateHz,
      });
      const measure = (ratio: number, rateHz: 6_000 | 48_000) => {
        const started = performance.now();
        const bands = estimate(recording, ratio, rateHz);
        const falseDetection = estimate(silence, ratio, rateHz).some(Boolean);
        return { arrival: score(bands, travel), falseDetection, correlationMs: performance.now() - started };
      };
      return {
        id: receiver.id,
        clipped: recording.reduce((count, sample) => count + Number(Math.abs(sample) === 1), 0),
        rateErrorPpm: rate === undefined ? null : (rate - 1) * 1e6 - actualPpm,
        uncorrected: measure(1, 48_000),
        corrected: rate === undefined ? null : measure(rate, 48_000),
        lowRate: rate === undefined ? null : measure(rate, 6_000),
      };
    });
    return { name, receivers };
  });
}
