# Local PCM party experiment

This development experiment sends the real track samples through the acoustic forward model before detecting pairing signals. It does not use oracle calibration and does not transmit audio to real phones. The dashboard's ordinary listening path is separate.

The run uses one PA, a floor reference and ten phones. The garden includes eight external speaker routes (Bluetooth and wired, including a subwoofer); the hill includes terrain, buildings, wall reflections and two Bluetooth routes. Every phone explicitly joins the same party through the real loopback helper. All twelve microphones record every shared announce slot. Missing arrivals remain visible in a complete 12 × 12 perception matrix.

## Reproduce

Decode a bounded excerpt with the installed macOS codec. The decoder writes mono float32 PCM at the source rate and prints that rate; it adds no dependencies. It may need access to macOS codec services outside a restricted sandbox. Never commit the selected track or generated captures.

```sh
swift -module-cache-path /tmp/projx-swift-cache \
  simulator/src/experiments/decode-macos.swift \
  '/Users/richard/Music/The Best of Beethoven - (320 Kbps).mp3' \
  /tmp/beethoven-300.f32 300 60

npm run experiment:pcm -w projx-simulator -- \
  --scene garden --pcm /tmp/beethoven-300.f32 --sample-rate 44100 \
  --title 'Beethoven, 05:00–06:00' --out /tmp/beethoven-garden
```

Repeat with offset `1800`, a different PCM/output path, and `--scene hill` for the second excerpt. The CLI accepts mono little-endian float32 PCM; `--sample-rate` defaults to 48000. Source-rate conversion uses the Wasm resampler. Sixty seconds are decoded, then looped for the modeled windows; the experiment does not analyze the entire 97-minute track.

Add `--announce fast` to compare 99.7 ms codes at 20.5–23.4 kHz with the 120.4 ms reference profile. Both use 17 hops. The command renders files offline and the instrumented measurements read their PCM. The frequency band by itself does not establish inaudibility.

## Model and detection

- `calibration/program.ts` is pure: track and code samples mix before loudspeaker distortion. Announces use the same 17-chip hopping codes in **20.1–22.5 kHz**, with a source high-pass at 20 kHz to reduce chip-edge splatter. Audible output checks are disabled.
- `renderSpeakerPcm` reconstructs at **192 kHz**, applies `tanh(drive·x)/drive`, low-passes and decimates to 48 kHz. Clipping an ultrasonic signal directly at 48 kHz would create audible alias harmonics that are not the intended analog loudspeaker model. A regression compares a 21 kHz signal's aliased 15 kHz third harmonic before/after oversampling.
- Nine complementary 2047-tap FIR bands separate the program, the 16–17.6 / 17.6–20 / 20–24 kHz regions, and the six-band interior edges. Filtering uses `projx-dsp` FFT overlap-add convolution. Each band's map paths apply speaker/codec and microphone response, air loss, terrain, buildings, directivity, ground and echoes. Band-centre gains and `cos(phase)` are approximations, not full room-acoustics simulation.
- The Wasm fractional resampler applies clock drift, fractional arrivals and path-rate Doppler. Environmental and microphone noise are seeded and shaped in those bands. Microphone ADC overload clips to full scale.
- Every microphone uses the real Wasm FFT correlation bank. This experiment requires normalized code coherence **≥ 0.3** as well as the existing CFAR and cross-talk rules. The threshold is experimental; it trades coverage for fewer false detections. The ordinary simulator retains its original band and detector defaults.
- The uncancelled round feeds derived reports into the real helper; simulated members verify and acknowledge plans. Five seconds of the track are then rendered at every microphone through accepted target delays, including clock and measured-latency errors. Unmeasured speakers remain silent. This models settled targets, not the transient ramp, delivery loss or real hardware audio scheduling.
- Two independent controls run through the same physical renderer: idealized subtraction of the known linear program (nonlinear residuals remain), and **no announces at all**. Ground truth is used only for forward rendering and scoring, never to accept detections or solve calibration.

The CLI exits unsuccessfully if a microphone was omitted, the no-announce control accepts any signal, any accepted detection is more than 1 ms from every modeled path, or helper plans were not acknowledged. These checks do not require every link to be measurable.

## Shorter announces, 2026-12-01

