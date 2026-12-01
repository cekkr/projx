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
