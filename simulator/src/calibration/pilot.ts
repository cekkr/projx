// A frequency pilot (P2P §53.4, simulation-only): a short tone in its own measurement window,
// whose received frequency tells a listener at which rate its signal arrives, so a moving device's
// recording can be read back at that one rate instead of searching a grid of rates (detect.ts
// `detectMoving`, P2P §53.3). The frequency comes from FAFT, the Fourier transform of SinWhisky's circles
// (`projx-dsp` faftPeaks): continuous, Newton-refined with exact derivatives, between any two FFT bins.
// The rate includes both devices' clock drift (tens of ppm, as the rate search's does).

import type { Dsp } from 'projx-dsp';
import { PROBE_RMS, type Waveform } from './probe.ts';

/** A Hann-tapered pilot for offline evaluation at 48 kHz. */
export const PILOT = { hz: 21_500, durationS: 0.04 } as const;
/** A pilot is read only this far over the strongest other frequency nearby, dB. */
export const PILOT_MIN_SNR_DB = 10;

export function pilotWaveform(hz: number = PILOT.hz, durationS: number = PILOT.durationS): Waveform {
  return {
    name: `Pilot ${hz} Hz, ${Math.round(durationS * 1000)} ms`,
    durationS,
    lowHz: hz - 50,
    highHz: hz + 50,
    rms: PROBE_RMS,
    segmentsHz: [hz],
    segmentAt: () => 0,
    at: (t, phaseRad = 0) => (t < 0 || t > durationS ? 0 : (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / durationS)) * Math.sin(2 * Math.PI * hz * t + phaseRad)),
  };
}

export interface PilotRate {
  /** The rate to read the recording at to undo the stretch: sent over received frequency. */
  rate: number;
  /** The path's growth, c·(rate − 1): negative while the devices approach, m/s. */
  radialSpeedMps: number;
  /** The pilot's amplitude in the recording (the curve's response undone). */
  amplitude: number;
  /** Over the strongest other frequency within the search, dB. */
  snrDb: number;
}

/**
 * The pilot's rate in `recording`, from the window where it is expected (`startSample`, the pilot's
 * duration, at most the FAFT buffer): the strongest continuous peak within the speeds `maxSpeedMps`
 * allows. Null where nothing clears PILOT_MIN_SNR_DB.
 */
export function measurePilotRate(
  dsp: Dsp,
  recording: Float32Array,
  startSample: number,
  sampleRate: number,
  options: { hz?: number; durationS?: number; maxSpeedMps: number; c: number },
): PilotRate | null {
  const hz = options.hz ?? PILOT.hz;
  // The full peak search must fit below Nyquist, especially for the higher pilot band.
  const spread = options.maxSpeedMps / options.c + 200e-6;
  const lowerHz = hz * (1 - 2 * spread);
  const upperHz = hz * (1 + 2 * spread);
  if (!Number.isFinite(sampleRate) || !(spread >= 0 && lowerHz > 0 && upperHz < sampleRate / 2)) return null;
  const length = Math.min(dsp.maxFaftInput, Math.round((options.durationS ?? PILOT.durationS) * sampleRate));
  if (!Number.isFinite(length) || length < 64 || recording.length < length || !Number.isFinite(startSample)) return null;
  const start = Math.max(0, Math.min(recording.length - length, Math.round(startSample)));
  dsp.prepareFaft(recording.subarray(start, start + length));
  const omega = (2 * Math.PI * hz) / sampleRate;
  const peaks = dsp.faftPeaks({ lower: omega * (1 - 2 * spread), upper: omega * (1 + 2 * spread), density: 4, relativeFloor: 0 });
  const inside = peaks.filter((peak) => Math.abs(peak.omega / omega - 1) <= spread);
  const pilot = inside.reduce<(typeof peaks)[number] | undefined>((best, peak) => (!best || peak.magnitude > best.magnitude ? peak : best), undefined);
  if (!pilot) return null;
  const others = peaks.filter((peak) => peak !== pilot && Math.abs(peak.omega - pilot.omega) > (8 * Math.PI) / length);
  const noise = Math.max(1e-12, ...others.map((peak) => peak.magnitude));
  const snrDb = 20 * Math.log10(pilot.magnitude / noise);
  if (snrDb < PILOT_MIN_SNR_DB) return null;
  const rate = omega / pilot.omega;
  return { rate, radialSpeedMps: options.c * (rate - 1), amplitude: pilot.amplitude, snrDb };
}