Both profiles ran on the same garden scene and a two-second synthetic 48 kHz mono track made from 220 Hz and 730 Hz sines at peak amplitudes 0.25 and 0.12. All 12 microphones rendered each round and the real loopback helper received the plan acknowledgements.

| Profile | Announce length | Uncancelled arrivals | Arrivals after linear cancellation | No-announce detections |
| --- | ---: | ---: | ---: | ---: |
| Reference, 20.1–22.5 kHz | 120.4 ms | 15 / 144 | 18 / 144 | 0 / 144 |
| Fast, 20.5–23.4 kHz | 99.7 ms | 11 / 144 | 13 / 144 | 0 / 144 |

The fast run passed the arrival check. The reference run reproduced one arrival more than 1 ms from any modeled path after cancellation, including when rerun from the prior commit. Shorter bursts reduced coverage in this comparison. These measurements came from rendered PCM.

## Calibration under saturation and noise

Run the standalone booth experiment with three fixed seeds and a synthetic dance loop. It renders the PA and four receiving phones without a local track, audio output, sockets or a device lab. It prints a Markdown comparison by default. The `--json` option includes each receiver's delivery outcome, measured delays, clipping and leakage scores.

```sh
npm run experiment:calibration-stress -w projx-simulator
npm run --silent experiment:calibration-stress -w projx-simulator -- --json > /tmp/projx-calibration-stress.json
```

Each seed compares clean captures, increased loudspeaker drive, temporary microphone gain that overloads the ADC, broadband impulsive noise, a narrow-band interferer in the probe band, and a combination. Seeds vary the burst positions, gain, interference frequency and phase. A probe and its control share the same program, noise and fault realizations, including the same clipping stage. Each code uses the 20.5–23.4 kHz band and the existing source filter. The longer option puts two distinct 99.7 ms codes 12 ms apart at the same peak level. A retry sends a new code 600 ms after the first slot and keeps its level. The adaptive policy retries when a phone lacks credible evidence. The confirmation policy always requires two matching slots.

The detector looks within the expected code window from the scheduled emission and coarse location. It rejects a burst with more than 1% clipped samples in the detected code and two estimates that differ by more than 1 ms. The candidate must still match the coarse-location gate. The experiment compares accepting a single acoustic estimate with requiring timely receipt of that slot's descriptor over the simulated cell, three-hop Bluetooth mesh, or either. The existing network model supplies the independent delivery traces. Each trace uses a 150 ms deadline, the booth cell at 90% background load, and mesh hops of 35–55 ms with 12% retry probability. The network supplies the expected identity and schedule. The local recording supplies the propagation time. The experiment models downlink receipt, with ideal knowledge at the DJ of which phones need a retry. It leaves out request latency, acknowledgement loss, authentication and real radio behavior.

The production planner runs in process on the resulting one-way PA observations and a nominal self-path per phone. The run isolates the calibration effect with ideal music delivery and known output latency. The synchronization metric compares the actual modeled PA and phone arrivals at each planned phone's microphone at 1 kHz, including the seeded clock residual. This is a timing comparison at the microphones in one booth. Per-band coherence, listener coverage and physical calibration need their own measurements.

