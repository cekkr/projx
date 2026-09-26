// What one device's microphone records while devices emit known signals: every sound path from every
// emitter with its exact fractional delay, level and phase, filtered by the emitter's loudspeaker (its
// response, any Bluetooth codec, and soft clipping) and the receiver's microphone, stretched by the
// emitter's clock and by movement (Doppler), plus band-limited noise, then clipping.

import { airAbsorptionDbPerMeter, speedOfSound } from '../world/atmosphere.ts';
import { gaussian } from '../world/random.ts';
import { devicePosition, micPosition, micResponseDb, propagate, sourceOf, speakerResponseDb, type Path } from '../world/propagation.ts';
import { bandLevelDb, sumDb, type Device, type Scene } from '../world/scene.ts';
import { distance } from '../world/terrain.ts';
import { probeCenterHz, probeWaveform, type Waveform } from './probe.ts';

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

/**
 * Paths from the loudspeaker `emitter` sounds through to `receiver`'s microphone at `frequencyHz`. A
 * device playing through an external speaker hears it over the air like anyone else.
 */
export function signalPaths(scene: Scene, emitter: Device, receiver: Device, frequencyHz: number): Path[] {
  const mic = micPosition(scene, receiver);
  const source = sourceOf(emitter);
  if (emitter.id !== receiver.id || source.external) {
    return propagate(scene, source, mic, frequencyHz, { ground: true, reflections: true });
  }
  // A device hearing itself: the short loudspeaker-to-microphone path, plus echoes of its own signal.
  const c = speedOfSound(scene.air.temperatureC);
  const self = emitter.mic ? distance(devicePosition(scene, emitter), mic) : emitter.selfDistanceM;
  const echoes = propagate(scene, source, mic, frequencyHz, { reflections: true }).filter((path) => path.kind === 'reflection');
  return [{
    kind: 'direct', lengthM: self, delayS: self / c, gainDb: -20 * Math.log10(self), phaseRad: 0,
    azimuthDeg: 0, elevationDeg: 0, departAzimuthDeg: 0, departElevationDeg: 0,
  }, ...echoes];
}

/** Unit vector towards azimuth (clockwise from north) and elevation, degrees. */
function unit(azimuthDeg: number, elevationDeg: number): { x: number; y: number } {
  const azimuth = (azimuthDeg * Math.PI) / 180;
  const elevation = Math.cos((elevationDeg * Math.PI) / 180);
  return { x: elevation * Math.sin(azimuth), y: elevation * Math.cos(azimuth) };
}

/**
 * How fast `path` grows while the emitter's loudspeaker and the receiver move, m/s: moving along the
 * departure direction, or towards where the sound arrives from, shortens it.
 */
export function pathLengthRate(emitter: Device, receiver: Device, path: Path): number {
  const source = sourceOf(emitter);
  if (emitter.id === receiver.id && !source.external) return 0;
  const departure = unit(path.departAzimuthDeg, path.departElevationDeg);
  const from = unit(path.azimuthDeg, path.elevationDeg);
  const moving = receiver.velocity ?? { x: 0, y: 0 };
  return -(source.velocity.x * departure.x + source.velocity.y * departure.y) - (moving.x * from.x + moving.y * from.y);
}

/** Paths at the probe band centre. */
export function probePaths(scene: Scene, emitter: Device, receiver: Device): Path[] {
  return signalPaths(scene, emitter, receiver, probeCenterHz(scene.probe));
}

/** Noise level in the band `lowHz`…`highHz` at `receiver`'s microphone, dB SPL. */
export function bandNoiseDb(scene: Scene, receiver: Device, lowHz: number, highHz: number): number {
  const center = (lowHz + highHz) / 2;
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
      const direct = signalPaths(scene, pa, receiver, center)[0];
      if (direct) {
        levels.push(bandLevelDb(sourceOf(pa).programLevelDb - 6, -4.5, center, bandwidth) + direct.gainDb - scene.programCancellationDb);
      }
    }
  }
  return sumDb(levels);
}

/** Noise level in the probe band. */
export function probeBandNoiseDb(scene: Scene, receiver: Device): number {
  return bandNoiseDb(scene, receiver, scene.probe.lowHz, scene.probe.highHz);
}

