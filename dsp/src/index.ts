// Zero-copy wrapper around appx-dsp.wasm. Runs unchanged in Node, Electron renderers, AudioWorklets
// and mobile WebViews: it touches only the WebAssembly JS API and typed arrays.

/** Raw exports of build/appx-dsp.wasm (see assembly/index.ts). Pointers are byte offsets into memory. */
export interface DspExports {
  memory: WebAssembly.Memory;
  linearToDb(amplitude: number): number;
  fftInit(log2: number): number;
  fftConvolutionPtr(): number;
  fftSetKernel(length: number): number;
  fftConvolve(): number;
  fftInputPtr(): number;
  fftMaxLog2(): number;
  fftMinLog2(): number;
  fftSize(): number;
  fftSpectrumDb(): void;
  fftSpectrumPtr(): number;
  faftAtomStride(): number;
  faftAtomsPtr(): number;
  faftEvaluate(position: number): number;
  faftInputPtr(): number;
  faftIntervals(): number;
  faftMaxInput(): number;
  faftMaxPeaks(): number;
  faftMaxQueries(): number;
  faftOmegasPtr(): number;
  faftOutputPtr(): number;
  faftPeaks(lower: number, upper: number, density: number, relativeFloor: number, maxPeaks: number, hann: number, tolerance: number): number;
  faftPeaksPtr(): number;
  faftPrepare(length: number): number;
  faftScan(lower: number, step: number, count: number, density: number, simd: number): number;
  faftValues(count: number, hann: number, simd: number): number;
  meterAnalyze(frames: number): void;
  meterBlockPtr(): number;
  meterMaxFrames(): number;
  meterPeak(): number;
  meterSumSquares(): number;
  resampleHalfTaps(): number;
  resampleInputPtr(): number;
  resampleMaxInput(): number;
  resampleMaxOutput(): number;
  resampleOutputPtr(): number;
  resampleRun(length: number, count: number, start: number, step: number): number;
  swCircleNext(y0: number, y1: number, y2: number): number;
  swInputPtr(): number;
  swMaxInput(): number;
  swMaxOutput(): number;
  swOutputPtr(): number;
  swRead(length: number, count: number, start: number, step: number, q: number): number;
  swcConceal(): void;
  swcDecode(length: number): number;
  swcDecoderInit(rate: number, frame: number): number;
  swcDecoderOutputPtr(): number;
  swcDecoderPacketPtr(): number;
  swcDelay(rate: number): number;
  swcEncode(): number;
  swcEncoderInit(rate: number, frame: number, snrDb: number, shaping: number): number;
  swcEncoderInputPtr(): number;
  swcLastPredictor(): number;
  swcMaxFrame(): number;
  swcMaxPacket(): number;
  swcPacketPtr(): number;
  xcorrBankAdd(length: number): number;
  xcorrBankCompute(slot: number, phat: number): number;
  xcorrBankCoherence(slot: number, gain: number): number;
  xcorrBankCount(): number;
  xcorrBankEnergy(slot: number): number;
  xcorrBankMaxBins(): number;
  xcorrBankMaxSlots(): number;
  xcorrBankTransform(): void;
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
  xcorrSetBand(low: number, high: number): number;
  xcorrSetReference(length: number, low: number, high: number): number;
  xcorrSize(): number;
}

/** A correlation peak: fractional lag in samples and the output value there. */
export interface CorrelationPeak {
  lag: number;
  value: number;
}

/**
 * A continuous peak of a FAFT spectrum: its frequency (radians per sample, any real value), its
 * normalized value with phase origin at the window start (a unit sinusoid reads about 0.5), and
 * d²|F|²/dω² there (negative at a maximum).
 */
export interface FaftPeak {
  omega: number;
  re: number;
  im: number;
  magnitude: number;
  /**
   * The amplitude of a tone at `omega` that the curve's peak stands for: 2·magnitude over the curve's
   * own response there (`faftToneGain`: SinWhisky's circles lose 0.45 dB of a tone at 1.23 rad/sample,
   * 4 dB at 2.52).
   */
  amplitude: number;
  curvature: number;
}

