// AudioWorklet processor "projx-analyzer": per-channel peak/RMS and a mono-mix spectrum, computed by
// the projx-dsp WebAssembly kernels on the audio rendering thread. Bundled to analyzer-worklet.js.
// Hot-path rule: no allocation per block except the report posted at `reportIntervalFrames`.

import { Dsp, type BlockLevel } from 'projx-dsp';
import type { AnalyzerOptions, AnalyzerReport } from './analyzer-types.ts';
import './program-tap-worklet.ts';

class AnalyzerProcessor extends AudioWorkletProcessor {
  readonly #dsp: Dsp;
  readonly #fftInput: Float32Array;
  readonly #spectrum: Float32Array;
  readonly #ring: Float32Array;
  readonly #peaks: Float64Array;
  readonly #sums: Float64Array;
  readonly #level: BlockLevel = { peak: 0, sumSquares: 0 };
  readonly #reportIntervalFrames: number;
  #ringIndex = 0;
  #framesSinceReport = 0;

  constructor(options: { processorOptions?: unknown }) {
    super();
    const settings = options.processorOptions as AnalyzerOptions;
    this.#dsp = Dsp.fromModule(new WebAssembly.Module(settings.wasmBytes));
    const { input, spectrum } = this.#dsp.configureFft(settings.fftSize);
    this.#fftInput = input;
    this.#spectrum = spectrum;
    this.#ring = new Float32Array(settings.fftSize);
    this.#peaks = new Float64Array(settings.channelCount);
    this.#sums = new Float64Array(settings.channelCount);
    this.#reportIntervalFrames = settings.reportIntervalFrames;
  }

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0];
    const first = channels?.[0];
    if (!channels || !first) {
      return true; // nothing connected yet
    }
    const frames = first.length;
    const channelCount = Math.min(channels.length, this.#peaks.length);

    for (let c = 0; c < channelCount; c++) {
      this.#dsp.analyzeLevel(channels[c]!, this.#level);
      this.#peaks[c] = Math.max(this.#peaks[c]!, this.#level.peak);
      this.#sums[c]! += this.#level.sumSquares;
    }

    const ring = this.#ring;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channelCount; c++) {
        sum += channels[c]![i]!;
      }
      ring[this.#ringIndex] = sum / channelCount;
      this.#ringIndex = (this.#ringIndex + 1) % ring.length;
    }

    this.#framesSinceReport += frames;
    if (this.#framesSinceReport >= this.#reportIntervalFrames) {
      this.#report();
    }
    return true;
  }

  #report(): void {
    // Unroll the ring oldest → newest into the kernel's input buffer.
    const ring = this.#ring;
    const split = ring.length - this.#ringIndex;
    this.#fftInput.set(ring.subarray(this.#ringIndex), 0);
    this.#fftInput.set(ring.subarray(0, this.#ringIndex), split);
    this.#dsp.computeSpectrum();

    const frames = this.#framesSinceReport;
    const spectrumDb = new Float32Array(this.#spectrum); // copy: the kernel buffer is reused next report
    const report: AnalyzerReport = {
      peakDb: Array.from(this.#peaks, (peak) => this.#dsp.linearToDb(peak)),
      rmsDb: Array.from(this.#sums, (sum) => this.#dsp.linearToDb(Math.sqrt(sum / frames))),
      spectrumDb,
      frames,
    };
    this.port.postMessage(report, [spectrumDb.buffer]);

    this.#peaks.fill(0);
    this.#sums.fill(0);
    this.#framesSinceReport = 0;
  }
}

registerProcessor('projx-analyzer', AnalyzerProcessor);
