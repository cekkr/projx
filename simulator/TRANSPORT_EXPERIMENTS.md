# Transport experiment

The program's live path over a LAN ([`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)), with real music: DJ app encoder → helper → faulty network → the phones' own code → output frames. Curated from runs on 2026-12-30, the last ones with bundles and shared streams. The track is not in the repository, so no test compares these tables.

```sh
npm run experiment:transport -w projx-simulator -- --music <stereo file> [--offset 1740]
npm run experiment:transport -w projx-simulator -- --music <stereo file> --mixed
npm run experiment:transport -w projx-simulator -- --load
npm run experiment:transport -w projx-simulator -- --music <stereo file> --serve 120
```

It needs macOS. Each command takes one to one and a half minutes. `--single` with either `--music` run hides the helper's bundles from the phones. `--serve` hosts a party for the debug apps ([`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)). Nothing leaves this machine, and temporary files are deleted.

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

| Phone | Frames lost by the link / never arrived | Clock error, median / 95 % / worst (µs) | Late, median / 95 % / worst (µs) | Seconds playing / fading or silent | 99.5 % of frames within (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Booth Wi-Fi | 0 / 0 | -20 / 164 / 175 | 19 / 154 / 187 | 24.2 / 0.2 | 36 |
| Busy Wi-Fi | 96 / 0 | -311 / 619 / 643 | 315 / 645 / 650 | 24.2 / 0.2 | 139 |
| Roaming | 33 / 0 | -19 / 244 / 464 | 9 / 207 / 223 | 23.9 / 0.5 | 377 |
| Blocked | 111 / 0 | 3 / 372 / 438 | -6 / 384 / 399 | 24.2 / 0.2 | 47 |
| Blocked after 14 s | 61 / 0 | 46 / 363 / 467 | -99 / 347 / 405 | 23.8 / 0.5 | 412 |

"Lost by the link" counts datagrams. The median correlation with the program was 0.9955–0.9959.

- **Every frame arrived in the end,** and every phone kept its plan and read "In sync" until the end. It did so 3.8–3.9 s after joining, of which 3 s is measuring delivery.
- **Timing follows the clock estimate.** Lateness mirrors the clock error, so better clocks are the way to better timing.
- **Clock errors vary from run to run.** Over six runs, 95 % errors were 0.10–0.65 ms and the worst 1.0 ms. Bundles made no difference that stands out from this.
- **An outage costs what it held up.** The two phones that lost datagrams at 14 s faded for about 0.3 s around it. Before the 0.5 s fallback existed, the last phone stayed silent for the 5 s until its path expired.

### What bundles save

The same five phones with single frames (`--single`) and with bundles. Traffic is what the helper sent by datagram from 8 to 27 s, repairs included, with IP and UDP headers.

| Phone | Single: datagrams a second | Single: kbit/s | Bundles: datagrams a second | Bundles: kbit/s |
| --- | ---: | ---: | ---: | ---: |
| Booth Wi-Fi | 100.0 | 145 | 12.5 | 107 |
| Busy Wi-Fi | 108.9 | 158 | 41.5 | 127 |
| Roaming | 103.0 | 149 | 72.7 | 136 |

- **A good link takes 8 frames at a time:** an eighth of the packets and 26 % less data.
- **A bad link takes fewer,** because a lost bundle comes again later and uses up the time to spare. After its outage the roaming phone went back to small bundles for the 30 s its delivery window remembers.
- **The measured window stays about the same:** 36 against 44 ms on the good link.

## A whole party

One helper sends 5 s of program to 40, 130 and 250 speakers by datagram over loopback. Another speaker measures the PA again every 200 ms, so the planner keeps solving, on the thread that sends the frames or on its own. The planner solved three times in each run. Lateness runs from when a datagram's last frame was due to when a speaker's thread had it. It is not what a frame waits for its bundle to fill.

| Speakers | Planner | Frames in a datagram | Lateness, median / 99 % / worst (ms) | Later than 20 ms | Datagrams a second | Mbit/s | Sending thread busy |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 40 | same thread | 1 | 2.5 / 38.2 / 48.2 | 2.12 % | 4,000 | 6.0 | 22 % |
| 40 | worker thread | 1 | 2.1 / 10.7 / 22.8 | 0.25 % | 4,000 | 6.0 | 17 % |
| 40 | worker thread | 8 | 1.8 / 6.6 / 11.9 | 0.00 % | 500 | 4.5 | 11 % |
| 130 | same thread | 1 | 3.3 / 319.7 / 348.2 | 18.25 % | 13,000 | 19.6 | 43 % |
| 130 | worker thread | 1 | 2.1 / 9.2 / 24.5 | 0.25 % | 13,000 | 19.6 | 24 % |
| 130 | worker thread | 8 | 1.5 / 8.6 / 20.2 | 0.18 % | 1,625 | 14.7 | 12 % |
| 250 | same thread | 1 | 58.5 / 1073.2 / 1100.1 | 53.00 % | 25,000 | 37.6 | 70 % |
| 250 | worker thread | 1 | 2.3 / 58.9 / 82.9 | 4.25 % | 25,000 | 37.6 | 25 % |
| 250 | worker thread | 8 | 1.5 / 29.9 / 49.4 | 1.50 % | 3,125 | 28.2 | 11 % |

- **A solve on the sending thread holds up the music** for as long as it takes: up to a second with 250 speakers.
- **On a worker it does not.** What is left at 250 is one machine running the helper, the planner and all the speakers.
- **Bundles halve the sending thread's work** and leave fewer late frames at 250. How late they are varies between runs: an earlier one with single frames had 1.20 % at 250 instead of 4.25 %.
- **Solves that change no delay cost nothing.** With the speakers' neighbours heard more faintly, a solve was so quick that both threads did equally well.

## Internet and Bluetooth together

`--mixed` puts ten phones behind a network like the internet: 20 ms each way plus 8 ms of jitter on average, 2 % of datagrams lost. Eight of them are paired by a simulated Bluetooth link of 400 kbit/s for both directions, with connection events every 30 ms and 5 % of messages sent again. The PA's sound takes 500 ms to reach them. `NeighbourExchange` ([`PROTOCOL.md` §10.9](../docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)) runs in the phones as in the apps. Only the radio is simulated. Seconds without a plan count as silent. The table is for the excerpt at 1,740 s.

| Phone | Helper: datagrams a second | Helper: kbit/s | Frames first by Bluetooth | Bluetooth sent: kbit/s, of it program | Seconds playing / fading or silent | Late, 95 % / worst (µs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Internet only | 46.6 | 127 | – | – | 24.1 / 0.2 | 384 / 428 |
| Sharing, a | 12.7 | 57 | 50 % | 72, 57 | 24.2 / 0.2 | 456 / 517 |
| Sharing, b | 12.6 | 57 | 50 % | 72, 58 | 24.2 / 0.2 | 608 / 649 |
| Internet out for 4 s, no Bluetooth | 59.8 | 131 | – | – | 10.4 / 14.0 | 249 / 260 |
| Internet out for 4 s, with Bluetooth | 56.5 | 102 | 37 % | 33, 19 | 24.2 / 0.2 | 347 / 450 |
| Its neighbour | 37.8 | 105 | 16 % | 59, 45 | 24.1 / 0.2 | 393 / 472 |
| Bluetooth lost for 3 s, a | 22.8 | 103 | 11 % | 25, 13 | 24.1 / 0.2 | 438 / 462 |
| Bluetooth lost for 3 s, b | 23.1 | 104 | 11 % | 25, 13 | 24.1 / 0.2 | 581 / 612 |
| Bluetooth too slow (60 kbit/s), a | 80.9 | 142 | 0 % | 30, 16 | 24.1 / 0.2 | 529 / 548 |
| Bluetooth too slow (60 kbit/s), b | 93.1 | 149 | 0 % | 30, 16 | 24.1 / 0.2 | 509 / 544 |

- **Sharing cuts what each phone takes from the internet by 55 %,** from 127 to 57 kbit/s. The other half moves to Bluetooth, where the have-maps add 15 kbit/s, so the total does not shrink.
- **A neighbour bridges a dead network.** For 4 s neither datagrams nor the control connection got through, and the phone played on without a gap. A second run at 4,260 s faded for about 0.3 s.
- **Without a neighbour the same outage silenced the phone for the rest of the trial,** 10 s beyond the outage itself. A speaker that missed more than 5 % of the last 30 s of frames has no delivery window (§10.2), so it stays silent until the gap has left it.
- **Losing Bluetooth is not heard.** The phones took the whole program back at once and shared again 10 s later.
- **A link that is too slow costs more than it saves.** The pair gave up after 2 s, but its late frames stay in the delivery window. It took smaller bundles for the rest of the trial, 12–23 % more data than the phone on its own.
- **A second run** at 4,260 s gave the same traffic within 2 kbit/s for the sharing pair and lateness under 0.82 ms.

## The two apps

The debug apps joined a `--serve` party on the iOS Simulator (iPhone 17, iOS 27.2) and the Pixel 10 Pro emulator, told 400 ms each. Both received the program by datagram, played, and read "In sync · 400 ms after the stage" to the end of the 45 s watched. Android fell silent once for a second, 1.4 s after it started playing. Their sound was not captured or measured.

With bundles, each app joined again on its own and read the same: iOS once settled, and Android in two looks 20 s apart. This Mac then sent about 33 and 55 UDP datagrams a second in all, probes and other programs included, where single frames alone are 100. Neither app has shared a stream, because neither has a Bluetooth adapter.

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
- The Bluetooth links are a model with assumed numbers. No radio took part, and Bluetooth audio, other phones' traffic and changing distance are not in it.
- The placement is given, not measured. The acoustic latency after the hardware timestamp is not known.
- Losses are independent, except for the outages. Real Wi-Fi loses frames in bursts, and slows down for everyone when one phone is far away.
