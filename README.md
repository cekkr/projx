# projX
Distributed Destroying of Sound

![Another way](docs/volume.jpg)

![Sound fronts on the hill: every phone at once (left) and with the §9 plans (right)](docs/graph/hill-wavefront.gif)

projX turns a DJ's computer and the guests' phones into one distributed sound system. The DJ app creates the party and transmits the music, and every phone joins as a speaker. Timing is synchronized, the room is calibrated acoustically and automatically, and levels are aligned.

> **Status:** early scaffold, version 0.1.0, nothing released. Finding a party and automatic calibration in the phone apps are **not implemented yet**, and no real phone has played a party's music. What exists is listed below:
> - the timing and acoustics math;
> - the helper server and its planner;
> - the DSP kernels;
> - the DJ app's party control and analysis;
> - the phones' playback code, from received packets to the loudspeaker, tried on a computer and an emulator ([measured](simulator/PLAYBACK_EXPERIMENTS.md));
> - the music's way from the DJ app to the speakers over the local network, tried with both apps' development builds on simulated phones ([measured](simulator/TRANSPORT_EXPERIMENTS.md));
> - a venue simulator that runs the whole alignment loop on simulated phones.
>
> All the figures on this page come from that simulator.

## The idea

A party has one PA next to the DJ and many small speakers scattered around it: phones, and the guests' Bluetooth boomboxes. If they all play the same music at the same instant, a listener hears each copy arrive at a different time, because sound travels at about 343 m/s. That smears the beat into echoes, and the louder devices drown out the rest.

projX's answer is to decide, for every speaker:

- **when** it plays;
- **how loud** it plays, separately in each of six frequency bands.

The decision follows from what the microphones actually hear. Nobody is ever asked to type in a distance, a delay, or a volume.

## The phone app

Every guest's phone is a speaker. The same screens run inside the iOS and Android apps. The app finds DJ sets nearby and joins the nearest one in reach. It then says what the phone does and why:

- **In sync:** the phone plays its part of the plan.
- **Covered:** the PA already reaches its listeners.
- **Standing by:** a speaker next to it plays for its group.
- **Weak connection:** the music can't reach the phone in time.

Its **Sound check** lists facts, never settings:

- when the phone plays after the stage;
- whether the music arrives over the internet or Bluetooth, and at what bitrate;
- how soon the music arrives, and any dropouts;
- the room's noise;
- how many other speakers its microphone heard.

| iOS: in sync, relaying the stage | iOS: Sound check | iOS: Settings |
| --- | --- | --- |
| <img src="docs/screenshots/ios-joined.png" width="240" alt="iOS app joined to a festival party, in sync"> | <img src="docs/screenshots/ios-soundcheck.png" width="240" alt="iOS Sound check: plays 1.15 s after the stage, relaying, Opus 96 kbit/s"> | <img src="docs/screenshots/ios-settings.png" width="240" alt="iOS settings: join automatically, DJ mode coming later, volume, privacy"> |

| Android: picking a party | Android: near the stage, covered by the PA | Android: weak connection |
| --- | --- | --- |
| <img src="docs/screenshots/android-discovery.png" width="240" alt="Android app picking a nearby party"> | <img src="docs/screenshots/android-covered.png" width="240" alt="Android app near the stage, the PA covers it"> | <img src="docs/screenshots/android-weak-signal.png" width="240" alt="Android app on a weak connection, told to move nearer other phones or better signal"> |

These are the real apps (debug builds on the iOS Simulator and the Android emulator), driving phones of the simulator's 130-phone festival through a debug-only link. Parties, plans, delivery, and measurements come from the simulator. The Sound check examples use [adaptive bitrate](docs/PROTOCOL.md#106-adaptive-bitrate--planned-simulator-prototype). Native discovery and playback are not implemented yet. Each state tells the person holding the phone what to do, and the Sound check stays folded until opened. The map shows nearby speakers by name and groups the others for privacy; positions are schematic, never locations.

## How it works

