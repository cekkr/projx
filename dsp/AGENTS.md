# projX DSP Kernels — Agent Reference

Scope: everything under `dsp/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

`projx-dsp` holds projX's **signal-processing kernels**, written once in [AssemblyScript](https://www.assemblyscript.org/) (a TypeScript dialect) and compiled to one small WebAssembly module (`build/projx-dsp.wasm`, about 83 KB of code and 6.1 MB of static memory, built with WebAssembly SIMD). A zero-copy TypeScript wrapper ([`src/index.ts`](src/index.ts)) loads it, and [`src/gpu.ts`](src/gpu.ts) runs FAFT on WebGPU where it exists: dense scans, and the component equalizer's tone fits batched over a buffer.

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
  - The six-band filter (`bank*`) that applies a plan's band gains and corrections ([`PROTOCOL.md` §9.7](../docs/PROTOCOL.md#97-the-band-filter)). Both phone cores run it natively; this is their reference.
  - The two-sided estimator (`sides*`) that times a stereo program's left and right sources in one recording ([`PROTOCOL.md` §11.2](../docs/PROTOCOL.md#112-the-hosts-two-sides)).
  - Band-limited fractional resampling (`resample*`): reading a block at `start + n·step`, for Doppler- and drift-matched detection (P2P model §53.3) and, later, the §9.6 playback resampler.
  - SinWhisky (`sw*`, **experimental**): R. Cecchini's 2014 circle interpolation, faithful to the recovered original, at any rate, and its circle continued one step as a predictor.
  - SWC (`swc*`, **experimental**): a low-latency program codec built on SinWhisky. [`simulator/CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md) measures it against Opus: Opus needs fewer bits, and SWC is faster with 1 ms-class delay.
  - FAFT (`faft*`): R. Cecchini's Fast Angular Fourier Transform (sinwhisky.rs), the Fourier transform of SinWhisky's circle curve in closed form at any real frequency, with the Hann window applied analytically, Newton-refined continuous peaks with exact derivatives, a scalar and a SIMD path, a four-lane f32 path (about 1e-6), and a WebGPU scan ([`src/gpu.ts`](src/gpu.ts)) for dense spectra. Arcs are evaluated in sinwhisky.rs's endpoint form (2026-10-05). A tone's frequency comes out to 1e-8 rad/sample or better between any two FFT bins; its amplitude through the curve's known response (`faftToneGain`).
  - The jointly fitted tone model (`faftFit*`, `faftKernel`, `faftDerivatives`, `faftEnergy`; [`assembly/tones.ts`](assembly/tones.ts)): sinwhisky.rs's two-way banded fit (`fit_banded`, `fit_refined`), every tone's own height with its neighbours' leakage removed, its significance, and the residual's bound at every frequency.
  - The component equalizer (`eq*`, **experimental**; [`assembly/eq.ts`](assembly/eq.ts)): sinwhisky.rs's band divider, equalizer and extrusion (`bands.rs`, `analog.rs`) as a stream with a fixed latency: tones assigned whole to their band, the residual through exact zero-phase Butterworth filters, bands that add back to the input exactly.
  - SWL2 (`swl2*`, **experimental**; [`assembly/swl2.ts`](assembly/swl2.ts)): the correction layer of sinwhisky.rs's SWL2 version 4 (LPC, a cascade of sign-sign LMS stages, a range coder; lossless or within a tolerance), byte-identical with sinwhisky.rs in both directions; gradient and anchor chunks are not supported.
