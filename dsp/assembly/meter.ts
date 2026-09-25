// Stateless block level analysis. The caller keeps per-channel accumulators, so one instance serves
// any number of channels.

const MAX_FRAMES: i32 = 4096;
const block = memory.data(16384, 16); // f32[MAX_FRAMES]

let lastPeak: f32 = 0;
let lastSumSquares: f64 = 0;

export function meterMaxFrames(): i32 {
  return MAX_FRAMES;
}

export function meterBlockPtr(): usize {
  return block;
}

/** Analyzes the first `frames` samples of the block (clamped to 0..MAX_FRAMES). */
export function meterAnalyze(frames: i32): void {
  const count = min(max(frames, 0), MAX_FRAMES);
  let peak: f32 = 0;
  let sum: f64 = 0;
  for (let i = 0; i < count; i++) {
    const sample = load<f32>(block + (<usize>i << 2));
    const magnitude = abs<f32>(sample);
    if (magnitude > peak) {
      peak = magnitude;
    }
    sum += <f64>sample * <f64>sample;
  }
  lastPeak = peak;
  lastSumSquares = sum;
}

/** Largest absolute sample of the last analyzed block (linear, 1.0 = full scale). */
export function meterPeak(): f32 {
  return lastPeak;
}

/** Sum of squared samples of the last analyzed block; RMS = sqrt(sum / frames). */
export function meterSumSquares(): f64 {
  return lastSumSquares;
}
