# AppX DSP Kernels — Agent Reference

Scope: everything under `dsp/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

`appx-dsp` holds AppX's **signal-processing kernels**, written once in [AssemblyScript](https://www.assemblyscript.org/) (a TypeScript dialect) and compiled to one small WebAssembly module (`build/appx-dsp.wasm`, about 4.5 KB). A zero-copy TypeScript wrapper ([`src/index.ts`](src/index.ts)) loads it.

The same module runs in:

- Node, for tests.
- The Electron DJ app, in its AudioWorklet (verified end to end).
- The mobile WebViews (**Planned**).
- Natively on mobile through an embedded WebAssembly runtime (**Planned**, needs user approval).

This is the project's "write generic code, compile it for speed" layer.

**Status:** `fftSpectrumDb` (radix-2 FFT, Hann window, dBFS magnitude) and the block level meter are implemented and tested. The calibration cross-correlation (GCC-PHAT), the transport codec, dynamics processing, and ML are **Planned** (see [Planned kernels](#planned-kernels)).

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

The export surface: `linearToDb`, the `fft*` functions, and the `meter*` functions.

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
- **Tests:** [`test/dsp.test.ts`](test/dsp.test.ts) checks two-tone parity with the DFT, absolute calibration, the silence floor, and size validation.
- **Common mistakes:**
  - Using a symmetric Hann window (`/(n−1)`); it breaks the 0 dBFS calibration.
  - Changing `MAX_LOG2` without resizing every `memory.data` literal.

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
  - `analyzeLevel(samples, into?)`: chunked through the 4096-frame block.
  - `linearToDb`, `minFftSize`, and `maxFftSize`.
  - `DspExports` types the raw module.
- **Common mistakes:** Holding a `spectrum` view across a later `configureFft` with a different size. The view's length is then wrong.

### [`test/dsp.test.ts`](test/dsp.test.ts)

`node:test` suite that loads `build/appx-dsp.wasm` from disk.

### [`tsconfig.json`](tsconfig.json)

Type-checks `src` and `test`. `lib` includes `dom` only for the `WebAssembly`/`BufferSource` types; the wrapper uses no DOM APIs.

## Commands

Run from the repository root (npm workspaces).

```sh
npm run build -w appx-dsp   # assembly → build/appx-dsp.wasm (+ .wat)
npm run check -w appx-dsp   # typecheck + build + tests (verified 2026-09-25)
```

Inspect the generated code in `build/appx-dsp.wat` when optimizing.

## Planned kernels

Each item below needs a reference implementation and parity tests when added.

- **GCC-PHAT cross-correlation** (automatic acoustic calibration, [`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned)): FFT of the probe and the recording, a phase-transform weighting, an inverse FFT, and the peak index with sub-sample interpolation. It needs an inverse FFT and a real-input FFT.
- **Probe signal generation:** exponential sine sweep or MLS, deterministic across platforms.
- **Dynamics:** a limiter/compressor for the DJ master bus. This is audio dynamics, not data compression.
- **Transport codec:** use platform Opus (tier 4) rather than a hand-written kernel.
- **ML features:** onset/beat detection and loudness (EBU R128) as kernels. Model inference goes through an ML runtime (tier 4); which model and for what purpose is still to be decided.