- The cross-correlation, resampling, SinWhisky, SWC, and FAFT kernels' first user is the simulator (FAFT reads its frequency pilot, `simulator/src/calibration/pilot.ts`); no product code calls them yet. The tone fit, the equalizer and SWL2 are measured in [`simulator/EQ_CODEC_EXPERIMENTS.md`](../simulator/EQ_CODEC_EXPERIMENTS.md). The DJ app's smoke test runs FAFT on WebGPU against the WebAssembly reference.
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
| FAFT dense Hann scan (`faftScan` / `FaftGpu.scan`) | 4095 frequencies × 4095 intervals of a program-like window | 192–195 ms (moment form), 138 ms (endpoint form) | 124–126 ms, then 91 ms (two f64 lanes); 44 ms (four f32 lanes, `'fast'`) | 6–11 ms with uploads and readback (2026-10-02), 7.0 ms with the endpoint form, 1.2e-6 of the strongest off the f64 reference | Node 24 and the DJ app's smoke test (Electron 44, Apple Metal 3), 2026-10-02 and 2026-10-05 |
| FAFT values, one equalizer fit's batch (`faftValues` fast / `FaftGpu.rect`) | 144 rectangular values × 2048 intervals | — | 0.82 ms (four f32 lanes) | 3.19–3.31 ms per round trip: the GPU loses where one window's latency decides, so the stream stays on the CPU | the DJ app's smoke test, 2026-10-05 |
| A GPU round trip's floor (`FaftGpu.rect`, one value on one interval) | — | — | — | 0.28–0.37 ms (the least of 20): what any per-frame GPU step adds | the DJ app's smoke test, 2026-10-05 |
| Component equalizer's profile (`eqProcess`) | 10 s of music (the Beethoven excerpt), 3 bands | 236–241 ms per second of audio: `rectQuad` (the fits' FAFT values) 69 %, the residual filters (`lowPass`, `rebuild`, `forward`) 11 %, `analyse` 5 %, sin/cos 5 %, the fits' solves 0.6 % | — | — | Node 24 `--cpu-prof`, 2026-10-05 |
| Component equalizer batched (`Dsp.equalizeBatch`, every window's fit round by round) | 10 s of music-like sound (chords of four notes, ten partials each, vibrato, percussive noise), 3 bands, 432 windows | stream 249–255 ms per second of audio | batch with WebAssembly values 320–327 ms/s (bit-identical to the stream; values 271–277 ms/s, re-preparing each window per round) | batch with WebGPU values 64.9–67.2 ms/s (3.8×), of which the values 12.1–14.4 ms/s (19–23× the f32 lanes) in 5 rounds of 283 275 values; band levels within 0.000 dB of the stream, the output within 6.6e-3 of its RMS (f32 values flip a few of the fit's threshold decisions among close partials); the rest is the CPU: window preparation 19 ms/s, the fits' steps 7, synthesis and filters 23 | the DJ app's smoke test (Electron 44, Apple Metal 3) and Node 24, 2026-10-05 |
| FAFT endpoint kernel against the moment form (`faftValues`, `faftPeaks`) | five 2048-sample music windows: 256 values; peaks to 6 kHz | 5.94 → 4.60 ms (1.29×) | 3.84 → 2.97 ms (1.29×); peaks 435 → 111–132 ms (3.3–3.9×) | — | Node 24, 2026-10-05 |
| Hann values (`faftValues`) | 256 frequencies × 2048 intervals of music | 17.0 ms (10.8 ns per interval and frequency) | 8.5 ms (two f64 lanes), 4.1 ms (four f32 lanes, 9.3e-7 of the largest off f64) | — | Node 24, 2026-10-05 |
| Joint fit, 48 tones, 3 refinement rounds (`faftFit`) | one 2048-sample music window | — | 161 ms exact (two f64 lanes; exact derivatives cost about eight values each); 14.4 ms fast (f32 lanes, differenced derivatives), same explained energy | — | Node 24, 2026-10-05 |
| Component equalizer (`eqProcess`) | 10 s of music, 3 bands, tones to 6 kHz | — | 0.23× real time mono, 0.46× stereo (1 refinement round); sinwhisky.rs `bands.rs` natively 2.19× | — | Node 24, 2026-10-05 |
| SWL2 LMS cascade (`swl2Decode*`) | 5 s stereo PCM16 | — | f64x2 lanes (exact below 2⁵³): 2.8× native decoding time; i32x4 updates with `i64x2.extmul` products, fused with the next prediction: 1.3× native (3–4 % of real time); the full-search encoder at native speed | — | Node 24 against sinwhisky.rs `--release`, 2026-10-05 |

The SIMD path evaluates two frequencies per instruction with one division per arc, in endpoint form in both lanes and the moment form only when a lane is inside the guard; computing both forms in every lane and returning through memory made it no faster than scalar. The f32 path (`rectQuad`) evaluates four, sums blocks of 64 intervals in f32 into f64 and re-anchors the support phase from an f64 chain at each block, so its error stays near 1e-6 at any window length: for the equalizer, whose completeness does not depend on its analysis, not for peaks. Newton refinement (`faftPeaks`) stays scalar f64; the two-lane derivative kernel (`rectDerivativesPair`) gains little (its loop spills registers), which is why the fast fit differentiates values instead.

**The equalizer on the GPU (2026-10-05).** The profile above put 69 % of the equalizer in its fits' FAFT values, and a GPU round trip (0.28–0.37 ms, 3.2 ms for one fit's values) costs more than one window's values on four f32 lanes (0.82 ms): so the GPU takes a **batch** of windows, not one. `Dsp.equalizeBatch` fits every window of a buffer round by round, each round's values for all windows in one dispatch (`FaftGpu.batchEvaluator`); the least-squares solves, Newton steps, synthesis and residual filters stay in WebAssembly. The window preparation (the circle fits that make the rotations) stays on the CPU too: it decides circle against line in f64 with 1e-8 bounds, which f32 would flip. A buffer is what a phone has: it plays 0.6–1.5 s after the DJ set (PROTOCOL §10), so its equalizer can run a second ahead in batches; the live stream (`eqProcess`) stays as it is for the DJ app's monitoring.

