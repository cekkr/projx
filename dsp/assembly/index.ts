// WebAssembly export surface of appx-dsp. Every export is wrapped by src/index.ts; keep both in sync.

export { linearToDb } from './db';
export {
  fftInit,
  fftInputPtr,
  fftMaxLog2,
  fftMinLog2,
  fftSize,
  fftSpectrumDb,
  fftSpectrumPtr,
} from './fft';
export { meterAnalyze, meterBlockPtr, meterMaxFrames, meterPeak, meterSumSquares } from './meter';
export {
  xcorrCompute,
  xcorrFirstPeak,
  xcorrInit,
  xcorrInputPtr,
  xcorrMax,
  xcorrMaxLog2,
  xcorrMean,
  xcorrMinLog2,
  xcorrOutputPtr,
  xcorrPeakValue,
  xcorrReferenceEnergy,
  xcorrSetReference,
  xcorrSize,
} from './xcorr';