Every paired capture includes a below-20-kHz spectrum check. A slot fails the separate leakage screen if any of the five sampled microphones shows a detectable difference below 20 kHz or clips in either capture. The screen uses the existing FFT resolution and display floor. It is a simulator diagnostic. ADC clipping can create artifacts in the recording, and humans can sometimes hear tones above 20 kHz. Dedicated probes remain offline. [Human hearing measurements](https://www.jstage.jst.go.jp/article/ast/27/1/27_1_12/_article)

### Results, 2026-12-02

Each policy had 72 phone observations available across the six conditions and three seeds. This table gives the timing results before the leakage screen.

| Policy | Planned within 1 ms | Plans | Wrong acoustic arrivals |
| --- | ---: | ---: | ---: |
| One burst, acoustic baseline | 29 | 29 | 0 |
| One burst, internet only | 18 | 18 | 0 |
| One burst, Bluetooth only | 22 | 22 | 0 |
| One burst, either route | 25 | 25 | 0 |
| Longer pair, either route | 45 | 46 | 1 |
| Retry on missing evidence, either route | 35 | 36 | 1 |
| Require two matching slots, either route | 23 | 23 | 0 |

The longer pair increased accurate plans under ADC saturation from 1 to 7 and recovered 4 in mixed conditions where the single burst yielded zero. The longer pair spans 211.3 ms and the single burst spans 99.7 ms. A retry can extend the exchange to 699.7 ms from the first burst. No-announce controls accepted zero candidates.

All 54 slot profiles failed the modeled leakage and clipping screen. Peak below-20-kHz difference was −15.4 dBFS at a simulated microphone over a 171 ms analysis window. The probes remain offline.

## Passive program timing under capture faults

The booth trial times the PA from the existing program on four simulated phones. It correlates 2.7 s of music and uses the detected band with the lowest reported uncertainty. A coarse location sets the search window. The simulator scores that band's arrival against the first acoustic path within 10 dB of the strongest, including any error left by clock conversion.

```sh
npm run experiment:passive-calibration -w projx-simulator -- --music "/path/to/track.mp3" --offset 1200
```

The 2026-12-02 run used 20:00–20:10 of *The Best of Beethoven - (320 Kbps).mp3* with three seeds and four receivers per scenario. The clean captures used the nominal sample rate. Drifted captures used ±250 and ±350 ppm. This baseline supplied rate estimates that undershot the drift magnitude by 40 ppm. Mixed faults combined loudspeaker saturation, brief ADC overload, impulses and 300 Hz–5 kHz interference. The restricted profile used the simulator's speaker response with 120 Hz and 800 Hz cutoffs. The same noise and microphone faults were rendered with the PA silent for each control.

| Scenario | Within 1 ms, raw → corrected | Median absolute error, ms | Worst absolute error, ms |
| --- | ---: | ---: | ---: |
| Clean | 12/12 → 12/12 | 0.260 → 0.260 | 0.377 → 0.377 |
| Clock drift | 9/12 → 12/12 | 0.804 → 0.325 | 1.289 → 0.443 |
| Drift and mixed faults | 9/12 → 12/12 | 0.861 → 0.327 | 1.279 → 0.446 |
| Drift, mixed faults and restricted bandwidth | 8/12 → 12/12 | 0.709 → 0.320 | 1.165 → 0.448 |

Every capture with the PA playing returned an arrival in the first excerpt. A second run at 30:00–30:10 brought the drifted scenarios from 25 to 34 arrivals within 1 ms out of 36. It missed one arrival with mixed faults and one with restricted bandwidth. The worst error among arrivals after correction was 0.455 ms. Neither excerpt produced any silent-control detections.

### Capture timestamps

The simulator now supplies a microphone frame position and a mapped program-clock timestamp every 0.5 s. Each timestamp has bounded ±25 µs of seeded error. The fit intersects the rate ranges allowed by the timestamp uncertainty and uses their midpoint. It takes differences in integer nanoseconds, so a fixed clock offset cancels in the slope. A discontinuity, an inconsistent timestamp or a rate range wider than 100 ppm leaves the corrected trial unmeasured. The capture still carries its original first-sample clock conversion error.

On 2026-12-03, the macOS decoder read the same Beethoven MP3 at 20:00–20:10 and 30:00–30:10. Both runs used seeds 20261202, 20261203 and 20261204. Across the two excerpts, every capture yielded a rate fit within 11.0 ppm of the simulated microphone rate. The largest timing error among corrected detections was 0.385 ms. Neither policy detected an arrival in any of the 96 silent controls.

| Scenario | Within 1 ms at nominal rate | Within 1 ms with timestamp fit |
| --- | ---: | ---: |
| Clean | 24/24 | 24/24 |
| Clock drift | 18/24 | 24/24 |
| Drift and mixed faults | 17/24 | 24/24 |
| Drift, mixed faults and restricted bandwidth | 16/24 | 23/24 |

The corrected trial missed one arrival at 30:00 with mixed faults and restricted bandwidth.

The trial renders first-order paths and a PA playing alone. Physical audio-clock timestamps, clock mapping that changes during a capture, and simultaneous copies from several loudspeakers still need validation.

### Lower-rate correlation

The paired trial low-passes the program and microphone capture at 2 kHz, removes the common FIR delay, and decimates to 6 kHz before correcting capture-clock drift. The 1,024-point correlation keeps the same 85 ms chunks as the 8,192-point full-rate path and uses the same sub-sample peak estimator. It measures the four lowest §9 bands. The benchmark times filtering, resampling and correlation for each pair of playing and silent captures. The clock fit, MP3 decoding and capture rendering happen outside the timed interval.

On 2026-12-04, both corrected paths processed the same captures from the 20:00–20:10 and 30:00–30:10 excerpts of the Beethoven MP3. The 6 kHz path found the arrival within 1 ms in all 96 captures, including the restricted-bandwidth capture the 48 kHz path missed. Neither path detected a signal in the 96 silent controls.

| Correlation rate | Within 1 ms | Worst absolute error among detections | Mean wall time per capture pair |
| --- | ---: | ---: | ---: |
| 48 kHz | 95/96 | 0.385 ms | 585 ms |
| 6 kHz | 96/96 | 0.371 ms | 65 ms |

The first four bands suffice on these excerpts and simulated routes. The two higher bands remain unmeasured by the lower-rate pass, so an absence of detections cannot establish that the PA is inaudible. The full-rate estimator still produces the countryside's six-band reports.

## Verified 2026-09-27

Track: *The Best of Beethoven - (320 Kbps).mp3*, mono downmix from 44.1 kHz. Excerpts 05:00–06:00 (garden, seed 20260927) and 30:00–31:00 (hill, its default seed). Both scenes contain twelve devices, including ten joined phone peers.

| Scene / round | Accepted arrivals | Wrong arrival (>1 ms) | Ranged pairs |
| --- | ---: | ---: | ---: |
| Garden, uncancelled | 13 / 144 | 0 | 6 |
| Garden, linear cancellation | 17 / 144 | 0 | 6 |
| Garden, no announces | 0 / 144 | 0 | 0 |
| Hill, uncancelled | 13 / 144 | 0 | 3 |
| Hill, linear cancellation | 14 / 144 | 0 | 4 |
| Hill, no announces | 0 / 144 | 0 | 0 |

The garden planned the PA and `g1`; their measured spread at `g1` was about **0.40 ms**, versus **89.42 ms** unaligned. The hill planned the PA, `p1` and `p2`; measured spreads were about **0.41 / 0.26 ms**, versus **102.68 / 115.04 ms**. Every proposed active plan was acknowledged. These ultrasonic observations stand for the treble band; they do not establish coherence across the audible bands.

The first PCM run with the CFAR-only detector produced **55 false arrivals without announces** in the garden. The code-coherence gate rejected them, and both final no-announce controls returned zero. A separate transient-tone regression demonstrates the same failure and rejection without needing the copyrighted track.

Coverage remains poor. Bluetooth codec cuts, speaker/microphone treble response, orientation and absorption leave many peers uncalibrated; the subwoofer cannot emit these codes. No audible chirp fallback is enabled to hide those failures.

**Inaudibility is not established.** Oversampling and the source filter reduced the largest modeled audible-band pairing delta from about 69 dB SPL to about **45 dB SPL in the garden / 46 dB SPL on the hill**. The diagnostic measures energy below 20 kHz in the strongest 171 ms FFT window, against an identical no-announce capture, including intermodulation and ADC clipping. It is not a perceptual masking test or a hardware measurement. FFT display bins below −120 dBFS are censored; values below that floor are not calibrated measurements. Some PA captures clipped even without announces.

## Artifacts

The chosen output directory contains:

- `REPORT.md`: measured findings and every peer's detected/missing emitters.
- `report.json`: all three rounds, per-capture 8192-point Hann FFT spectra with 50% overlap, per-band RMS, clipping, SNR/timing scores, audible pairing deltas for every slot, and planned program spectra at every microphone.
- `perception.csv`: every receiver/emitter combination, including missing detections, in every round.
- `helper-alignment.json`: actual helper states and accepted plans.
- `<id>-microphone.wav`: the first announce slot, lossless float WAV at every microphone.
- `<id>-pairing-delta.wav`: the difference against the no-announce control from that microphone's slot with the largest modeled audible leakage.
- `<id>-planned-music.wav`: five seconds of program after accepted target delays settle.

All artifacts stay local. No track, simulated microphone recording or coordinates are uploaded. Product automatic calibration remains Planned in PROTOCOL §7.
