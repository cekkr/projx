// Zero-copy wrapper around appx-dsp.wasm. Runs unchanged in Node, Electron renderers, AudioWorklets
// and mobile WebViews: it touches only the WebAssembly JS API and typed arrays.

/** Raw exports of build/appx-dsp.wasm (see assembly/index.ts). Pointers are byte offsets into memory. */
export interface DspExports {
  memory: WebAssembly.Memory;
  linearToDb(amplitude: number): number;
  fftInit(log2: number): number;
  fftInputPtr(): number;
  fftMaxLog2(): number;
  fftMinLog2(): number;
  fftSize(): number;
  fftSpectrumDb(): void;
  fftSpectrumPtr(): number;
  meterAnalyze(frames: number): void;
  meterBlockPtr(): number;
  meterMaxFrames(): number;
  meterPeak(): number;
  meterSumSquares(): number;
  xcorrCompute(phat: number): void;
  xcorrFirstPeak(from: number, to: number, threshold: number): number;
  xcorrInit(log2: number): number;
  xcorrInputPtr(): number;
  xcorrMax(from: number, to: number): number;
  xcorrMaxLog2(): number;
  xcorrMean(from: number, to: number): number;
  xcorrMinLog2(): number;
  xcorrOutputPtr(): number;
  xcorrPeakValue(): number;
  xcorrReferenceEnergy(): number;
  xcorrSetReference(length: number, low: number, high: number): number;
  xcorrSize(): number;
}

/** A correlation peak: fractional lag in samples and the output value there. */
export interface CorrelationPeak {
  lag: number;
  value: number;
}

export interface BlockLevel {
  /** Largest absolute sample (linear, 1.0 = full scale). */
  peak: number;
  /** Sum of squared samples; RMS over n frames is sqrt(sumSquares / n). */
  sumSquares: number;
}

const imports: WebAssembly.Imports = {
  env: {
    abort() {
      throw new Error('appx-dsp: WebAssembly abort');
    },
  },
};

export class Dsp {
  readonly #exports: DspExports;
  readonly #meterBlock: Float32Array;
  #fftSpectrum: Float32Array | undefined;

