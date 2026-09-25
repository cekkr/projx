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

  /** Linear amplitude to dBFS with the kernel's −120 dB floor. */
  linearToDb(amplitude: number): number {
    return this.#exports.linearToDb(amplitude);
  }
}
