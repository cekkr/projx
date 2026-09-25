// What one device's microphone records while another device (or itself) emits a probe: every sound
// path with its exact fractional delay and level, plus band-limited noise, then clipping.

import { airAbsorptionDbPerMeter, speedOfSound } from '../world/atmosphere.ts';
import { gaussian } from '../world/random.ts';
import { devicePosition, micPosition, propagate, type Path } from '../world/propagation.ts';
import { bandLevelDb, sumDb, type Device, type Scene } from '../world/scene.ts';
import { distance } from '../world/terrain.ts';
import { PROBE_RMS, probeAt, probeCenterHz } from './probe.ts';

/** Digital RMS amplitude for a sound pressure level, given the microphone sensitivity. */
export function splToDigital(scene: Scene, splDb: number): number {
  return 10 ** ((splDb - 94 + scene.micSensitivityDbfs) / 20);
}

export function digitalToSpl(scene: Scene, amplitude: number): number {
  return 20 * Math.log10(Math.max(amplitude, 1e-12)) + 94 - scene.micSensitivityDbfs;
}

/** Local clock reading of `receiver` at true time `t` (seconds). */
export function localTime(device: Device, t: number): number {
  return t * (1 + device.clockDriftPpm * 1e-6) + device.clockOffsetS;
}

/** Paths from `emitter`'s loudspeaker to `receiver`'s microphone at the probe band centre. */
export function probePaths(scene: Scene, emitter: Device, receiver: Device): Path[] {
  const frequency = probeCenterHz(scene.probe);
  const mic = micPosition(scene, receiver);
  if (emitter.id !== receiver.id) {
    return propagate(scene, emitter, mic, frequency, { ground: true, reflections: true });
  }
  // A device hearing itself: the short loudspeaker-to-microphone path, plus echoes of its own probe.
  const c = speedOfSound(scene.air.temperatureC);
  const self = emitter.mic ? distance(devicePosition(scene, emitter), mic) : emitter.selfDistanceM;
  const echoes = propagate(scene, emitter, mic, frequency, { reflections: true }).filter((path) => path.kind === 'reflection');
  return [{ kind: 'direct', lengthM: self, delayS: self / c, gainDb: -20 * Math.log10(self), azimuthDeg: 0, elevationDeg: 0 }, ...echoes];
}

/** Noise level in the probe band at `receiver`'s microphone, dB SPL. */
export function probeBandNoiseDb(scene: Scene, receiver: Device): number {
  const { lowHz, highHz } = scene.probe;
  const center = probeCenterHz(scene.probe);
  const bandwidth = highHz - lowHz;
  const mic = micPosition(scene, receiver);
  const alpha = airAbsorptionDbPerMeter(center, scene.air.temperatureC, scene.air.humidityPercent);
  const levels = [
    bandLevelDb(scene.ambient.levelDb, scene.ambient.slopeDbPerOctave, center, bandwidth),
    scene.micSelfNoiseDb + 10 * Math.log10(bandwidth / 20_000),
  ];
  for (const source of scene.noise) {
    const d = Math.max(1, Math.hypot(source.x - mic.x, source.y - mic.y));
    levels.push(bandLevelDb(source.levelDb, source.slopeDbPerOctave, center, bandwidth) - 20 * Math.log10(d) - alpha * d);
  }
  if (scene.musicDuringCalibration) {
    // Music from the PA: its spectrum is taken as 6 dB below overall at 1 kHz, falling 4.5 dB/octave.
    for (const pa of scene.devices.filter((device) => device.kind === 'pa')) {
      const direct = probePaths(scene, pa, receiver)[0];
      if (direct) {
        levels.push(bandLevelDb(pa.programLevelDb - 6, -4.5, center, bandwidth) + direct.gainDb - scene.programCancellationDb);
      }
    }
  }
  return sumDb(levels);
}

export interface CaptureRequest {
  emitter: Device;
  receiver: Device;
  /** True time the probe starts leaving the emitter's loudspeaker, seconds. */
  emissionS: number;
  /** True time of the first recorded sample, seconds. */
  windowStartS: number;
  length: number;
  /** Uniform random source for the noise. */
  random: () => number;
}

/** Renders the receiver's recording; sample n is taken at local time localTime(windowStart) + n/fs. */
export function renderCapture(scene: Scene, request: CaptureRequest): Float32Array {
  const { emitter, receiver, emissionS, windowStartS, length } = request;
  const fs = scene.sampleRate;
  const samples = new Float32Array(length);

  const bandwidth = scene.probe.highHz - scene.probe.lowHz;
  // White noise whose power inside the probe band matches the band noise level.
  const sigma = splToDigital(scene, probeBandNoiseDb(scene, receiver)) * Math.sqrt(fs / 2 / bandwidth);
  const normal = gaussian(request.random);
  for (let n = 0; n < length; n++) samples[n] = sigma * normal();

  // The receiver's ADC runs on its own (drifting) clock.
  const period = 1 / (fs * (1 + receiver.clockDriftPpm * 1e-6));
  const duration = scene.probe.durationS;
  for (const path of probePaths(scene, emitter, receiver)) {
    const peak = splToDigital(scene, emitter.probeLevelDb + path.gainDb) / PROBE_RMS;
    const arrival = emissionS + path.delayS;
    const first = Math.max(0, Math.ceil((arrival - windowStartS) / period));
    const last = Math.min(length - 1, Math.floor((arrival + duration - windowStartS) / period));
    for (let n = first; n <= last; n++) {
      samples[n] = (samples[n] ?? 0) + peak * probeAt(scene.probe, windowStartS + n * period - arrival);
    }
  }
  for (let n = 0; n < length; n++) samples[n] = Math.max(-1, Math.min(1, samples[n] ?? 0));
  return samples;
}
