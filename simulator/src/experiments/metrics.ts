import type { Dsp } from 'projx-dsp';
import { PROGRAM_SAMPLE_RATE } from '../calibration/program.ts';
export const FFT_BANDS = [0, 120, 300, 1_000, 2_500, 5_000, 16_000, 20_000, 24_000];
export const PCM_DBFS_FLOOR = -240;
export interface SpectrumMetrics { rmsDbfs: number; peakDbfs: number; clipped: number; maxAudibleWindowDbfs: number; bandRmsDbfs: number[]; spectrumDbfs: number[] }
const db = (value: number) => value > 1e-12 ? 20 * Math.log10(value) : PCM_DBFS_FLOOR;
/** Hann-windowed 8192-point Welch spectra, 50% overlap, with energy/coherent-gain correction. */
export function spectrumMetrics(dsp: Dsp, pcm: Float32Array): SpectrumMetrics {
  const n = 8192, { input } = dsp.configureFft(n);
  const powers = new Float64Array(n / 2 + 1);
  let blocks = 0;
  let maxAudiblePower = 0;
  for (let start = 0; start + n <= pcm.length; start += n / 2) {
    input.set(pcm.subarray(start, start + n));
    const spectrum = dsp.computeSpectrum();
    let audiblePower = 0;
    for (let k = 0; k < powers.length; k++) {
      // The FFT's display floor is −120 dB; exclude floored bins from integrated energy.
      if (spectrum[k]! > -120) {
        const power = 10 ** (spectrum[k]! / 10);
        powers[k]! += power;
        if (k * PROGRAM_SAMPLE_RATE / n < 20_000) audiblePower += power / (k === 0 ? 1.5 : 3);
      }
    }
    maxAudiblePower = Math.max(maxAudiblePower, audiblePower);
    blocks++;
  }
  const bandPower = new Float64Array(FFT_BANDS.length - 1);
  for (let k = 0; k < powers.length; k++) {
    const frequency = k * PROGRAM_SAMPLE_RATE / n;
    const band = FFT_BANDS.findIndex((edge, b) => b > 0 && frequency < edge) - 1;
    if (band >= 0) bandPower[band]! += powers[k]! / Math.max(1, blocks) / (k === 0 || k === n / 2 ? 1.5 : 3);
  }
  const level = dsp.analyzeLevel(pcm);
  return { rmsDbfs: db(Math.sqrt(level.sumSquares / pcm.length)), peakDbfs: db(level.peak),
    maxAudibleWindowDbfs: db(Math.sqrt(maxAudiblePower)),
    clipped: pcm.reduce((sum, value) => sum + (Math.abs(value) >= 1 ? 1 : 0), 0),
    bandRmsDbfs: [...bandPower].map((power) => db(Math.sqrt(power))),
    spectrumDbfs: [...powers].map((power) => db(Math.sqrt(power / Math.max(1, blocks)))) };
}
/** Mono 48 kHz WAV for offline microphone inspection and debug listening. */
export function waveFile(pcm: Float32Array, format: 'float' | 'pcm16' = 'float'): Uint8Array {
  const sampleBytes = format === 'float' ? 4 : 2;
  const dataBytes = pcm.length * sampleBytes;
  const bytes = new Uint8Array(44 + dataBytes), view = new DataView(bytes.buffer);
  const label = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  label(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); label(8, 'WAVE'); label(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, format === 'float' ? 3 : 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, PROGRAM_SAMPLE_RATE, true); view.setUint32(28, PROGRAM_SAMPLE_RATE * sampleBytes, true);
  view.setUint16(32, sampleBytes, true); view.setUint16(34, sampleBytes * 8, true);
  label(36, 'data'); view.setUint32(40, dataBytes, true);
  if (format === 'float') {
    for (let i = 0; i < pcm.length; i++) view.setFloat32(44 + i * sampleBytes, pcm[i]!, true);
  } else {
    for (let i = 0; i < pcm.length; i++) {
      view.setInt16(44 + i * sampleBytes, Math.round(Math.max(-1, Math.min(1, pcm[i]!)) * 32767), true);
    }
  }
  return bytes;
}
