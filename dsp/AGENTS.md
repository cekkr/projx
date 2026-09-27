# AppX DSP Kernels — Agent Reference

Scope: everything under `dsp/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

`appx-dsp` holds AppX's **signal-processing kernels**, written once in [AssemblyScript](https://www.assemblyscript.org/) (a TypeScript dialect) and compiled to one small WebAssembly module (`build/appx-dsp.wasm`, about 9 KB). A zero-copy TypeScript wrapper ([`src/index.ts`](src/index.ts)) loads it.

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
- The cross-correlation and resampling kernels' first user is the simulator; no product code calls them yet.
- **Planned** (see [Planned kernels](#planned-kernels)): the transport codec, dynamics processing, and ML.

## Compute tiering (project rule)

Pick the lowest tier that meets the budget, and move up only with a profiler measurement recorded in this file:

1. **WebAssembly kernel here**, scalar code. This is the default for all DSP.
2. **WebAssembly SIMD** (`--enable simd`, `v128`) in the same kernel. Keep the scalar path for tests.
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

- **Exports:** `.` → `src/index.ts`, and `./appx-dsp.wasm` → `build/appx-dsp.wasm`. The DJ app's build resolves the module through this export.
- **Scripts:** `build` (`asc … --target release`), `test` (build, then `node --test`), `typecheck`, `check`.
- **Dev dependencies:** `assemblyscript` 0.28, `typescript`, `@types/node`.

### [`asconfig.json`](asconfig.json)

AssemblyScript build targets. `release` sets `optimizeLevel 3`, `noAssert`, `outFile build/appx-dsp.wasm`, and `textFile build/appx-dsp.wat`. The shared options set `runtime: "stub"` and `bindings: false`: there is no generated JS glue, because the wrapper is hand-written.

### [`assembly/tsconfig.json`](assembly/tsconfig.json)

Editor typing for AssemblyScript sources (extends `assemblyscript/std/assembly.json`). It is not used by `tsc` checks.

### [`assembly/index.ts`](assembly/index.ts)

The export surface: `linearToDb`, the `fft*` functions, the `meter*` functions, the `resample*` functions, and the `xcorr*` functions.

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
  - `DspExports` types the raw module.
- **Common mistakes:** Holding a `spectrum` view across a later `configureFft` with a different size. The view's length is then wrong.

### [`test/dsp.test.ts`](test/dsp.test.ts), [`test/xcorr.test.ts`](test/xcorr.test.ts), [`test/resample.test.ts`](test/resample.test.ts)

`node:test` suites that load `build/appx-dsp.wasm` from disk: FFT and meter, cross-correlation, and resampling.

### [`tsconfig.json`](tsconfig.json)

Type-checks `src` and `test`. `lib` includes `dom` only for the `WebAssembly`/`BufferSource` types; the wrapper uses no DOM APIs.

## Commands

Run from the repository root (npm workspaces).

```sh
npm run build -w appx-dsp   # assembly → build/appx-dsp.wasm (+ .wat)
npm run check -w appx-dsp   # typecheck + build + tests (verified 2026-09-26)
```

Inspect the generated code in `build/appx-dsp.wat` when optimizing.

## Planned kernels

Each item below needs a reference implementation and parity tests when added.

- **Real-input FFT** for `xcorr`: it transforms real signals with a complex FFT today. Add it only if profiling shows a need.
- **Probe signal generation:** exponential sine sweep or MLS, deterministic across platforms.
- **Dynamics:** a limiter/compressor for the DJ master bus. This is audio dynamics, not data compression.
- **Transport codec:** use platform Opus (tier 4) rather than a hand-written kernel.
- **ML features:** onset/beat detection and loudness (EBU R128) as kernels. Model inference goes through an ML runtime (tier 4); which model and for what purpose is still to be decided.
