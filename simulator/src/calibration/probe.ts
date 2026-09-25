// Known transmitted signals, evaluated analytically so they can be placed at any fractional arrival
// time (exact sub-sample delays in the simulation). The calibration probe is a Hann-tapered linear
// chirp across the probe band; the coded announces are in announce.ts.

import type { ProbeSpec } from '../world/scene.ts';

/** A known signal a device emits, with unit peak. */
export interface Waveform {
  name: string;
  durationS: number;
  lowHz: number;
  highHz: number;
  /** RMS of the unit-peak waveform over its duration. Signal levels are RMS over the signal. */
  rms: number;
  /** Centre frequency of each segment: a chirp has one, a hopping announce one per chip. */
  segmentsHz: number[];
  /** Segment playing `t` seconds after the start. */
  segmentAt(t: number): number;
  /** Value `t` seconds after the start (0 outside), with the carrier shifted by `phaseRad`. */
  at(t: number, phaseRad?: number): number;
}

/** RMS of a unit-peak Hann-tapered sinusoid: √(3/8 · 1/2). */
export const PROBE_RMS = Math.sqrt(3 / 16);

/** Probe waveform (unit peak) at `t` seconds after its start; 0 outside the probe. */
export function probeAt(probe: ProbeSpec, t: number, phaseRad = 0): number {
  if (t < 0 || t > probe.durationS) return 0;
  const sweep = (probe.highHz - probe.lowHz) / probe.durationS;
  const phase = 2 * Math.PI * (probe.lowHz * t + 0.5 * sweep * t * t) + phaseRad;
  return (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / probe.durationS)) * Math.sin(phase);
}

export function probeCenterHz(probe: Pick<ProbeSpec, 'lowHz' | 'highHz'>): number {
  return (probe.lowHz + probe.highHz) / 2;
}

export function probeWaveform(probe: ProbeSpec): Waveform {
  return {
    name: probe.name,
    durationS: probe.durationS,
    lowHz: probe.lowHz,
    highHz: probe.highHz,
    rms: PROBE_RMS,
    segmentsHz: [probeCenterHz(probe)],
    segmentAt: () => 0,
    at: (t, phaseRad = 0) => probeAt(probe, t, phaseRad),
  };
}

/** A waveform sampled at `sampleRate`, as a device would emit it. */
export function waveformSamples(waveform: Waveform, sampleRate: number): Float32Array {
  const length = Math.round(waveform.durationS * sampleRate);
  return Float32Array.from({ length }, (_, n) => waveform.at(n / sampleRate));
}

/** The probe sampled at `sampleRate`. */
export function probeSamples(probe: ProbeSpec, sampleRate: number): Float32Array {
  return waveformSamples(probeWaveform(probe), sampleRate);
}