### 1. One clock, nanosecond timing

Every device keeps a common reference time as signed 64-bit nanoseconds on a monotonic clock. Playback is scheduled against the audio hardware clock, never against UI timers. See [`docs/PROTOCOL.md` §1–§4](docs/PROTOCOL.md).

### 2. Automatic calibration

The DJ app and the phones emit short coded "announces" just under the ultrasonic range. Every microphone times their arrivals with a matched filter from the `dsp` WebAssembly kernels. From those times the planner rebuilds the venue's geometry: who hears whom, how late, and how loud.

![Calibration round on the hill](docs/graph/hill-calibration.png)

In the simulated hill, coded announces in three shared slots ranged devices with a median error of about 9 cm. No detection named the wrong speaker. A dancer's movement shifts the pilot's frequency (Doppler). **FAFT**, the closed-form Fourier transform of SinWhisky's circle curve, reads that frequency in one pass and gives the dancer's radial speed. FAFT runs on WebAssembly SIMD and on a WebGPU kernel. See [`dsp/`](dsp).

### 3. A short wait at the DJ set, a waving delay elsewhere

The DJ hears the music at once, in the headphones. The DJ set (it need not be a powerful one; it is the reference every delay starts from) plays at once too, unless it plays through projX: then it may wait a fraction of a second, only as long as the phones around it need for the music to reach them. Without that wait, every phone within about 100 m of the stage was silent, because the network brings the music in a few hundred milliseconds while the DJ set's sound needs tens. The DJ laptop also serves those nearest phones first over its own Wi-Fi, and a phone that still can't keep up takes a lighter stream with fewer bands. A phone near the stage then plays when the DJ set's sound front passes it, so the two fronts leave together (the right half of the GIF above).

Where the PA rules, the listener's "now" is the PA's own sound cone. Elsewhere, "now" is the energy-weighted arrival of whatever the local speakers carry. This **appointment field** waves over the venue:

- it rises just upstream of a speaker;
- it dips where a speaker leads a PA that is masked there.

![The appointment field on the hill, from above and in relief](docs/graph/hill-appointment.png)

When a speaker can't be put in step at some microphone, projX handles it in this order:

1. It cuts the speaker's offending band until another source masks it.
2. If that isn't enough, it lowers the speaker further.
3. Only as a last resort does it silence the speaker.

The garden scene shows what this does to guests' loudspeakers. The first planner left strong echoes over about 69% of the lawn. With per-band equalization they cover 9%, against 8% with the PA alone.

| Echoes with guests' loudspeakers | Level with the planned guests |
| --- | --- |
| ![Garden echoes](docs/graph/garden-echo.png) | ![Garden level](docs/graph/garden-level.png) |

![Garden: guests join one by one](docs/graph/garden-guests.gif)

### 4. Festival scale: late, wavefront, relay

With 130 phones, the planner sorts speakers into roles:

- **Aligned and late:** phones around the stage play in step with it once the DJ set waits about 0.2 s for them (17 of the 18 within 50 m; before, one). The few whose music still can't arrive in time stay silent, because the DJ set already covers them.
- **Wavefront:** phones farther out start as the PA's front reaches them.
- **Relay:** beyond the PA's reach, phones play at most 1.5 s after the DJ. The PA's own front would need seconds more to get there.

![Festival: who plays](docs/graph/festival-delivery.png)

