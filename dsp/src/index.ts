// Zero-copy wrapper around projx-dsp.wasm. Runs unchanged in Node, Electron renderers, AudioWorklets
// and mobile WebViews: it touches only the WebAssembly JS API and typed arrays.

/** Milliseconds for statistics only; AudioWorklet scopes have no `performance` (0 there). */
const clockMs = (): number => (globalThis as { performance?: { now(): number } }).performance?.now() ?? 0;

/** Raw exports of build/projx-dsp.wasm (see assembly/index.ts). Pointers are byte offsets into memory. */
export interface DspExports {
  memory: WebAssembly.Memory;
  linearToDb(amplitude: number): number;
  eqBands(): number;
  eqBandsPtr(): number;
  eqEdgesPtr(): number;
  eqGainsPtr(): number;
  eqInit(channels: number, window: number, upper: number, relativeFloor: number, maxTones: number, reachBins: number, refine: number, edgeCount: number, halfWidth: number, order: number, lookahead: number): number;
  eqInputPtr(): number;
  eqLastTones(channel: number): number;
  eqLatency(): number;
  eqMaxBands(): number;
  eqMaxBlock(): number;
  eqMaxChannels(): number;
  eqOutputPtr(): number;
  eqProcess(channel: number, count: number, writeBands: number): number;
  eqSetGains(): number;
  eqTones(channel: number): number;
  eqTruncationDb(): number;
  eqWindows(channel: number): number;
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
  faftDerivatives(count: number, hann: number, simd: number): number;
  faftDerivativesPtr(): number;
  faftEnergy(hann: number): number;
  faftFit(count: number, reach: number, hann: number, mode: number): number;
  faftFitCount(): number;
  faftFitDegenerate(): number;
  faftFitExplained(): number;
  faftFitPtr(): number;
  faftFitRefined(count: number, reach: number, iterations: number, tolerance: number, hann: number, mode: number): number;
  faftFitResidual(energy: number): number;
  faftFitStride(): number;
  faftFitTruncated(): number;
  faftKernel(nu: number, hann: number, order: number): number;
  faftMaxTones(): number;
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
  faftScan(lower: number, step: number, count: number, density: number, mode: number): number;
  faftValues(count: number, hann: number, simd: number): number;
  faftValuesFast(count: number, hann: number): number;
  faftAtoms32Ptr(): number;
  faftBatchMax(): number;
  faftBatchOmegasPtr(): number;
  faftBatchOutPtr(): number;
  faftRectBatchFast(count: number): number;
  refineStep(reach: number, hann: number, mode: number): number;
  toneAlpha(p: number): number;
  toneBeta(p: number): number;
  toneLargestStep(): number;
  toneMovedPtr(): number;
  toneObserved(p: number): number;
  toneOmega(p: number): number;
  tonePlanned(): number;
  toneSignificance(p: number): number;
  eqReach(): number;
  eqRefine(): number;
  eqRelativeFloor(): number;
  eqSeedsPtr(): number;
  eqToneSlotPtr(): number;
  eqUseToneSlot(on: number): void;
  eqWindowSeeds(): number;
  bankDelaysPtr(): number;
  bankGainsPtr(): number;
  bankInputPtr(): number;
  bankLatency(): number;
  bankMaxCorrection(): number;
  bankOutputPtr(): number;
  bankProcess(): void;
  bankReset(): void;
  bankRetarget(): number;
  bankSlotFrames(): number;
  meterAnalyze(frames: number): void;
  sidesAdd(signal: number): void;
  sidesInit(low: number, high: number): number;
  sidesSigma(value: number): number;
  sidesSolve(side: number): number;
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
  swl2BytesInPtr(): number;
  swl2BytesOutPtr(): number;
  swl2Copy(from: number, to: number): number;
  swl2DecodeBegin(slot: number, tolerance: number, available: number, final: number): number;
  swl2DecodeConsumed(): number;
  swl2DecodeEnd(): number;
  swl2DecodeRefill(available: number, final: number): number;
  swl2DecodeRun(count: number): number;
  swl2EncodeBegin(slot: number, tolerance: number, exponent: number, cascade: number, effort: number): number;
  swl2EncodeBlock(count: number): number;
  swl2EncodeBytes(): number;
  swl2EncodeDrained(taken: number): number;
  swl2EncodeEnd(): number;
  swl2InBytes(): number;
  swl2MaxBlock(): number;
  swl2MaxSlots(): number;
  swl2OutBytes(): number;
  swl2Reset(slot: number): number;
  swl2SamplesInPtr(): number;
  swl2SamplesOutPtr(): number;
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

/**
 * One jointly fitted tone of a FAFT window (sinwhisky.rs `Component`): `amplitude·cos(ω·u + phase)` with
 * u = t − T/2 in samples from the window centre. `re`/`im` are its own normalized height (phase origin at
 * the window start; a unit tone reads 0.5), with its neighbours' leakage removed; `observedRe`/`observedIm`
 * the transform there. `significance` is the amplitude-equivalent of the energy this tone alone explains.
 */
export interface FaftComponent {
  omega: number;
  re: number;
  im: number;
  observedRe: number;
  observedIm: number;
  significance: number;
  amplitude: number;
  phase: number;
}

/** A joint tone fit (sinwhisky.rs `SpectralFit`): components ascending in frequency. */
export interface FaftFit {
  components: FaftComponent[];
  /** Atoms dropped as numerically dependent (a sine atom at DC, duplicates). */
  degenerate: number;
  /** Whether the band (`reach`, or 64 neighbours) truncated the Gram matrix. */
  truncated: boolean;
  /** With `energy`: the window's weighted curve energy, the residual energy, and the bound sqrt(residual/W) on the residual spectrum at every real frequency. */
  energy?: number;
  residualEnergy?: number;
  bound?: number;
}

/** What `Dsp.faftFit` does (sinwhisky.rs `fit_banded` and `fit_refined`). */
export interface FaftFitOptions {
  /** Gram entries kept for tones at most this many resolutions 2π/T apart (default 16; Infinity: dense). */
  reachBins?: number;
  /** Newton refinement rounds of the frequencies (default 0: fit at the given frequencies). */
  refine?: number;
  /** Refinement stops when no frequency moves more than this, rad/sample (default 1e-4 resolution). */
  tolerance?: number;
  hann?: boolean;
  /** Two f64 lanes per instruction (default true). */
  simd?: boolean;
  /**
   * Four f32 lanes per instruction (about 1e-6 of the largest value), refinement from differences of
   * values instead of the exact derivatives: the equalizer's path (default false).
   */
  fast?: boolean;
  /** Also compute the curve energy, the residual and its bound (one quadrature of the window). */
  energy?: boolean;
}

/**
 * The component equalizer (assembly/eq.ts; sinwhisky.rs `bands`): band edges and how tones and the
 * residual are divided. Frequencies are radians per sample.
 */
export interface EqualizerOptions {
  /** Channels with their own state, 1 or 2 (default 1). */
  channels?: number;
  /** Band edges, strictly increasing in (0, π], at most 5 (6 bands). */
  edges: number[];
  /** Hann window T, a power of two 256–2048 (default 2048; the hop is T/2). */
  window?: number;
  /** Highest fitted tone (default 2π·6000/44100, sinwhisky.rs's experiments' 6 kHz at 44.1 kHz). */
  upper?: number;
  /** Seeds and tones under this share of the strongest are dropped (default 0.01). */
  relativeFloor?: number;
  /** Most tones per window, 0–256 (default 64; 0: no tones, the residual crossover alone). */
  maxTones?: number;
  /** Reach of the banded fit in resolutions 2π/T (default 16). */
  reachBins?: number;
  /** Newton rounds refining the frequencies, 0–8 (default 1). */
  refine?: number;
  /** 0: each tone whole to its band (brick wall, default); else a raised cosine of this half width. */
  crossoverHalfWidth?: number;
  /** Residual Butterworth order 1–8 (default 4; zero-phase gives 1/(1 + (ω/edge)^(2·order))). */
  order?: number;
  /** 0: causal residual filters; 1–3: zero-phase, the backward pass this many hops ahead (default 2). */
  lookahead?: number;
}

/**
 * One window's FAFT values a batch fit needs: rectangular, unnormalized, window-start origin, at
 * `omegas` (rad/sample) of window `window` (the batch's index).
 */
export interface FaftBatchRequest {
  window: number;
  omegas: Float64Array;
}

/**
 * Evaluates every request of a round, (re, im) per frequency, in request order: in WebAssembly
 * (`Dsp.faftBatchValuesWasm`, the stream's own values) or many windows at once on the GPU
 * (`FaftGpu.batchValues`, projx-dsp/gpu).
 */
export type FaftBatchEvaluator = ((requests: readonly FaftBatchRequest[], windows: EqualizerBatchWindows) => Promise<Float64Array[]> | Float64Array[])
  & { needsAtoms?: boolean };

/** A batch's windows: each one's curve (T + 3 samples) and, for an evaluator that `needsAtoms`, its rotations. */
export interface EqualizerBatchWindows {
  /** Curves, T + 3 samples each, one of context on each side; null for a window with nothing to fit. */
  curves: Array<Float32Array | null>;
  /**
   * Every fitted window's prepared rotations as the fast path reads them (f32, `stride` per interval,
   * `intervals` per window), one after the other; `offsets[w]` is window w's first f32, −1 where nothing
   * is fitted. Empty unless the evaluator `needsAtoms`.
   */
  atoms: Float32Array;
  offsets: Int32Array;
  stride: number;
  intervals: number;
}

/** What `equalizeBatch` did: windows, value rounds and requests, and the time spent evaluating values. */
export interface EqualizerBatchStats {
  windows: number;
  fitted: number;
  rounds: number;
  values: number;
  /** Milliseconds: preparing the windows and their seeds, evaluating values, the fits' steps, and the stream (synthesis and residual filters). */
  seedsMs: number;
  evaluateMs: number;
  fitMs: number;
  streamMs: number;
  totalMs: number;
}

/** The fixed views of a configured equalizer (valid for the instance's lifetime). */
export interface EqualizerViews {
  /** Samples of delay from input to output. */
  latency: number;
  bands: number;
  /** Write up to `input.length` samples here, then call `eqProcess`. */
  input: Float32Array;
  output: Float32Array;
  /** Band b's track at bands[b] (the delayed input is their sum). */
  bandTracks: Float32Array[];
  /** 20·log10 of the zero-phase pass's truncation at the slowest pole (0 when causal). */
  truncationDb: number;
}

/** SWL2 stereo modes (docs/SWL2.md §1 in sinwhisky.rs): how a lossless stereo segment's two channels are coded. */
export const SWL2_STEREO = ['independent', 'left/side', 'side/right', 'mid/side'] as const;

/** What `Dsp.encodeSwl2` does (sinwhisky.rs `encode_auto` without gradient or anchor layers). */
export interface Swl2Options {
  /** Largest error at every decoded sample, 0 (lossless) to 2²⁰ (default 0). */
  tolerance?: number;
  /** Segments of 2^S frames, S in 12..24, or 0 for one segment (default 0). */
  segmentExponent?: number;
  /** Every `keyInterval`-th segment is a key (decoding can start there); 0: only the first (default 0). */
  keyInterval?: number;
  /** The LMS cascade after the LPC (default true). */
  cascade?: boolean;
  /** 'full': sinwhisky.rs's per-block search; 'fast': two LPC orders sized, one cascade run per block. */
  effort?: 'full' | 'fast';
  /** Walk the block exponent from 13 (12 without the cascade) while it pays (default true); else `blockExponent`. */
  blockSearch?: boolean;
  blockExponent?: number;
  /** Lossless stereo: choose the cheapest of the four modes per segment (default true). */
  stereoSearch?: boolean;
}

/** A coded SWL2 stream and what its decoder will return. */
export interface Swl2Encoded {
  bytes: Uint8Array;
  decoded: Int32Array[];
  segments: Array<{ key: boolean; stereo: (typeof SWL2_STEREO)[number]; blockExponents: number[]; bytes: number }>;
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
      throw new Error('projx-dsp: WebAssembly abort');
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
   * Starts timing a stereo program's two sides over bins lowBin..highBin of the configured cross-correlation
   * (PROTOCOL §11.2; at most 1,024 bins).
   */
  sidesReset(lowBin: number, highBin: number): void {
    if (!this.#exports.sidesInit(lowBin, highBin)) throw new RangeError('invalid band for the configured cross-correlation size');
  }

  /** Adds one block: what the left and right loudspeakers play, and the recording from when they are expected. */
  sidesAdd(left: Float32Array, right: Float32Array, capture: Float32Array): void {
    const size = this.#exports.xcorrSize();
    if (left.length !== size || right.length !== size || capture.length !== size) throw new RangeError(`a block has ${size} samples`);
    const input = new Float32Array(this.#exports.memory.buffer, this.#exports.xcorrInputPtr(), size);
    [left, right, capture].forEach((samples, signal) => {
      input.set(samples);
      this.#exports.sidesAdd(signal);
    });
  }

  /**
   * Writes one side's arrivals to the cross-correlation output: lag 0 at half its size, and one clean arrival
   * peaks at 1. False when nothing in the band tells this side from the other.
   */
  sidesSolve(side: 'left' | 'right'): boolean {
    return Boolean(this.#exports.sidesSolve(side === 'left' ? 0 : 1));
  }

  /** Standard deviation, in samples, of an arrival of this peak value on the side solved last. */
  sidesSigma(value: number): number {
    return this.#exports.sidesSigma(value);
  }

  /**
   * The speaker's six-band filter (PROTOCOL §9.7): its fixed one-slot `input` and `output` views at 48 kHz and
   * its latency in frames. One stream per instance. `reset` starts it from silence.
   */
  get bandBank(): { input: Float32Array; output: Float32Array; latencyFrames: number } {
    const buffer = this.#exports.memory.buffer, slot = this.#exports.bankSlotFrames();
    return {
      input: new Float32Array(buffer, this.#exports.bankInputPtr(), slot),
      output: new Float32Array(buffer, this.#exports.bankOutputPtr(), slot),
      latencyFrames: this.#exports.bankLatency(),
    };
  }

  bandBankReset(): void {
    this.#exports.bankReset();
  }

  /**
   * Moves the filter to a plan's gains (dB at most 0, or null to mute) and band corrections: at once before any
   * slot, else over 48,000 frames, after a ramp under way. Throws RangeError on controls no plan may carry.
   */
  bandBankRetarget(gainsDb: readonly (number | null)[], delaysNanos: readonly number[] = [0, 0, 0, 0, 0, 0]): void {
    if (gainsDb.length !== 6 || delaysNanos.length !== 6) throw new RangeError('one gain and one correction per band');
    const buffer = this.#exports.memory.buffer;
    new Float64Array(buffer, this.#exports.bankGainsPtr(), 6).set(gainsDb.map((gain) => (gain === null ? 0 : 10 ** (gain / 20))));
    new Int32Array(buffer, this.#exports.bankDelaysPtr(), 6).set(delaysNanos.map((nanos) => Math.round((nanos * 48) / 1e6)));
    if (!this.#exports.bankRetarget()) throw new RangeError('band controls must attenuate and lag at most 3 ms');
  }

  /** Filters the input slot into the output slot. Does not allocate. */
  bandBankProcess(): void {
    this.#exports.bankProcess();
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
   * (applied analytically); `simd` evaluates two frequencies per instruction, and `fast` four, in f32
   * lanes (about 1e-6 of the largest value; at most 682 Hann or 2048 rectangular frequencies: the equalizer's path). Does not
   * allocate beyond the returned subarray.
   */
  faftValues(omegas: ArrayLike<number>, options: { hann?: boolean; simd?: boolean; fast?: boolean } = {}): Float64Array {
    if (omegas.length > this.#faftOmegas.length) throw new RangeError(`at most ${this.#faftOmegas.length} frequencies`);
    this.#faftOmegas.set(omegas);
    const ok = options.fast
      ? this.#exports.faftValuesFast(omegas.length, options.hann ? 1 : 0)
      : this.#exports.faftValues(omegas.length, options.hann ? 1 : 0, options.simd ? 1 : 0);
    if (!ok) throw new RangeError('FAFT not prepared, too many frequencies, or a frequency is not finite');
    return this.#faftOutput.subarray(0, 2 * omegas.length);
  }

  /**
   * Magnitudes on the grid lower + k·step, k < count: a view valid until the next FAFT call. With
   * `density` > 0 the Hann window applies and `step` must be (2π/T)/density (its neighbours are density
   * steps away); 0 is rectangular. `simd`: two f64 lanes (true), scalar (false), or four f32 lanes
   * ('fast', about 1e-6 of the largest value).
   */
  faftScan(lower: number, step: number, count: number, density = 0, simd: boolean | 'fast' = true): Float64Array {
    if (!this.#exports.faftScan(lower, step, count, density, simd === 'fast' ? 2 : simd ? 1 : 0)) throw new RangeError('FAFT not prepared, or the scan exceeds the buffer');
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

  /**
   * Centred normalized F, F′, F″ at each of `omegas` (at most maxFaftTones; sinwhisky.rs
   * `Faft::derivatives`): a view of 6 f64 per frequency (re, im of each), valid until the next FAFT call.
   */
  faftDerivatives(omegas: ArrayLike<number>, options: { hann?: boolean; simd?: boolean } = {}): Float64Array {
    if (omegas.length > this.#exports.faftMaxTones()) throw new RangeError(`at most ${this.#exports.faftMaxTones()} frequencies`);
    this.#faftOmegas.set(omegas);
    if (!this.#exports.faftDerivatives(omegas.length, options.hann === false ? 0 : 1, options.simd === false ? 0 : 1)) throw new RangeError('FAFT not prepared, or a frequency is not finite');
    return new Float64Array(this.#exports.memory.buffer, this.#exports.faftDerivativesPtr(), 6 * omegas.length);
  }

  /**
   * The normalized window kernel K(ν)/W of the prepared window (1 at ν = 0) or its first or second
   * ν-derivative: the shape every tone takes on the continuous axis.
   */
  faftKernel(nu: number, options: { hann?: boolean; order?: number } = {}): number {
    const value = this.#exports.faftKernel(nu, options.hann === false ? 0 : 1, options.order ?? 0);
    if (Number.isNaN(value)) throw new RangeError('FAFT not prepared, or an invalid kernel query');
    return value;
  }

  /**
   * Joint least-squares fit of real tones at `omegas` (finite, nonnegative, distinct; at most
   * maxFaftTones) on the prepared window: the two-way banded solve (assembly/tones.ts), optionally
   * refined by Newton steps on each tone's partial residual. Allocates its result; not for the audio thread.
   */
  faftFit(omegas: ArrayLike<number>, options: FaftFitOptions = {}): FaftFit {
    if (omegas.length > this.#exports.faftMaxTones()) throw new RangeError(`at most ${this.#exports.faftMaxTones()} tones`);
    const duration = this.#exports.faftIntervals();
    const hann = options.hann === false ? 0 : 1;
    const simd = options.fast ? 2 : options.simd === false ? 0 : 1;
    const reach = (options.reachBins ?? 16) * ((2 * Math.PI) / duration);
    this.#faftOmegas.set(omegas);
    const refine = options.refine ?? 0;
    const count = refine > 0
      ? this.#exports.faftFitRefined(omegas.length, reach, refine, options.tolerance ?? 1e-4 * ((2 * Math.PI) / duration), hann, simd)
      : this.#exports.faftFit(omegas.length, reach, hann, simd);
    if (count < 0) throw new RangeError('FAFT not prepared, or invalid fit frequencies or options');
    const stride = this.#exports.faftFitStride();
    const raw = new Float64Array(this.#exports.memory.buffer, this.#exports.faftFitPtr(), count * stride);
    const components: FaftComponent[] = [];
    for (let k = 0; k < count; k++) {
      const [omega, re, im, observedRe, observedIm, significance] = raw.subarray(k * stride, k * stride + 6) as unknown as number[] as [number, number, number, number, number, number];
      // Centred: c·e^{iωT/2}; the tone is 2|c|·cos(ωu + arg c).
      const turn = omega! * 0.5 * duration;
      const cre = re * Math.cos(turn) - im * Math.sin(turn);
      const cim = re * Math.sin(turn) + im * Math.cos(turn);
      components.push({ omega, re, im, observedRe, observedIm, significance, amplitude: 2 * Math.hypot(cre, cim), phase: Math.atan2(cim, cre) });
    }
    const fit: FaftFit = { components, degenerate: this.#exports.faftFitDegenerate(), truncated: this.#exports.faftFitTruncated() !== 0 };
    if (options.energy) {
      fit.energy = this.#exports.faftEnergy(hann);
      fit.residualEnergy = this.#exports.faftFitResidual(fit.energy);
      fit.bound = Math.sqrt(fit.residualEnergy / (hann ? duration / 2 : duration));
    }
    return fit;
  }

  get maxFaftTones(): number {
    return this.#exports.faftMaxTones();
  }

  // ---- the component equalizer (assembly/eq.ts) ----------------------------------------------------

  /** Configures the equalizer, clears its channels and returns its fixed views. Gains start at 1. */
  configureEqualizer(options: EqualizerOptions): EqualizerViews {
    const e = this.#exports;
    const edges = new Float64Array(e.memory.buffer, e.eqEdgesPtr(), e.eqMaxBands() - 1);
    if (options.edges.length > edges.length) throw new RangeError(`at most ${edges.length} edges`);
    edges.set(options.edges);
    const latency = e.eqInit(
      options.channels ?? 1, options.window ?? 2048, options.upper ?? (2 * Math.PI * 6000) / 44_100,
      options.relativeFloor ?? 0.01, options.maxTones ?? 64, options.reachBins ?? 16, options.refine ?? 1,
      options.edges.length, options.crossoverHalfWidth ?? 0, options.order ?? 4, options.lookahead ?? 2,
    );
    if (latency < 0) throw new RangeError('invalid equalizer options');
    const block = e.eqMaxBlock();
    const bands = e.eqBands();
    return {
      latency,
      bands,
      input: new Float32Array(e.memory.buffer, e.eqInputPtr(), block),
      output: new Float32Array(e.memory.buffer, e.eqOutputPtr(), block),
      bandTracks: Array.from({ length: bands }, (_, b) => new Float32Array(e.memory.buffer, e.eqBandsPtr() + 4 * b * block, block)),
      truncationDb: e.eqTruncationDb(),
    };
  }

  /** Band gains (linear), ramped over the next output block. Does not allocate. */
  setEqualizerGains(gains: ArrayLike<number>): void {
    const view = new Float64Array(this.#exports.memory.buffer, this.#exports.eqGainsPtr(), this.#exports.eqMaxBands());
    if (gains.length !== this.#exports.eqBands()) throw new RangeError(`${this.#exports.eqBands()} gains`);
    view.set(gains);
    if (!this.#exports.eqSetGains()) throw new RangeError('equalizer not configured, or a gain is not finite');
  }

  /**
   * Processes `count` samples of `channel` already written to the input view: the output view (and,
   * with `bands`, the band views) receive as many, `latency` late. Real time; does not allocate.
   */
  processEqualizer(channel: number, count: number, bands = false): void {
    if (this.#exports.eqProcess(channel, count, bands ? 1 : 0) < 0) throw new RangeError('equalizer not configured, or an invalid channel or count');
  }

  /** Statistics of a channel: windows fitted, tones in total and in the last window. */
  equalizerStats(channel: number): { windows: number; tones: number; lastTones: number } {
    return { windows: this.#exports.eqWindows(channel), tones: this.#exports.eqTones(channel), lastTones: this.#exports.eqLastTones(channel) };
  }

  /**
   * A whole mono signal through a freshly configured equalizer (offline, allocates): the equalized signal
   * and its bands, latency removed (the input is followed by `latency` zeros so its end comes out).
   */
  equalize(signal: ArrayLike<number>, options: EqualizerOptions, gains?: ArrayLike<number>): { output: Float32Array; bands: Float32Array[]; latency: number } {
    const views = this.configureEqualizer({ ...options, channels: 1 });
    if (gains) this.setEqualizerGains(gains);
    const total = signal.length + views.latency;
    const output = new Float32Array(total);
    const bands = Array.from({ length: views.bands }, () => new Float32Array(total));
    const block = views.input.length;
    for (let at = 0; at < total; at += block) {
      const count = Math.min(block, total - at);
      for (let i = 0; i < count; i++) views.input[i] = at + i < signal.length ? signal[at + i]! : 0;
      this.processEqualizer(0, count, true);
      output.set(views.output.subarray(0, count), at);
      bands.forEach((band, b) => band.set(views.bandTracks[b]!.subarray(0, count), at));
    }
    return { output: output.subarray(views.latency), bands: bands.map((b) => b.subarray(views.latency)), latency: views.latency };
  }

  /**
   * `equalize` with every window's tone fit batched (offline or over a buffer, allocates): the windows'
   * seeds first, then the fit's steps (the seeds' fit, the significance prune, refinement, the DC snap,
   * exactly as the stream's `analyse`) round by round across all windows, each round's FAFT values from
   * `evaluate` at once; then the stream's synthesis and residual filters with those tones. With the
   * default WebAssembly evaluator the result is the stream's, bit for bit; with the GPU's
   * (projx-dsp/gpu `FaftGpu.batchEvaluator`) the values are f32 throughout (about 1e-6).
   */
  async equalizeBatch(
    signal: ArrayLike<number>,
    options: EqualizerOptions,
    gains?: ArrayLike<number>,
    evaluate: FaftBatchEvaluator = (requests, windows) => this.faftBatchValuesWasm(requests, windows),
  ): Promise<{ output: Float32Array; bands: Float32Array[]; latency: number; stats: EqualizerBatchStats }> {
    const started = clockMs();
    const e = this.#exports;
    const views = this.configureEqualizer({ ...options, channels: 1 });
    if (gains) this.setEqualizerGains(gains);
    const T = options.window ?? 2048;
    const H = T / 2;
    const total = signal.length + views.latency;
    // The stream's input: f32, non-finite samples as 0, then zeros.
    const x = new Float32Array(total + T + 4);
    for (let i = 0; i < signal.length; i++) {
      const v = Math.fround(signal[i]!);
      x[i] = Number.isFinite(v) ? v : 0;
    }
    // The stream runs hop k once (k + 1)H + 2 samples have arrived.
    const hops = Math.max(0, Math.floor((total - 2) / H));
    const memory = () => e.memory.buffer;
    const curveView = () => new Float32Array(memory(), e.faftInputPtr(), T + 3);
    const stride = e.faftAtomStride();
    const needsAtoms = evaluate.needsAtoms === true;
    const windows: EqualizerBatchWindows = {
      curves: [], atoms: new Float32Array(0), offsets: new Int32Array(hops).fill(-1), stride, intervals: T,
    };
    const atomChunks: Float32Array[] = [];
    let atomsUsed = 0;
    const seedsOf: Float64Array[] = [];
    for (let k = 0; k < hops; k++) {
      const start = (k - 1) * H;
      const curve = new Float32Array(T + 3);
      for (let i = 0; i < T + 3; i++) {
        const t = start - 1 + i;
        curve[i] = t >= 0 ? x[t]! : 0;
      }
      curveView().set(curve);
      const count = e.eqWindowSeeds();
      if (count <= 0) {
        windows.curves.push(null);
        seedsOf.push(new Float64Array(0));
        continue;
      }
      windows.curves.push(curve);
      if (needsAtoms) {
        atomChunks.push(new Float32Array(memory(), e.faftAtoms32Ptr(), T * stride).slice());
        windows.offsets[k] = atomsUsed;
        atomsUsed += T * stride;
      }
      seedsOf.push(new Float64Array(memory(), e.eqSeedsPtr(), count).slice());
    }
    if (needsAtoms) {
      windows.atoms = new Float32Array(atomsUsed);
      let at = 0;
      for (const chunk of atomChunks) {
        windows.atoms.set(chunk, at);
        at += chunk.length;
      }
    }
    const seedsMs = clockMs() - started;
    // The fit's steps per window, as generators that yield the values each step needs.
    const PLAN = 3;
    const EXTERNAL = 4;
    const reach = e.eqReach();
    const rounds = e.eqRefine();
    const relativeFloor = e.eqRelativeFloor();
    const resolution = (2 * Math.PI) / T;
    const tolerance = 1e-4 * resolution;
    const omegasIn = () => new Float64Array(memory(), e.faftOmegasPtr(), e.faftMaxQueries());
    const batchOmegas = () => new Float64Array(memory(), e.faftBatchOmegasPtr(), e.faftBatchMax());
    const batchOut = () => new Float64Array(memory(), e.faftBatchOutPtr(), 2 * e.faftBatchMax());
    const fit = (list: Float64Array, mode: number) => {
      omegasIn().set(list);
      return e.faftFit(list.length, reach, 1, mode);
    };
    type Step = Generator<FaftBatchRequest, { n: number; values: Float64Array }, Float64Array>;
    function* fitStep(window: number, list: Float64Array): Step {
      fit(list, PLAN);
      const values = yield { window, omegas: batchOmegas().slice(0, e.tonePlanned()) };
      batchOut().set(values);
      return { n: fit(list, EXTERNAL), values };
    }
    function* pipeline(window: number, seeds: Float64Array): Generator<FaftBatchRequest, Float64Array, Float64Array> {
      let step = yield* fitStep(window, seeds);
      let n = step.n;
      let current = seeds;
      let values = step.values;
      if (n <= 0) return new Float64Array(0);
      let loudest = 0;
      for (let p = 0; p < n; p++) loudest = Math.max(loudest, e.toneObserved(p));
      const floor = relativeFloor * loudest;
      const keptList: number[] = [];
      for (let p = 0; p < n; p++) if (e.toneSignificance(p) >= floor) keptList.push(e.toneOmega(p));
      if (keptList.length === 0) return new Float64Array(0);
      const kept = Float64Array.from(keptList);
      if (rounds > 0) {
        step = yield* fitStep(window, kept);
        n = step.n;
        current = kept;
        values = step.values;
        for (let round = 0; n > 0 && round < rounds; round++) {
          e.refineStep(reach, 1, PLAN);
          const differences = yield { window, omegas: batchOmegas().slice(0, e.tonePlanned()) };
          // Other windows fitted meanwhile: this one's fit again, from its own values.
          batchOut().set(values);
          fit(current, EXTERNAL);
          batchOut().set(differences);
          const distinct = e.refineStep(reach, 1, EXTERNAL);
          const largest = e.toneLargestStep();
          const moved = new Float64Array(memory(), e.toneMovedPtr(), distinct).slice();
          step = yield* fitStep(window, moved);
          n = step.n;
          current = moved;
          values = step.values;
          if (n <= 0 || largest <= tolerance) break;
        }
      } else if (kept.length < n) {
        step = yield* fitStep(window, kept);
        n = step.n;
        current = kept;
        values = step.values;
      }
      if (n <= 0) return new Float64Array(0);
      // The DC snap: a tone under half a resolution goes to 0, then a refit.
      let snap = false;
      for (let p = 0; p < n; p++) {
        const w = e.toneOmega(p);
        if (w > 0 && w < 0.5 * resolution) snap = true;
      }
      if (snap) {
        const snapped: number[] = [];
        for (let p = 0; p < n; p++) {
          const w = e.toneOmega(p) < 0.5 * resolution ? 0 : e.toneOmega(p);
          if (snapped.length > 0 && snapped[snapped.length - 1] === w) continue;
          snapped.push(w);
        }
        step = yield* fitStep(window, Float64Array.from(snapped));
        n = step.n;
        if (n <= 0) return new Float64Array(0);
      }
      void current;
      const tones = new Float64Array(1 + 3 * n);
      tones[0] = n;
      for (let p = 0; p < n; p++) {
        tones[1 + 3 * p] = e.toneOmega(p);
        tones[2 + 3 * p] = e.toneAlpha(p);
        tones[3 + 3 * p] = e.toneBeta(p);
      }
      return tones;
    }
    const toneTable: Float64Array[] = seedsOf.map(() => new Float64Array(1));
    const running = new Map<number, { generator: Generator<FaftBatchRequest, Float64Array, Float64Array>; request: FaftBatchRequest }>();
    seedsOf.forEach((seeds, window) => {
      if (seeds.length === 0) return;
      const generator = pipeline(window, seeds);
      const first = generator.next(new Float64Array(0));
      if (first.done) toneTable[window] = first.value;
      else running.set(window, { generator, request: first.value });
    });
    const stats: EqualizerBatchStats = { windows: hops, fitted: running.size, rounds: 0, values: 0, seedsMs, evaluateMs: 0, fitMs: 0, streamMs: 0, totalMs: 0 };
    const fitStarted = clockMs();
    while (running.size > 0) {
      const entries = [...running];
      const requests = entries.map(([, entry]) => entry.request);
      const before = clockMs();
      const results = await evaluate(requests, windows);
      stats.evaluateMs += clockMs() - before;
      stats.rounds++;
      stats.values += requests.reduce((sum, request) => sum + request.omegas.length, 0);
      entries.forEach(([window, entry], index) => {
        const next = entry.generator.next(results[index]!);
        if (next.done) {
          toneTable[window] = next.value;
          running.delete(window);
        } else {
          entry.request = next.value;
        }
      });
    }
    stats.fitMs = clockMs() - fitStarted - stats.evaluateMs;
    const streamStarted = clockMs();
    // The stream, with each window's tones from the table: blocks end where a hop starts, so the slot
    // holds that hop's tones when it runs.
    const slot = () => new Float64Array(memory(), e.eqToneSlotPtr(), 1 + 3 * e.faftMaxTones());
    e.eqUseToneSlot(1);
    try {
      const output = new Float32Array(total);
      const bands = Array.from({ length: views.bands }, () => new Float32Array(total));
      let at = 0;
      for (let k = 0; at < total; k++) {
        // Hop k runs on sample (k + 1)H + 2; a block ends there (or at the end).
        const trigger = (k + 1) * H + 2;
        const end = Math.min(total, trigger, at + views.input.length);
        if (k < hops) slot().set(toneTable[k]!.length > 0 ? toneTable[k]! : [0]);
        for (let from = at; from < end; ) {
          const count = Math.min(views.input.length, end - from);
          views.input.set(x.subarray(from, from + count));
          this.processEqualizer(0, count, true);
          output.set(views.output.subarray(0, count), from);
          bands.forEach((band, b) => band.set(views.bandTracks[b]!.subarray(0, count), from));
          from += count;
        }
        at = end;
        if (end < trigger) k--; // the block was cut by its size: the same hop is still ahead
      }
      stats.streamMs = clockMs() - streamStarted;
      stats.totalMs = clockMs() - started;
      return { output: output.subarray(views.latency), bands: bands.map((b) => b.subarray(views.latency)), latency: views.latency, stats };
    } finally {
      e.eqUseToneSlot(0);
    }
  }

  /**
   * The batch fit's values in WebAssembly, window by window: the stream's own FAST values (four f32
   * lanes), so `equalizeBatch` with it equals `equalize` exactly. Re-prepares each window from its curve.
   */
  faftBatchValuesWasm(requests: readonly FaftBatchRequest[], windows: EqualizerBatchWindows): Float64Array[] {
    const e = this.#exports;
    const memory = () => e.memory.buffer;
    let prepared = -1;
    return requests.map((request) => {
      if (request.window !== prepared) {
        new Float32Array(memory(), e.faftInputPtr(), windows.intervals + 3).set(windows.curves[request.window]!);
        if (e.eqWindowSeeds() <= 0) throw new Error(`window ${request.window} has nothing to fit`);
        prepared = request.window;
      }
      const count = request.omegas.length;
      new Float64Array(memory(), e.faftBatchOmegasPtr(), count).set(request.omegas);
      if (!e.faftRectBatchFast(count)) throw new RangeError('FAFT batch: bad count');
      return new Float64Array(memory(), e.faftBatchOutPtr(), 2 * count).slice();
    });
  }

  // ---- SWL2 (assembly/swl2.ts; sinwhisky.rs src/layered, docs/SWL2.md) ---------------------------

  /** One correction chunk of `x` from `slot`'s state (left in the slot): its payload and reconstruction. */
  #swl2Chunk(slot: number, x: Int32Array, tolerance: number, exponent: number, cascade: boolean, effort: number): { payload: Uint8Array; decoded: Int32Array } {
    const e = this.#exports;
    if (!e.swl2EncodeBegin(slot, tolerance, exponent, cascade ? 1 : 0, effort)) throw new RangeError('invalid SWL2 chunk settings');
    const memory = () => e.memory.buffer;
    const block = 1 << exponent;
    const parts: Uint8Array[] = [];
    let length = 0;
    const decoded = new Int32Array(x.length);
    const input = new Int32Array(memory(), e.swl2SamplesInPtr(), e.swl2MaxBlock());
    const output = new Int32Array(memory(), e.swl2SamplesOutPtr(), e.swl2MaxBlock());
    const drain = () => {
      const bytes = e.swl2EncodeBytes();
      const keep = 8; // the coder's tail may still be changed by a carry; leave a few bytes
      if (bytes > 65536) {
        const take = bytes - keep;
        parts.push(new Uint8Array(memory(), e.swl2BytesOutPtr(), take).slice());
        length += take;
        e.swl2EncodeDrained(take);
      }
    };
    for (let at = 0; at < x.length; at += block) {
      const count = Math.min(block, x.length - at);
      input.set(x.subarray(at, at + count));
      if (e.swl2EncodeBlock(count) < 0) throw new RangeError('SWL2 block failed');
      decoded.set(output.subarray(0, count), at);
      drain();
    }
    const tail = e.swl2EncodeEnd();
    parts.push(new Uint8Array(memory(), e.swl2BytesOutPtr(), tail).slice());
    length += tail;
    const payload = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      payload.set(part, offset);
      offset += part.length;
    }
    return { payload, decoded };
  }

  /**
   * Encodes integer channels (1–6, equal lengths, |sample| < 2²³) as an SWL2 version 4 stream that
   * sinwhisky.rs decodes: correction chunks only, chosen segment by segment as its `encode_auto` does
   * (stereo mode, then the block size) from the state the previous segment left. Allocates; not for the
   * audio thread.
   */
  encodeSwl2(channels: ArrayLike<number>[], options: Swl2Options = {}): Swl2Encoded {
    const e = this.#exports;
    const C = channels.length;
    const N = channels[0]?.length ?? 0;
    const tolerance = options.tolerance ?? 0;
    const exponent = options.segmentExponent ?? 0;
    const cascade = options.cascade ?? true;
    const effort = options.effort === 'fast' ? 0 : 1;
    if (C < 1 || C > e.swl2MaxSlots() - 2 || N < 1 || N > 1 << 28 || channels.some((c) => c.length !== N)) throw new RangeError('SWL2: 1 to 6 channels of equal, nonzero length');
    if (!(tolerance >= 0 && tolerance <= 1 << 20 && Number.isInteger(tolerance))) throw new RangeError('SWL2 tolerance');
    if (exponent !== 0 && !(exponent >= 12 && exponent <= 24)) throw new RangeError('SWL2 segment exponent');
    const source = channels.map((c) => {
      const v = Int32Array.from(c);
      if (v.some((s) => Math.abs(s) >= 1 << 23)) throw new RangeError('SWL2 samples must be under 2^23');
      return v;
    });
    const centre = options.blockSearch === false ? (options.blockExponent ?? (cascade ? 13 : 12)) : cascade ? 13 : 12;
    const size = exponent === 0 ? N : 1 << exponent;
    const header = new Uint8Array(16);
    header.set([0x53, 0x57, 0x4c, 0x32, 4, C, exponent, 0]);
    new DataView(header.buffer).setUint32(8, N, true);
    new DataView(header.buffer).setUint32(12, tolerance, true);
    const records: Uint8Array[] = [header];
    const decoded = source.map(() => new Int32Array(N));
    const segments: Swl2Encoded['segments'] = [];
    const chunkBytes = (payload: Uint8Array) => 1 + 5 + payload.length;
    for (let index = 0, start = 0; start < N; index++, start += size) {
      const end = Math.min(N, start + size);
      const key = index === 0 || ((options.keyInterval ?? 0) > 0 && index % options.keyInterval! === 0);
      if (key) for (let c = 0; c < C; c++) e.swl2Reset(c);
      const part = source.map((c) => c.subarray(start, end));
      // Slots: 0..C−1 hold the inherited states; trials go to the others (correction states are copied).
      const code = (slot: number, from: number, x: Int32Array, exp: number) => {
        e.swl2Copy(from, slot);
        return this.#swl2Chunk(slot, x, tolerance, exp, cascade, effort);
      };
      const walk = (c: number, x: Int32Array, bestSlot: number, trialSlot: number, first: { payload: Uint8Array; decoded: Int32Array }) => {
        let best = { ...first, exponent: centre };
        if (options.blockSearch === false) return best;
        // Block size: one step either way, then onwards while it pays (encode_auto).
        for (const direction of [-1, 1]) {
          for (let exp = centre + direction; exp >= 8 && exp <= 15; exp += direction) {
            const before = best.exponent;
            const trial = code(trialSlot, c, x, exp);
            if (chunkBytes(trial.payload) < chunkBytes(best.payload)) {
              best = { ...trial, exponent: exp };
              e.swl2Copy(trialSlot, bestSlot);
            }
            if (best.exponent === before) break;
          }
        }
        return best;
      };
      let stereo = 0;
      const chosen: Array<{ payload: Uint8Array; decoded: Int32Array; exponent: number }> = [];
      if (C === 2 && tolerance === 0 && options.stereoSearch !== false) {
        // The cheapest pair among the four signals coded plainly, each from its channel's state.
        const [l, r] = part as [Int32Array, Int32Array];
        const side = l.map((v, i) => v - r[i]!);
        const mid = l.map((v, i) => (v + r[i]!) >> 1);
        const trials = [code(2, 0, l, centre), code(3, 1, r, centre), code(4, 0, side, centre), code(5, 1, side, centre), code(6, 0, mid, centre)];
        const pairs = [[0, 1], [0, 3], [2, 1], [4, 3]] as const;
        const costs = pairs.map(([a, b]) => chunkBytes(trials[a]!.payload) + chunkBytes(trials[b]!.payload));
        stereo = costs.indexOf(Math.min(...costs));
        const signals = [[l, r], [l, side], [side, r], [mid, side]][stereo]!;
        const [a, b] = pairs[stereo]!;
        chosen.push(walk(0, signals[0]!, 2 + a, 7, trials[a]!), walk(1, signals[1]!, 2 + b, 7, trials[b]!));
        e.swl2Copy(2 + a, 0);
        e.swl2Copy(2 + b, 1);
      } else {
        for (let c = 0; c < C; c++) {
          const plain = code(C, c, part[c]!, centre);
          chosen.push(walk(c, part[c]!, C, C + 1, plain));
          e.swl2Copy(C, c);
        }
      }
      const bodyLength = 1 + chosen.reduce((sum, ch) => sum + chunkBytes(ch.payload), 0);
      const record = new Uint8Array(4 + bodyLength);
      const view = new DataView(record.buffer);
      view.setUint32(0, bodyLength, true);
      record[4] = (key ? 1 : 0) | (stereo << 1);
      let at = 5;
      for (const ch of chosen) {
        record[at] = 1;
        record[at + 1] = 3;
        view.setUint32(at + 2, ch.payload.length, true);
        record.set(ch.payload, at + 6);
        at += 6 + ch.payload.length;
      }
      records.push(record);
      const restored = this.#swl2Inverse(chosen.map((ch) => ch.decoded), stereo);
      restored.forEach((ch, c) => decoded[c]!.set(ch, start));
      segments.push({ key, stereo: SWL2_STEREO[stereo]!, blockExponents: chosen.map((ch) => ch.exponent), bytes: record.length });
    }
    const bytes = new Uint8Array(records.reduce((sum, r) => sum + r.length, 0));
    let offset = 0;
    for (const r of records) {
      bytes.set(r, offset);
      offset += r.length;
    }
    return { bytes, decoded, segments };
  }

  /** Coded channels to left and right (docs/SWL2.md §1), clamped to ±2²³. */
  #swl2Inverse(coded: Int32Array[], stereo: number): Int32Array[] {
    const clamp = (v: number) => Math.max(-(1 << 23), Math.min(1 << 23, v));
    if (stereo === 0 || coded.length !== 2) return coded.map((c) => c.map(clamp));
    const [a, b] = coded as [Int32Array, Int32Array];
    const l = new Int32Array(a.length);
    const r = new Int32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      if (stereo === 1) {
        l[i] = a[i]!;
        r[i] = a[i]! - b[i]!;
      } else if (stereo === 2) {
        l[i] = a[i]! + b[i]!;
        r[i] = b[i]!;
      } else {
        const mid = (a[i]! * 2) | (b[i]! & 1);
        l[i] = (mid + b[i]!) >> 1;
        r[i] = (mid - b[i]!) >> 1;
      }
      l[i] = clamp(l[i]!);
      r[i] = clamp(r[i]!);
    }
    return [l, r];
  }

  /**
   * Decodes an SWL2 version 4 stream of correction chunks (from encodeSwl2 or sinwhisky.rs; streams with
   * gradient or anchor chunks are rejected) from segment `first` on, which must be a key. Allocates.
   */
  decodeSwl2(bytes: Uint8Array, first = 0): Int32Array[] {
    const e = this.#exports;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const corrupt = () => new RangeError('SWL2 stream is corrupt or unsupported');
    if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'SWL2' || bytes[4] !== 4) throw corrupt();
    const C = bytes[5]!;
    const exponent = bytes[6]!;
    const N = view.getUint32(8, true);
    const tolerance = view.getUint32(12, true);
    if (C < 1 || C > Math.min(8, e.swl2MaxSlots()) || N < 1 || N > 1 << 28 || tolerance > 1 << 20 || (exponent !== 0 && (exponent < 12 || exponent > 24))) throw corrupt();
    const size = exponent === 0 ? N : 2 ** exponent;
    const segmentCount = Math.ceil(N / size);
    if (first < 0 || first >= segmentCount) throw new RangeError('SWL2 segment');
    let at = 16;
    for (let s = 0; s < first; s++) {
      if (at + 4 > bytes.length) throw corrupt();
      at += 4 + view.getUint32(at, true);
    }
    const out = Array.from({ length: C }, () => new Int32Array(N - first * size));
    const window = new Uint8Array(e.memory.buffer, e.swl2BytesInPtr(), e.swl2InBytes());
    const samples = () => new Int32Array(e.memory.buffer, e.swl2SamplesOutPtr(), e.swl2MaxBlock());
    for (let index = first; index < segmentCount; index++) {
      if (at + 5 > bytes.length) throw corrupt();
      const length = view.getUint32(at, true);
      const end = at + 4 + length;
      if (end > bytes.length) throw corrupt();
      const flags = bytes[at + 4]!;
      const key = (flags & 1) === 1;
      const stereo = (flags >> 1) & 3;
      if (flags >> 3 !== 0 || (index === 0 && !key) || (index === first && !key) || (stereo !== 0 && (C !== 2 || tolerance !== 0))) throw corrupt();
      if (key) for (let c = 0; c < C; c++) e.swl2Reset(c);
      const frames = Math.min(size, N - index * size);
      let p = at + 5;
      const coded: Int32Array[] = [];
      for (let c = 0; c < C; c++) {
        if (p + 6 > end || bytes[p] !== 1 || bytes[p + 1] !== 3) throw corrupt();
        const payloadLength = view.getUint32(p + 2, true);
        const payload = bytes.subarray(p + 6, p + 6 + payloadLength);
        if (p + 6 + payloadLength > end) throw corrupt();
        p += 6 + payloadLength;
        // The payload through the kernel's window, refilled as the decoder consumes it.
        let windowStart = 0;
        let windowLength = Math.min(payload.length, window.length);
        window.set(payload.subarray(0, windowLength));
        if (!e.swl2DecodeBegin(c, tolerance, windowLength, windowLength === payload.length ? 1 : 0)) throw corrupt();
        const channel = new Int32Array(frames);
        let done = 0;
        while (done < frames) {
          const got = e.swl2DecodeRun(Math.min(e.swl2MaxBlock(), frames - done));
          if (got < 0) throw corrupt();
          channel.set(samples().subarray(0, got), done);
          done += got;
          if (done < frames && got < Math.min(e.swl2MaxBlock(), frames - done + got)) {
            if (windowStart + windowLength === payload.length) throw corrupt();
            windowStart += e.swl2DecodeConsumed();
            windowLength = Math.min(window.length, payload.length - windowStart);
            window.set(payload.subarray(windowStart, windowStart + windowLength));
            e.swl2DecodeRefill(windowLength, windowStart + windowLength === payload.length ? 1 : 0);
          }
        }
        e.swl2DecodeEnd();
        coded.push(channel);
      }
      if (p !== end) throw corrupt();
      this.#swl2Inverse(coded, stereo).forEach((ch, c) => out[c]!.set(ch, (index - first) * size));
      at = end;
    }
    if (at !== bytes.length) throw corrupt();
    return out;
  }

  /** Linear amplitude to dBFS with the kernel's −120 dB floor. */
  linearToDb(amplitude: number): number {
    return this.#exports.linearToDb(amplitude);
  }
}
