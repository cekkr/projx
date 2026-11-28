# Equalizer and codec experiment: FAFT, the component equalizer and SWL2

R. Cecchini's sinwhisky.rs (the sibling checkout `../sinwhisky.rs`) added three things after FAFT's first port to `projx-dsp` (2026-10-02): an endpoint-form kernel for FAFT's arcs and the selection of relevant frequencies as a jointly fitted tone model; a band divider and equalizer built on that fit (`bands.rs`, `analog.rs`); and SWL2, a layered lossless and near-lossless codec (`layered/`). This experiment measures their ports to `projx-dsp` ([`dsp/AGENTS.md`](../dsp/AGENTS.md)) for quality, cost and speed, against conventional equalizers and codecs and against sinwhisky.rs itself, natively. Nothing here is transmitted to phones and no contract changes.

## Reproduce

```sh
CARGO_TARGET_DIR="$TMPDIR/swl2-reference" cargo build --release --offline \
  --manifest-path simulator/src/experiments/swl2-reference/Cargo.toml   # needs ../sinwhisky.rs
npm run experiment:eq-codec -w projx-simulator -- --out "$TMPDIR/eq-codec" \
  --track '/Users/richard/Music/The Best of Beethoven - (320 Kbps).mp3' \
  --rust "$TMPDIR/swl2-reference/release/swl2-reference"
npm run smoke -w projx-dj-app   # the WebGPU rows
```

- **Material:** the synthetic tests always run. With `--track`, FFmpeg decodes the excerpts sinwhisky.rs's SWL2 benchmark used (5 s stereo PCM16 at 60, 180 and 300 s; their FLAC sizes, 328,541, 230,035 and 415,142 bytes, match its published ones, so the inputs are the same) and 10 s mono at 60 s for the equalizer. Never commit them.
- **Output:** `report.md`, `results.json`, and WAV files (the excerpt equalized +6, 0, −12 dB by the component equalizer and by Linkwitz–Riley). `--sections 1,2,3,4` runs a subset.
- **Timings:** one thread, Apple M1 Pro, Node 24 (V8) for WebAssembly, Electron 44 (Apple Metal 3) for WebGPU, the Rust tool built `--release`. FFmpeg's times include starting the process. Measured 2026-10-05.

## 1. FAFT

**The endpoint kernel.** Each arc's deviation from its start value obeys f″ = −r²(f + a), so its transform needs only its end values, end slopes and r²a, prepared once: a few real products and one division per arc instead of two complex products and two divisions. Near resonance (|ω ∓ r| below a guard) the old moment form takes over. sinwhisky.rs guards |δ·L| < 0.5 on its longer supports; on projx's unit intervals that band holds most arcs at low frequencies, so the SIMD scan got 28 % slower with it. A guard of 0.05 gave the same values (1.3·10⁻¹⁴ of the strongest against quadrature, at every guard from 0.5 to 0.02) and the same peaks (frequencies within 10⁻¹⁵ rad/sample, curvatures within 1.4·10⁻¹²).

| On five 2048-sample windows of the track | moment form | endpoint form | |
| --- | ---: | ---: | ---: |
| 256 rectangular values, scalar | 5.94 ms | 4.60 ms | 1.29× |
| 256 rectangular values, two f64 lanes | 3.84 ms | 2.97 ms | 1.29× |
| 256 Hann values, two f64 lanes | 11.5 ms | 8.86 ms | 1.30× |
| Hann scan to 6 kHz (516 values), two f64 lanes | 8.58 ms | 7.31 ms | 1.17× |
| Refined peaks to 6 kHz (`faftPeaks`, 55 a window) | 435 ms | 111–132 ms | 3.3–3.9× |
| Dense Hann scan 4095 × 4095 (DJ app smoke test), scalar / SIMD | 192–195 / 124–126 ms | 138 / 91 ms | 1.4× |

**Four f32 lanes.** The equalizer evaluates many values per window and tolerates about 10⁻⁶ (its divider is complete whatever the analysis: the residual is the exact difference). `rectQuad` evaluates four frequencies per f32x4 instruction, sums blocks of 64 intervals in f32 into f64 accumulators, and re-anchors the support phase at every block from an f64 chain, so nothing drifts: the largest error against f64 was 9.3·10⁻⁷ of the largest value on music.

| Hann values at 256 frequencies, 2048 intervals | time | ns per interval and frequency |
| --- | ---: | ---: |
| scalar f64 | 17.0 ms | 10.8 |
| two f64 lanes | 8.5 ms | 5.4 |
| four f32 lanes | 4.1 ms | 2.6 |

