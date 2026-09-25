// The calibration probe: a Hann-tapered linear chirp across the probe band. Generated analytically so
// it can be evaluated at any fractional arrival time (exact sub-sample delays in the simulation).

import type { ProbeSpec } from '../world/scene.ts';

/** RMS of a unit-peak Hann-tapered sinusoid: √(3/8 · 1/2). Probe levels are RMS over the probe. */
export const PROBE_RMS = Math.sqrt(3 / 16);

/** Probe waveform (unit peak) at `t` seconds after its start; 0 outside the probe. */
export function probeAt(probe: ProbeSpec, t: number): number {
  if (t < 0 || t > probe.durationS) return 0;
  const sweep = (probe.highHz - probe.lowHz) / probe.durationS;
  const phase = 2 * Math.PI * (probe.lowHz * t + 0.5 * sweep * t * t);
  return (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / probe.durationS)) * Math.sin(phase);
}

/** The probe sampled at `sampleRate`, as a device would emit it. */
export function probeSamples(probe: ProbeSpec, sampleRate: number): Float32Array {
  const length = Math.round(probe.durationS * sampleRate);
  return Float32Array.from({ length }, (_, n) => probeAt(probe, n / sampleRate));
}

export function probeCenterHz(probe: ProbeSpec): number {
  return (probe.lowHz + probe.highHz) / 2;
}
