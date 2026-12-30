# Transport experiment

The program's live path over a LAN ([`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)), with real music: DJ app encoder → helper → faulty network → the phones' own code → output frames. Curated from runs on 2026-12-30. The track is not in the repository, so no test compares these tables.

```sh
npm run experiment:transport -w projx-simulator -- --music <stereo file> [--offset 1740]
npm run experiment:transport -w projx-simulator -- --load
npm run experiment:transport -w projx-simulator -- --music <stereo file> --serve 120
```

It needs macOS. Each command takes about a minute. `--serve` hosts a party for the debug apps ([`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)). Nothing leaves this machine, and temporary files are deleted.

## What runs

- **Program:** 28 s of a Beethoven album from 1,740 s, in stereo, encoded with the DJ app's settings through Chromium's Opus in Electron.
- **Helper:** the real one, with its planner on a worker thread.
- **Network:** a proxy for each phone in front of the helper's two ports. It delays and drops datagrams from a seeded sequence. The control connection is delayed and loses nothing.
- **Phones:** five copies of the iOS app's connection, playback worker, decoder and Swift core, compiled for this Mac. All write to its real output, muted.
- **Placement:** each phone is told that the PA's sound takes 400 ms to reach it, in place of a calibration.
- **Measurement:** 200 ms windows of the played frames against the encoder's input, placed where the plan and the true clock put them. Windows within 3 dB of the program's level count as playing.

| Phone | Latency each way (ms) | Datagrams |
| --- | ---: | --- |
| Booth Wi-Fi | 1–2 | all arrive |
| Busy Wi-Fi | 3–9 | 5 % lost |
| Roaming | 2–5 | 1 % lost, and none for 0.4 s at 14 s |
| Blocked | 2–5 | none, ever |
| Blocked after 14 s | 2–5 | none from 14 s on |

## Five phones

| Phone | Frames lost by the link / never arrived | Clock error, median / 95 % / worst (µs) | Late, median / 95 % / worst (µs) | Correlation, median / lowest | Seconds playing / fading or silent | 99.5 % of frames within (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Booth Wi-Fi | 0 / 0 | -20 / 107 / 145 | 16 / 66 / 85 | 0.9958 / 0.861 | 24.1 / 0.2 | 35 |
| Busy Wi-Fi | 177 / 0 | -10 / 289 / 314 | -3 / 287 / 311 | 0.9956 / 0.857 | 24.2 / 0.2 | 93 |
| Roaming | 65 / 0 | -22 / 287 / 473 | 35 / 266 / 283 | 0.9958 / 0.857 | 23.8 / 0.5 | 331 |
| Blocked | 111 / 0 | -99 / 401 / 778 | 103 / 352 / 424 | 0.9955 / 0.861 | 24.1 / 0.2 | 47 |
| Blocked after 14 s | 107 / 0 | -96 / 312 / 352 | 99 / 323 / 351 | 0.9958 / 0.864 | 23.8 / 0.5 | 415 |

The helper repaired 297 frames.

- **Every frame arrived in the end,** and every phone kept its plan and read "In sync" until the end. It did so 3.8–3.9 s after joining, of which 3 s is measuring delivery.
- **Timing follows the clock estimate.** Lateness mirrors the clock error, so better clocks are the way to better timing.
- **Clock errors vary from run to run.** Three earlier runs of the same path, two of them on this excerpt and one at 4,260 s, gave 95 % errors of 0.12–0.60 ms and a worst one of 1.0 ms. The phone behind the busy network was once 0.25 ms off for the whole run.
- **An outage costs what it held up.** The two phones that lost datagrams at 14 s faded for about 0.3 s around it. Before the 0.5 s fallback existed, the last phone stayed silent for the 5 s until its path expired.
- **The low correlations** are the fade-in at the start and the fades around the outage.

## A whole party

One helper sends 6 s of program to 40, 130 and 250 speakers by datagram over loopback. Another speaker measures the PA again every 200 ms, so the planner keeps solving, on the thread that sends the frames or on its own. Lateness runs from when a frame was due to when a speaker's thread had it.

| Speakers | Planner | Solves | Lateness, median / 99 % / worst (ms) | Frames later than 20 ms |
| ---: | --- | ---: | ---: | ---: |
| 40 | same thread | 3 | 2.5 / 47.6 / 61.2 | 3.48 % |
| 40 | worker thread | 3 | 2.2 / 9.9 / 16.0 | 0.00 % |
| 130 | same thread | 3 | 2.7 / 284.4 / 322.5 | 16.82 % |
| 130 | worker thread | 3 | 1.9 / 9.6 / 21.0 | 0.15 % |
| 250 | same thread | 3 | 36.1 / 1009.0 / 1043.1 | 51.41 % |
| 250 | worker thread | 3 | 1.9 / 26.8 / 52.2 | 1.20 % |

- **A solve on the sending thread holds up the music** for as long as it takes: up to a second with 250 speakers.
- **On a worker it does not.** What is left at 250 is one machine running the helper, the planner and all the speakers.
- **Solves that change no delay cost nothing.** With the speakers' neighbours heard more faintly, a solve was so quick that both threads did equally well.

## The two apps

The debug apps joined a `--serve` party on the iOS Simulator (iPhone 17, iOS 27.2) and the Pixel 10 Pro emulator, told 400 ms each. Both received the program by datagram, played, and read "In sync · 400 ms after the stage" to the end of the 45 s watched. Android fell silent once for a second, 1.4 s after it started playing. Their sound was not captured or measured.

## Faults it found

- **The player could lock up on a fast converter.** This Mac's output runs 1,294 ppm fast. An early clock step pushed the rate correction to its limit, which froze the drift estimate, and the phone drifted off at 107 ppm to several milliseconds. The rate now starts from the converter's measured speed.
- **iOS left the party every 30 s.** The helper's ping reaches the app as a message without data, and the app took it for a lost connection.
- **A slow start kept a phone silent for 30 s.** Frames read late while the app was starting stayed in the delivery window. The first second is now left out.
- **A short outage cost the plan.** A repaired gap raised the measured minimum past the plan's delay. A speaker now keeps a plan that 95 % of its frames still meet.
- **A path that died was noticed after 5 s.** A speaker now gives it up after 0.5 s of silence and asks for the held frames over the control connection.
- **The clock estimate leaned one way.** Picking the exchange with the fastest round trip kept its uneven trips. The estimator now takes the fastest trip each way.
- **A busy party was never planned again.** Every report restarted the planner's 250 ms wait. The wait now ends after 1 s at most.

## Limits

- No real Wi-Fi network and no physical phone took part, and nobody has listened to the result.
- All five phones share one clock and one output, so real clock drift is only in the [shared vectors](../docs/clock-drift-vectors.tsv).
- The placement is given, not measured. The acoustic latency after the hardware timestamp is not known.
- Losses are independent, except for the outages. Real Wi-Fi loses frames in bursts, and slows down for everyone when one phone is far away.