**The jointly fitted tone model** (sinwhisky.rs `fit_banded`, `fit_refined`): the Gram matrix from the window kernel K, projections from FAFT values, one ascending pass (band Cholesky, explained energy) and one descending pass (amplitudes, Takahashi's selected inversion for significance). Its amplitudes equal an independent dense least-squares fit done by quadrature to 10⁻⁹ ([`dsp/test/tones.test.ts`](../dsp/test/tones.test.ts)). Exact derivatives cost about eight values each (24.9 ms for 64 frequencies in two lanes: the wide derivative loop spills registers, so its SIMD path gains little). So in the fast mode refinement takes a(ω)'s derivatives from differences of values 0.02 resolution apart, the other tones still removed in closed form through K′ and K″: a fit of 48 tones with three refinement rounds took **161 ms exact and 14.4 ms fast (11×)**, with the same explained energy on music (88.32 % against 88.32 % in nine windows).

**WebGPU** (the DJ app's smoke test, f32): the dense scan in 7.0 ms against 44 ms on four f32 lanes, within 1.2·10⁻⁶ of the f64 reference. But one equalizer fit's batch (144 values on a 2048-sample window) took **0.82 ms on four f32 lanes and 3.19 ms on WebGPU**, its round trip: the equalizer's iterative work (fit, refine, refit) is latency-bound, and stays on the CPU.

## 2. The component equalizer on synthetic signals

The equalizer (`projx-dsp` `eq*`) is sinwhisky.rs's divider as a stream: tones fitted jointly in Hann windows of 2048 samples (hop 1024), each assigned whole to its band and overlap-added; the residual (the source minus the tones) divided by fourth-order Butterworth low-passes applied exactly to its line curve, zero-phase through a backward pass two hops ahead (or causal), as complementary differences, so the bands add back to the source. Controls: the residual filters alone (no tones), the classic causal Linkwitz–Riley 4 crossover (its bands sum to an allpass), spectral masking (Hann 2048 STFT with brick-wall bin masks, exactly complete), and one RBJ peaking section per band.

**Selectivity.** A tone `d` resolutions (21.5 Hz) from a 1 kHz edge, in noise 74 dB down: the level that reaches the other band, relative to its own (dB).

| Method | d = −8 | −2 | −1 | −0.5 | −0.25 | 0.25 | 0.5 | 1 | 2 | 8 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| component (zero-phase) | −87.5 | −77.8 | −76.6 | −76.0 | −75.7 | −75.5 | −75.6 | −75.8 | −76.3 | −79.8 |
| component (causal) | −67.6 | −65.2 | −65.0 | −64.8 | −64.8 | −72.4 | −72.4 | −72.4 | −72.5 | −73.2 |
| Butterworth zero-phase alone | −13.1 | −3.0 | −1.5 | −0.7 | −0.3 | −0.4 | −0.8 | −1.5 | −3.0 | −11.1 |
| Linkwitz–Riley 4 | −6.6 | −1.5 | −0.8 | −0.4 | −0.2 | −0.2 | −0.4 | −0.7 | −1.5 | −5.5 |
| spectral mask (Hann 2048) | −83.9 | −48.3 | −30.3 | −31.9 | −16.0 | −9.0 | −29.0 | −26.7 | −46.7 | −83.5 |

**Gain accuracy.** Three bands at +6, 0 and −12 dB (edges 250 Hz and 2 kHz), tones at random frequencies (a third within two resolutions of an edge) in noise 50 dB down; each tone's output against its band's gain (|error|, dB).

| Method | worst | mean | worst near an edge |
| --- | ---: | ---: | ---: |
| component (zero-phase) | 0.03 | 0.006 | 0.01 |
| component (causal) | 0.03 | 0.009 | 0.01 |
| Butterworth zero-phase alone | 3.35 | 0.90 | 1.92 |
| Linkwitz–Riley 4 | 5.13 | 1.74 | 2.22 |
| spectral mask (Hann 2048) | 0.07 | 0.010 | 0.07 |
| RBJ peaking, one per band | 5.31 | 2.77 | 2.90 |

**Transients.** A click in silence with the middle band removed (gains 1, 0, 1): energy more than 64 samples before the click and after it, relative to the whole output (dB).

| Method | pre-echo | ringing |
| --- | ---: | ---: |
| component (zero-phase) | −32.7 | −37.2 |
| component (causal) | −20.3 | −21.6 |
| Butterworth zero-phase alone | −37.0 | −37.0 |
| Linkwitz–Riley 4 | −∞ | −20.2 |
| spectral mask (Hann 2048) | −28.7 | −28.7 |

- **Tones go whole to their band.** Even a quarter of a resolution from the edge, the component divider leaks 75 dB less than a crossover (which splits such a tone nearly in half) and 60 dB less than spectral masking, which assigns each tone's kernel to whichever band it falls in (the paper's Table 1). It also applies gains to 0.03 dB where crossovers and peaking sections miss by 2–5 dB near edges.
- **The price is time resolution.** A click is represented by tones spread over the window, so cutting a band leaves pre-echo a hop long (−33 dB), as an STFT's (−29 dB); a causal crossover has none. With causal residual filters the residual's compensation of that spread no longer lines up (−20 dB), so the zero-phase pass is the better default.
- **Unit gains return the input exactly** (`dsp/test/eq.test.ts`: every sample bit-identical in f32, the bands within 10⁻⁷), at every lookahead; any block size gives the same output.

## 3. The component equalizer on music: cost

Ten seconds of the track (60–70 s, mono, 44.1 kHz), edges at 250 Hz and 2 kHz, tones up to 6 kHz (at most 64 per window).

| Method | × real time | complete | latency |
| --- | ---: | ---: | ---: |
| component, zero-phase, 1 refinement round (default) | 0.228 | 4.6·10⁻⁸ | 92.9 ms |
| component, no refinement | 0.097 | 4.3·10⁻⁸ | 92.9 ms |
| component, 3 rounds (sinwhisky.rs's default) | 0.451 | 4.1·10⁻⁸ | 92.9 ms |
| component, causal residual filters | 0.218 | 4.6·10⁻⁸ | 46.5 ms |
| component, 1024-sample windows | 0.152 | 4.3·10⁻⁸ | 46.5 ms |
| component, stereo, 128-sample blocks | 0.456 | — | 92.9 ms |
| Butterworth zero-phase alone | 0.014 | 4.6·10⁻⁸ | 92.9 ms |
| Linkwitz–Riley 4 (JavaScript biquads) | 0.003 | allpass | 0 |
| spectral mask, Hann 2048 (JavaScript FFT) | 0.009 | 1.6·10⁻¹⁴ | 46.4 ms |
| sinwhisky.rs `bands.rs`, native, offline (64 tones, 1 round) | 2.194 | 4.2·10⁻⁸ | the whole signal |

- **Real time on one core, stereo**, at 0.46× with the default settings (36 tones per window), against 2.2× for sinwhisky.rs natively on the same settings (its hierarchical curve, exact |FAFT| maxima refined to 10⁻¹², exact derivatives): the port is 9.6× faster through FFT seeds that the joint refinement moves onto the tones, the f32 lanes, and differenced derivatives. Their bands agree to 23–34 dB of SNR (different curves and seeds).
- **Not in the audio callback.** A hop's analysis lands in one block: in 128-sample stereo blocks the mean block took 1.3 ms and the longest 15.8 ms, against 2.9 ms of audio. The equalizer must run on a worker behind a ring buffer (its latency, 93 ms, already exceeds any such buffer), or spread a hop's work over its blocks.
- **Cost is set by the tones, not the window.** Per second it scales with the tones per window and the refinement rounds, almost not with T (2048 or 1024).

## 4. SWL2 against FLAC, Opus and SWC

SWL2's correction layer (closed-loop LPC with integer coefficients, a cascade of sign-sign LMS stages of 1024, 256 and 16 taps, an adaptive range coder) is integer arithmetic, so the port writes and reads the same bytes as sinwhisky.rs: every stream below, at every tolerance, was **byte-identical** to sinwhisky.rs's `encode_auto` without layers, and the sizes reproduce its published table exactly (284,742, 112,225 and 52,773 bytes at 60 s; 195,968 and 57,133 at 180 s; 352,453, 161,977 and 81,807 at 300 s; its 15,821 at 180 s and τ = 128 kept a gradient layer, which is not ported: 17,715 without). Its gradient and anchor layers paid only on that quiet excerpt at τ = 128, and are rendered with binary64 trigonometry, exact only on the platform that encoded.

The LMS cascade keeps i32 weights and runs in SIMD lanes: four weights per i32x4 update, exact 64-bit products by `i64x2.extmul`, each stage's update fused with its next prediction. That took decoding from 2.8× to 1.3× native time and the full-search encoder to native speed.

Five-second stereo excerpts (PCM16, 44.1 kHz, 1411 kbit/s). SNR over both channels; log-spectral distance (LSD) on the left channel; time as a share of the audio's duration.

| 60 s excerpt | kbit/s | max error | SNR | LSD | encode × RT | decode × RT |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FLAC (FFmpeg, level 5) | 526 | 0 | lossless | 0 | 0.013 | 0.013 |
| SWL2 lossless, full (Wasm) | 456 | 0 | lossless | 0 | 2.34 | 0.035 |
| SWL2 lossless, sinwhisky.rs native | 456 | 0 | lossless | 0 | 2.27 | 0.027 |
| SWL2 lossless, fast (Wasm) | 458 | 0 | lossless | 0 | 0.81 | 0.035 |
| SWL2 τ = 16, full (Wasm) | 180 | 16 | 48.5 dB | 4.1 dB | 1.82 | 0.032 |
| SWL2 τ = 16, fast (Wasm) | 182 | 16 | 48.5 dB | 4.1 dB | 0.47 | 0.032 |
| SWL2 τ = 16, fast, 93 ms segments, a key every 1.5 s | 188 | 16 | 48.5 dB | 4.1 dB | 0.35 | 0.032 |
| SWL2 τ = 16, fast, every 93 ms segment a key | 197 | 16 | 48.5 dB | 4.1 dB | 0.34 | 0.032 |
| SWL2 τ = 128, full (Wasm) | 84 | 128 | 30.9 dB | 10.1 dB | 1.81 | 0.028 |
| SWL2 τ = 128, fast (Wasm) | 88 | 128 | 30.8 dB | 10.2 dB | 0.50 | 0.029 |
| Opus 64 kbit/s, 10 ms (libopus) | 69 | 3484 | 17.2 dB | 1.3 dB | 0.018 | 0.014 |
| Opus 128 kbit/s, 10 ms | 137 | 1812 | 23.5 dB | 0.5 dB | 0.019 | 0.014 |
| Opus 256 kbit/s, 10 ms | 265 | 965 | 29.6 dB | 0.3 dB | 0.019 | 0.015 |
| SWC, 48 kHz core, 30 dB, 10 ms (48 kHz input) | 258 | — | 30.0 dB | 7.8 dB | 0.005 | 0.002 |
| SWC, 24 kHz core, 18 dB, shaped | 184 | — | 22.5 dB | 2.7 dB | 0.008 | 0.008 |

On all three excerpts (kbit/s; SWL2 full search):

| Excerpt | FLAC | SWL2 lossless | SWL2 τ = 16 (SNR) | SWL2 τ = 128 (SNR) | Opus 128 (SNR, LSD) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 60 s | 526 | 456 (−13.3 %) | 180 (48.5 dB) | 84 (30.9 dB) | 137 (23.5 dB, 0.5 dB) |
| 180 s, quiet | 368 | 314 (−14.8 %) | 91 (34.0 dB) | 28 (16.6 dB) | 136 (26.8 dB, 0.5 dB) |
| 300 s | 664 | 564 (−15.1 %) | 259 (51.3 dB) | 131 (33.5 dB) | 132 (23.3 dB, 0.4 dB) |

- **Losslessly, SWL2 is 13–15 % smaller than FLAC,** as sinwhisky.rs found, and the port decodes at 3–4 % of real time, 1.3× native; FLAC decodes faster still (1.3 % with FFmpeg's process).
- **The full search is not real time** (1.6–2.7× in Wasm and natively alike: every LPC order sized exactly, the cascade run up to fourteen times a block when lossy). The `fast` effort (two orders sized, the cascade run twice) encodes in 0.34–0.62× lossy and 0.81–0.90× lossless, for 0.3–0.5 % more bytes losslessly and 0.7–3.6 % lossy, 22 % on the quiet excerpt at τ = 128.
- **Streaming costs little:** 93 ms segments with a key every 1.5 s add 2–4 % at τ = 16 (against one segment, fast effort), and every segment a key (each decodable alone, nothing inherited) 8–13 %. A lost continuation segment, though, loses everything up to the next key: SWL2 has no concealment, unlike SWC's or Opus's 10 ms frames.
- **A tolerance is not a perceptual measure.** SWL2's error is white (τ is a bound on every sample), so it fills quiet bands: at 84 kbit/s its LSD is 10 dB, where Opus at 64 kbit/s keeps 1.3 dB with a waveform 14 dB worse. At 180–260 kbit/s SWL2 gives a waveform within 16 PCM16 units (34–51 dB of SNR), which no perceptual codec measured here approaches (Opus at 256 kbit/s: 29–30 dB), and SWC at a 48 kHz core reaches 30 dB at about the same rate.
- **For projX's program transport** (PROTOCOL §10, 10 ms datagrams), SWL2 fits neither the bitrate (Opus's 64 kbit/s against 180 kbit/s at τ = 16) nor loss (its state crosses segments of at least 93 ms). It fits where the waveform matters and bandwidth is not scarce: archiving a set losslessly in 13–15 % less than FLAC, or carrying the program over the DJ booth's LAN or the Bluetooth seed's first hop near-losslessly.

## Limits

- One recording (a Beethoven compilation, decoded from MP3) for every music figure; three 5 s excerpts for the codec; no dance music. No listening test was run: SNR, LSD and byte counts do not establish perceptual quality.
- The equalizer's analysis curve is SinWhisky's triplet circles (the FAFT kernel's), not sinwhisky.rs's hierarchical fit; its seeds come from a Hann FFT; zero-phase is truncated at the lookahead (at a 100 Hz edge, 44.1 kHz, two hops: −97 dB, 20·log10 of the slowest pole's decay over it; `eqTruncationDb`). Edges below about 60 Hz need three hops.
- Timings are single runs on one laptop.
