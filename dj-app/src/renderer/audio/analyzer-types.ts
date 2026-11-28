// Messages between AudioEngine (renderer) and the projx-analyzer AudioWorklet processor.
// Kept separate so the renderer program never includes the worklet file (different globals).

export interface AnalyzerOptions {
  /** Bytes of projx-dsp.wasm; compiled synchronously in the worklet (allowed off the main thread). */
  wasmBytes: ArrayBuffer;
  fftSize: number;
  reportIntervalFrames: number;
  channelCount: number;
}

export interface AnalyzerReport {
  peakDb: number[];
  rmsDb: number[];
  spectrumDb: Float32Array;
  /** Frames covered by this report. */
  frames: number;
}
