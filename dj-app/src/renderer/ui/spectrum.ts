// Canvas 2D spectrum plot on a logarithmic frequency axis (20 Hz – Nyquist, −100…0 dBFS).
// Canvas 2D is sufficient at 30 reports/s; move to WebGL/WebGPU only if profiling shows it is not.

import type { AnalysisFrame } from '../audio/engine.ts';

const MIN_HZ = 20;
const MIN_DB = -100;

export function drawSpectrum(canvas: HTMLCanvasElement, frame: AnalysisFrame | undefined): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  const { width, height } = canvas;
  const styles = getComputedStyle(canvas);
  context.clearRect(0, 0, width, height);
  if (!frame) return;

  const nyquist = frame.sampleRate / 2;
  const logMin = Math.log10(MIN_HZ);
  const logSpan = Math.log10(nyquist) - logMin;
  const binHz = frame.sampleRate / frame.fftSize;

  context.beginPath();
  context.moveTo(0, height);
  for (let bin = 1; bin < frame.spectrumDb.length; bin++) {
    const hz = bin * binHz;
    if (hz < MIN_HZ) continue;
    const x = ((Math.log10(hz) - logMin) / logSpan) * width;
    const db = Math.max(MIN_DB, Math.min(0, frame.spectrumDb[bin] ?? MIN_DB));
    context.lineTo(x, (db / MIN_DB) * height);
  }
  context.lineTo(width, height);
  context.closePath();
  context.fillStyle = styles.getPropertyValue('--spectrum-fill') || '#6b3cf055';
  context.strokeStyle = styles.getPropertyValue('--accent') || '#9d7bff';
  context.fill();
  context.stroke();
}