/** What `Dsp.faftPeaks` searches (sinwhisky.rs `PeakParams`, with its defaults). */
export interface FaftPeakOptions {
  /** Search range, radians per sample (default 0 to π). */
  lower?: number;
  upper?: number;
  /** Scan points per 2π/T, T the window's duration in samples (default 2). */
  density?: number;
  /** Peaks under this share of the strongest are dropped (default 0.01). */
  relativeFloor?: number;
  maxPeaks?: number;
  /** The periodic Hann window, applied analytically (default true). */
  hann?: boolean;
  /** Newton's convergence tolerance, radians per sample (default 1e-12). */
  tolerance?: number;
}

/** SWC encoder settings (see dsp/AGENTS.md). */
export interface SwcEncoderOptions {
  /** Core rate factor: 1, 2, 3, or 4 (a 48, 24, 16, or 12 kHz core). */
  rate: number;
  /** Samples per frame at 48 kHz: a multiple of `rate`, 48–960 (1–20 ms). */
  frame: number;
  /** Quantization noise under the signal (or under its LPC envelope when shaping), dB, 0–60. */
  snrDb: number;
  /** Noise-shaping weight γ, 0 (white) to 0.98. */
  shaping: number;
}

/** The predictors SWC chooses from, by the index `swcLastPredictor` reports. */
export const SWC_PREDICTORS = ['previous', 'order2', 'order3', 'circle'] as const;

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
  readonly #resampleInput: Float32Array;
  readonly #resampleOutput: Float32Array;
  readonly #swInput: Float32Array;
  readonly #swOutput: Float32Array;
  readonly #swcInput: Float32Array;
  readonly #swcPacket: Uint8Array;
  readonly #swcDecoderPacket: Uint8Array;
  readonly #swcOutput: Float32Array;
  #swcEncoderFrame = 0;
  #swcDecoderFrame = 0;
  #fftSpectrum: Float32Array | undefined;
  readonly #faftInput: Float32Array;
  readonly #faftOmegas: Float64Array;
  readonly #faftOutput: Float64Array;
  readonly #faftPeaks: Float64Array;
  readonly #faftAtoms: Float64Array;
  #faftGain: Float64Array | undefined;

  private constructor(instance: WebAssembly.Instance) {
    this.#exports = instance.exports as unknown as DspExports;
    // Kernel memory never grows (static buffers only), so views created once stay valid.
    this.#meterBlock = new Float32Array(
      this.#exports.memory.buffer,
      this.#exports.meterBlockPtr(),
      this.#exports.meterMaxFrames(),
    );
    const buffer = this.#exports.memory.buffer;
    this.#resampleInput = new Float32Array(buffer, this.#exports.resampleInputPtr(), this.#exports.resampleMaxInput());
    this.#resampleOutput = new Float32Array(buffer, this.#exports.resampleOutputPtr(), this.#exports.resampleMaxOutput());
    this.#swInput = new Float32Array(buffer, this.#exports.swInputPtr(), this.#exports.swMaxInput());
    this.#swOutput = new Float32Array(buffer, this.#exports.swOutputPtr(), this.#exports.swMaxOutput());
    const frame = this.#exports.swcMaxFrame(), bytes = this.#exports.swcMaxPacket();
    this.#swcInput = new Float32Array(buffer, this.#exports.swcEncoderInputPtr(), frame);
    this.#swcPacket = new Uint8Array(buffer, this.#exports.swcPacketPtr(), bytes);
    this.#swcDecoderPacket = new Uint8Array(buffer, this.#exports.swcDecoderPacketPtr(), bytes);
    this.#swcOutput = new Float32Array(buffer, this.#exports.swcDecoderOutputPtr(), frame);
    const queries = this.#exports.faftMaxQueries();
    this.#faftInput = new Float32Array(buffer, this.#exports.faftInputPtr(), this.#exports.faftMaxInput());
    this.#faftOmegas = new Float64Array(buffer, this.#exports.faftOmegasPtr(), queries);
    this.#faftOutput = new Float64Array(buffer, this.#exports.faftOutputPtr(), 2 * queries);
    this.#faftPeaks = new Float64Array(buffer, this.#exports.faftPeaksPtr(), 4 * this.#exports.faftMaxPeaks());
    this.#faftAtoms = new Float64Array(buffer, this.#exports.faftAtomsPtr(), this.#exports.faftMaxInput() * this.#exports.faftAtomStride());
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

  /** Offline linear FIR convolution via FFT overlap-add. Allocates; not an audio-thread API.
   * Reconfigures the FFT; existing spectrum views must be configured again afterwards. */
  convolve(samples: Float32Array, kernel: Float32Array, size = 8192): Float32Array {
    if (kernel.length < 1 || kernel.length > size) throw new RangeError('kernel length must be within 1..FFT size');
    const { input } = this.configureFft(size);
    input.fill(0);
    input.set(kernel);
    if (!this.#exports.fftSetKernel(kernel.length)) throw new RangeError('invalid convolution kernel');
    const block = new Float32Array(this.#exports.memory.buffer, this.#exports.fftConvolutionPtr(), size);
    if (samples.length === 0) return new Float32Array();
    const output = new Float32Array(samples.length + kernel.length - 1);
    const step = size - kernel.length + 1;
    for (let start = 0; start < samples.length; start += step) {
      const count = Math.min(step, samples.length - start);
      input.fill(0);
      input.set(samples.subarray(start, start + count));
      this.#exports.fftConvolve();
      for (let i = 0; i < count + kernel.length - 1; i++) output[start + i]! += block[i]!;
    }
    return output;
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

  /** How many references the bank holds at most, and how many band bins each may span. */
  get xcorrBankLimits(): { slots: number; bins: number } {
    return { slots: this.#exports.xcorrBankMaxSlots(), bins: this.#exports.xcorrBankMaxBins() };
  }

  /** Normalized magnitude (0..1) of a plain matched-filter gain against the last block's band energy.
   * Uses the entire transformed block; noise and other codes lower the score. Not valid for PHAT gains. */
  xcorrBankCoherence(slot: number, gain: number): number {
    return this.#exports.xcorrBankCoherence(slot, gain);
  }

  /**
   * Limits correlation to FFT bins lowBin..highBin (inclusive) for the reference bank and empties it.
   * Throws RangeError for an invalid band or one wider than the bank's bins.
   */
  setXcorrBand(lowBin: number, highBin: number): void {
    if (!this.#exports.xcorrSetBand(lowBin, highBin)) {
      throw new RangeError('invalid band for the configured cross-correlation size or the reference bank');
    }
  }

  /**
   * Adds input[0..length) as the next bank reference (for example one device's announce code).
   * Returns its slot and band-limited energy; throws RangeError when the bank is full or no band is set.
   */
  addXcorrBankReference(length: number): { slot: number; energy: number } {
    const slot = this.#exports.xcorrBankAdd(length);
    if (slot < 0) {
      throw new RangeError('reference bank is full, no band is set, or the length is invalid');
    }
    return { slot, energy: this.#exports.xcorrBankEnergy(slot) };
  }

  /** Number of references in the bank. */
  get xcorrBankCount(): number {
    return this.#exports.xcorrBankCount();
  }

  /** Transforms the current `input` block once, for any number of computeXcorrBank calls. */
  transformXcorrBlock(): void {
    this.#exports.xcorrBankTransform();
  }

  /**
   * Correlates the last transformed block with bank reference `slot` and writes the envelope to
   * `output`, exactly as computeXcorr would with that reference loaded.
   */
  computeXcorrBank(slot: number, phat: boolean): void {
    if (!this.#exports.xcorrBankCompute(slot, phat ? 1 : 0)) {
      throw new RangeError(`no bank reference in slot ${slot}`);
    }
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

  /**
   * The resampler's fixed `input` and `output` views, and the taps on each side of a reading position
   * (output within that many samples of the input's edges sees zeros beyond them).
   */
  get resampler(): { input: Float32Array; output: Float32Array; halfTaps: number } {
    return { input: this.#resampleInput, output: this.#resampleOutput, halfTaps: this.#exports.resampleHalfTaps() };
  }

  /**
   * Reads resampler input[0..length) band-limited (windowed sinc) at positions start + n·step into
   * output[0..count) and returns the output view. Samples outside the input count as zero. Does not
   * allocate. Throws RangeError when length or count exceed the views or step is outside [0.5, 1.05]:
   * reading more than 5 % faster would alias content near Nyquist.
   */
  resample(length: number, count: number, start: number, step: number): Float32Array {
    if (!this.#exports.resampleRun(length, count, start, step)) {
      throw new RangeError('invalid resampling length, count, start or step');
    }
    return this.#resampleOutput;
  }

  /**
   * Warps a whole signal, chunk by chunk through the kernel: result[n] = signal read at start + n·step,
   * for n < count (by default, every position inside the signal). A step of 1 + e undoes a copy that
   * arrived compressed in time by 1 + e (an approaching source, a fast clock). Allocates the result, so
   * it is not for the audio thread.
   */
  warp(signal: Float32Array, step: number, start = 0, count = Math.max(0, Math.floor((signal.length - 1 - start) / step) + 1)): Float32Array {
    const result = new Float32Array(count);
    const input = this.#resampleInput;
    const half = this.#exports.resampleHalfTaps();
    const chunk = this.#exports.resampleMaxOutput();
    for (let n0 = 0; n0 < count; n0 += chunk) {
      const frames = Math.min(chunk, count - n0);
      const first = start + n0 * step;
      // The kernel's input starts at signal index `from`; indices before 0 or past the end are zeros.
      const from = Math.floor(first) - half + 1;
      const to = Math.floor(first + (frames - 1) * step) + half + 1;
      if (to - from > input.length) throw new RangeError('warp step too large for the resampler input');
      input.fill(0, 0, to - from);
      const copyFrom = Math.max(0, from);
      const copyTo = Math.min(signal.length, to);
      if (copyTo > copyFrom) input.set(signal.subarray(copyFrom, copyTo), copyFrom - from);
      result.set(this.resample(to - from, frames, first - from, step).subarray(0, frames), n0);
    }
    return result;
  }

  /** SinWhisky's fixed `input` and `output` views (see swRead). */
  get sinWhisky(): { input: Float32Array; output: Float32Array } {
    return { input: this.#swInput, output: this.#swOutput };
  }

  /**
   * Reads SinWhisky input[0..length) at positions start + m·step into output[0..count) and returns the
   * output view, blending with the window of q outputs per interval (1/step by default; step 1/(zoom + 1)
   * is the original's zoom). Does not allocate. Throws RangeError for sizes beyond the views, a
   * non-positive step or q, or a non-finite start.
   */
  swRead(length: number, count: number, start: number, step: number, q = 1 / step): Float32Array {
    if (!this.#exports.swRead(length, count, start, step, q)) throw new RangeError('invalid SinWhisky length, count, start, step or q');
    return this.#swOutput;
  }

  /**
   * Reads a whole signal with SinWhisky at start + m·step for m < count (by default every position inside
   * it), chunk by chunk with two samples of overlap, so the result equals one read of the whole signal.
   * Allocates the result: not for the audio thread.
   */
  sinWhiskyRead(signal: Float32Array, step: number, start = 0, count = Math.max(0, Math.floor((signal.length - 1 - start) / step) + 1), q = 1 / step): Float32Array {
    const result = new Float32Array(count);
    const input = this.#swInput;
    const chunk = Math.min(this.#exports.swMaxOutput(), Math.floor((input.length - 8) / Math.max(step, 1e-9)));
    for (let m0 = 0; m0 < count; m0 += chunk) {
      const frames = Math.min(chunk, count - m0);
      const first = start + m0 * step;
      const from = Math.max(0, Math.floor(first) - 1);
      const to = Math.min(signal.length, Math.floor(first + (frames - 1) * step) + 3);
      input.set(signal.subarray(from, to));
      result.set(this.swRead(to - from, frames, first - from, step, q).subarray(0, frames), m0);
    }
    return result;
  }

  /** SinWhisky's circle through y0, y1, y2 (unit spacing, range aperture) continued one more equal angle. */
  circleNext(y0: number, y1: number, y2: number): number {
    return this.#exports.swCircleNext(y0, y1, y2);
  }

  /** Configures the SWC encoder and returns its input view (one frame of 48 kHz samples to fill). */
  configureSwcEncoder(options: SwcEncoderOptions): Float32Array {
    const { rate, frame, snrDb, shaping } = options;
    if (!this.#exports.swcEncoderInit(rate, frame, snrDb, shaping)) throw new RangeError('invalid SWC encoder options');
    this.#swcEncoderFrame = frame;
    return this.#swcInput.subarray(0, frame);
  }

  /**
   * Encodes the frame in the encoder's input view and returns the packet, a view into WebAssembly memory
   * valid until the next encodeSwc: copy it before keeping it. Does not allocate.
   */
  encodeSwc(): Uint8Array {
    const length = this.#exports.swcEncode();
    if (length < 0) throw new RangeError('SWC encoder not configured');
    return this.#swcPacket.subarray(0, length);
  }

  /** The predictor the last encoded frame chose (an index of SWC_PREDICTORS). */
  get swcLastPredictor(): number {
    return this.#exports.swcLastPredictor();
  }

  /** Configures the SWC decoder (the encoder's rate and frame) and returns its output view. */
  configureSwcDecoder(rate: number, frame: number): Float32Array {
    if (!this.#exports.swcDecoderInit(rate, frame)) throw new RangeError('invalid SWC decoder options');
    this.#swcDecoderFrame = frame;
    return this.#swcOutput.subarray(0, frame);
  }

  /**
   * Decodes one packet (null for a lost one, which is concealed) into the decoder's output view and
   * returns it; `ok` is false when the packet was lost or did not parse (the frame is then concealed).
   * Does not allocate.
   */
  decodeSwc(packet: Uint8Array | null): { output: Float32Array; ok: boolean } {
    if (this.#swcDecoderFrame === 0) throw new RangeError('SWC decoder not configured');
    const output = this.#swcOutput.subarray(0, this.#swcDecoderFrame);
    if (packet === null || packet.length === 0 || packet.length > this.#swcDecoderPacket.length) {
      this.#exports.swcConceal();
      return { output, ok: false };
    }
    this.#swcDecoderPacket.set(packet);
    return { output, ok: this.#exports.swcDecode(packet.length) > 0 };
  }

  /** SWC's delay beyond the frame (filter plus SinWhisky look-ahead), samples at 48 kHz. */
  swcDelay(rate: number): number {
    return this.#exports.swcDelay(rate);
  }

  // ---- FAFT: the Fourier transform of SinWhisky's circles (assembly/faft.ts) ----------------------

  get maxFaftInput(): number {
    return this.#exports.faftMaxInput();
  }

  get maxFaftQueries(): number {
    return this.#exports.faftMaxQueries();
  }

  /**
   * Fits SinWhisky's circles through `samples` (2 to maxFaftInput) and prepares their curve's rotations
   * over the window [0, samples.length − 1). Returns the window's duration in samples; throws RangeError
   * for a size beyond the buffer or a non-finite sample. Does not allocate.
   */
  prepareFaft(samples: ArrayLike<number>): number {
    if (samples.length < 2 || samples.length > this.#faftInput.length) throw new RangeError(`FAFT takes 2 to ${this.#faftInput.length} samples`);
    this.#faftInput.set(samples);
    const intervals = this.#exports.faftPrepare(samples.length);
    if (intervals < 0) throw new RangeError('FAFT input must be finite');
    return intervals;
  }

  /** The prepared window's duration in samples (0 before prepareFaft). */
  get faftDuration(): number {
    return this.#exports.faftIntervals();
  }

  /** The prepared rotations, `faftAtomStride` f64 per interval (y0, slope, then two arcs × a, b, rate, cos, sin): for the WebGPU path. */
  get faftAtoms(): Float64Array {
    return this.#faftAtoms.subarray(0, this.#exports.faftIntervals() * this.#exports.faftAtomStride());
  }

  get faftAtomStride(): number {
    return this.#exports.faftAtomStride();
  }

  /** The curve at a real position in [0, duration] (what SinWhisky's zoom samples); NaN outside. */
  faftEvaluate(position: number): number {
    return this.#exports.faftEvaluate(position);
  }

  /**
   * The normalized transform at each of `omegas` (radians per sample, any real values, at most
   * maxFaftQueries): a view of (re, im) pairs, valid until the next FAFT call. Rectangular or Hann
   * (applied analytically); `simd` evaluates two frequencies per instruction. Does not allocate beyond
   * the returned subarray.
   */
  faftValues(omegas: ArrayLike<number>, options: { hann?: boolean; simd?: boolean } = {}): Float64Array {
    if (omegas.length > this.#faftOmegas.length) throw new RangeError(`at most ${this.#faftOmegas.length} frequencies`);
    this.#faftOmegas.set(omegas);
    if (!this.#exports.faftValues(omegas.length, options.hann ? 1 : 0, options.simd ? 1 : 0)) throw new RangeError('FAFT not prepared, or a frequency is not finite');
    return this.#faftOutput.subarray(0, 2 * omegas.length);
  }

  /**
   * Magnitudes on the grid lower + k·step, k < count: a view valid until the next FAFT call. With
   * `density` > 0 the Hann window applies and `step` must be (2π/T)/density (its neighbours are density
   * steps away); 0 is rectangular.
   */
  faftScan(lower: number, step: number, count: number, density = 0, simd = true): Float64Array {
    if (!this.#exports.faftScan(lower, step, count, density, simd ? 1 : 0)) throw new RangeError('FAFT not prepared, or the scan exceeds the buffer');
    return this.#faftOutput.subarray(0, count);
  }

  /**
   * Continuous relevant peaks (sinwhisky.rs `Faft::peaks`): a duration-spaced scan (SIMD), each local
   * maximum refined by Newton with exact derivatives, flanks and unconverged seeds dropped, close peaks
   * merged, sorted by frequency. Allocates its result.
   */
  faftPeaks(options: FaftPeakOptions = {}): FaftPeak[] {
    const count = this.#exports.faftPeaks(
      options.lower ?? 0, options.upper ?? Math.PI, options.density ?? 2, options.relativeFloor ?? 0.01,
      options.maxPeaks ?? this.#exports.faftMaxPeaks(), options.hann === false ? 0 : 1, options.tolerance ?? 1e-12,
    );
    if (count < 0) throw new RangeError('FAFT not prepared, or invalid peak options');
    const peaks: FaftPeak[] = [];
    for (let k = 0; k < count; k++) {
      const [omega, re, im, curvature] = this.#faftPeaks.subarray(4 * k, 4 * k + 4) as unknown as [number, number, number, number];
      peaks.push({ omega, re, im, magnitude: Math.hypot(re, im), amplitude: 0, curvature });
    }
    for (const peak of peaks) peak.amplitude = (2 * peak.magnitude) / this.faftToneGain(peak.omega);
    return peaks;
  }

  /**
   * The curve's response to a tone at `omega` (radians per sample): the amplitude of its fundamental
   * over the sampled tone's. SinWhisky's circles follow a tone closely at low frequencies and lose some of
   * it near Nyquist; the loss depends on the frequency alone (not the phase or the amplitude), so it is
   * measured once, on unit tones at 257 frequencies from 0 to π, and interpolated. The first call
   * measures it (about 20 ms) and then prepares the current curve again.
   */
  faftToneGain(omega: number): number {
    if (!this.#faftGain) {
      const length = this.#exports.faftIntervals() + 1;
      const saved = length > 1 ? Float32Array.from(this.#faftInput.subarray(0, length)) : undefined;
      const table = new Float64Array(257);
      const tone = new Float32Array(2048);
      for (let k = 0; k <= 256; k++) {
        const w = (Math.PI * Math.min(Math.max(k, 2), 254)) / 256;
        for (let n = 0; n < tone.length; n++) tone[n] = Math.sin(w * n + 0.3);
        this.prepareFaft(tone);
        const [re, im] = this.faftValues([w], { hann: true });
        table[k] = 2 * Math.hypot(re!, im!);
      }
      this.#faftGain = table;
      if (saved) this.prepareFaft(saved);
    }
    const x = (Math.min(Math.PI, Math.abs(omega)) / Math.PI) * 256;
    const k = Math.min(255, Math.floor(x));
    return this.#faftGain[k]! + (this.#faftGain[k + 1]! - this.#faftGain[k]!) * (x - k);
  }

  /** Linear amplitude to dBFS with the kernel's −120 dB floor. */
  linearToDb(amplitude: number): number {
    return this.#exports.linearToDb(amplitude);
  }
}
