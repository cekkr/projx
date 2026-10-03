# AppX DSP Kernels — Agent Reference

Scope: everything under `dsp/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

`appx-dsp` holds AppX's **signal-processing kernels**, written once in [AssemblyScript](https://www.assemblyscript.org/) (a TypeScript dialect) and compiled to one small WebAssembly module (`build/appx-dsp.wasm`, about 48 KB, built with WebAssembly SIMD). A zero-copy TypeScript wrapper ([`src/index.ts`](src/index.ts)) loads it, and [`src/gpu.ts`](src/gpu.ts) runs FAFT's dense scans on WebGPU where it exists.

The same module runs in:

- Node, for tests and in the [simulator](../simulator/AGENTS.md), which detects calibration probes with it and reads moving devices' recordings at matching rates.
- The Electron DJ app, in its AudioWorklet (verified end to end).
- The mobile WebViews (**Planned**).
- Natively on mobile through an embedded WebAssembly runtime (**Planned**, needs user approval).

This is the project's "write generic code, compile it for speed" layer.

**Status:**

- **Implemented and tested:**
  - `fftSpectrumDb` (radix-2 FFT, Hann window, dBFS magnitude).
  - The block level meter.
  - Band-limited cross-correlation for calibration probes (`xcorr*`: GCC-PHAT or matched filter, analytic envelope, first-peak search), with a bank of references for coded announces (`xcorrBank*`).
  - Band-limited fractional resampling (`resample*`): reading a block at `start + n·step`, for Doppler- and drift-matched detection (P2P model §53.3) and, later, the §9.6 playback resampler.
  - SinWhisky (`sw*`, **experimental**): R. Cecchini's 2014 circle interpolation, faithful to the recovered original, at any rate, and its circle continued one step as a predictor.
  - SWC (`swc*`, **experimental**): a low-latency program codec built on SinWhisky. [`simulator/CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md) measures it against Opus: Opus needs fewer bits, and SWC is faster with 1 ms-class delay.
  - FAFT (`faft*`): R. Cecchini's Fast Angular Fourier Transform (sinwhisky.rs), the Fourier transform of SinWhisky's circle curve in closed form at any real frequency, with the Hann window applied analytically, Newton-refined continuous peaks with exact derivatives, a scalar and a SIMD path, and a WebGPU scan ([`src/gpu.ts`](src/gpu.ts)) for dense spectra. A tone's frequency comes out to 1e-8 rad/sample or better between any two FFT bins; its amplitude through the curve's known response (`faftToneGain`).