  private constructor(instance: WebAssembly.Instance) {
    this.#exports = instance.exports as unknown as DspExports;
    // Kernel memory never grows (static buffers only), so views created once stay valid.
    this.#meterBlock = new Float32Array(
      this.#exports.memory.buffer,
      this.#exports.meterBlockPtr(),
      this.#exports.meterMaxFrames(),
    );
  }

  /** Compiles and instantiates from bytes, or instantiates an already compiled module. */
  static async instantiate(source: BufferSource | WebAssembly.Module): Promise<Dsp> {
    const instance =
      source instanceof WebAssembly.Module
        ? await WebAssembly.instantiate(source, imports)
        : (await WebAssembly.instantiate(source, imports)).instance;
    return new Dsp(instance);
  }

  /** Synchronous instantiation for AudioWorklet and worker scopes, where the module arrives precompiled. */
  static fromModule(module: WebAssembly.Module): Dsp {
    return new Dsp(new WebAssembly.Instance(module, imports));
  }

  get maxFftSize(): number {
    return 1 << this.#exports.fftMaxLog2();
  }

  get minFftSize(): number {
    return 1 << this.#exports.fftMinLog2();
  }

  /**
   * Configures the transform for `size` points (a power of two within min..max) and returns the input
   * view to fill with samples and the spectrum view (size/2 + 1 bins, dBFS) that computeSpectrum fills.
   * The views alias WebAssembly memory: reuse them, do not keep them across a new configureFft call.
   */
  configureFft(size: number): { input: Float32Array; spectrum: Float32Array } {
    const log2 = Math.log2(size);
    if (!Number.isInteger(log2) || !this.#exports.fftInit(log2)) {
      throw new RangeError(`FFT size must be a power of two between ${this.minFftSize} and ${this.maxFftSize}`);
    }
    const buffer = this.#exports.memory.buffer;
    this.#fftSpectrum = new Float32Array(buffer, this.#exports.fftSpectrumPtr(), size / 2 + 1);
    return { input: new Float32Array(buffer, this.#exports.fftInputPtr(), size), spectrum: this.#fftSpectrum };
  }

  /** Transforms the current input view into the spectrum view. */
  computeSpectrum(): Float32Array {
    if (!this.#fftSpectrum) {
      throw new Error('configureFft must be called first');
    }
    this.#exports.fftSpectrumDb();
    return this.#fftSpectrum;
  }

  /**
   * Peak and sum of squares of `samples`, processed in chunks through the kernel's block buffer.
   * Pass `into` to reuse a result object; audio-thread callers must, to avoid garbage per block.
   */
  analyzeLevel(samples: Float32Array, into: BlockLevel = { peak: 0, sumSquares: 0 }): BlockLevel {
    const block = this.#meterBlock;
    into.peak = 0;
    into.sumSquares = 0;
    for (let offset = 0; offset < samples.length; offset += block.length) {
      const frames = Math.min(block.length, samples.length - offset);
      block.set(offset === 0 && frames === samples.length ? samples : samples.subarray(offset, offset + frames));
      this.#exports.meterAnalyze(frames);
      into.peak = Math.max(into.peak, this.#exports.meterPeak());
      into.sumSquares += this.#exports.meterSumSquares();
    }
    return into;
  }

  get maxXcorrSize(): number {
    return 1 << this.#exports.xcorrMaxLog2();
  }

  get minXcorrSize(): number {
    return 1 << this.#exports.xcorrMinLog2();
  }

  /**
   * Configures band-limited cross-correlation for `size` points (a power of two within min..max).
   * Returns the `input` view (write the probe, then each recording block) and the `output` view
   * (correlation by lag). Views alias WebAssembly memory; do not keep them across a new call.
   */
  configureXcorr(size: number): { input: Float32Array; output: Float32Array } {
    const log2 = Math.log2(size);
    if (!Number.isInteger(log2) || !this.#exports.xcorrInit(log2)) {
      throw new RangeError(`cross-correlation size must be a power of two between ${this.minXcorrSize} and ${this.maxXcorrSize}`);
    }
    const buffer = this.#exports.memory.buffer;
    return {
      input: new Float32Array(buffer, this.#exports.xcorrInputPtr(), size),
      output: new Float32Array(buffer, this.#exports.xcorrOutputPtr(), size),
    };
  }

  /**
   * Takes input[0..length) as the probe and limits correlation to FFT bins lowBin..highBin
   * (inclusive). Zero-pads the rest of `input`. Returns the band-limited probe energy.
   */
  setXcorrReference(length: number, lowBin: number, highBin: number): number {
    if (!this.#exports.xcorrSetReference(length, lowBin, highBin)) {
      throw new RangeError('invalid probe length or band for the configured cross-correlation size');
    }
    return this.#exports.xcorrReferenceEnergy();
  }

  /**
   * Correlates `input` with the probe and writes the correlation envelope (analytic magnitude) to
   * `output`. `phat: true` gives GCC-PHAT: a perfect match peaks at 1; use it to detect arrivals.
   * `phat: false` gives the matched filter normalized by the probe energy: the peak reads the probe
   * copy's gain; use it for levels.
   */
  computeXcorr(phat: boolean): void {
    this.#exports.xcorrCompute(phat ? 1 : 0);
  }

  /** Largest output value over lags from..to − 1. */
  xcorrMax(from: number, to: number): number {
    return this.#exports.xcorrMax(from, to);
  }

  /** Mean output value over lags from..to − 1 (the envelope's noise floor, for adaptive thresholds). */
  xcorrMean(from: number, to: number): number {
    return this.#exports.xcorrMean(from, to);
  }

  /** Earliest local maximum ≥ threshold over lags from..to − 1, with sub-sample lag; null if none. */
  xcorrFirstPeak(from: number, to: number, threshold: number): CorrelationPeak | null {
    const lag = this.#exports.xcorrFirstPeak(from, to, threshold);
    return lag < 0 ? null : { lag, value: this.#exports.xcorrPeakValue() };
  }

  /** Linear amplitude to dBFS with the kernel's −120 dB floor. */
  linearToDb(amplitude: number): number {
    return this.#exports.linearToDb(amplitude);
  }
}
