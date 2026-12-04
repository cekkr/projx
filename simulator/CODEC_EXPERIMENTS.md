# Codec experiment: SinWhisky and SWC

This development experiment asks what SinWhisky (R. Cecchini, 2014: interpolation along the circles through consecutive samples) can do for projX in three places:

- carrying the program at a lower rate;
- predicting it for compression;
- timing it through a phone's microphone at a low rate.

It also measures SWC, an experimental program codec built from what held up, against Opus, the codec the transmission plan names ([`PROTOCOL.md` §10](../docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented)). Nothing here is transmitted to real phones. The [codec delay](#codec-delay) measurement checks the PROTOCOL §10.2 codec-delay contract.

## Reproduce

```sh
swift -module-cache-path "$TMPDIR/projx-swift-cache" simulator/src/experiments/decode-macos.swift \
  '/Users/richard/Music/The Best of Beethoven - (320 Kbps).mp3' "$TMPDIR/beethoven.f32" 1200 30

npm run experiment:codec -w projx-simulator -- --out "$TMPDIR/codec" \
  --pcm "$TMPDIR/beethoven.f32" --sample-rate 44100 --title 'Beethoven, 20:00–20:10' --seconds 10 --opus
```

- **Material:**
  - The experiment always runs a synthetic 124 BPM dance loop: kick, off-beat bass, hats, claps, a saw pad, and a lead.
  - `--pcm` adds a local excerpt, mono float32 (decode one as the [PCM experiment](PCM_EXPERIMENTS.md) does). Never commit it.
- **Opus reference:** `--opus` round-trips both signals through WebCodecs' Opus in the DJ app's Electron, headless (`src/experiments/opus/`). It uses 10 ms frames and complexity 10.
- **Output:** the chosen directory gets `report.md`, `results.json`, and WAV files to listen to:
  - the original;
  - SWC at every core rate, shaped, 18 dB;
  - Opus at 48 kbit/s.
- **Timings:** these are single-thread wall clock on the development Mac (Node 24, Electron 44). Opus's include WebCodecs' asynchronous overhead, so read them as orders of magnitude.

## The kernels

- **`projx-dsp` `swRead` (SinWhisky):**
  - Follows the recovered 2014 C, not the later generated variant: range aperture, equal-angle arcs, and the original finite sine window.
  - Reproduces the paper's page-8 example to 4·10⁻⁶.
  - Repairs the recovered source's defects: lines lost their intercept, flat input was degenerate, and two samples gave zeros.
  - Reads at any step, so one kernel changes the rate by any factor.
- **`swCircleNext`:** SinWhisky's circle through three samples, continued by one more equal angle. A dot and a cross product replace the trigonometry, so the result is bit-exact on every IEEE 754 machine.
- **`swc*` (SWC):** see [`dsp/AGENTS.md`](../dsp/AGENTS.md#assemblyswcts) for the codec's design. In short:
  - a decimated core with a closed-loop predictor chosen per frame (including the circle);
  - noise shaping in the encoder only, and Rice-coded residuals;
  - a noise-rebuilt high band from a transmitted envelope;
  - 10 ms frames that each decode on their own.

## Results (verified 2026-09-27)

### 1. SinWhisky as the upsampler of a decimated stream

SNR against the band-limited signal, which is the most any upsampler can recover:

| Core rate | linear | cubic | SinWhisky | windowed sinc |
| --- | ---: | ---: | ---: | ---: |
| Dance, 24 kHz | 29.8 dB | 32.6 dB | 31.8 dB | 103.1 dB |
| Dance, 12 kHz | 31.5 dB | 35.0 dB | 34.2 dB | 105.4 dB |
| Beethoven, 24 kHz | 36.5 dB | 45.2 dB | 43.1 dB | 104.2 dB |
| Beethoven, 8 kHz | 21.4 dB | 26.5 dB | 25.4 dB | 102.9 dB |

- **Between linear and cubic.** SinWhisky is 2–7 dB better than linear and 1–2 dB worse than a Catmull-Rom cubic. It costs about 50–140 ns a sample in WebAssembly against the cubic's 10–20 ns in JavaScript.
- **It cannot restore what decimation removed,** as the paper says. At 24 kHz the dance loop keeps only 18 dB of SNR against the original, because its hats live above 10.8 kHz. The rate reduction only pays with the high band rebuilt, which SWC does from an envelope: the paper's equalization, measured at the encoder where the original is known.
- **Inside SWC,** SinWhisky's interpolation error (31–43 dB under the signal) sits under the codec's own noise (15–30 dB), so it costs nothing audible there.

### 2. SinWhisky's circle as a predictor

Prediction gain in dB, and how often the circle is the best predictor of a 10 ms block:

| | previous | order 2 | order 3 | circle | best polynomial per block | best of all per block | circle best |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Beethoven, 48 kHz | 18.0 | 27.0 | 29.3 | **29.6** | 29.3 | 29.7 | 64 % |
| Beethoven, 24 kHz | 12.2 | 16.3 | 15.8 | **17.0** | 16.6 | 17.0 | 88 % |
| Dance, 24 kHz | **15.5** | 11.7 | 6.9 | 10.5 | 15.6 | 15.6 | 5 % |

On smooth material the circle is the best fixed predictor at every rate, and SWC chooses it for 58–88 % of Beethoven's frames. On noisy dance material it rarely wins. Choosing per frame costs 2 bits and never hurts. The gain over the polynomials alone is small: 0.2–0.4 dB, a few hundredths of a bit per sample.

### 3. Timing the program at a low rate (the microphone side)

A phone knows the program it receives, so it can time the PA's arrival by correlating that program with its microphone. The test uses 0.5 s windows at 40 fractional delays, with noise 10 dB under the program. The table gives RMS error in µs, with the maximum in parentheses:

| Correlated at | parabolic | SinWhisky zoom | cubic zoom | sinc zoom |
| --- | ---: | ---: | ---: | ---: |
| Dance, 16 kHz | 2.9 (6) | 9.1 (14) | 5.6 (10) | 0.9 (3) |
| Dance, 8 kHz | 4.2 (9) | 16.7 (25) | 8.8 (15) | 1.8 (4) |
| Beethoven, 8 kHz | 2.9 (5) | 15.7 (23) | 7.2 (11) | 1.0 (2) |
| Beethoven, 4 kHz | 10.3 (18) | 36.1 (58) | 22.7 (36) | 2.6 (5) |

- **The idea works.** Correlating at 4–8 kHz (6–12 times fewer samples and lags, so 36–144 times less work) still times the program to a few µs, far inside the 1 ms alignment budget and the ±0.4 ms clock sync §9 needs.
- **The precision comes from band-limited interpolation, not from SinWhisky.** A circle through three samples is not a correlation peak's shape, so SinWhisky's zoom is biased: 3–4 times the parabola's error and 10 times the sinc's.
- **Where it applies:** this is the continuous refinement from program material that PROTOCOL §7 plans, and the simulator's next step 1, timing the PA far out. The near-ultrasonic announces cannot be decimated like this: 17.6–20 kHz content needs its 48 kHz samples.

### 4. SWC against Opus

LSD is the log-spectral distance over third-octave bands, which judges the spectral envelope. It scores a noise-rebuilt high band fairly where a waveform SNR cannot, but it is not a perceptual model. Listen to the WAV files.

| Dance loop | kbit/s | LSD all / ≥ 8 kHz | Encode | Decode | Delay |
| --- | ---: | ---: | ---: | ---: | ---: |
| SWC 12 kHz core, white 30 dB | 42.6 | 1.68 / 2.91 dB | 68 ns | 83 ns | 11.5 ms |
| SWC 16 kHz core, white 30 dB | 50.6 | 1.56 / 2.75 dB | 89 ns | 107 ns | 11.1 ms |
| SWC 24 kHz core, shaped 18 dB | 90.4 | 1.15 / 2.02 dB | 90 ns | 89 ns | 10.8 ms |
| SWC 48 kHz, shaped 12 dB | 122.1 | 1.03 / 0.68 dB | 124 ns | 45 ns | 10.0 ms |
| Opus 32 | 32.8 | 1.74 / 1.15 dB | 810 ns* | 434 ns* | 16.5 ms |
| Opus 48 | 48.9 | 1.32 / 0.83 dB | 182 ns | 168 ns | 16.5 ms |
| Opus 64 | 64.9 | 1.02 / 0.64 dB | 164 ns | 106 ns | 16.5 ms |

| Beethoven | kbit/s | LSD all / ≥ 8 kHz | Encode | Decode | Delay |
| --- | ---: | ---: | ---: | ---: | ---: |
| SWC 16 kHz core, white 30 dB | 63.3 | 4.64 / 11.01 dB | 70 ns | 89 ns | 11.1 ms |
| SWC 48 kHz, shaped 12 dB | 107.6 | 1.82 / 4.08 dB | 89 ns | 30 ns | 10.0 ms |
| SWC 48 kHz, shaped 18 dB | 146.2 | 0.85 / 1.88 dB | 91 ns | 32 ns | 10.0 ms |
| Opus 32 | 32.9 | 0.96 / 1.20 dB | 122 ns | 852 ns* | 16.5 ms |
| Opus 64 | 64.9 | 0.49 / 0.59 dB | 130 ns | 93 ns | 16.5 ms |

\* The first job in each Electron run carries WebCodecs' start-up.

- **Opus needs fewer bits.**
  - On the dance loop SWC's best rows (41–51 kbit/s) match Opus at about 32–40 kbit/s.
  - On Beethoven Opus at 32 kbit/s beats every SWC setting under 146 kbit/s.
  - Opus's transform codes by masking and allocates bits per band; a time-domain predictive coder cannot, and SWC's noise-rebuilt high band misses tonal highs (Beethoven's strings: 9–12 dB of LSD above 8 kHz).
- **SWC is faster and shorter.**
  - Encoding takes 55–125 ns a sample. Decoding takes 20–45 ns at 48 kHz and 80–110 ns decimated. Opus through WebCodecs takes 90–200 ns (native libopus without WebCodecs would be faster).
  - The delay is the frame plus 16·D + 2·D samples (0.4–1.5 ms) against Opus's 6.5 ms look-ahead. Frames can go down to 1 ms.
  - Every frame decodes on its own, a lost frame fades out, and packets are bounds-checked and clamped to full scale.
- **Rice codes cost at least a bit per sample.** A partition of zeros is skipped (`ZERO_PARTITION`), but low-level residuals still pay about 1 bit each. An adaptive arithmetic coder would lower the rate but slow the codec.

## Conclusions

1. **Keep Opus as the program codec.** It fits the bits the Bluetooth mesh can relay better than SWC: 32–64 kbit/s is good program quality. This experiment suggests planning at 48–64 kbit/s with 10 ms frames, not 128 kbit/s with 20 ms. That halves the cell load and the mesh's air time and saves 10 ms of delay. The §10 delivery model still assumes 128 kbit/s and a 26.5 ms encoder.
2. **SWC stays an experimental kernel.** It is dependency-free, deterministic WebAssembly, identical on every platform, with 1 ms-class delay and a fraction of the compute. It's worth it only if a platform's Opus is missing or too slow, or where delay matters more than bits.
3. **SinWhisky earns its place in two narrow roles:** SWC's circle predictor on smooth music, and a cheap upsampler whose error hides under a codec's noise. It is not a precision interpolator: sinc interpolation beats it by about 70 dB on band-limited signals, and parabolic or sinc refinement beats it for timing.
4. **Time the program at a low rate for sync.** Correlating the known program at 4–8 kHz with sinc (or parabolic) peak refinement keeps µs precision at a small fraction of the work. This is what makes continuous PA timing affordable on phones (§7).

## Limits

- Two ten-second items, mono, one machine. The dance loop is synthetic.
- LSD and SNR are not listening tests.
- SWC's high band is noise only (no transposition of tonal highs), in D log-spaced bands with biquad filters.
- The timing test uses a clean delayed copy plus white noise: no room, no loudspeaker, no echoes. Correlation windows are 0.5 s.
- The Opus figures come from Chromium's libopus through WebCodecs, not from `MediaCodec` or `AVAudioConverter` on phones.

## Codec delay

Verified on 2026-12-04. Speakers schedule a decoded frame `codecDelay` before its slot's PA presentation instant, where `codecDelay` comes from the announced `OpusHead` pre-skip ([`PROTOCOL.md` §10.2](../docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)). This experiment checks that pre-skip against the lag between the DJ encoder's input and the decoded program.

```sh
npm run experiment:codec-delay -w projx-simulator -- --music '/Users/richard/Music/The Best of Beethoven - (320 Kbps).mp3'
```

The DJ app's Electron encodes three 8 s excerpts (10:00, 20:00 and 40:00) with the DJ encoder's settings: WebCodecs Opus, mono, 10 ms frames, 64 or 24 kbit/s. The excerpts are encoded at 48 kHz and at the MP3's own 44.1 kHz. The run decodes each stream four ways: from packet 0 and from packet 300 (a late joiner), each with and without the announced header. Each lag is the parabola-refined peak of a normalized cross-correlation against the track at 48 kHz, over 2 s after the decoder warms up. The bench test checks this estimator within a quarter sample on a known fractional delay. The experiment takes about two minutes.

| Input rate | kbit/s | Announced pre-skip | Lag without the header, whole stream | Lag without the header, late joiner | Lag with the header, whole and late joiner | First output with the header |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 48 kHz | 64 | 312 (6.5 ms) | 311.91–311.97 | 311.94–311.97 | −0.09 to −0.03 | 168 samples |
| 48 kHz | 24 | 312 (6.5 ms) | 310.61–311.98 | 311.95–312.01 | −1.38 to 0.01 | 168 samples |
| 44.1 kHz | 64 | 312 (6.5 ms) | 346.73–346.80 | 346.80 | 34.73–34.80 | 168 samples |
| 44.1 kHz | 24 | 312 (6.5 ms) | 345.49–346.86 | 346.77–346.83 | 33.50–34.86 | 168 samples |

Lags are in 48 kHz samples. Correlations are 0.996–0.998 at 64 kbit/s and 0.964–0.986 at 24 kbit/s. The widest ranges come from one 40:00 excerpt at 24 kbit/s with a correlation of 0.964.

- **At 48 kHz the header is the codec delay.** Decoded audio without the header lags the input by the announced 312 samples to within 0.1 sample at 64 kbit/s. A late joiner's fresh decoder lags by the same amount, so the delay belongs to every packet, not only the start of the stream.
- **A decoder configured with the header trims the pre-skip every time it starts.** The first output is 168 samples (480 − 312), and the stream is then aligned with the input. The trim also happens for a decoder that joins at packet 300. A speaker engine must therefore place a fresh decoder's first frame `codecDelay` after that slot's deadline. It must not assume a full 10 ms frame. PROTOCOL §10.2 states this.
- **At 44.1 kHz, Chromium omits its resampler from the header.** The encoder still announces 312 samples, but the measured lag is 346.8 samples. The extra 34.8 samples, or 0.725 ms, come from Chromium's conversion to Opus's 48 kHz. A speaker that trusts the header would schedule each frame 0.725 ms late. That shift is within §9's 1 ms check, but it misaligns every speaker with the PA. The DJ encoder worker now measures its own delay at startup and announces the measured total. That is a pre-skip of 347 at 44.1 kHz (`codecDelay` 7.229 ms) and 312 at 48 kHz. Its smoke test feeds an independent tone through the worker. Decoders given the announced header produce audio within 0.17 samples of the input.

Limits: Chromium's WebCodecs and libopus on one Mac, mono classical music, and lag measured by correlation, not by an impulse. Phone decoders (`AVAudioConverter`, `MediaCodec`) may handle pre-skip differently. Check them when the native engines decode the program.