/** One device sounding a known signal. */
export interface Emission {
  emitter: Device;
  waveform: Waveform;
  /** True time the signal starts leaving the emitter's loudspeaker, seconds. */
  emissionS: number;
  /** Signal level at 1 m on axis, dB SPL; the loudspeaker's calibration-signal level by default. */
  levelDb?: number;
}

export interface MixRequest {
  receiver: Device;
  emissions: Emission[];
  /** True time of the first recorded sample, seconds. */
  windowStartS: number;
  length: number;
  /** Band whose noise level sets the white noise; defaults to the first emission's band. */
  band?: { lowHz: number; highHz: number };
  /** Uniform random source for the noise. */
  random: () => number;
}

/** A loudspeaker's soft clipping: tanh(d·x)/d, linear for small signals, squeezed near full scale. */
export function softClip(value: number, drive: number): number {
  return drive > 0 ? Math.tanh(drive * value) / drive : value;
}

/** Renders the receiver's recording; sample n is taken at local time localTime(windowStart) + n/fs. */
export function renderMix(scene: Scene, request: MixRequest): Float32Array {
  const { receiver, windowStartS, length } = request;
  const fs = scene.sampleRate;
  const samples = new Float32Array(length);
  const band = request.band ?? request.emissions[0]?.waveform ?? scene.probe;

  // White noise whose power inside the band matches the band noise level.
  const sigma = splToDigital(scene, bandNoiseDb(scene, receiver, band.lowHz, band.highHz)) * Math.sqrt(fs / 2 / (band.highHz - band.lowHz));
  const normal = gaussian(request.random);
  for (let n = 0; n < length; n++) samples[n] = sigma * normal();

  // The receiver's ADC runs on its own (drifting) clock.
  const period = 1 / (fs * (1 + receiver.clockDriftPpm * 1e-6));
  const { temperatureC, humidityPercent } = scene.air;
  const c = speedOfSound(temperatureC);
  for (const { emitter, waveform, emissionS, levelDb } of request.emissions) {
    const source = sourceOf(emitter);
    // The emitter's DAC runs on its own clock too: its signal is stretched by its drift.
    const dacRate = 1 + emitter.clockDriftPpm * 1e-6;
    const center = (waveform.lowHz + waveform.highHz) / 2;
    const alphaCenter = airAbsorptionDbPerMeter(center, temperatureC, humidityPercent);
    const devices = (frequency: number) => speakerResponseDb(source, frequency) + micResponseDb(receiver, frequency);
    const devicesCenter = devices(center);
    const drive = source.speaker.drive;
    for (const path of signalPaths(scene, emitter, receiver, center)) {
      // Level at the band centre; each segment then gets its own air absorption and device response.
      const amplitude = splToDigital(scene, (levelDb ?? source.probeLevelDb) + path.gainDb + devicesCenter) / waveform.rms;
      const segmentGain = waveform.segmentsHz.map((frequency) => 10 ** ((
        -(airAbsorptionDbPerMeter(frequency, temperatureC, humidityPercent) - alphaCenter) * path.lengthM
        + devices(frequency) - devicesCenter) / 20));
      // A path that grows while the signal plays stretches it (Doppler), on top of the DAC's drift.
      const rate = dacRate / (1 + pathLengthRate(emitter, receiver, path) / c);
      const arrival = emissionS + path.delayS;
      const first = Math.max(0, Math.ceil((arrival - windowStartS) / period));
      const last = Math.min(length - 1, Math.floor((arrival + waveform.durationS / rate - windowStartS) / period));
      for (let n = first; n <= last; n++) {
        const t = (windowStartS + n * period - arrival) * rate;
        samples[n] = (samples[n] ?? 0) + amplitude * segmentGain[waveform.segmentAt(t)]! * softClip(waveform.at(t, path.phaseRad), drive);
      }
    }
  }
  for (let n = 0; n < length; n++) samples[n] = Math.max(-1, Math.min(1, samples[n] ?? 0));
  return samples;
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

/** The receiver's recording of one emitter's calibration probe. */
export function renderCapture(scene: Scene, request: CaptureRequest): Float32Array {
  const { emitter, emissionS, ...rest } = request;
  return renderMix(scene, { ...rest, emissions: [{ emitter, emissionS, waveform: probeWaveform(scene.probe) }] });
}