**Codecs on the GPU: not ported, by measurement.** SWC decodes a 10 ms frame in about 10 µs (21 ns a sample at 48 kHz, [`CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md)) and encodes it in 30–45 µs; a GPU round trip is 280–370 µs, so a per-frame GPU step would add delay, not remove it. Their frames are serial inside (closed-loop prediction, Rice codes, the encoder's filters carried across frames), and SWL2's LMS cascade is serial sample by sample. Transmission delay is set by the network and the frame (PROTOCOL §10.2, §10.7), not by codec compute, which is already under 1 % of real time; the codec's own delay is its frame plus 1 ms of look-ahead. A GPU encoder would pay only for throughput at scale (many rungs or streams at once), which nothing needs yet.

Static memory grew from 1.5 MB (2026-10-02) to 6.1 MB (FAFT's batches and f32 atoms, the tone fit's band matrices, the equalizer's two channels of rings, SWL2's eight state slots and block buffers). Zero-filled pages cost address space until a kernel touches them, but every instance carries them, the DJ app's analyzer worklets included; splitting the module (audio-thread kernels apart from analysis and codecs) is the remedy if that matters.

## Local Rules

- **Two kinds of TypeScript here:** [`assembly/`](assembly) is AssemblyScript. It uses `i32`/`f32`/`f64`/`usize`, `load`/`store`, and `memory.data`; there is no DOM or Node, and no `Array` or `string` in hot code. [`src/`](src) and [`test/`](test) are regular erasable TypeScript run by Node type stripping.
- **Static memory only:** kernels use fixed `memory.data` segments with literal byte sizes and the `stub` runtime (no GC). Memory therefore never grows, and the JS typed-array views created by the wrapper stay valid forever. Never add allocation (`new`, arrays, strings) to kernels: it would detach every view when memory grows.
- **Audio-thread safe:** wrapper methods called per audio block must not allocate. Use `analyzeLevel(samples, into)` with a reused result object.
- **One export surface:** every function exported from [`assembly/index.ts`](assembly/index.ts) is typed in `DspExports` and wrapped by `Dsp`. Keep the two in sync.
- **Tests against references:** each kernel is tested against a straightforward JavaScript reference implementation, such as the O(n²) DFT, with explicit tolerances.
- **Build output is generated:** `build/` (the `.wasm` and `.wat` text) is ignored. `npm test` and the DJ app's build rebuild it.

## Linked File Reference

### [`package.json`](package.json)

Workspace `projx-dsp`.

- **Exports:** `.` → `src/index.ts`, `./gpu` → `src/gpu.ts` (FAFT on WebGPU), and `./projx-dsp.wasm` → `build/projx-dsp.wasm`. The DJ app's build resolves the module through this export.
- **Scripts:** `build` (`asc … --target release`), `test` (build, then `node --test`), `typecheck`, `check`.
- **Dev dependencies:** `assemblyscript` 0.28, `typescript`, `@types/node`.

### [`asconfig.json`](asconfig.json)

AssemblyScript build targets. `release` sets `optimizeLevel 3`, `noAssert`, `outFile build/projx-dsp.wasm`, and `textFile build/projx-dsp.wat`. The shared options set `runtime: "stub"`, `bindings: false` (there is no generated JS glue, because the wrapper is hand-written), and `enable: ["simd"]` (FAFT's two-frequency path).

### [`assembly/tsconfig.json`](assembly/tsconfig.json)

Editor typing for AssemblyScript sources (extends `assemblyscript/std/assembly.json`). It is not used by `tsc` checks.

### [`assembly/index.ts`](assembly/index.ts)

The export surface: `linearToDb`, the `eq*` functions (the component equalizer), the `fft*` functions, the `faft*` functions (FAFT, and from `tones.ts` the joint tone fit), the `meter*` functions, the `bank*` functions (the band filter), the `sides*` functions, the `resample*` functions, the `sw*` (SinWhisky), `swc*` (SWC codec) and `swl2*` (SWL2) functions, and the `xcorr*` functions.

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

### [`assembly/sides.ts`](assembly/sides.ts)

Times the left and right sources of a stereo program in one recording. It shares `xcorr.ts`'s transform, input and output, so `configureXcorr` first and read the arrivals with the `xcorr` peak functions afterwards.

- **Method:** add Hann-windowed blocks of left, right and recording. Per frequency, take out of the recording and of one channel what the other channel explains. The phase of the rest, weighted by its coherence less the bias of the block count, gives the envelope of that side's arrivals. Lag 0 is at n/2, and one clean arrival peaks at 1.
- **Key symbols:** `sidesInit(low, high)` (at most 1,024 bins), `sidesAdd(signal)` (0 left, 1 right, 2 recording, from the shared input), `sidesSolve(side)` (0 left, 1 right; false where the channels are the same), and `sidesSigma(value)`, the arrival's standard deviation in samples from its peak height.
- **Static memory:** 120 KB.
- **Tests:** [`test/sides.test.ts`](test/sides.test.ts): both sides timed when the channels share most of their sound; the reported deviation against the errors made, loud and faint; nothing from a mono program or silence; refused bands and blocks.
- **Common mistakes:** weighting by the maximum-likelihood C²/(1 − C²). A few held notes then dominate, and their sidelobes pass for arrivals milliseconds off.

### [`assembly/bank.ts`](assembly/bank.ts)

The band filter of [`PROTOCOL.md` §9.7](../docs/PROTOCOL.md#97-the-band-filter), one 480-frame slot at a time by overlap-save. The bands add back to the input exactly, no control amplifies any frequency, and the latency is 784 frames.

- **Key symbols:** `bankReset`, `bankRetarget` (reads `bankGainsPtr` and `bankDelaysPtr`; false for controls no plan may carry), `bankProcess`, and the fixed `bankInputPtr` and `bankOutputPtr`.
- **Static memory:** about 230 KB.
- **Tests:** [`test/bank.test.ts`](test/bank.test.ts): against a direct convolution, the neutral plan bit for bit, no amplification, mutes, corrections, the one-second ramp and the plan that waits for it. It also checks the [shared vectors](../docs/band-equalizer-vectors.tsv) both cores run, and the first slot of the [renderer trace](../docs/program-renderer-vectors.tsv) against the `resample` kernel.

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

- **The curve:** through every three consecutive samples passes one circle (x scaled by the triplet's range, as `swFit` fits it), with its angles unwrapped in the direction that visits the middle point (sinwhisky.rs `arc_angles`; `swFit` keeps the 2014 original's direction rule instead). Read at equal angles, its arc over one sample interval is a rotation `y(u) = y_start + a·(cos(r·u) − 1) + b·sin(r·u)`. Each interval averages the two circles that cover it (the AFT's angular frame; one at the ends), a straight, flat or numerically inconsistent triplet giving the samples' line, so the curve passes through every sample. 20 f64 per interval (`STRIDE`): `y0`, `slope`, then two arcs × `ARC` 9 (`a`, `b`, rate, cos rate, sin rate, and the endpoint data f′(0) = r·b, f′(1), f(1) and r²·a of the deviation f, with cos r − 1 = −2 sin²(r/2)), the weights folded in. `faftCrop(first, count)` keeps a window inside context samples (the equalizer prepares T + 3 and keeps T, so the window's curve is the whole signal's).
- **The transform:** over the window [0, n − 1), Σ e^{−iωk}·Φ_k(ω), the support phase chained by one complex product per interval (re-anchored with sin/cos every 64): "rotate and add". Each arc in **endpoint form** (sinwhisky.rs, commit 2e1940f): Φ_dev = [f′(1)q − f′(0) + iω f(1) q + r²a E₀(−ω)] / ((ω − r)(ω + r)) with q = e^{−iω}, one real division; derivatives differentiate the same quotient (F′ = (N′ − 2ωF)/D, F″ = (N″ − 4ωF′ − 2F)/D). Within `ENDPOINT_GUARD` (|ω ∓ r| < 0.05, values and derivatives alike) the **moment form**: E₀(δ) = (e^{iδ} − 1)/(iδ) at δ = ±r − ω, each arc's e^{±ir} prepared once. E₀ and E₁ use their series under |δ| < 0.05 (|δ| < 0.5 for the derivative moments). sinwhisky.rs guards |δ·L| < 0.5 on its longer supports; on unit intervals 0.05 gives the same values and peaks 1.2–3.9× faster (measurements above). The periodic Hann window is ½F(ω) − ¼F(ω ∓ 2π/T); values are normalized by T (or T/2), so a unit sinusoid reads about 0.5, with phase origin at the window start. Frequencies above π are the curve's own content, not recorded content.
- **Peaks** (`faftPeaks`, sinwhisky.rs `Faft::peaks`): a scan spaced by the window's duration ((2π/T)/density), its local maxima over the relative floor as seeds (a parabola on log magnitude to start), Newton on |F|² with exact first and second derivatives (closed-form moments ∫uᵏe^{iδu}du, centred phase origin) inside a bracket narrowed by the derivative's sign, bisection otherwise; maxima on a bracket edge and unconverged seeds dropped; peaks within a quarter of 2π/T merged, the strongest kept.
- **The curve's response:** SinWhisky's circles follow a tone exactly at low frequencies and lose some of its fundamental near Nyquist (−0.01 dB at 0.3 rad/sample, −0.45 dB at 1.23, −4 dB at 2.52), depending on the frequency alone. Frequencies are unaffected (a clean tone is found to 1e-8 rad/sample or better at every frequency); `Dsp.faftToneGain` measures the response once and `faftPeaks` reports amplitudes corrected by it.
- **Batches and the fast path** (for `tones.ts` and `eq.ts`; exported for the batch path as `faftBatchOmegasPtr`, `faftBatchOutPtr`, `faftBatchMax`, `faftRectBatchFast(count)` and `faftAtoms32Ptr` (the f32 rotations, converted if needed), besides `faftValuesFast`): `batchOmegas`/`batchOut` (`MAX_BATCH` 2048), `rectBatch` (scalar or two lanes), `derivativesBatch` (centred F, F′, F″; `rectDerivativesPair` in two lanes, the moment form per lane inside the guard through `arcMoments`), and `rectQuad`/`rectBatchFast`: four f32 lanes on `atoms32` (converted on first use after each prepare), blocks of 64 intervals summed into f64, the support phase re-anchored from an f64 chain each block; about 1e-6 of the largest value. `faftScan` mode 2 and `faftValuesFast` use it.
- **Static memory:** `input` (4096 f32), the rotations (4096 × 20 f64) and their f32 copy, `omegas` (8192 f64), `output` (8192 complex), `peaks` (256 × 4 f64), and the batch buffers: about 1.3 MB per instance.
- **Key symbols:** `faftPrepare(length)` (the interval count, or −1 for fewer than 2 samples, more than 4096, or a non-finite one), `faftEvaluate(position)` (the curve, NaN outside), `faftValues(count, hann, simd)`, `faftValuesFast(count, hann)` (four f32 lanes, at most 682 frequencies), `faftScan(lower, step, count, density, mode)` (magnitudes; mode 0 scalar, 1 two f64 lanes, 2 four f32 lanes; with `density` > 0 the Hann neighbours come from one extended rectangular grid), `faftCrop(first, count)`, `faftPeaks(lower, upper, density, relativeFloor, maxPeaks, hann, tolerance)`, and the pointers and limits (`faftInputPtr`, `faftAtomsPtr`, `faftAtomStride`, `faftIntervals`, `faftOmegasPtr`, `faftOutputPtr`, `faftPeaksPtr`, `faftMaxInput`, `faftMaxQueries`, `faftMaxPeaks`). `rectPair` is the SIMD path: two frequencies per `f64x2` lane pair, one division per arc.
- **Tests:** [`test/faft.test.ts`](test/faft.test.ts):
  - the curve passes through every sample and matches an independent double-precision reference between them (lines where flat or straight);
  - values equal Gauss–Legendre quadrature of that reference curve to 1e-10 of the strongest, rectangular and Hann, at DC, 1e-9, between bins, at an arc's own rate, above π, and negative;
  - near every arc's resonance, inside the guard, at it and outside it, both forms equal quadrature (scalar and SIMD);
  - the SIMD path equals the scalar one to 1e-12, a Hann scan equals its values, and four f32 lanes stay within 3e-6 of the strongest (values and scans);
  - a unit tone reads 0.5 at low frequencies and amplitude 1 after the response at any, with its frequency within 2e-6;
  - three tones (one a 19.25 kHz pilot) within a twentieth of a bin in noise, two tones 3 bins apart kept apart, a 300 ppm Doppler read to 3e-6;
  - validation of sizes, non-finite input and frequencies, scans and peak options.
- **Common mistakes:**
  - Reading a tone's amplitude off the curve's magnitude near Nyquist: use `amplitude` (the response undone).
  - Expecting a dense spectrum to beat an FFT: a query is O(intervals), a grid O(intervals × frequencies). FAFT is for values between bins and refined peaks; for a dense grid use the SIMD scan, or the GPU.
  - Chaining support phases in f32 (the GPU): the error grows with the interval index. `src/gpu.ts` splits ω/2π so the phase is exact instead; `rectQuad` re-anchors from an f64 chain every 64 intervals.
  - Widening `ENDPOINT_GUARD` back to sinwhisky.rs's 0.5: on unit intervals most low-frequency arcs fall inside it and every SIMD lane then computes both forms (the scan got 28 % slower).
  - Using the fast path where a peak's frequency or a tone's level must be exact: it is 1e-6, for the equalizer's analysis.

### [`assembly/tones.ts`](assembly/tones.ts)

The jointly fitted tone model of a prepared FAFT window (sinwhisky.rs `src/faft/pursuit.rs` `fit`, `kernel`, `energy`; `src/faft/banded.rs` `fit_banded`, `fit_refined`; PAPER_EQ_COMPRESSION §2.4). Not ported: `pursue` and `PeakTracker` (the Levenberg–Marquardt polish and frame tracking).

- **The kernel:** `kernel(ν, hann)`: the normalized centred K(ν)/W and its first two ν-derivatives (rectangular T·sinc(νT/2), Hann ½K(ν) + ¼K(ν ∓ 2π/T), W = T or T/2; sinc's Taylor series under 0.5).
- **The fit** (`fitTones(src, count, reach, hann, mode)`): frequencies sorted (distinct, ≥ 0, at most `MAX_TONES` 256); centred values a(ω) from one batch; band Gram matrices G = ½(k(ω_p − ω_q) ± k(ω_p + ω_q)) (cosine +, sine −) within `reach` and at most `MAX_WIDTH` 64 neighbours; band Cholesky with numerically dependent atoms dropped (`diagonal ≤ 1e-9` or `v ≤ 1e-10·diagonal`: a sine atom at DC); the ascending pass z = L⁻¹b (Σz² the explained energy over W), the descending pass for the amplitudes α, β (value c = (α/2, −β/2) centred), and Takahashi's selected inversion for diag(G⁻¹), so significance = sqrt(½Σ x_p²/(G⁻¹)_pp).
- **Refinement** (`refineTones`): each round, each frequency moves by one Newton step (at most a quarter resolution) on its partial residual |a(ω) − Σ_{q≠p} tone_q(ω)|², the others removed through K, K′, K″; then a refit; tones that meet keep one; stops when no step exceeds `tolerance`. In `FAST` mode a(ω)'s derivatives are central differences of values `FAST_STEP` 0.02 resolution apart (`differenced`), F itself the fit's `observed`.
- **Modes:** `SCALAR`, `SIMD` (two f64 lanes), `FAST` (four f32 lanes), and a host's two halves of FAST: `PLAN` (3: list the rectangular frequencies a step needs in the FAFT batch, `tonePlanned` of them, and stop) and `EXTERNAL` (4: read their values from the batch output, where the host wrote them). `refineStep(reach, hann, mode)` is one FAST refinement round in those two halves (the Newton step into `toneMovedPtr`, the largest move in `toneLargestStep`); `refineTones` runs the same `newtonStep`.
- **Energy and the bound:** `faftEnergy(hann)`: ∫y²w by 16-point Gauss–Legendre panels per interval (at most π of phase each); `faftFitResidual(energy)`: E − W·Σz² for an untruncated fit, else the full quadratic form of both systems (O(n²) kernels); the bound sqrt(E_r/W) holds at every real frequency.
- **Static memory:** about 0.8 MB (four band matrices of 256 × 65 f64).
- **Key symbols:** exports `faftFit(count, reach, hann, mode)`, `faftFitRefined(count, reach, iterations, tolerance, hann, mode)` (frequencies from `faftOmegasPtr`), `faftFitPtr` (6 f64 per component: ω, value re/im at the window start, observed re/im, significance), `faftFitStride`, `faftFitCount`, `faftFitDegenerate`, `faftFitExplained`, `faftFitTruncated`, `faftFitResidual`, `faftEnergy`, `faftKernel(ν, hann, order)`, `faftDerivatives(count, hann, simd)`/`faftDerivativesPtr` (centred normalized F, F′, F″), `faftMaxTones`; for `eq.ts` and exported for the batch path: `fitTones`, `refineTones`, `refineStep`, `tonePlanned`, `toneMovedPtr`, `toneLargestStep`, `toneOmega`, `toneAlpha`, `toneBeta`, `toneSignificance`, `toneObserved` (`faftFit` takes `PLAN` and `EXTERNAL` too).
- **Tests:** [`test/tones.test.ts`](test/tones.test.ts): the kernel (1 at 0, its nulls, derivatives against differences); centred derivatives, two lanes against scalar to 1e-12 and both against differences; amplitudes against an independent dense least-squares fit by quadrature of the reference curve to 1e-9 (1e-5 with a 16-bin reach, which truncates), two tones 1.4 bins apart resolved; the residual bound above the residual spectrum at 900 frequencies, the energy against quadrature; refinement from seeds 0.15–0.2 resolution off the tones to 2e-3 resolution; banded against dense on twenty harmonics of 55 Hz; DC; validation.
- **Common mistakes:** reading a tone's level near Nyquist off its fit (the curve's response: `faftToneGain`); a reach so short that truncated sidelobes move the amplitudes (16 resolutions moves them about 1e-5).

### [`assembly/eq.ts`](assembly/eq.ts)

The component equalizer (sinwhisky.rs `src/bands.rs`, `src/analog.rs`; PAPER_EQ_COMPRESSION §§2–3), **experimental**, as a stream with a fixed latency.

- **Per hop** (window k of T samples centred at kH, H = T/2, run when sample (k + 1)H + 1 arrives): the window's T + 3 samples prepared and cropped to its T intervals; seeds from the Hann FFT (`fft.ts`, so an equalizer instance must not share the FFT with another user) as local maxima over the relative floor below `upper`, parabola on dB; the joint fit (`FAST`), the significance prune, `refine` rounds, frequencies under half a resolution snapped to DC; each tone α cos ωu + β sin ωu synthesized with the Hann window by a rotating phasor into the bands its crossover weights give (brick wall, or a raised cosine of `halfWidth`), overlap-added into f32 tonal rings; the residual r = x − Σ tonal of the samples both windows have covered (exact: completeness does not depend on the fit).
- **The residual filters:** per edge a Butterworth low-pass of `order` (poles, residues as `analog.rs`), applied to r's line curve exactly: the forward state ξ(n + 1) = e^p ξ(n) + c₀φ₁(p) + c₁φ₂(p); zero-phase (|H|², sinwhisky.rs's forward–backward pass) by a backward recursion η(n) = e^p η(n + 1) + α c₀ + β c₁ + Σ_j γ_j ξ_j(n) started `lookahead` hops ahead from zero (its α, β, γ exact integrals by 32-point Gauss–Legendre; the forward states kept every `CHECK` 64 samples and rebuilt between, so no per-sample state is stored), or causal (lookahead 0: the forward output). Bands are complementary differences; the last takes the exact remainder.
- **The batch path:** `windowSeeds` (the window prepared and its seeds) is shared with `eqWindowSeeds` (the host's curve in the FAFT input, seeds in `eqSeedsPtr`); with `eqUseToneSlot(true)` each hop synthesizes the tones the host left in `eqToneSlotPtr` (count, then ω, α, β) instead of fitting; `eqReach`, `eqRefine` and `eqRelativeFloor` give the fit's parameters as configured. `Dsp.equalizeBatch` drives it.
- **Output:** y = Σ_b g_b (tonal_b + low_b − low_{b−1}), gains ramped linearly over each output block; the bands themselves on request. Latency (lookahead + 2)·H + 2 samples (92.9 ms at T = 2048, 44.1 kHz, two hops).
- **Limits:** `MAX_CHANNELS` 2 (each with its own state), windows 256–2048 (powers of two), at most 5 edges, orders 1–8, lookahead 0–3 hops, blocks of `MAX_BLOCK` 4096, at most 256 tones a window (`maxTones` 0: the residual crossover alone).
- **Static memory:** about 1.45 MB (two channels' rings).
- **Key symbols:** `eqInit(channels, window, upper, relativeFloor, maxTones, reachBins, refine, edgeCount, halfWidth, order, lookahead)` (edges in `eqEdgesPtr` first; returns the latency or −1), `eqSetGains()` (from `eqGainsPtr`), `eqProcess(channel, count, writeBands)` (`eqInputPtr` → `eqOutputPtr`, `eqBandsPtr`), `eqLatency`, `eqBands`, `eqTruncationDb` (the slowest pole's decay over the lookahead), `eqWindows`, `eqTones`, `eqLastTones`, `eqMaxBlock`, `eqMaxBands`, `eqMaxChannels`.
- **Departures from sinwhisky.rs** (each measured in [`EQ_CODEC_EXPERIMENTS.md`](../simulator/EQ_CODEC_EXPERIMENTS.md)): the triplet curve, not the hierarchical fit; FFT seeds moved onto the tones by refinement instead of exact |FAFT| maxima; differenced derivatives; the zero-phase pass truncated at the lookahead; a stream instead of whole buffers.
- **Tests:** [`test/eq.test.ts`](test/eq.test.ts): the batch path (`equalizeBatch` with WebAssembly values) is the stream bit for bit, output and bands, with 0, 1 and 3 refinement rounds, a raised-cosine crossover, causal filters and a tone cap; unit gains return the input bit-exactly at every lookahead and the bands add up to it; any block size and the other channel change nothing; a tone 0.4–3 bins from an edge leaks under −60 dB where the residual crossover alone splits it; gains per band within 0.05 dB and a zero gain removes its band; the residual crossover alone is symmetric (zero-phase) with the response 1/(1 + (ω/edge)⁸); validation.
- **Common mistakes:** calling `eqProcess` on the audio rendering thread: the block that completes a hop carries its whole analysis (15.8 ms against 2.9 ms of audio in 128-sample stereo blocks); run it on a worker behind a ring buffer. An edge under about 60 Hz with two hops of lookahead: check `eqTruncationDb`.

### [`assembly/swl2.ts`](assembly/swl2.ts)

SWL2's correction layer (sinwhisky.rs `src/layered/correction.rs`, `coder.rs`; byte layout in its `docs/SWL2.md` §4), **experimental**. The wrapper frames streams (§1).

- **Coder:** the LZMA-style range coder (32-bit range, two-rate 12-bit probabilities clamped to 31..4065), direct bits, the adaptive gamma code (prefix per position, a tree for two bits below the leading one), indices with 24 running-magnitude contexts, predictors as "same", deltas or key coefficients. A counting mode sizes trials without writing.
- **Prediction:** closed-loop LPC (orders 0–32, Levinson–Durbin on the Tukey-windowed autocorrelation with the history's quantization noise on lag 0, 15/12/9-bit coefficients, rounding half away from zero), then three sign-sign LMS stages (1024/15, 256/13, 16/11) whose sum of the first `uses` adds to the prediction, all integer; index q = ⌊(x − p + τ)/(2τ + 1)⌋, so every sample is within τ.
- **The cascade in SIMD:** i32 weights, inputs and steps as sinwhisky.rs's; each stage's update (four weights per i32x4 add or subtract, clamped to ±2²⁰) is fused with its next prediction (`i64x2.extmul` products, exact), so the decoder runs at 1.3× native time.
- **Encoder:** per block, every order ranked by an estimate, then sized exactly (counting coder) at three precisions with the previous predictor (`full`: every ranked order, as `encode_auto`; `fast`: the two best), the cascade tried on the best candidates (`full`: the two best and the best of order ≤ 2 and 3–8, each number of stages; `fast`: the best, every number of stages sized from one run, exact when lossless, an estimate when lossy), the choice re-run for real. Trials run on copies (`trialModels`, `scratchCascade`).
- **Slots:** `MAX_SLOTS` 8 states (probabilities and magnitude, the previous predictor, the last 32 samples, the cascade, the fast encoder's last stage count), copied between trials (`swl2Copy`); a key segment resets (`swl2Reset`).
- **Static memory:** about 2.3 MB (slots, the encoder's 768 KB payload window, block buffers).
- **Key symbols:** `swl2EncodeBegin(slot, tolerance, exponent, cascade, effort)`, `swl2EncodeBlock(count)` (from `swl2SamplesInPtr`, the reconstruction to `swl2SamplesOutPtr`), `swl2EncodeBytes`/`swl2EncodeDrained`, `swl2EncodeEnd`; `swl2DecodeBegin(slot, tolerance, available, final)` (the payload window `swl2BytesInPtr`), `swl2DecodeRun(count)` (stops when the window runs low), `swl2DecodeConsumed`/`swl2DecodeRefill`, `swl2DecodeEnd`; `swl2Reset`, `swl2Copy`, and the limits.
- **Tests:** [`test/swl2.test.ts`](test/swl2.test.ts) with [`test/fixtures/swl2/`](test/fixtures/swl2) (three streams sinwhisky.rs encoded from the synthetic signal the test builds, by [`simulator/src/experiments/swl2-reference`](../simulator/src/experiments/swl2-reference): lossless stereo in segments with keys, τ = 16 stereo, τ = 128 mono LPC only with 512-sample blocks): each decodes here within its tolerance, and this encoder writes the same bytes; round trips at four tolerances, cascade on and off, both efforts; key segments decode alone; corrupt, truncated and unsupported (gradient) streams are rejected without trapping.
- **Common mistakes:** restoring the model's running magnitude after the real run of a block (only trials must leave it unchanged; this broke every stream past its first block); sizing a trial's header with the wrong number of stages (direct bits move the range coder's size); reading Rust's `f64::round` as `Math.round` (half away from zero, not half up).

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
  - `sidesReset(lowBin, highBin)`, `sidesAdd(left, right, capture)`, `sidesSolve('left' | 'right')` and `sidesSigma(value)`: the two-sided estimator, after `configureXcorr`.
  - `bandBank` (the fixed `{ input, output, latencyFrames }` views), `bandBankReset`, `bandBankRetarget(gainsDb, delaysNanos?)` and `bandBankProcess`; `RangeError` for controls no plan may carry.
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
  - FAFT additions: `faftValues(..., { fast })` and `faftScan(..., 'fast')` (four f32 lanes), `faftDerivatives(omegas, { hann, simd })` (a view), `faftKernel(ν, { hann, order })`, `faftFit(omegas, { reachBins, refine, tolerance, hann, simd, fast, energy })` (`FaftFit`: `FaftComponent`s with each tone's amplitude and phase about the window centre, significance, observed value; `degenerate`, `truncated`, and with `energy` the energy, residual and bound; allocates), `maxFaftTones`.
  - The batched equalizer: `equalizeBatch(signal, options, gains?, evaluate?)` (async): every window's curve and seeds, then the fit's steps as per-window generators (the seeds' fit, the significance prune, `refine` rounds through `refineStep`, the DC snap: `analyse`'s arithmetic) that yield each step's FAFT values (`PLAN`), all windows' requests of a round evaluated at once by `evaluate` (`FaftBatchEvaluator`; default `faftBatchValuesWasm`, the stream's own f32-lane values, so the result is the stream's bit for bit; `FaftGpu.batchEvaluator()` on WebGPU, which `needsAtoms`: the windows' f32 rotations from `faftAtoms32Ptr`), fitted (`EXTERNAL`; a window refits from its own values when others ran in between), then the stream with each hop's tones in the slot, blocks cut where hops start. Returns output, bands, latency and `EqualizerBatchStats` (windows, fitted, rounds, values; milliseconds for seeds, evaluation, fits, stream, total). For a buffer: a phone playing 0.6–1.5 s after the DJ set holds one.
  - The equalizer: `configureEqualizer(EqualizerOptions)` → `EqualizerViews` (latency, bands, the fixed input, output and band views, `truncationDb`), `setEqualizerGains(gains)`, `processEqualizer(channel, count, bands?)` (no allocation), `equalizerStats(channel)`, and `equalize(signal, options, gains?)` (whole signals, latency removed; allocates).
  - SWL2: `encodeSwl2(channels, Swl2Options)` → `Swl2Encoded` (the stream, what it decodes to, and per segment its key, `SWL2_STEREO` mode, block exponents and bytes): segment by segment as sinwhisky.rs's `encode_auto` without layers (the stereo mode from the four plain codings, lossless only; the block exponent walked from 13, or 12 without the cascade; keys every `keyInterval` segments), and `decodeSwl2(bytes, first?)` (from a key segment; streams with gradient or anchor chunks are rejected). Both allocate; 1–6 channels to encode, 1–8 to decode, samples under 2²³.
  - `DspExports` types the raw module.
- **Common mistakes:** Holding a `spectrum` view across a later `configureFft` with a different size. The view's length is then wrong.

### [`src/gpu.ts`](src/gpu.ts)

FAFT on WebGPU (compute tier 3): `FAFT_WGSL` (one invocation per frequency over every interval's two arcs in endpoint form, the moment form within |ω ∓ rate| < 0.25 with E₀'s series under |δ| < 0.25, the support phase from ω/2π split on the CPU into a part with at most 11 significant bits, whose product with the interval index is exact in f32, and a small rest) and `FaftGpu`: `create(gpu?)` (null without WebGPU or an adapter), `rect(atoms, stride, omegas)` (unnormalized (re, im) pairs, f32; at most 4096 intervals), `batchEvaluator()` (a `FaftBatchEvaluator` for `Dsp.equalizeBatch`: the batch's f32 rotations uploaded once, each round's frequencies of every window in one dispatch, each with its window's offset (`bases`); `destroy()` frees the upload), `scan(atoms, stride, lower, step, count, density)` (normalized magnitudes as `Dsp.faftScan`, the Hann combination on the CPU), and `destroy()`. f32 on the GPU, sums Kahan-compensated (about 1e-6 of the strongest): for dense scans, seeds and the equalizer's batched fits, not Newton peaks. WebGPU's usage flags are local constants (TypeScript's DOM types declare none). Node has no WebGPU; the DJ app's smoke test checks parity and times it (see the measurements above).

### [`test/dsp.test.ts`](test/dsp.test.ts), [`test/xcorr.test.ts`](test/xcorr.test.ts), [`test/resample.test.ts`](test/resample.test.ts), [`test/sinwhisky.test.ts`](test/sinwhisky.test.ts), [`test/swc.test.ts`](test/swc.test.ts), [`test/faft.test.ts`](test/faft.test.ts), [`test/tones.test.ts`](test/tones.test.ts), [`test/eq.test.ts`](test/eq.test.ts), [`test/swl2.test.ts`](test/swl2.test.ts), [`test/bank.test.ts`](test/bank.test.ts), [`test/sides.test.ts`](test/sides.test.ts)

`node:test` suites that load `build/projx-dsp.wasm` from disk: FFT and meter, cross-correlation, resampling, SinWhisky, SWC, FAFT, the tone fit, the equalizer, SWL2, the band filter, and the two-sided estimator. [`test/curve-reference.ts`](test/curve-reference.ts) (not a suite) is the independent reference curve, its Gauss–Legendre quadrature, and the deterministic test signal they share.

### [`test/fixtures/swl2/`](test/fixtures/swl2)

Three SWL2 streams encoded by sinwhisky.rs (`swl2-reference encode`/`fixed`) from the signal `swl2.test.ts` builds (36 KB). Regenerate them only from sinwhisky.rs, never from this encoder.

### [`tsconfig.json`](tsconfig.json)

Type-checks `src` and `test`. `lib` includes `dom` only for the `WebAssembly`/`BufferSource` types; the wrapper uses no DOM APIs.

## Commands

Run from the repository root (npm workspaces).

```sh
npm run build -w projx-dsp   # assembly → build/projx-dsp.wasm (+ .wat)
npm run check -w projx-dsp   # typecheck + build + tests (verified 2026-10-05: 61 tests)
npm run smoke -w projx-dj-app   # includes FAFT on WebGPU against the WebAssembly reference, with timings
```

Inspect the generated code in `build/projx-dsp.wat` when optimizing.

## Planned kernels

Each item below needs a reference implementation and parity tests when added.

- **Real-input FFT** for `xcorr`: it transforms real signals with a complex FFT today. Add it only if profiling shows a need.
- **Probe signal generation:** exponential sine sweep or MLS, deterministic across platforms.
- **Dynamics:** a limiter/compressor for the DJ master bus. This is audio dynamics, not data compression.
- **Transport codec:** use platform Opus (tier 4), at 48–64 kbit/s with 10 ms frames ([`CODEC_EXPERIMENTS.md`](../simulator/CODEC_EXPERIMENTS.md)). SWC (above) is an experimental, dependency-free alternative with 1 ms-class delay and less compute, but it needs about 1.3 times Opus's bits on dance music and several times more on orchestral music. Adopting it would take a contract in `docs/`, native ports of its bit-exact prediction loop (or the Wasm runtime on phones), and listening tests. SWL2 (above) is lossless at 13–15 % under FLAC and within 16 PCM16 units at 90–260 kbit/s, but its state crosses segments of at least 93 ms and its error is white: not a transport codec for 10 ms datagrams ([`EQ_CODEC_EXPERIMENTS.md`](../simulator/EQ_CODEC_EXPERIMENTS.md)).
- **SWL2's gradient and anchor layers:** they need sinwhisky.rs's tone tracks and binary64 renders (exact only where they were encoded), and paid in its measurements only on a quiet passage at τ = 128. Port them only with a measured need.
- **The equalizer in the DJ app:** a worker behind a `SharedArrayBuffer` ring (its hop's analysis exceeds a render quantum), with the knobs' gains and a bypass; or spread a hop's analysis over its blocks.
- **Program timing at a low rate:** correlate the known program with the microphone at 4–8 kHz and refine the peak by sinc interpolation (µs precision at a fraction of the work; `CODEC_EXPERIMENTS.md` §3), for §7's continuous refinement.
- **ML features:** onset/beat detection and loudness (EBU R128) as kernels. Model inference goes through an ML runtime (tier 4); which model and for what purpose is still to be decided.
