# Playback experiment

A phone's whole playback path ([`PROTOCOL.md` §4.1](../docs/PROTOCOL.md#41-continuous-playback)) with real music, from the DJ app's encoder to output frames. Curated from a run on 2026-12-23. The track is not in the repository, so no test compares these tables.

```sh
npm run experiment:playback -w projx-simulator -- --music <stereo file> [--offsets 1740,4260] [--live] [--kotlin]
```

It needs macOS. `--live` also plays two trials on this Mac's own audio output, muted. `--kotlin` replays every trial in the Android core and needs a JDK. Temporary files are deleted and nothing is uploaded.

## What runs

- **Program:** two 30 s excerpts of a Beethoven album, at 1,740 s and 4,260 s, in stereo.
- **Encoder:** the DJ app's settings through Chromium's Opus in Electron, 10 ms packets, with the measured pre-skip announced.
- **Network and clocks:** a seeded trace of datagrams (latency, loss, duplicates, one outage), clock estimates every 2 s and hardware timestamps, each with an error.
- **Phone:** the iOS app's own decoder and worker sources and the Swift core, compiled for this Mac. The Kotlin core replays the slots the Swift run decoded.
- **Measurement:** 200 ms windows of the played frames against the encoder's input, mixed and filtered by the `dsp` reference bank and placed where the plan and the true clocks put it.

| Trial | Output clock | Clock estimate error (σ) | Network | Plan |
| --- | --- | --- | --- | --- |
| Bench | +100 ppm | none | 5 ms | 100 ms |
| Booth | +60 ppm, 20 µs jitter | 50 µs | 8 ms + 3 ms | 130 ms |
| Festival | −90 ppm, 60 µs jitter | 200 µs | 40 ms + 15 ms, 1.5 % lost, 300 ms outage | 420 ms, then 423 ms with band cuts and the other channel |
| Relay | +140 ppm, 100 µs jitter | 400 µs | 60 ms + 30 ms, 3 % lost | 760 ms with band cuts, while the PA adds 4 ms |

## Simulated output

| Trial | Slots decoded / not decoded | Late, median / 95 % / worst (µs) | Correlation, median / lowest | Level, lowest / highest (dB) | Audible seams | Frames missing | Window minimum (ms) | Render a slot, mean / worst (µs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Bench, 1740 s | 3000 / 0 | -1 / 40 / 48 | 0.9962 / 0.988 | -0.1 / 0.2 | 0 | 0.00 % | 103 | 124 / 2341 |
| Booth, 1740 s | 3000 / 0 | 19 / 75 / 97 | 0.9960 / 0.987 | -0.1 / 0.2 | 0 | 0.00 % | 122 | 146 / 14774 |
| Festival, 1740 s | 2924 / 76 | -46 / 226 / 248 | 0.9946 / 0.913 | -0.3 / 0.5 | 0 | 2.55 % | 224 | 128 / 5221 |
| Relay, 1740 s | 2899 / 101 | 3 / 459 / 534 | 0.9897 / 0.875 | -1.2 / 1.0 | 0 | 3.37 % | 311 | 124 / 4438 |
| Bench, 4260 s | 3000 / 0 | -2 / 40 / 49 | 0.9969 / 0.982 | -0.2 / 0.2 | 0 | 0.00 % | 103 | 136 / 4056 |
| Booth, 4260 s | 3000 / 0 | 17 / 78 / 95 | 0.9967 / 0.982 | -0.3 / 0.2 | 0 | 0.00 % | 122 | 116 / 2668 |
| Festival, 4260 s | 2924 / 76 | -49 / 224 / 245 | 0.9969 / 0.847 | -1.5 / 0.5 | 0 | 2.55 % | 224 | 135 / 5626 |
| Relay, 4260 s | 2899 / 101 | 6 / 459 / 534 | 0.9919 / 0.899 | -3.5 / 1.5 | 0 | 3.37 % | 311 | 145 / 11086 |

Of 11,738,248 output frames, the Kotlin core played none differently from the Swift core.

- **The code itself adds at most 49 µs.** Bench has perfect clocks, and half a frame is 10 µs.
- **Clock estimates set the rest.** Playback follows each 2 s estimate, so a 200 µs error in the estimate is heard as about 200 µs.
- **Losses leave no seam.** Up to two missing slots are concealed, and longer gaps fade. Correlation dips where a slot was concealed.
- **Delay changes do not click.** The plan change in Festival and the PA's look-ahead ramp in Relay play as rate changes under 0.1 %.
- **The window minimum has room to spare.** It counts what the codec, mixer, filter and renderer hold back, plus 20 ms of margin. Bench plays every slot 3 ms under it.

## A Mac's real output

| On this Mac's output | Late, median / 95 % / worst (µs) | Correlation, median / lowest | Level, lowest / highest (dB) | Seconds measured | Converter (ppm) | Writers | Reported latency / window minimum (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Booth, 1740 s | -22 / 461 / 549 | 0.9959 / 0.887 | -0.9 / 0.2 | 30 | 1293.9 | 1 | 38.0 / 178 |
| Relay, 1740 s | -48 / 569 / 647 | 0.9890 / 0.881 | -1.1 / 1.1 | 30 | 1293.8 | 1 | 38.0 / 360 |

The output was a virtual 44.1 kHz device whose converter ran 1,294 ppm fast. The large errors are the first 5 s, while the loop learns that rate. After them Booth stays within 57 µs in a run with the same settings.

## An Android emulator

The Android worker, decoder and `AudioTrack` writer ran for 30 s in a temporary activity on a Pixel 10 Pro emulator, with the Relay trace. One writer lasted the whole run, 299 of 308 polls found it playing, and the loop's own error stayed under 0.91 ms. The output samples were not captured, so this measures the loop and not the sound.

## Faults it found

- **A late slot silenced the phone (iOS).** A slot whose first frames had elapsed during decoding was refused, and the worker started a new writer: half a second of silence. The writer now drops only the elapsed frames.
- **A revised timestamp looked like a route change (iOS).** Core Audio gave the same frame a time 15 µs earlier. The tracker now ignores a repeated position.
- **The drift limit was too tight.** A limit of 1,000 ppm saturated on this Mac's output. It is now 2,000 ppm.
- **A wrong first timestamp (Android).** It put the rate far off for seconds. Anchors more than 0.5 % off nominal are now dropped, which took the worst loop error from 4.6 to 0.9 ms.
- **Underruns at the start (Android).** The track ran dry while several due slots were decoded, and five writers were needed. The worker now tops up the track after each slot.

## Limits

- No physical phone played this, and nobody has listened to it.
- The network is simulated. The apps have no transport yet, so nothing in them starts the workers.
- The acoustic latency after the hardware timestamp is given, not measured.
- Rendering a slot takes about 0.13 ms on this Mac. The worst slot took 15 ms, and why was not traced.