- The cross-correlation, resampling, SinWhisky, SWC, and FAFT kernels' first user is the simulator (FAFT reads its frequency pilot, `simulator/src/calibration/pilot.ts`); no product code calls them yet. The DJ app's smoke test runs FAFT on WebGPU against the WebAssembly reference.
- **Planned** (see [Planned kernels](#planned-kernels)): the transport codec, dynamics processing, and ML.

## Compute tiering (project rule)

Pick the lowest tier that meets the budget, and move up only with a profiler measurement recorded in this file:

1. **WebAssembly kernel here**, scalar code. This is the default for all DSP.
2. **WebAssembly SIMD** (`--enable simd`, `v128`) in the same kernel. Keep the scalar path for tests. The module is built with SIMD enabled (`asconfig.json`), so it needs a runtime with WebAssembly SIMD (Node 24, Chromium, Safari 16.4 and later).
3. **Platform-native acceleration**, only for hot spots proven by the profiler:
   - Electron: WebGPU compute (WGSL), or WebGL where WebGPU is unavailable.
   - iOS: Metal, or Accelerate/vDSP.
   - Android: Vulkan compute, or NDK SIMD.
   - Each native kernel MUST have a WebAssembly reference implementation and a parity test.
4. **Built-in platform codecs and ML runtimes** instead of hand-written kernels:
   - Opus through WebCodecs (Electron), `MediaCodec` (Android), and `AVAudioConverter` (iOS).
   - ONNX Runtime (WebGPU/WASM backends on desktop; Core ML/NNAPI execution providers on mobile).
   - Adding any of these is a dependency decision that needs user approval.

GPU work never runs on the audio rendering thread; its results feed back asynchronously.

Measurements (the reason a kernel is on a tier; re-measure after changing it):

| Kernel | Work | Scalar | SIMD | WebGPU | Where measured |
| --- | --- | --- | --- | --- | --- |
| FAFT dense Hann scan (`faftScan` / `FaftGpu.scan`) | 4095 frequencies × 4095 intervals of a program-like window | 192–195 ms | 124–126 ms (1.55×) | 6–11 ms with uploads and readback over two runs (12–20× SIMD), 1.2e-6 of the strongest off the f64 reference | Node 24 and the DJ app's smoke test (Electron 44, Apple Metal 3), 2026-10-02 |

The SIMD path evaluates two frequencies per instruction and needs one division per arc (the reciprocal of (r − ω)(−r − ω) gives both 1/δ), computing E₀'s series only in a lane that needs it; computing both forms in every lane and returning through memory made it no faster than scalar. Newton refinement (`faftPeaks`) stays scalar f64: it needs exact derivatives, and a peak costs tens of evaluations, not thousands.

## Local Rules

- **Two kinds of TypeScript here:** [`assembly/`](assembly) is AssemblyScript. It uses `i32`/`f32`/`f64`/`usize`, `load`/`store`, and `memory.data`; there is no DOM or Node, and no `Array` or `string` in hot code. [`src/`](src) and [`test/`](test) are regular erasable TypeScript run by Node type stripping.
- **Static memory only:** kernels use fixed `memory.data` segments with literal byte sizes and the `stub` runtime (no GC). Memory therefore never grows, and the JS typed-array views created by the wrapper stay valid forever. Never add allocation (`new`, arrays, strings) to kernels: it would detach every view when memory grows.
- **Audio-thread safe:** wrapper methods called per audio block must not allocate. Use `analyzeLevel(samples, into)` with a reused result object.
- **One export surface:** every function exported from [`assembly/index.ts`](assembly/index.ts) is typed in `DspExports` and wrapped by `Dsp`. Keep the two in sync.
- **Tests against references:** each kernel is tested against a straightforward JavaScript reference implementation, such as the O(n²) DFT, with explicit tolerances.
- **Build output is generated:** `build/` (the `.wasm` and `.wat` text) is ignored. `npm test` and the DJ app's build rebuild it.

## Linked File Reference

### [`package.json`](package.json)

Workspace `appx-dsp`.

- **Exports:** `.` → `src/index.ts`, `./gpu` → `src/gpu.ts` (FAFT on WebGPU), and `./appx-dsp.wasm` → `build/appx-dsp.wasm`. The DJ app's build resolves the module through this export.
- **Scripts:** `build` (`asc … --target release`), `test` (build, then `node --test`), `typecheck`, `check`.
- **Dev dependencies:** `assemblyscript` 0.28, `typescript`, `@types/node`.

### [`asconfig.json`](asconfig.json)

AssemblyScript build targets. `release` sets `optimizeLevel 3`, `noAssert`, `outFile build/appx-dsp.wasm`, and `textFile build/appx-dsp.wat`. The shared options set `runtime: "stub"`, `bindings: false` (there is no generated JS glue, because the wrapper is hand-written), and `enable: ["simd"]` (FAFT's two-frequency path).

### [`assembly/tsconfig.json`](assembly/tsconfig.json)

Editor typing for AssemblyScript sources (extends `assemblyscript/std/assembly.json`). It is not used by `tsc` checks.

### [`assembly/index.ts`](assembly/index.ts)

The export surface: `linearToDb`, the `fft*` functions, the `faft*` functions, the `meter*` functions, the `resample*` functions, the `sw*` (SinWhisky) and `swc*` (SWC codec) functions, and the `xcorr*` functions.

### [`assembly/fft.ts`](assembly/fft.ts)

In-place iterative radix-2 FFT.

- **Key symbols:**
  - Static buffers: `input`, `window`, `bitReversed`, `re`, `im`, `cosTable`, `sinTable`, and `spectrum`. Each is sized for `MAX_LOG2 = 13` (8192 points).
  - `fftInit(log2)`: builds the periodic Hann window, twiddles, and bit-reversal table. It returns `false` outside 4…13.
  - `fftSpectrumDb()`:
    1. Applies the window and the bit-reversal permutation.
    2. Runs the butterflies with `(br + i·bi)·e^(−iθ)`.
    3. Writes `n/2 + 1` bins scaled by `4/n` (DC and Nyquist halved), so a bin-centred full-scale sine reads 0 dBFS.
  - `fftInputPtr`, `fftSpectrumPtr`, `fftSize`, and `fftMin/MaxLog2`.
- **Offline convolution:** `fftSetKernel(length)` transforms the zero-padded input into static `kernelRe`/`kernelIm`; `fftConvolve()` multiplies an unwindowed input FFT and inverse-transforms it into `fftConvolutionPtr()`. `fftInit` invalidates the saved kernel. Three additional 32 KiB buffers never grow. `Dsp.convolve` zero-pads and overlap-adds blocks for linear FIR convolution; it allocates and must not run on an audio thread. [`test/convolution.test.ts`](test/convolution.test.ts) checks direct-FIR parity across blocks, impulses, and spectrum operation afterwards.
- **Tests:** [`test/dsp.test.ts`](test/dsp.test.ts) checks two-tone parity with the DFT, absolute calibration, the silence floor, and size validation.
- **Common mistakes:**
  - Using a symmetric Hann window (`/(n−1)`); it breaks the 0 dBFS calibration.
  - Changing `MAX_LOG2` without resizing every `memory.data` literal.

### [`assembly/xcorr.ts`](assembly/xcorr.ts)

Band-limited circular cross-correlation of a recording block against a probe, for acoustic calibration ([`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned)).

- **Static memory:**
  - Buffers: `input`, `refRe`/`refIm` (probe spectrum), `re`/`im`, `output`, `bitReversed`, and `cosTable`/`sinTable`, each sized for `MAX_LOG2 = 13` (8192 points; minimum 256).
  - The reference bank: `bankRe`/`bankIm` (16 slots × 512 band bins), `bankEnergy`, and `blockRe`/`blockIm` (the last block's band bins).
  - About 324 KB of extra static memory per instance (9 × 32 KB + 2 × 16 KB + 2 × 2 KB), including every DJ-app analyzer instance.
- **Key symbols:**
  - `xcorrInit(log2)`: builds the tables and clears the reference.
  - `xcorrSetReference(length, low, high)`:
    - Transforms `input[0..length)`, zero-padded, as the probe.
    - Limits correlation to bins `low..high`, with 1 ≤ low ≤ high < n/2.
    - Stores the band-limited probe energy (`xcorrReferenceEnergy`).
    - Returns `false` for invalid arguments.
  - `xcorrCompute(phat)` writes the **envelope** |z| of the analytic correlation, keeping positive frequencies only:
    - With `phat`, each bin is whitened and a perfect match peaks at 1.
    - Without it, the output is divided by the probe energy, so the peak reads the probe copy's gain.
    - Lags `0..n − length` are free of wrap-around (overlap-save).
  - `xcorrMax(from, to)`, `xcorrMean(from, to)` (the noise floor, for CFAR thresholds), and `xcorrFirstPeak(from, to, threshold)`. The last returns the earliest local maximum at or above `threshold`, with parabolic sub-sample refinement, and `xcorrPeakValue`.
  - **Reference bank**, for many codes against one recording:
    - `xcorrSetBand(low, high)`: sets the band (at most `xcorrBankMaxBins` = 512 bins) and empties the bank; `xcorrInit` and `xcorrSetReference` empty it too.
    - `xcorrBankAdd(length)`: transforms `input[0..length)` into the next slot (at most `xcorrBankMaxSlots` = 16) and keeps its band bins and energy; −1 when full or without a band.
    - `xcorrBankTransform()`: transforms the current block once.
    - `xcorrBankCompute(slot, phat)`: correlates that block with a slot into `output`, bit-identical to `xcorrCompute` with that reference loaded. One forward FFT per block serves every code; each code costs one inverse FFT.
  - `xcorrInputPtr`, `xcorrOutputPtr`, `xcorrSize`, and `xcorrMin/MaxLog2`.
- **Tests:** [`test/xcorr.test.ts`](test/xcorr.test.ts):
  - Parity with an O(n²) analytic-correlation reference, in both modes.
  - A fractional-delay near-ultrasonic chirp in noise: within 1 sample, with its gain within 5 %.
  - The direct path found ahead of a louder echo.
  - Matched-filter detection 4 dB under band noise.
  - Validation of sizes and bands.
  - The bank's bit-identity with single-reference correlation, and its limits.
- **Common mistakes:**
  - Thresholding the raw correlation instead of the envelope: a narrow-band probe's carrier makes an early cycle look like the arrival.
  - Using PHAT at low SNR. Whitening discards the time-bandwidth gain, so outdoors use the matched filter with a threshold on `xcorrMean`.
  - With PHAT, using a first-arrival threshold above about 0.2 × the strongest peak: whitening compresses a weaker direct path.

### [`assembly/resample.ts`](assembly/resample.ts)

Band-limited fractional resampling: output[n] = the input read at position `start + n·step`.

- **Kernel:** a Kaiser-windowed sinc (β 8.6) with 32 taps on each side, cut off at the input's Nyquist frequency, tabulated at 128 phases with linear interpolation between phases. Flat to about 0.91 × Nyquist (21.9 kHz at 48 kHz), about 86 dB of stopband; the error on a 19 kHz tone read at a fractional position is 82 dB down. Positions outside the input read zeros.
- **Static memory:** `input` (9216 samples), `output` (8192), and the phase `table` (129 × 64): about 100 KB more per instance.
- **Key symbols:** `resampleRun(length, count, start, step)` (returns `false` for sizes beyond the buffers or `step` outside [0.5, 1.05]: reading faster aliases content near Nyquist into the band), `resampleInputPtr`, `resampleOutputPtr`, `resampleMaxInput`, `resampleMaxOutput`, `resampleHalfTaps` (32). The table is built on first use.
- **Tests:** [`test/resample.test.ts`](test/resample.test.ts): exact copies at whole positions, fractional reads of 1–21 kHz sines within −60 dB, a chirp compressed by a 1.5 m/s approach restored across chunk edges, zeros outside the input, and argument validation.

### [`assembly/sinwhisky.ts`](assembly/sinwhisky.ts)

SinWhisky: through every three consecutive samples passes one circle. Values between samples are read along the arcs of the two circles over the interval, blended by a sine window.

- **Fidelity:** follows the recovered 2014 C (`simpleWhisky`, in the `sinwhisky.py` repository's `original/`), not the later generated variant:
  - x is scaled by the triplet's range (the "aperture", unbounded);
  - arcs are read at equal angles, `y = oY + r·sin θ`;
  - the window is the original finite one, `sin(π(s·q + 1)/(2q + 2))` at local position s ∈ [0, 2] with q outputs per interval.
  - It reproduces the white paper's page-8 example to 4·10⁻⁶ (the paper printed single precision).
- **Repairs of the recovered source:** a straight or flat triplet reads its line (the original dropped the line's intercept), two samples read linearly, and one sample is itself.
- **Any rate:** reading at `start + m·step` with q = 1/step generalizes the original's integer zoom (step 1/(zoom + 1) is exactly it). So the same arcs serve any rate change.
- **Static memory:** `input` (8192 f32), `output` (16384 f32), and two cached triplets: about 96 KB.
- **Key symbols:**
  - `swRead(length, count, start, step, q)`, `swInputPtr`, `swOutputPtr`, `swMaxInput`, and `swMaxOutput`.
  - `swCircleNext(y0, y1, y2)`: the circle continued by one more equal angle, from a dot and a cross product (no trigonometry, bit-exact on IEEE 754).
  - Shared with SWC: `swFit`, `swEvaluate`, `swWeight`, `swFitInterval` (reuses the previous interval's second circle), and `swInterval`.
- **Tests:** [`test/sinwhisky.test.ts`](test/sinwhisky.test.ts):
  - the paper's example, and the original's equal-angle arc for `[0, 1, 0]`;
  - the repairs (lines, flat input, two samples, one);
  - parity with an independent double-precision reference at four rates, and whole samples kept exactly;
  - chunked reads equal to one read;
  - `swCircleNext` against the trigonometric continuation;
  - argument validation.
- **What it is and is not good for** ([`CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md)):
  - As an upsampler it lands between linear and cubic interpolation, about 70 dB short of a windowed sinc on band-limited signals, so do not use it where precision matters (the resampler is for that).
  - Its circle is the best fixed predictor on smooth music.

### [`assembly/swc.ts`](assembly/swc.ts)

SWC, an **experimental** low-latency program codec: mono at 48 kHz, frames of 1–20 ms, each decodable on its own.

- **Encoder:**
  1. Low-passes (Kaiser sinc, 16·D taps a side) and keeps one sample in D: a 48, 24, 16, or 12 kHz core.
  2. Chooses the frame's predictor with the least open-loop residual: the previous sample, order-2 or order-3 polynomials, or SinWhisky's circle (`swCircleNext`).
  3. Quantizes in a closed loop with one step per frame (in quarter-octave steps). Warm-up samples use lower orders, so no frame depends on another.
  4. Optional noise feedback (encoder only, no bits) shapes the noise like the frame's order-10 LPC envelope weighted by γ. The step then follows the LPC residual.
  5. Floors the noise target 40 dB under the full-band input (and at −100 dBFS), so a nearly empty core costs little.
  6. Codes residuals with Rice codes: the first sample alone, then two halves. `ZERO_PARTITION` (parameter 31) marks a partition of zeros.
  7. For D > 1, sends the high band (0.45 of the core's rate to 20 kHz, D log-spaced bands, two biquad high-passes and one low-pass each) as an energy envelope: two values per frame in 1.5 dB steps, the first absolute and the second a delta.
- **Decoder:**
  - Rebuilds the core, reads it at 48 kHz with SinWhisky (two core samples of look-ahead), and adds each band's xorshift noise through the same filters at the envelope's level, ramped.
  - Clamps its output to full scale.
  - `swcConceal` fades a lost frame's core to silence and the high band out.
  - A packet that does not parse (wrong rate, truncated, garbage) is concealed. Every read is bounds-checked, and escapes cap Rice quotients.
- **Delay:** the frame plus 16·D + 2·D samples (`swcDelay`): 10.0–11.5 ms with 10 ms frames.
- **Packet:** 2 bits D − 1, 2 bits predictor, 6 bits step exponent, 3 × 5 bits Rice parameters, the residuals, then the envelope (7 bits per band, then Rice deltas). Not a contract: nothing outside `dsp` and the experiment reads it.
- **Static memory:** about 82 KB (encoder history, core, LPC, and packet buffers; decoder packet, core, and output), separate for the encoder and the decoder, so one instance can do both.
- **Key symbols:**
  - Encoder: `swcEncoderInit(d, frame, snrDb, gamma)`, `swcEncoderInputPtr`, `swcEncode()` (bytes into `swcPacketPtr`, or −1), and `swcLastPredictor`.
  - Decoder: `swcDecoderInit(d, frame)`, `swcDecoderPacketPtr`, `swcDecode(length)` (into `swcDecoderOutputPtr`; −1 conceals), and `swcConceal`.
  - Also `swcDelay(d)`, `swcMaxFrame`, and `swcMaxPacket`.
- **Tests:** [`test/swc.test.ts`](test/swc.test.ts):
  - every rate round-trips with the requested noise;
  - at 48 kHz every sample is within half a step (the encoder and decoder stay in lockstep);
  - shaping keeps a quiet band quiet (ten times less noise there);
  - smooth material chooses the circle;
  - frames decode on their own, and a loss fades without disturbing the next frame;
  - the high band returns within 3 dB;
  - garbage, truncated, and wrong-rate packets never trap and never exceed full scale;
  - options are validated.
- **Common mistakes:**
  - Adding state that one frame's decoding needs from another: it breaks loss recovery.
  - Making the decoder's arithmetic differ from the encoder's in the prediction loop. It must stay trigonometry-free (hence `swCircleNext`), with the same ±8 clamp on both sides.
  - Judging the decimated modes by waveform SNR: their high band is rebuilt noise by design. Use the log-spectral distance and listen.

### [`assembly/faft.ts`](assembly/faft.ts)

FAFT, the Fast Angular Fourier Transform of R. Cecchini's sinwhisky.rs (`src/faft.rs`, `docs/FAFT.md` there): the Fourier transform of the curve SinWhisky's circles draw through the samples, in closed form at any real frequency. No bin grid tied to the sample count, no sampling, no FFT, no quadrature.

- **The curve:** through every three consecutive samples passes one circle (x scaled by the triplet's range, as `swFit` fits it), with its angles unwrapped in the direction that visits the middle point (sinwhisky.rs `arc_angles`; `swFit` keeps the 2014 original's direction rule instead). Read at equal angles, its arc over one sample interval is a rotation `y(u) = y_start + a·(cos(r·u) − 1) + b·sin(r·u)`. Each interval averages the two circles that cover it (the AFT's angular frame; one at the ends), a straight, flat or numerically inconsistent triplet giving the samples' line, so the curve passes through every sample. 12 f64 per interval: `y0`, `slope`, then two arcs × (`a`, `b`, rate, cos rate, sin rate), the weights folded in.
- **The transform:** over the window [0, n − 1), Σ e^{−iωk}·Φ_k(ω), each interval's Φ from E₀(δ) = (e^{iδ} − 1)/(iδ) at δ = ±r − ω and −ω, and E₁(−ω) for lines: "rotate and add", each arc's e^{±ir} prepared once and the support phase chained by one complex product per interval (re-anchored with sin/cos every 64). E₀ and E₁ use their series under |δ| < 0.05 (|δ| < 0.5 for the derivative moments). The periodic Hann window is ½F(ω) − ¼F(ω ∓ 2π/T); values are normalized by T (or T/2), so a unit sinusoid reads about 0.5, with phase origin at the window start. Frequencies above π are the curve's own content, not recorded content.
- **Peaks** (`faftPeaks`, sinwhisky.rs `Faft::peaks`): a scan spaced by the window's duration ((2π/T)/density), its local maxima over the relative floor as seeds (a parabola on log magnitude to start), Newton on |F|² with exact first and second derivatives (closed-form moments ∫uᵏe^{iδu}du, centred phase origin) inside a bracket narrowed by the derivative's sign, bisection otherwise; maxima on a bracket edge and unconverged seeds dropped; peaks within a quarter of 2π/T merged, the strongest kept.
- **The curve's response:** SinWhisky's circles follow a tone exactly at low frequencies and lose some of its fundamental near Nyquist (−0.01 dB at 0.3 rad/sample, −0.45 dB at 1.23, −4 dB at 2.52), depending on the frequency alone. Frequencies are unaffected (a clean tone is found to 1e-8 rad/sample or better at every frequency); `Dsp.faftToneGain` measures the response once and `faftPeaks` reports amplitudes corrected by it.
- **Static memory:** `input` (4096 f32), the rotations (4096 × 12 f64), `omegas` (8192 f64), `output` (8192 complex), and `peaks` (256 × 4 f64): about 600 KB more per instance, the DJ app's analyzer worklets included.
- **Key symbols:** `faftPrepare(length)` (the interval count, or −1 for fewer than 2 samples, more than 4096, or a non-finite one), `faftEvaluate(position)` (the curve, NaN outside), `faftValues(count, hann, simd)`, `faftScan(lower, step, count, density, simd)` (magnitudes; with `density` > 0 the Hann neighbours come from one extended rectangular grid), `faftPeaks(lower, upper, density, relativeFloor, maxPeaks, hann, tolerance)`, and the pointers and limits (`faftInputPtr`, `faftAtomsPtr`, `faftAtomStride`, `faftIntervals`, `faftOmegasPtr`, `faftOutputPtr`, `faftPeaksPtr`, `faftMaxInput`, `faftMaxQueries`, `faftMaxPeaks`). `rectPair` is the SIMD path: two frequencies per `f64x2` lane pair, one division per arc.
- **Tests:** [`test/faft.test.ts`](test/faft.test.ts):
  - the curve passes through every sample and matches an independent double-precision reference between them (lines where flat or straight);
  - values equal Gauss–Legendre quadrature of that reference curve to 1e-10 of the strongest, rectangular and Hann, at DC, 1e-9, between bins, at an arc's own rate, above π, and negative;
  - the SIMD path equals the scalar one to 1e-12, and a Hann scan equals its values;
  - a unit tone reads 0.5 at low frequencies and amplitude 1 after the response at any, with its frequency within 2e-6;
  - three tones (one a 19.25 kHz pilot) within a twentieth of a bin in noise, two tones 3 bins apart kept apart, a 300 ppm Doppler read to 3e-6;
  - validation of sizes, non-finite input and frequencies, scans and peak options.
- **Common mistakes:**
  - Reading a tone's amplitude off the curve's magnitude near Nyquist: use `amplitude` (the response undone).
  - Expecting a dense spectrum to beat an FFT: a query is O(intervals), a grid O(intervals × frequencies). FAFT is for values between bins and refined peaks; for a dense grid use the SIMD scan, or the GPU.
  - Chaining support phases in f32 (the GPU): the error grows with the interval index. `src/gpu.ts` splits ω/2π so the phase is exact instead.

### [`assembly/meter.ts`](assembly/meter.ts)

Stateless block analysis. `meterAnalyze(frames)` over `block` (up to 4096 frames) stores the peak (`meterPeak`) and sum of squares (`meterSumSquares`). Callers accumulate per channel, so a single instance serves any channel count.

### [`assembly/db.ts`](assembly/db.ts)

`linearToDb(amplitude)`: `20·log10`, floored at −120 dB (amplitude ≤ 1e-6).

### [`src/index.ts`](src/index.ts)

Wrapper class `Dsp`.

- **Key symbols:**
  - `Dsp.instantiate(bytes | Module)`: asynchronous.
  - `Dsp.fromModule(module)`: synchronous, for worklets and workers. Callers compile with `new WebAssembly.Module(bytes)` inside the worklet.
  - `configureFft(size)`: returns `{ input, spectrum }` views, and throws `RangeError` for unsupported sizes.
  - `computeSpectrum()`.
  - `convolve(samples, kernel, size = 8192)`: offline linear FIR convolution. Reconfigures the FFT and allocates its output.
  - `xcorrBankCoherence(slot, gain)`: normalized plain matched-filter magnitude against the last transformed block's band energy (0–1). Other signals and noise lower it; PHAT gains are not valid inputs. Tested with a scaled reference and unrelated band energy in `convolution.test.ts`.
  - `analyzeLevel(samples, into?)`: chunked through the 4096-frame block.
  - `linearToDb`, `minFftSize`, and `maxFftSize`.
  - `configureXcorr(size)`: returns `{ input, output }` views, and throws `RangeError` for unsupported sizes.
  - `setXcorrReference(length, lowBin, highBin)`: returns the probe energy, and throws `RangeError` for an invalid band.
  - `computeXcorr(phat)`, `xcorrMax`, `xcorrMean`, `xcorrFirstPeak` (`CorrelationPeak | null`), and `minXcorrSize`/`maxXcorrSize`.
  - `setXcorrBand`, `addXcorrBankReference` (`{ slot, energy }`), `xcorrBankCount`, `xcorrBankLimits`, `transformXcorrBlock`, and `computeXcorrBank(slot, phat)`; each throws `RangeError` on invalid use.
  - `resampler` (the fixed `{ input, output, halfTaps }` views), `resample(length, count, start, step)` (no allocation; returns the output view; `RangeError` on invalid use), and `warp(signal, step, start?, count?)`, which resamples a whole signal chunk by chunk and allocates its result (not for the audio thread).
  - SinWhisky:
    - `sinWhisky` (the fixed `{ input, output }` views) and `swRead(length, count, start, step, q = 1/step)` (no allocation).
    - `sinWhiskyRead(signal, step, start?, count?, q?)`: whole signals, chunked with two samples of overlap so the result equals one read. It allocates.
    - `circleNext(y0, y1, y2)`.
  - SWC:
    - `configureSwcEncoder({ rate, frame, snrDb, shaping })` returns the input view, and `encodeSwc()` returns a packet view valid until the next call (copy it). `swcLastPredictor` (an index into `SWC_PREDICTORS`).
    - `configureSwcDecoder(rate, frame)` returns the output view, and `decodeSwc(packet | null)` returns `{ output, ok }` (null conceals).
    - `swcDelay(rate)`.
    - None of these allocates, except the configure calls' subarray views.
  - FAFT: `prepareFaft(samples)` (the window's duration; `RangeError` beyond 2–4096 samples or for a non-finite one), `faftDuration`, `faftEvaluate(position)`, `faftValues(omegas, { hann, simd })` ((re, im) pairs, a view valid until the next FAFT call), `faftScan(lower, step, count, density, simd)` (a view of magnitudes), `faftPeaks(options)` (`FaftPeak`: `omega`, `re`, `im`, `magnitude`, `amplitude`, `curvature`; allocates), `faftToneGain(omega)` (the curve's response, measured once on unit tones at 257 frequencies, about 20 ms, then the current curve is prepared again), `faftAtoms` and `faftAtomStride` (the rotations, for `FaftGpu`), `maxFaftInput`, and `maxFaftQueries`. Not for the audio thread.
  - `DspExports` types the raw module.
- **Common mistakes:** Holding a `spectrum` view across a later `configureFft` with a different size. The view's length is then wrong.

### [`src/gpu.ts`](src/gpu.ts)

FAFT on WebGPU (compute tier 3): `FAFT_WGSL` (one invocation per frequency over every interval's two arcs, E₀'s series under |δ| < 0.25, the support phase from ω/2π split on the CPU into a part with at most 11 significant bits, whose product with the interval index is exact in f32, and a small rest) and `FaftGpu`: `create(gpu?)` (null without WebGPU or an adapter), `rect(atoms, stride, omegas)` (unnormalized (re, im) pairs, f32; at most 4096 intervals), `scan(atoms, stride, lower, step, count, density)` (normalized magnitudes as `Dsp.faftScan`, the Hann combination on the CPU), and `destroy()`. f32 on the GPU: for dense scans and seeds, not Newton. WebGPU's usage flags are local constants (TypeScript's DOM types declare none). Node has no WebGPU; the DJ app's smoke test checks parity and times it (see the measurements above).

### [`test/dsp.test.ts`](test/dsp.test.ts), [`test/xcorr.test.ts`](test/xcorr.test.ts), [`test/resample.test.ts`](test/resample.test.ts), [`test/sinwhisky.test.ts`](test/sinwhisky.test.ts), [`test/swc.test.ts`](test/swc.test.ts), [`test/faft.test.ts`](test/faft.test.ts)

`node:test` suites that load `build/appx-dsp.wasm` from disk: FFT and meter, cross-correlation, resampling, SinWhisky, SWC, and FAFT.

### [`tsconfig.json`](tsconfig.json)

Type-checks `src` and `test`. `lib` includes `dom` only for the `WebAssembly`/`BufferSource` types; the wrapper uses no DOM APIs.

## Commands

Run from the repository root (npm workspaces).

```sh
npm run build -w appx-dsp   # assembly → build/appx-dsp.wasm (+ .wat)
npm run check -w appx-dsp   # typecheck + build + tests (verified 2026-10-02: 42 tests)
npm run smoke -w appx-dj-app   # includes FAFT on WebGPU against the WebAssembly reference, with timings
```

Inspect the generated code in `build/appx-dsp.wat` when optimizing.

## Planned kernels

Each item below needs a reference implementation and parity tests when added.

- **Real-input FFT** for `xcorr`: it transforms real signals with a complex FFT today. Add it only if profiling shows a need.
- **Probe signal generation:** exponential sine sweep or MLS, deterministic across platforms.
- **Dynamics:** a limiter/compressor for the DJ master bus. This is audio dynamics, not data compression.
- **Transport codec:** use platform Opus (tier 4), at 48–64 kbit/s with 10 ms frames ([`CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md)). SWC (above) is an experimental, dependency-free alternative with 1 ms-class delay and less compute, but it needs about 1.3 times Opus's bits on dance music and several times more on orchestral music. Adopting it would take a contract in `docs/`, native ports of its bit-exact prediction loop (or the Wasm runtime on phones), and listening tests.
- **Program timing at a low rate:** correlate the known program with the microphone at 4–8 kHz and refine the peak by sinc interpolation (µs precision at a fraction of the work; `CODEC_EXPERIMENTS.md` §3), for §7's continuous refinement.
- **ML features:** onset/beat detection and loudness (EBU R128) as kernels. Model inference goes through an ML runtime (tier 4); which model and for what purpose is still to be decided.
