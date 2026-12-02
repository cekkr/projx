import type { Dsp } from 'projx-dsp';
import { ProgramCapture, type HostTiming } from '../calibration/capture.ts';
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
const RATE_ERROR_PPM = 40;
const MATCH_S = 0.001;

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
      const estimatedPpm = drift ? actualPpm - Math.sign(actualPpm) * RATE_ERROR_PPM : 0;
      const receiver = { ...phone, clockDriftPpm: actualPpm };
      const position = gps[index + 1]!;
      const predictedS = Math.hypot(position.x - hostGps.x, position.y - hostGps.y) / c;
      const { lagFromS, startS, length } = ProgramCapture.hostWindow(predictedS);
      const record = (source: ProgramRenderer) => source.render(scene, {
        receiver,
        // Model the residual of the first sample's clock conversion separately from the sample rate.
        windowStartS: startS + receiver.syncErrorS,
        length: length + Math.ceil(length * Math.abs(actualPpm) * 1e-6) + 32,
        emissions: [],
        random: mulberry32(hashSeed(receiver.id, seed)),
      });
      const recording = record(renderer);
      const silence = record(control);
      const travel = ORACLE_BAND_HZ.map((frequency) => firstArrival(signalPaths(scene, pa, receiver, frequency))?.delayS);
      const estimate = (samples: Float32Array, ppm: number) => detector.estimateHost(samples, lagFromS, {
        programLevelDb: pa.programLevelDb,
        receiverClockUncertaintyS: receiver.clockUncertaintyS,
        hostClockUncertaintyS: pa.clockUncertaintyS,
        sampleRateRatio: 1 + ppm * 1e-6,
      });
      const measure = (ppm: number) => ({
        arrival: score(estimate(recording, ppm), travel),
        falseDetection: estimate(silence, ppm).some(Boolean),
      });
      const uncorrected = measure(0);
      return {
        id: receiver.id,
        clipped: recording.reduce((count, sample) => count + Number(Math.abs(sample) === 1), 0),
        uncorrected,
        corrected: estimatedPpm === 0 ? uncorrected : measure(estimatedPpm),
      };
    });
    return { name, receivers };
  });
}