![Festival: phones starting on the PA's wavefront](docs/graph/festival-wavefront.gif)

### 5. The relay field, over 1.5 km

In the countryside, 400 devices spread up to 1.5 km around a centre stage. If every speaker followed the PA's wavefront, the edge would be 4.4 s behind the DJ, and most speakers could not play within the budget.

The **relay field** caps that delay. It follows the wavefront out to a plateau of about 600 ms. Beyond the plateau, groups of speakers that hear each other form relay zones, each on the PA's cone shifted to the plateau. No speaker plays more than 1.5 s late.

| The local "now", seconds after the DJ | The same surface in relief |
| --- | --- |
| ![Countryside: local now](docs/graph/countryside-now.png) | ![Countryside: relief](docs/graph/countryside-relief.png) |

| Who plays | Echoes |
| --- | --- |
| ![Countryside: planner states](docs/graph/countryside-states.png) | ![Countryside: echoes](docs/graph/countryside-echo.png) |

In the simulation, every phone's microphone recorded 15 s of Beethoven as the plan played, and timed the PA from the music alone. That worked out to 1.5 km, with a median error of 0.06 ms. Each dot on the map below is one microphone's verdict: one arrival, an echo, or a strong echo.

![Countryside: what every microphone heard](docs/graph/countryside-microphones.png)

![Countryside: sound fronts over 1.5 km until they fade](docs/graph/countryside-fronts.gif)

There is a price: with more speakers playing, more of the party ground hears echoes between relay zones. Timing cannot remove those. Around any loop of speakers that hear each other, the total delay of each copy behind the next is fixed by geometry, so a plan can only move an echo, never remove it. That remains an open problem.

The relay field also has a flaw the simulator now measures. Its two constants put far speakers at one of two instants (128 of 355 playing phones at exactly 1.5 s), and where the PA turns faint the delay steps down by 0.9 s. Some speakers then play before the PA's sound, or a neighbour's, reaches their listeners. That is a **pre-echo**: the quieter copy arrives first and the louder one second, so the first is heard on its own. Strong pre-echoes cover 28 % of the countryside's party ground. [`P2P_SoundPropagationProtocol.md` §59](docs/P2P_SoundPropagationProtocol.md#causal-field) proposes a fix.

![Countryside: pre-echoes](docs/graph/countryside-preecho.png)

### 6. Level regulation: everyone at the party level, per band

Microphones sit right next to their own loudspeakers, where every speaker sounds loud. Level regulation therefore judges each speaker at its **zone's edge**: half-way to the next speaker, where its listeners actually stand.

From there, regulation:

- brings every speaker towards a common **party level**, the median speaker's own level at its zone edge;
- holds every microphone under a hearing ceiling of 96 dB per band;
- acts like a six-band EQ that only ever cuts, so a band that sticks out comes down most.

It never moves a delay, and never unmasks an arrival that timing left masked.

The plain is the test scene: 500 speakers within 1 km of the DJ set, 220 of them guests' loudspeakers, each at its owner's volume. The DJ set has no powerful speakers (100 dB monitors, quieter than a boombox at full), but every delay is planned from it. With regulation, PA tops come down about 8 dB at the edge of their zone, columns and boomboxes about 7 dB, and phones about 2 dB. Since the DJ set may wait a fraction of a second for the speakers around it (below), 30 of the 33 speakers within 100 m of it play, against 2.

| Mid-band level, without and with regulation | Band spread, without and with regulation |
| --- | --- |
| ![Plain: level](docs/graph/plain-level.png) | ![Plain: six bands](docs/graph/plain-bands.png) |

![Plain: who regulation turned down](docs/graph/plain-volume.png)

In the GIF below, every speaker's front is a ring that fades out where its level falls to 60 dB, in each direction through its pattern. A phone's ring barely leaves it, while a PA top's carries for hundreds of metres along its aim (its bass carries all around). With regulation, the loudest rings shrink to their own zones.

![Plain: sound fronts without and with level regulation](docs/graph/plain-fronts.gif)

Evening out the levels does **not** remove echoes between neighbours: it makes them more alike. That needs one speaker to dominate each area, which is still to be designed.

### 7. Stereo and surround

A party has no sweet spot, so the program's channels are shared out. Every speaker plays all of the music and leans towards the channels that belong on its side, as seen by the listeners around it. The left and right channels are also offset by a few milliseconds, so that each one rides the sound of its own side of the stage. Mixes only average channels, so they are never louder than the music itself.

The simulator compares this with simpler ideas. On the plain, sending the left channel to the left half of the party and the right channel to the right half takes a channel away from 83 % of listeners. The planned mix does that to 2 %. In return the stereo image is modest: 23 % of listeners in front of the DJ set hear left and right in place, and 15 % hear them swapped. Everyone else hears the full music without a clear direction. The figures are in [`CHANNEL_EXPERIMENTS.md`](simulator/CHANNEL_EXPERIMENTS.md). Playing it on real phones waits for the live audio path.

### More maps

The hill's sync spread, echo risk, level, and tone:

| Sync spread | Echo risk |
| --- | --- |
| ![Hill: sync spread](docs/graph/hill-spread.png) | ![Hill: echo risk](docs/graph/hill-echo.png) |

| Level | Tone (treble minus bass) |
| --- | --- |
| ![Hill: level](docs/graph/hill-level.png) | ![Hill: tone](docs/graph/hill-tone.png) |

The garden's appointment field:

![Garden: the appointment field](docs/graph/garden-appointment.png)

Every map, with the exact figures it shows, is indexed in [`docs/graph/README.md`](docs/graph/README.md). The maps are regenerated with `npm run maps -w projx-simulator`. The acoustic model is first order: the maps guide the design, they do not certify a venue.

## Repository

- [`dj-app/`](dj-app): DJ desktop app (Electron). Party control, multi-input capture, and analysis.
- [`dsp/`](dsp): signal-processing kernels (AssemblyScript → WebAssembly), shared by all apps. They cover FFT, metering, probe correlation, the six-band filter, resampling, and FAFT (with SIMD and WebGPU) and its jointly fitted tones, plus the experimental SinWhisky interpolator, the SWC codec, a component equalizer, and the SWL2 lossless codec ([measured](simulator/EQ_CODEC_EXPERIMENTS.md)).
- [`node/`](node): helper server for sessions, peer signaling, audio relay, and the alignment planner (embedded on the LAN or in the cloud).
- [`mobile-ui/`](mobile-ui): the shared HTML/CSS/JS interface shown by both phone apps.
- [`ios/`](ios): the iOS speaker app (Swift, WKWebView) and the `ProjXCore` Swift package.
- [`android/`](android): the Android speaker app (Kotlin, WebView) and the `:core` module.
- [`simulator/`](simulator): a development tool. It provides:
  - venues with terrain, buildings, echoes, and noise (the hill, garden, festival, countryside, and plain);
  - simulated phones running the real mobile UI;
  - an embedded helper for testing the DJ app.

  Its measured results are in [`simulator/RESULTS.md`](simulator/RESULTS.md).
- [`docs/`](docs): the contracts. They cover the synchronization protocol, calibration and alignment ([`PROTOCOL.md`](docs/PROTOCOL.md)), the web↔native bridge ([`BRIDGE.md`](docs/BRIDGE.md)), the exploratory sound-propagation model ([`P2P_SoundPropagationProtocol.md`](docs/P2P_SoundPropagationProtocol.md)), and the reference maps ([`graph/`](docs/graph/README.md)).

## Try it

The JavaScript parts need Node 24 or later. The iOS and Android apps need Xcode and Android Studio; see [`AGENTS.md`](AGENTS.md#build-run-test-debug-and-release).

Install the dependencies from the repository root:

```bash
npm ci
```

Run the typechecks and tests in every workspace:

```bash
npm run check
```

Start the venue simulator. Its dashboard is at http://127.0.0.1:8790.

```bash
npm start -w projx-simulator
```

Start the 500-speaker plain instead:

```bash
npm run start:plain -w projx-simulator
```

Run the DJ app:

```bash
npm start -w projx-dj-app
```

Build a standalone macOS test app using the installed Electron runtime:

```bash
npm run package:macos -w projx-dj-app -- --smoke
```

The command tests the extracted app and writes a ZIP containing the ad-hoc-signed bundle to `dj-app/build/`. Unzip it and open **projX DJ Set.app** for local testing.

Contributors and AI agents: start with [`AGENTS.md`](AGENTS.md).
