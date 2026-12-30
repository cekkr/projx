# projX — AI Agent Reference

This is the fast-access operational reference for AI agents working in this repository. Read it completely before changing anything, then read the nested handbook for every directory you touch.

**projX** turns many devices into one distributed sound system for a party:

- **The DJ** runs the **DJ desktop app**. It creates the party (the session), captures the music from one or more audio inputs, and transmits it.
- **The guests' phones** (iOS and Android) join as **speakers** and play the audio through their own outputs.

The system aims for:

- **exact playback timing:** every speaker is synchronized to a common reference clock;
- **acoustic delay compensation:** nearer speakers wait for sound from farther ones to travel through the air (speed of sound depends on temperature);
- **volume regulation:** nearer speakers are attenuated so all reach the listeners at the same level;
- **automatic calibration:** placement and delays are detected with the microphone and location, never typed in by users.

The repository has seven parts:

| Part | Folder | Technology |
| --- | --- | --- |
| DJ desktop app (session host) | [`dj-app/`](dj-app) | Electron 44, TypeScript, AudioWorklet |
| Signal-processing kernels | [`dsp/`](dsp) | AssemblyScript → WebAssembly |
| Helper server (rendezvous, relay, clock probes; LAN or cloud) | [`node/`](node) | Node 24, TypeScript, `ws` |
| Shared phone UI | [`mobile-ui/`](mobile-ui) | HTML/CSS/JS in a WebView |
| iOS speaker app shell and core | [`ios/`](ios) | Swift 6, WKWebView, Swift package |
| Android speaker app shell and core | [`android/`](android) | Kotlin, WebView, JVM module |
| Venue simulator (development tool, not shipped) | [`simulator/`](simulator) | Node 24, TypeScript, canvas dashboard |

Shared contracts live in [`docs/`](docs). The five JavaScript parts are **npm workspaces** under the root [`package.json`](package.json).

**Maturity:** bootstrap scaffold, version `0.1.0`.

- **Implemented and tested:**
  - Timing and acoustics math (Swift and Kotlin cores).
  - Both native cores implement §7 time-of-flight estimates from probe detections, the coarse-location gate, and output-latency selection. The simulator exercises the same gates and route fallback during rendered calibration.
  - The offline passive booth trial derives a microphone sample-rate estimate from timestamped frame positions and uses it to correct program correlation. The simulator's Sound check measures room noise in one broadband capture, including spectral leakage and clipping.
  - Both native cores fit the microphone rate from passive capture timestamps and map decoded-frame appointments to output frame positions from a hardware timestamp pair. Both features have shared vectors. The phone shells still need to acquire the timestamps and drive PCM capture and playback.
  - The passive booth trial compares full-rate program timing with a 6 kHz correlation pass for the four lower §9 bands. [Lower-rate correlation](simulator/PCM_EXPERIMENTS.md#lower-rate-correlation)
  - The web↔native bridge.
  - The helper protocol.
  - An embedded LAN party uses the DJ app's main-process clock. The DJ app measures remote-helper round trips in Network, and TypeScript, Swift and Kotlin run the same clock sample vectors.
  - The program reaches speakers over the LAN ([`PROTOCOL.md` §10.8](docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)): the DJ app sends each 10 ms frame to its embedded helper, which sends it on by UDP to every speaker, repairs lost frames, answers clock probes on the same path, and falls back to the WebSocket. Plans are solved on a worker thread, so they do not hold up the music.
  - Both phone apps join a live party in debug builds, receive its program and play it ([`BRIDGE.md` §6](docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)). Their placement is given at launch. With Beethoven over simulated faulty networks, five phones on a Mac's real output kept 95 % of their windows within 0.35 ms of their appointments, and both apps played in sync in the iOS Simulator and the Android emulator. No phone and no real Wi-Fi took part. [Transport experiment](simulator/TRANSPORT_EXPERIMENTS.md)
  - Speakers with time to spare take the program in bundles of up to 8 frames ([`PROTOCOL.md` §10.8](docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)): an eighth of the datagrams, a quarter less data, and half the helper's work.
  - Two linked speakers can share the stream ([`PROTOCOL.md` §10.9](docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)): each takes half from the helper and the rest from the other, and one carries the other through a network outage. Both cores and shells implement it behind a `NeighbourRadio` interface. It has run only over simulated Bluetooth links, because no shell has a Bluetooth adapter. [Transport experiment](simulator/TRANSPORT_EXPERIMENTS.md#internet-and-bluetooth-together)
  - Speaker clocks follow the drift between phone and reference with a line through 60 s of the fastest trips each way, with shared vectors in both cores.
  - Both phone cores implement the speaker's helper control session: join and leave, LAN clock probes with expiry, and report and plan acknowledgement messages.
  - Both planners publish private per-speaker state. The phone cores and the simulator suppress playback when the planner marks a speaker silent, even if that device still holds an accepted plan.
  - The DJ app selects the PA output before starting a party through projX and maps its hardware stream position to the LAN party clock. Network shows the IPC half-RTT and Chromium's output latency estimate.
  - The DJ app's local Opus producer encodes the PA mix into 10 ms packets tagged with undelayed LAN output positions. The Electron smoke test decodes them and verifies gaps and shutdown.
  - The producer refreshes the output-clock mapping throughout a set, adjusts packet timestamps for drift, and stops encoding if the mapping expires.
  - The producer also stamps the hardware output position through the PA's realized look-ahead. An offline Chromium render verifies rising and falling delay curves against impulse arrivals, and the live Opus smoke test verifies the stamps through a ramp and clock refreshes.
  - The DJ app has a program datagram writer with distinct capture and PA presentation instants. Both phone cores parse the same bytes and admit packets only for their configured stream epoch.
  - The DJ can announce the Opus decoder configuration and a new epoch over the helper's reliable control connection. The helper replays the latest announcement to late joiners. Both phone cores validate announcements and use them to configure packet intake.
  - The Swift and Kotlin speaker cores measure delivery over the last 30 seconds of finalized 10 ms frames and compute a delay window. They order and deduplicate program packets, convert capture and arrival clocks for delivery measurement, check decoded-frame deadlines, and decide when to conceal gaps or fade.
  - Both native cores take the announced Opus pre-skip as the codec delay. Decoded frames are due that much before their PA presentation instant, and the reported window minimum includes it. A Beethoven round trip through the DJ app's Electron encoder confirmed the 312-sample pre-skip at 48 kHz. At 44.1 kHz it found 0.725 ms of resampling delay that the header omits. The DJ encoder now measures its own delay at startup and announces it, 347 samples at 44.1 kHz. [Codec delay](simulator/CODEC_EXPERIMENTS.md#codec-delay)
  - Both native cores connect these steps in `ProgramReceiver`. They close delivery slots against transport-supplied repair deadlines. A copy that misses playback can still count toward delivery if it meets the repair deadline. Decoder callbacks carry their slot, and only timely decoded frames receive a submission instant.
  - The native receivers also complete decode against a hardware clock and the first writable frame. A missed output position counts toward concealment and fade decisions. A route reset retires the pending decode and restarts playback from silence while keeping future packets and delivery measurements.
  - Both native cores prepare 48 kHz mono PCM writes from those decisions. They preserve the trimmed slot's hardware positions and apply concealment and fades only when the slot can still be written.
  - Both phone shells have platform Opus adapters for the receiver's 10 ms slots. They account for decoder startup trim and can decode a loss slot as concealment.
  - The native PCM writers use bounded queues and hardware-paced 48 kHz timelines. iOS schedules explicit player frames and Android advances the output cursor through nonblocking writes.
  - Both phone cores play the program as one continuous signal ([`PROTOCOL.md` §4.1](docs/PROTOCOL.md#41-continuous-playback)): `ProgramPlayer` mixes the channels, applies the plan's six band gains and corrections, and moves one fractional cursor through clock drift and delay changes without a seam. A playback worker in each shell connects the decoder, the player and the writer. With Beethoven through the DJ encoder and simulated networks and clocks, the code adds at most 49 µs of timing error, and both cores produce the same frames. It ran on a Mac's real output and an Android emulator, and on no phone. [Playback experiment](simulator/PLAYBACK_EXPERIMENTS.md)
  - The simulator's phones time the stage's left and right from the stereo program itself: 124–130 of 130 festival phones report the difference with a median error of 2–3 µs. [Host sides](simulator/HOST_SIDES_EXPERIMENTS.md)
  - Both native cores buffer recent program datagrams, exchange a compact have-map through a transport interface, and suppress redundant or late Bluetooth repairs per neighbour. Live radio links remain planned.
  - FFT, metering, probe cross-correlation, band filter and two-sided timing kernels.
  - The DJ app's party control and multi-input analysis (verified in a headless Electron run).
  - An ad-hoc-signed macOS DJ development app packaged as a ZIP with an extracted-app smoke test.
  - The venue simulator: a hill with acoustics (terrain, buildings and walls, ground impedance, loudspeaker distortion and directivity in any orientation, Bluetooth speakers, Doppler), simulated phones running the real mobile UI, the DJ app connected through an embedded helper, a calibration prototype with coded announces, rate-matched detection of moving devices and a per-band output check, the whole §9 alignment loop through the helper's planner, and a prototype of speaker roles that lets quiet speakers follow the flow (P2P §51).
  - A first slice of spatial alignment ([`PROTOCOL.md` §9](docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)): band controls, plan acceptance, and jump-free delay transitions in the native cores; the delay-graph solver and session planner in the helper (the default planner) and the DJ app (the fallback).
  - The planner's side of the delay budget ([`PROTOCOL.md` §10](docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented)): `late` speakers in the live zone around the PA, far speakers on the PA's `wavefront`, and exclusions per component, so 130 phones plan together.
  - Level regulation ([`PROTOCOL.md` §9.4 step 10](docs/PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains), P2P §58): reports may carry their band levels (`bandLevelDb`, in the helper and both cores), and the planner brings every speaker towards the session's party level at its zone's edge, per band (a volume and six-band EQ that only attenuates), under a hearing ceiling, without unmasking anything timing left masked; measured on the simulator's plain (500 speakers within 1 km).
  - The simulator's festival: 130 phones through the real helper, with a prototype of hybrid internet + Bluetooth delivery.
  - The DJ zone ([`PROTOCOL.md` §10.7](docs/PROTOCOL.md#107-the-dj-zone-look-ahead-the-booth-link-the-band-limited-program--planner-side-implemented)): the DJ set may wait a short look-ahead for its nearest speakers' delivery (the planner chooses it; the DJ app plays the DJ set through its output and ramps to it), a speaker too slow for the full program plays a band-limited one (report field and plan acceptance in both cores), and phones hearing the DJ set within 1 ms play on its front; the booth link and the band-limited program are prototyped in the simulator's delivery model. The dead zone around the DJ set is gone in the simulator's festival, countryside and plain.
  - The component equalizer's tone fits batched on WebGPU (`projx-dsp/gpu`): 19–23× the fits' values, 3.8× the whole equalizer, measured in the DJ app's smoke test.
  - The relay field ([`PROTOCOL.md` §10.5](docs/PROTOCOL.md#105-the-relay-field-a-plateau-and-waves-beyond-the-pas-reach-p2p-57), P2P §57): zero latency at the DJ, the PA's wavefront out to a plateau of about 600 ms, relay zones waving around it beyond the PA's reach (never more than 1.5 s), and speakers lowered per band rather than excluded; measured on the simulator's countryside (400 devices 1.5 km around a centre stage, 200 of them on guests' loudspeakers).
  - The simulator's guests' loudspeakers: a catalogue of kinds (mini, 360°, boombox, PA top, column, subwoofer) by power, aperture, and aim, a garden party with one of each, and a sweep of one speaker at a time against the PA.
  - The simulator fits an effective aperture and a direction from external-speaker output checks. It reports directional ambiguity and can abstain when the bands fit an omnidirectional pattern. A separate listening-grid sweep compares one and several guest speakers with a reflecting wall. [Simulator results](simulator/RESULTS.md#several-speakers-and-a-wall-reflection)
  - Reference maps generated from the simulator's seeded scenes into [`docs/graph`](docs/graph/README.md) (PNG and GIF).
  - **Experimental:** SinWhisky (circle interpolation, faithful to the recovered 2014 original) and SWC, a low-latency program codec built on it, as `dsp` kernels, measured against Opus in the simulator's [codec experiment](simulator/CODEC_EXPERIMENTS.md). Opus stays the planned codec.
  - FAFT (sinwhisky.rs): the Fourier transform of SinWhisky's circles in closed form at any frequency, with Newton-refined continuous peaks, as a `dsp` kernel with a WebAssembly SIMD path, a four-lane f32 path and a WebGPU scan (`projx-dsp/gpu`, parity-checked and timed in the DJ app's smoke test); arcs in sinwhisky.rs's endpoint form, and its relevant frequencies as a jointly fitted tone model (the two-way banded fit, significance, refinement, the residual's bound); the simulator reads a frequency pilot with it (a moving device's radial speed in one reading instead of a rate search, prototype).
  - **Experimental:** sinwhisky.rs's component equalizer (tones assigned whole to their band, the residual through exact zero-phase Butterworth filters, bands that add back to the input) as a real-time `dsp` stream, and its SWL2 codec's correction layer (lossless or within a tolerance, byte-identical with sinwhisky.rs), both measured against conventional equalizers and codecs in [`EQ_CODEC_EXPERIMENTS.md`](simulator/EQ_CODEC_EXPERIMENTS.md). No product code uses them yet.
  - A debug-only link that lets the real iOS and Android apps drive a simulated phone and play a four-second rendering of its noisy venue through native audio output ([`BRIDGE.md` §5](docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only)).
  - The debug audition decodes the simulator's canonical PCM WAV and writes it through `AVAudioEngine` on iOS and a static `AudioTrack` on Android. The shells sample the output render or presentation clock during the audition and check a timestamp pair with `OutputClock`.
  - The phone's Sound check ([`BRIDGE.md` §4](docs/BRIDGE.md#partynearby) `details`, Planned in native): the shared UI shows when a phone plays after the stage, how the music reaches it, the room's noise and the speakers its microphone heard, and why a silent phone is silent (`covered`, `standby`, `no_signal`); the simulator answers it from its plans, delivery model, calibration round, and an ambient-noise measurement, and measures the program as data (SWC packets encoded and decoded for real, Opus sized, over cells and the Bluetooth mesh, each radio's air time costing time) in [`PHONE_EXPERIMENTS.md`](simulator/PHONE_EXPERIMENTS.md).
  - An opt-in Bluetooth have-map experiment compares delayed receipt knowledge with periodic snapshots that consume radio capacity and can be lost. It measures festival payload, control traffic, delivery and planned playback. [Phone experiments §4](simulator/PHONE_EXPERIMENTS.md#4-delayed-have-maps-avoiding-redundant-bluetooth-payloads)
  - The booth's delivery experiment models loss and reconnection of a Bluetooth hop. It drops in-flight traffic, expires the old connection's inventory and measures decoded SWC playback with and without a cellular fallback. [Phone experiments §5](simulator/PHONE_EXPERIMENTS.md#5-bluetooth-link-loss-and-reconnection)
  - A prototype of adaptive bitrate ([`PROTOCOL.md` §10.6](docs/PROTOCOL.md#106-adaptive-bitrate--planned-simulator-prototype), Planned in product): a ladder of rungs with the same frames, a receiver's controller per phone on a cell, and one rung on the Bluetooth mesh sized to its radios.
  - The simulator scores playback, Sound check and listening freezes against the selected full or band-limited program. It also models uniform wind and linear wind shear, including weak refraction, and compares planner outcomes under reciprocal and directed arrival estimates (P2P §59.6).
  - The simulator trials fixed per-band leaders at relay zone edges and compares their echo and coverage outcomes with level regulation and the edge echo guard. [Relay-zone trial](simulator/AGENTS.md#relay-zone-dominance-trial)
  - Stereo and 5.1 surround ([`PROTOCOL.md` §11](docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned), P2P §60): the planner shares out the program's channels, so that each speaker plays the whole program and leans towards some of its channels, each on its own front of the stage. The DJ app encodes mono, stereo or surround, and both phone cores and Opus adapters decode and mix it. The simulator measures the field in [`CHANNEL_EXPERIMENTS.md`](simulator/CHANNEL_EXPERIMENTS.md): 94–100 % of listeners in front of the stage hear every channel, but only some of them hear a clear image. No phone measures the stage's two sides yet; the simulator does so from the music.
- **Not implemented:** program delivery over the internet and Bluetooth (§10), phones joining a party in release builds (discovery, permissions, background playback), automatic calibration in the apps (the simulator has a prototype), and ML.
- Nothing has been released.

**Not to be confused with:** a music streaming service or a Bluetooth multi-speaker pairing feature. The helper is a coordination and relay service, not a music catalogue. The README tagline "Distributed Destroying of Sound" is branding.

## Read This First

Source-of-truth order, highest first. When sources disagree, follow the higher one, fix the lower one within task scope, or record the conflict under [Known Gaps](#known-gaps) and ask.

1. **Hearing-safety and privacy principles** in [Essential Project Principles](#essential-project-principles). No separate legal/safety document exists yet.
2. [`docs/PROTOCOL.md`](docs/PROTOCOL.md): time base, clock sync, acoustics, scheduling, connection modes, helper wire protocol, and automatic calibration.
3. [`docs/BRIDGE.md`](docs/BRIDGE.md): phone web UI ↔ native bridge.
4. Tests (see the [Test Ownership Map](#test-ownership-map)).
5. Source and build configuration, described by the nested handbooks: [`dj-app/AGENTS.md`](dj-app/AGENTS.md), [`dsp/AGENTS.md`](dsp/AGENTS.md), [`node/AGENTS.md`](node/AGENTS.md), [`mobile-ui/AGENTS.md`](mobile-ui/AGENTS.md), [`ios/AGENTS.md`](ios/AGENTS.md), [`android/AGENTS.md`](android/AGENTS.md), and [`simulator/AGENTS.md`](simulator/AGENTS.md).
6. [`README.md`](README.md): public summary only.
7. Git history: chronology only.

No roadmap, ADR (architecture decision record), product specification, contribution guide, or license file exists yet. Do not cite one.

### Bluetooth mesh references

- [Kabootar architecture](thirds/Kabootar/docs/ARCHITECTURE.md) demonstrates a transport-independent routing core with stable message IDs, bounded store-and-forward, and tests for intermittent links. Use its deduplication and cache limits as inspiration for short-lived program repair.
- [Bitchat whitepaper](thirds/bitchat/WHITEPAPER.md) describes simultaneous BLE central and peripheral roles, hop limits and duplicate-aware forwarding. Use it to compare discovery, connection scheduling and suppression in crowded meshes.
- Both are pinned research submodules. Read [PROTOCOL §10.4](docs/PROTOCOL.md#104-hybrid-delivery-internet-and-bluetooth) for projX timing, session-local identifiers and frame deadlines. Initialize the references with `git submodule update --init -- thirds/Kabootar thirds/bitchat`.

## Collaboration and Maintenance Rules

- **Scope and inheritance:** before you edit a file, read this file plus every `AGENTS.md` between the root and that file. A nested rule overrides this file only inside its directory, and never overrides a principle below.
- **`CLAUDE.md` files are pointers only:** each directory with an `AGENTS.md` has a `CLAUDE.md` that imports it (`@AGENTS.md`) so Claude Code loads the handbook. Never put instructions in `CLAUDE.md`. Edit `AGENTS.md`, and add a matching `CLAUDE.md` when you add a nested `AGENTS.md`.
- **Contract parity:** a change to shared behavior updates, in one change, the contract document, every implementation, and every implementation's tests:
  - [`PROTOCOL.md`](docs/PROTOCOL.md) → Swift core, Kotlin core, the helper, and the DJ app where affected.
  - [`BRIDGE.md`](docs/BRIDGE.md) → `bridge.js`, both `BridgeRouter`s, and both platform hosts.
  - Never merge a one-sided change.
- **Mirrored names:** shared Swift and Kotlin types, members, constants, and test cases keep the same names; only the casing convention differs (Swift `minimumGainDb`, Kotlin `MINIMUM_GAIN_DB`; `ClockSyncTests.swift` pairs with `ClockSyncTest.kt`).
- **JavaScript workspaces:**
  - Install once at the root (`npm ci`). There is **one** lockfile, [`package-lock.json`](package-lock.json). Do not create per-package lockfiles or `node_modules`.
  - Cross-package imports use package names and `exports`: `projx-node-helper/app`, `projx-dsp`, `projx-mobile-ui/party`.
  - Adding any dependency needs user approval.
- **Tests:** every behavior change adds or updates focused tests. Report which suites ran and which could not (see [Build, Run, Test](#build-run-test-debug-and-release)).
- **Generated and runtime files:**
  - Never commit `DerivedData/`, `xcuserdata/`, `.build/`, `.gradle/`, `.kotlin/`, `build/` (including `dsp/build`), `dist/` (including `dj-app/dist`), `local.properties`, `node_modules/`, `.env`, or `.claude/settings.local.json`. [`.gitignore`](.gitignore) excludes them.
  - DO commit `android/gradlew*`, `android/gradle/wrapper/gradle-wrapper.jar`, and the root `package-lock.json`.
- **Dirty tree:** preserve unrelated user changes. Never use `git reset --hard`, `git clean`, or a force checkout to make work easier.
- **Commits:** commit only when the user asks. No branch or commit-message convention has been established. Ask before inventing one. The handbook update goes in the same commit as the code it describes.
- **Future work:** record ideas in the [Planned](#planned) list, or in a roadmap file once one exists. Never describe them as current behavior.

## Essential Project Principles

### Timing is the product

- Every scheduled instant is a signed 64-bit nanosecond value on a **monotonic** clock. Wall-clock APIs (`Date`, `System.currentTimeMillis`, `Date.now()`) MUST NOT be used for synchronization or scheduling.
- Playback MUST be scheduled against the audio hardware clock: `AVAudioTime` on iOS, `AudioTimestamp` on Android, and `AudioContext` time / `outputLatency` on the DJ app. It MUST NOT be scheduled with UI timers, `sleep`, coroutine `delay`, or `setTimeout`.
- Precision loss is a bug. Keep nanosecond integers end to end.

### Moving cars are a playback reference

- A phone routed to a car's sound system is a potential moving speaker. Its playback should follow the local acoustic appointment in real time. An approaching car reads the program faster as its propagation delay shrinks. A receding car slows down as the delay grows. At closest approach the rate passes smoothly through nominal.
- Use timestamped on-device observations and predict the appointment at the actual acoustic output instant, including the car route's latency and hardware clock drift. Keep precise position and raw calibration audio on the device. Run motion tracking locally between planner updates and advance one continuous fractional source cursor. Keep delay and rate continuous across updates, with no audible seeks, repeated blocks, or missing blocks while observations and decoded audio are available.
- The stationary §9.6 ramp's ±0.1% correction is too small for sustained motion. Where timing is stale, uncertain, or beyond the delivery window, apply the existing fade and concealment policy. Re-anchor after reaching silence. Verify coherence and attenuation separately wherever moving and stationary speakers overlap. A moving car cannot define a fixed calibration point.
- The reference is a 100 km/h car passing 60 m from the PA. Run `npm run experiment:moving-car -w projx-simulator` to check the rendered PCM cursor, timing error, decoded sample availability, and processing budget. Use `-- --music <local-file> --offset 30 --out <new.wav>` to repeat with a local excerpt such as `hollywood.mp3` on macOS. The default generated track makes the check reproducible offline. The reference currently runs in the simulator. Live car playback requires native transport, clocked audio output and measured route latency on both phone platforms. [Protocol §9.6 moving speaker trial](docs/PROTOCOL.md#moving-speaker-trial)
- For an optional music test, download the track locally and pass its path to `--music`. [Download hollywood.mp3](https://geskos.ink/temps/hollywood.mp3)
- Run `npm start -w projx-simulator -- --scene moving-car` for the app rehearsal with 130 festival phones and two car routes. Connect the DJ app to the embedded helper and use Sound check in the native debug apps on `c1` and `c2` to play the cabin clip. [App rehearsal setup](simulator/AGENTS.md#commands)
- Prefer whisper playback for timing conflicts whenever the speaker can meet a valid appointment. The live simulator models the same party music at least 36 dB below the route's nominal level. The rendered audio and Sound check reflect the fallback. [Whisper fallback trial](docs/PROTOCOL.md#moving-speaker-trial)

### Automatic calibration, not manual setup

- Users MUST NOT be asked to enter distances, delays, or volumes. Placement and per-speaker delay come from **microphone-based acoustic time of flight** (precise), assisted by **location and proximity signals** (coarse); see [`PROTOCOL.md` §7](docs/PROTOCOL.md#7-automatic-calibration--planned).
- Manual inputs exist only as diagnostics or failure fallbacks: the `acoustics.preview` / `alignment.compute` bridge methods, which no phone screen uses. Phones find and join parties by location and reach ([`PROTOCOL.md` §8](docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)); a typed party code is the only manual fallback.
- Live synchronization and device recognition use network messages. Acoustic calibration uses existing program audio when a timing observation is available. Dedicated probes, chirps, coded announces and pilots are rendered offline. See [`PROTOCOL.md` §7](docs/PROTOCOL.md#7-automatic-calibration--planned).

### Any device joins any party

- iOS and Android speakers MUST interoperate with the DJ app in every connection mode. Shared behavior is defined in [`docs/`](docs).
- Timing math is implemented natively (Swift, Kotlin), and in TypeScript in the DJ app when needed, always with shared test vectors. The phone web UI MUST NOT reimplement it.

### One phone UI, native capabilities

- Phone screens are written once in [`mobile-ui/www`](mobile-ui/www) and shown in `WKWebView` / Android `WebView`. Native code owns timing, audio I/O, networking, sensors (microphone, location), permissions, and background execution. The two meet only through the bridge ([`docs/BRIDGE.md`](docs/BRIDGE.md)).

### Portable kernels first, GPU only when strictly needed

- Signal processing (FFT, metering, correlation, dynamics, feature extraction) is written once as AssemblyScript kernels in [`dsp/`](dsp) and compiled to WebAssembly. The same module runs in the DJ app and, later, on phones.
- Move up a tier only with a profiler measurement: WebAssembly SIMD → WebGPU/WebGL in Electron, or Metal/Vulkan on mobile → platform codecs and ML runtimes. See [`dsp/AGENTS.md`](dsp/AGENTS.md#compute-tiering-project-rule). Every native or GPU kernel keeps a WebAssembly reference and a parity test.
- Audio-thread code never allocates per block and never waits on the GPU, the network, or ML.

### Local-first, cloud-capable (hybrid)

- A party runs through the DJ app's **embedded LAN helper**, a **cloud helper**, or, later, direct Wi-Fi/Bluetooth between devices ([`PROTOCOL.md` §5](docs/PROTOCOL.md#5-connection-modes)).
- **The DJ never waits; the DJ set waits only for its zone:** the DJ hears the music at once (headphones, the mixer's booth out). The DJ set (the PA, need not be powerful: it is the reference point of propagation) plays at once when the mixer drives it; when it plays through projX it may wait up to its look-ahead (0.1–0.5 s), only as long as its nearest speakers' delivery needs (PROTOCOL §10.7), so the DJ zone plays instead of standing silent. Near it a speaker plays when the DJ set's sound passes it; beyond the PA's reach it relays around a plateau of about 600 ms (the relay field), never more than 1.5 s unless its delivery needs longer, and only if its program arrived in time. It never plays late: a missing frame is concealed or faded, never echoed. The program travels over the internet and a Bluetooth mesh together ([`PROTOCOL.md` §10](docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented)).
- Timing accuracy MUST NOT depend on internet round trips. Cloud relays carry control and buffered audio, not timing authority (the open decision is under [Known Gaps](#known-gaps)).
- Features that need no peers keep working with no network.

### Hearing safety: compensation never amplifies

- Level compensation only attenuates. `gainDb` is always `≤ 0`, the farthest speaker plays at `0 dB`, and attenuation is clamped at `-24 dB`. Code MUST NOT push a device above the level its user set.
- Level regulation also holds every reporting microphone of a playing speaker under a hearing ceiling (96 dB SPL per band), by attenuation only.

### Privacy: sensors on-device, derived values only

- The microphone and location are used **only** for calibration and sync. Raw audio from calibration microphones and precise coordinates stay on the capturing device and are never recorded, persisted, or uploaded. Only derived values (delay in ns, distance in m, a coarse zone) enter the session.
- The DJ app's capture inputs carry the program music the DJ chose to broadcast. That audio is transmitted to the party, never stored by the helper.
- Request each permission only when its feature starts, with a purpose string that states this. The helper stores nothing persistently. Peer ids are random per connection, and display names are optional and at most 40 characters.

### The appointment field: zero latency at the DJ, a waving delay elsewhere

Sound is not synchronized to one clock everywhere, and not to one wavefront either ([`P2P` §56](docs/P2P_SoundPropagationProtocol.md#appointment-field), [`PROTOCOL.md` §9.4](docs/PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains)).

- **Every listener has its own "now"**: the moment the program reaches it. Each speaker's sound spreads on its sound cone at the speed of sound (causal, "relativistic-like" geometry: cones and local simultaneity, never time dilation). A plan only chooses when each cone starts; it never bends one.
- **The DJ zone starts from the DJ set.** The host (the PA, the DJ set) plays at once (window `{0, 0}`) or after the short look-ahead the planner chooses for its zone (window `{0, L}`, §10.7), and where it dominates the listeners' now is its own cone from that delay. Speakers there that still cannot meet it, even on their band-limited program, are `late` and silent.
- **Elsewhere the appointment is the energy-weighted arrival** of what a microphone hears. The resulting delay surface waves over the venue (rising upstream of a speaker, dipping where one leads a masked PA), like `z = sin x + sin y` over a plane, not the PA's cone alone ([`docs/graph`](docs/graph/README.md), "the appointment field").
- **Direction counts.** A speaker is timed where its sound goes, per band: at every microphone that hears it, weighted by its measured energy there (aim and pattern included, never modelled from a declared orientation), at most 20 ms ahead of the PA's front at its own position.
- **What timing cannot fix, level does, per band.** An intruder (a speaker off the appointment at a microphone; against the PA, always the speaker) is attenuated in that band until masked there. Bands carry differently and a speaker may be weak in some, so cuts are per band. Gains only come down; below −24 dB the band is muted. Equally loud speakers in conflict: the worst is lowered per band until masked where they conflict (P2P §57.4), and excluded only when it cannot be lowered further.
- **No appointment, no plan.** A group that hears neither the PA nor its wavefront waits (`unmeasured`) rather than playing ahead of the PA's sound. Silent devices' microphones still count: their listeners hear whoever plays.
- **Verification happens only at microphones.** Coarse observations still count as echo guards. Between microphones the field is unknown; the reference maps show it, and the planner cannot equalize what no microphone hears.
- **Beyond the PA's reach the delay stops growing: the relay field** ([`P2P` §57](docs/P2P_SoundPropagationProtocol.md#relay-field), [`PROTOCOL.md` §10.5](docs/PROTOCOL.md#105-the-relay-field-a-plateau-and-waves-beyond-the-pas-reach-p2p-57)). The wavefront is followed out to a plateau (the "right average delay", 600 ms, raised by delivery to at most 1.5 s). Speakers that hear the PA faint (under −40 dB in most of their bands, or `hostInaudible`) and hear each other at all form relay zones, each on the PA's cone shifted to the plateau: the local now waves over the valley, a dip at each zone's loud speakers and a crest between zones. Inside a zone a quiet speaker leans towards the louder ones it hears (masked observations weigh by their energy). Where the PA still carries, a speaker stops at 1.5 s and its bands the PA reaches are cut (the relay guard).
- **Lower, don't exclude.** A speaker in conflict is lowered per band until masked where it conflicts (its last band kept at −24 dB) and keeps playing; it is excluded only when it cannot be lowered further. The DJ zone is the exception: a speaker whose program cannot beat the PA's sound there stays `late` and silent.
- **Many speakers cost echoes.** Only one source's cone is consistent everywhere. Between relay zones, and between groups no microphone hears together, copies arrive up to their distance over c apart; only level can shrink those echoes, and only by dominance (one speaker 10 dB over the others where they could echo), not by evening levels.
- **Every speaker at the party level where its listeners are** ([`PROTOCOL.md` §9.4 step 10](docs/PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains), P2P §58). The microphones sit at the loudspeakers, so a speaker's level is judged at its zone's edge (half-way to the next speaker, 4–40 m), per band: the loud ones come down towards the typical speaker's reach, the quiet ones stay, and a band that sticks out comes down most (a six-band EQ). It moves no delay, and never unmasks an arrival timing left masked.

### Pure, host-testable cores

- Timing, acoustics, and bridge routing live in [`ios/Packages/ProjXCore`](ios/Packages/ProjXCore) and [`android/core`](android/core).
- DSP lives in [`dsp/`](dsp).
- The helper's [`sessions.ts`](node/src/sessions.ts) and [`protocol.ts`](node/src/protocol.ts), and the DJ app's [`party.ts`](dj-app/src/main/party.ts), are free of I/O frameworks: no UIKit, Android SDK, or Electron.
- The simulator's world model and calibration prototype ([`simulator/src/world`](simulator/src/world), [`simulator/src/calibration`](simulator/src/calibration)) are pure and deterministic (seeded).
- All of these run their tests on the development machine.

## Critical Implementation Contracts

- **Clock offset sign:** `offset = referenceClock − localClock`. `hostToLocal(h) = h − offset`. Owned by `ClockSample`/`ClockEstimate` in [`ClockSync.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/ClockSync.swift) and [`ClockSync.kt`](android/core/src/main/kotlin/com/projx/core/ClockSync.kt).
- **Clock sample selection:** keep the latest 32 accepted samples and use the minimum round trip (the earliest wins ties). Reject impossible or overflowing differences, and compute the offset with truncating integer division and an overflow-safe sum. [`docs/clock-sync-vectors.tsv`](docs/clock-sync-vectors.tsv) exercises these cases in the three languages.
- **The LAN program path ([`PROTOCOL.md` §10.8](docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)):**
  - The helper sends the program only to an address that returned its cookie, and answers only datagrams with a known token. Replies are never longer than probes. Owned by [`datagrams.ts`](node/src/datagrams.ts).
  - Speakers probe every 250 ms. A path expires 5 s after its last confirmed probe. After 500 ms of silence the speaker sends `program.fallback` and takes the held frames over the control connection. Owned by `ProgramTransport` in both cores.
  - The helper holds 300 frames and repairs at most 100 a second per speaker. A speaker asks 5 ms after a gap shows, and at most 4 times.
  - `PartyLink` in both cores decides, and `PartyConnection` in each shell owns the sockets and the worker.
  - A speaker keeps its plan while 95 % of the last 30 s of frames meet it, and leaves the first 100 slots of a stream out of its measurement (§10.2).
  - Solves run 250 ms after the last report, but at most 1 s after the first since the last solve (§9.4 step 13).
- **Bundles (§10.8):** `n` frames in a datagram need a slack (planned delay minus measured minimum) of `40 + 20 · n` ms. A frame that waited for its bundle counts as sent at once, so the window minimum does not depend on the size. Bundles unpack to the original datagrams byte for byte, and a malformed one is dropped whole. Owned by [`program.ts`](node/src/program.ts) and `ProgramBundle` in both cores.
- **Sharing with a neighbour ([`PROTOCOL.md` §10.9](docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)):** halves are blocks of 8 slots, and the lower rank takes half 0. Sharing starts at 150 ms of slack and ends under 50 ms, after 300 ms of a partner's silence, or when 40 of its slots in 2 s came from the helper. The reported minimum stays the one from before sharing while the plan still holds. Owned by `NeighbourExchange` and `PartyLink` in both cores.
- **Speaker clock:** `ClockDriftEstimator` ([`PROTOCOL.md` §2](docs/PROTOCOL.md#2-clock-synchronization)) takes the fastest trip each way in 5 s bins and fits a line through 60 s, with the slope within ±200 ppm. `ClockSyncEstimator`'s 32-sample minimum remains for the DJ app's exchanges.
- **Audio stream clocks:** `CaptureClock` fits a rate over 2–8 s from at least three timestamped microphone frame positions with declared uncertainty. `OutputClock` projects a target from the latest hardware timestamp by the measured nanoseconds-to-frames ratio, rounding up. `PlaybackSchedule.frameOutputPosition` checks local readiness, extrapolation and the first writable frame. The route and its clock domain are owned by the caller. [Playback and capture contracts](docs/PROTOCOL.md#4-playback-scheduling)
- **Phone control session:** one `SpeakerSession` per WebSocket. Confirm the join against the welcome peer id and requested party code. Echoed probe timestamps are connection-relative, while estimates use the native local clock. Replies expire after 2 s and measurements after 6 s without an accepted reply. Reset timing on wake, and discard plans and timing on disconnect. Only the DJ app's embedded helper can provide a playback reference (§2 and §5). Reported capabilities govern plan acknowledgements (§9.5).
- **Physics and alignment:** `c = 331.3·√(1+T/273.15)`. Delay is `(farthest − d)/c`. Gain is `20·log10(max(d,0.5)/max(farthest,0.5))`, clamped to `≥ −24 dB`. Owned by `AcousticModel` / `SpeakerAlignment`.
- **Calibration estimates.** `AcousticRanging` combines two-way timestamps in signed integer nanoseconds before applying the two self paths. One-way ranging projects the arrival onto the reference clock with the receipt's clock estimate. Self latency subtracts its acoustic self path from command-to-arrival time. The coarse gate accepts distances within `max(15 m, 4σ)`; the output check wins when a valid self-announce disagrees by more than 20 ms. Invalid, negative or overflowing estimates are rejected.
- **Spatial alignment plans ([`PROTOCOL.md` §9](docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)):**
  - Six bands (40–16 000 Hz). Band gains are `null` (muted) or `−24 ≤ g ≤ 0` dB. Active band delays are `≥ 0` with minimum 0, and their spread (with chain residuals) is at most `min(maxBandSpreadNanos, 3 ms)`. Owned by `BandControls` in both cores and `bands.ts` in `projx-node-helper/spatial`.
  - Host status (`acoustic.status`, §6) includes optional last-plan `bandGainDb` and `equalized`. The latter counts cuts or mutes only in bands supported by the selected program; older helpers omit these fields. The DJ overview counts only acknowledged playing plans as ready/equalized, and the inspector labels gains as last planned. Phone plans and acceptance are unchanged.
  - Per-speaker `acoustic.state` carries only the state, the member's last plan version and an optional lighter-program marker. The helper or the DJ fallback publishes it after plans and when a state changes without a plan. The DJ negotiates forwarding via `session.created.speakerState`. Devices retain their accepted plans for version checks and play only while the state is playing and its version matches. Before any snapshot, legacy accepted-plan playback is supported.
  - A plan proposes and the device verifies, in the order `bad_plan`, `stale_version`, `out_of_window`, `unsupported_band`, `unsafe_gain`, `band_delay` (`PlanAcceptance` / `acceptPlan`). Plans carry no clock instant.
  - Delay changes follow the quintic ramp with `H = max(15|Δ|/(8·r_max), √(10√3·|Δ|/(3·a_max)))`, rounded up to 1 ns (`r_max` 0.001, `a_max` 0.0005/s). A target that arrives mid-ramp starts when the ramp ends (`DelayTrajectory`).
  - All §9 nanosecond values round **half away from zero**: Swift `.rounded()`, but in Kotlin and JavaScript negative values need `roundHalfAwayFromZero` (`roundToLong` and `Math.round` round half up).
  - The planner is the helper unless the host asks for `"host"` or the helper has `PROJX_PLANNER=off`; `session.created.planner` gives the effective one, and a missing value means `"host"`.
  - Weights are energy: `effective² / (σ² + σ₀²)`, with relevance rescaled by the planned band gains and relative to the loudest contributor that still plays at the point. Observations with `κσ > ε_t` are echo guards (no weight; a pair fails when `|Δt| − κσ > ε_t`).
  - An incoherent pair is resolved in order: **equalization** (the intruder's band cut to be masked, `0.25 · 10^(−1/20)` of the loudest other player, rounded down to 0.1 dB, `null` below −24 dB; never the host, a held member, a speaker at its own microphone, or one in conflict with another speaker at its own microphone; between speakers only one ≥ 3 dB quieter), then `late` (speakers pinned at their window minimum, together, not exclusions), then **lowering** (the worst speaker of each separate conflict, per band until masked), then exclusion (one per component per pass; at most 8 per component, or a tenth of its speakers when more).
  - A lone speaker, or a component without the host, takes the host's **wavefront** from a masked host observation at its own microphone (σ ≤ 10 ms), averaged with every other microphone hearing it and the host, energy-weighted, never later than its own front and at most 20 ms ahead (`wavefrontMaxLeadNanos`): `wavefront` state ([`PROTOCOL.md` §9.4](docs/PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains), §10.3). With a host in the session, a component with neither the host nor a wavefront is `unmeasured` (it waits), unless its members report `hostInaudible`. Owned by `planner.ts` / `graph.ts`; the DJ app shows every state. `PlannerOptions.equalize: false` plans delays only.
  - **The relay field** (`relay`, default on; [`PROTOCOL.md` §10.5](docs/PROTOCOL.md#105-the-relay-field-a-plateau-and-waves-beyond-the-pas-reach-p2p-57)): plateau `relayDelayNanos` 600 ms (raised to the 90th percentile of relayed window minima), ceiling `relayMaxDelayNanos` 1.5 s (every speaker's window is capped there unless its minimum is later), faint host `relayFaintRelevance` 0.01 in most bands, relay zones at `relayZoneRelevance` 0.01 on the host's shifted cone, masked neighbours inside a zone weighted by energy, the relay guard per band, state `relay`. `relay: false` restores the wavefront to the end of the window.
  - **Lowering before exclusion** (`thinByLevel`, default on): the worst speaker of an incoherent component is cut per band until masked at each failing point (own microphone included), its last band at −24 dB; a lowered speaker pinned at its window minimum is `late`; a speaker whose window is a single instant is `late` before the solve. Rows with zero weight connect nothing (the solver's rule, also for finding the host's component).
  - **The DJ zone (§9.4 step 0, §10.7):** a host whose window allows it (`maxNanos > minNanos`) is fixed for the solve at the smallest delay that lets `hostLookaheadCoverage` 0.9 of the speakers it can help (hearing it at their own microphone, not faint) meet its sound (window minimum − own front), coming down only by more than `hostLookaheadDeadbandNanos` 20 ms; its first plan ramps from its window minimum. A speaker that would be `late` and offers **`bandLimited`** (optional report field `{ bands, minNanos }`: a subset of its bands, an earlier minimum) is switched to it once, its other bands muted; `acceptPlan` / `PlanAcceptance` take a plan below the window when it fits that window with every other band null; `status` marks it `bandLimited`. An audible but unverifiable host observation (κσ > ε_t) within `wavefrontAudibleMaxSigmaNanos` 1 ms gives a wavefront too. `BandLimitedWindow` in both cores, `parseAcousticReport` in the helper.
  - **`hostInaudible`** (optional report boolean, sent only when true): the member correlated the host's program and found it under its noise in every band. `AcousticReport` in both cores, `parseAcousticReport` in the helper.
  - **`bandLevelDb`** (optional report field, sent only when given): six levels in dB SPL (0–160) or nulls, the loudest contributor's level per band at the member's point, so an observation's level is `bandLevelDb[band] + 20·log10(relevance)`. `AcousticReport` in both cores (`minBandLevelDb`/`MIN_BAND_LEVEL_DB` … 160), `parseAcousticReport` in the helper.
  - **Level regulation** (`regulate`, default on; §9.4 step 10), after states and delays, where reports carry band levels: zone edges (each playing speaker's microphone's arrivals referred from `d` to `√(d² + r²)`, `r` half-way to the nearest playing speaker beyond 8 m, 4–40 m), the party level (the median speaker's own zone-edge level in bands 2–3, 50–93 dB), a dead zone of +3/−6 dB, the hearing ceiling of 96 dB per band at microphones (weight 10), spectral weight 0.1 and restraint 0.1, Gauss–Seidel coordinate Newton in dB within [−24 dB, the step-8 gain]; then the step-5 check with the delays chosen (what a cut unmasked comes down with it, or the loudest goes back up). The echo guard at zone edges is an option (off). Owned by `levels.ts` and `planner.ts`; the DJ app runs the same planner.
- **Channels ([`PROTOCOL.md` §11](docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned)):** layouts `mono`, `stereo` (L, R) and `surround` (L, R, C, LFE, Ls, Rs, as three stereo Opus packets in one datagram). A mix has gains in [0, 1] whose sum is at most 1, so it never exceeds the program's peak. Offsets are at most ±20 ms, and a speaker holds a stereo or surround program 20 ms for them, counted in its window minimum and deadline. Channels change no common delay and no band gain. A plan whose channel count differs from the program's plays the downmix. `hostSides` is two times and an uncertainty, never a place. A phone omits it when either side is not found or the two arrive within three deviations (§11.2). Owned by `channels.ts` in `projx-node-helper/spatial` and `ChannelMix` in both cores.
- **Delay budget ([`PROTOCOL.md` §10](docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented), Planned beyond the planner):** host window `{0, 0}`, or `{0, look-ahead}` through projX (§10.7: the DJ app up to 500 ms, the simulator's scenes 300 ms; the booth link serves the DJ zone first, and a band-limited program of §9 bands 0–3 at 24 kbit/s is offered where it is earlier), speaker windows from the delivery bound (99.5 % of arrived frames + 20 ms + output latency + decode − PA latency) to 3 s; the relay field plays speakers at most 1.5 s after the PA unless their bound is later. Frames as datagrams, not TCP, and Bluetooth seed, repair, and offload. Adaptive bitrate (§10.6): rungs share frames and timestamps, so a rung change never moves a delay; each receiver steps down on 10 % missing or 50 ms of median delay rise, up after 5–10 clean windows; the mesh carries one rung. Prototyped in [`simulator/src/transport/`](simulator/src/transport).
- **Untrusted input never reaches a trap:** core `precondition`/`require` failures are programmer errors. The following validate first:
  - Bridge calls: `BridgeRouter` (distance 0–1000 m, temperature −50 to 60 °C, 1–64 speakers).
  - Helper frames: `parseClientMessage`, 64 KiB. `acoustic.*` bodies go through the `projx-node-helper/spatial` parsers, which copy only known fields; the DJ app re-validates helper frames with them.
  - Plans on phones: `SpeakerPlan.parse` / `PlanAcceptance.decide` in both cores.
  - DJ app IPC: `parsePartyMode` and `assertTrustedSender`.
- **Content origins:** each WebView or window loads only its bundled origin: iOS `projx://app`, Android `https://appassets.androidplatform.net`, DJ app `app://dj`. Navigation elsewhere is cancelled, and bridge or IPC access is limited to that origin. Never add remote content without a security review.
- **DJ app isolation:**
  - `contextIsolation`, `sandbox`, and no `nodeIntegration`.
  - CSP `'self'` + `'wasm-unsafe-eval'`, with COOP/COEP (`crossOriginIsolated`).
  - Only audio `media` permission, and only for `app://dj`.
  - Enforced in [`main.ts`](dj-app/src/main/main.ts) and [`app-files.ts`](dj-app/src/main/app-files.ts); checked by the smoke test.
- **DSP memory:** kernels use static `memory.data` buffers and the `stub` runtime, so WebAssembly memory never grows and wrapper views stay valid. A calibrated FFT reads 0 dBFS for a bin-centred full-scale sine. Owned by [`dsp/assembly/fft.ts`](dsp/assembly/fft.ts).
- **Clock bases:**
  - iOS `CLOCK_UPTIME_RAW`.
  - Android `System.nanoTime()`.
  - Standalone helper `process.hrtime` relative to its own process origin (`helperNowNanos`).
  - DJ main process `process.hrtime` with a fixed origin (`djNowNanos`), shared by its embedded LAN helper. The DJ renderer maps `AudioContext.getOutputTimestamp()` onto it via minimum-RTT local IPC. Remote helper probes report connection RTT. Cloud timing authority is open.
- **Local Opus packet timing ([`PROTOCOL.md` §2](docs/PROTOCOL.md#2-clock-synchronization) and [§10.2](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)):** the DJ taps the mix before its PA look-ahead. `DjSetDelay` inverts the scheduled delay curve for the first input sample of each frame. `ProgramOutputClock` stamps both undelayed and realized hardware positions on the LAN clock. It refreshes every 2 s, bounds rate correction to ±1,000 ppm, preserves the mapping through the last issued output position, and expires extrapolation after 8 s. A new ramp protects output positions already stamped. Complete 10 ms frames use a bounded audio-thread buffer. The worker keeps sequence gaps and starts a new codec stream when one occurs.
- **Program frames on the DJ's side:** `ProgramSender` announces a stream, then sends its frames in order. `capture` is the undelayed position minus the announced `paLatencyNanos`.
- **Program datagrams ([`PROTOCOL.md` §10.4](docs/PROTOCOL.md#program-datagram-v1)):** one 10 ms Opus packet, a 32-byte big-endian header and a 1,024-byte total limit. `encodeProgramDatagram` writes the epoch, sequence and two signed 64-bit reference instants. Both native `ProgramDatagram` readers validate framing before `ProgramDatagramBuffer` admits bytes to the configured epoch. Delivery uses capture and the playback deadline uses PA presentation.
- **Program announcements** carry an increasing 32-bit epoch, an exact first sequence as a decimal string, and the canonical mono `OpusHead` in hex. The helper checks host membership, forwards only validated fields, and replays its latest snapshot after `session.joined`. Native sessions ignore pre-join and stale announcements and discard the descriptor on disconnect. `ProgramStream.makeBuffer` accepts a late joiner's starting slot at or beyond the epoch's first sequence. See [`PROTOCOL.md` §10.4](docs/PROTOCOL.md#program-stream-announcement).
- **Native receiver timing ([`PROTOCOL.md` §4](docs/PROTOCOL.md#4-playback-scheduling) and §10.2):** `DeliveryWindowEstimator` accepts strictly consecutive, finalized 10 ms sequence slots with availability or explicit loss. It bounds the last 3,000 slots, computes the 99.5 % arrival quantile with integer indexing, and offers no playable window above 5 % missing or when its compensated minimum reaches the 3 s budget. The receiver starts a fresh estimator on epoch or clock-mapping reset. `PlaybackSchedule.frameSubmitTimeNanos` takes the PA's acoustic presentation instant and a fresh clock estimate, returns the local deadline only when it is representable and the frame can be submitted by then, and accepts readiness exactly at the deadline.
- **Native packet ordering and gap decisions ([`PROTOCOL.md` §10.2](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)):** `ProgramFrameBuffer` keeps the first packet for each slot in a 300-frame forward window and consumes slots once in sequence order. `PlaybackGapTracker` starts silent, conceals the first two consecutive missing or late frames during playback, requests fade-out on the third, and requests fade-in at recovery. Reset both on a stream epoch change. Keep delivery measurement independent of playback admission. `DeliveryWindowEstimator.finalizeReceivedFrame` uses the capture reference instant and the local arrival with its receipt-time clock estimate, rejecting unavailable, negative or unrepresentable measurements before advancing its cursor.
- **`ProgramReceiver`** joins intake, delivery and decode decisions outside the audio callback. It validates each datagram for one announced epoch. Its independent receipt window accepts repairs after their decode slot. `finalizeDueDeliverySlots` closes at most 300 consecutive slots using transport-supplied local repair deadlines. Copies received through a slot's deadline qualify. An on-time arrival with no on-time measurement holds the cursor until the transport resets delivery. Playback checks the pending decode slot, the active clock and playable delay, and the frame's PA presentation instant. A caller that loses its clock or playable plan clears scheduled audio and the gap state starts in silence. See [`PROTOCOL.md` §10.2](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone).
- **Frame-addressed decode completion:** `ProgramReceiver.finishDecodeForOutput` applies codec delay before projecting the start of the decoded slot onto the output clock. It advances the gap tracker only after checking time and writability. Losing a usable mapping silences the receiver. `resetPlayback` invalidates the pending decode and resets the gap tracker while preserving the decode cursor and delivery state. The engine owns scheduled PCM and pre-skip trimming. [Receiver contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)
- **Frame-addressed PCM:** `finishDecodeForPcmOutput` accepts mono PCM16 and the decoder's trimmed prefix for a 480-frame slot at 48 kHz. The retained PCM begins after that prefix. Concealment needs a writable appointment even when there is no packet. Fades scale samples towards zero and run outside the audio callback. Loss of playback eligibility requests a queue clear. The platform writer owns the final route and writable-range checks. [PCM contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)
- **Continuous playback ([`PROTOCOL.md` §4.1](docs/PROTOCOL.md#41-continuous-playback)):** receive, decode, mix, filter, render, in 480-frame slots on one serialized worker. A slot is submitted early by the lead (codec delay + mixer hold + 16,333,333 ns of band filter), and the planned delay is the one at `presentation − lead`. `r` includes the output clock's measured frame length. The rate is `r · (1 + ρ) + k` with ω = 0.8 rad/s, `k` within ±0.001, `ρ` within ±0.002 and a slew of 0.01/s. An error over 240 frames fades and restarts. The window minimum also counts the renderer's reach of 666,667 ns. Owned by `ProgramPlayer` and `ProgramRenderer` in both cores.
- **Output clock rate:** `OutputClockTracker` measures the rate over the last 8 s, ignores a repeated frame position even if its time was revised, drops an anchor more than 0.5 % off nominal, and reports a route change when the counter goes backwards.
- **Band filter ([`PROTOCOL.md` §9.7](docs/PROTOCOL.md#97-the-band-filter)):** six linear-phase bands that add back to the program, 784 frames of latency, gains at most 1 and no frequency amplified. New controls cross-fade over a second. Owned by `BandEqualizer` in both cores, with the `dsp` kernel `bank` as reference.
- **PCM queues and writers:** `ProgramPcmQueue` reserves non-overlapping frames within a fixed forward window, supplies zeros for gaps, and commits only accepted samples. The native writer's anchors and write positions use the same stream clock. iOS drops elapsed render positions and Android retires a track after underrun. Counter regression, route change or loss of eligibility retire the output mapping. [Writer contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)
- **Native Opus adapters:** `ProgramOpusDecoderState` validates mono 10 ms packet duration and uses zero-length frames to request concealment in the last decoded configuration. The platform codec validates compressed audio. The state applies the announced pre-skip once and credits any prefix the platform discarded, preserving the original slot positions. Android retires a codec if its output cannot be matched to the pending submission. Both platforms run off the audio callback. [Decoder contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)
- **Codec delay ([`PROTOCOL.md` §10.2](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)):** `ProgramStream.codecDelayNanos` is the announced `OpusHead` pre-skip at 48 kHz, `(p · 10⁹ + 24 000) / 48 000` ns. `ProgramReceiver.finishDecode` checks the deadline of `presentation − codecDelay` and gives no deadline on underflow. `ProgramReceiver.minimumDelayNanos` adds it to the decode term. A decoder configured with the header trims the pre-skip at its start, a late joiner's included. Chromium's 44.1 kHz encoder path omits about 34.8 samples of resampling delay from its own header. The DJ encoder worker therefore measures a test tone through the encoder at startup and announces the rounded lag (`codec-delay.ts`). It never announces less than Chromium's value and fails on an implausible measurement.
- **`ProgramRelayBuffer`** retains the first wire copy per sequence in one announced epoch and a transport-controlled 300-slot window. Repair starts after 60 ms from local receipt and requires time before the transport's latest useful send instant. The transport advances past retired slots and discards the buffer on epoch change or party teardown. See [`PROTOCOL.md` §10.4](docs/PROTOCOL.md#native-relay-buffer).
- **`ProgramMesh`** validates each link's 54-byte `ProgramHaveMap` and uses only inventory received by send time and at most 100 ms old. A sequence must be explicitly missing. Successful enqueue consumes the link's attempt for that slot. A declined enqueue leaves the slot eligible. Disconnect clears that link's state. See [`PROTOCOL.md` §10.4](docs/PROTOCOL.md#bluetooth-have-map-v1).
- **Wire names:** roles are `"host"` and `"speaker"`. Never serialize the Kotlin enum `name`.
- **Network exposure:** the standalone helper binds loopback by default (`PROJX_HOST`). The DJ app's embedded helper binds `0.0.0.0` only while a LAN party is running. The simulator and its embedded helper bind loopback only. There is no authentication yet, so never expose a helper publicly without TLS and the planned access control. The phone apps' simulator link exists only in debug builds, reaches only `127.0.0.1`, `localhost`, or `10.0.2.2`, and only Android debug builds declare `INTERNET`.
- **Placeholder identifiers:** bundle ID and applicationId `com.projx.app` are placeholders. Choose the final identifiers before the first store upload.

## Architecture and Data/Control Flow

Implemented paths:

- **DJ app capture:** `getUserMedia` (processing off) → `AudioWorkletNode('projx-analyzer')` → `projx-dsp` WebAssembly (meters, FFT) → `AudioEngine.onAnalysis` → meters and spectrum.
- **DJ app party:**
  1. `party-panel` → preload `projxDj.party.start`.
  2. IPC `party:start` → `parsePartyMode` → `PartyService`.
  3. In LAN mode `PartyService` embeds the helper from `node/`; otherwise it uses the remote helper URL. It opens a host WebSocket and sends `session.create`.
  4. `session.peers` updates flow back as status pushes.
- **Phone bridge (iOS / Android):**
  - `mobile-ui/www` → `bridge.js`.
  - iOS: `WebAppView.Coordinator`. Android: `WebAppHost` + `JsonMaps`.
  - Then `BridgeRouter` → `AcousticModel` / `SpeakerAlignment`.
- **Helper:** `server.ts` → `createHelperServer` (HTTP `/health` + WebSocket `/ws`) → `attachSignaling` → `SessionRegistry` / `parseClientMessage`.
- **Spatial alignment ([`PROTOCOL.md` §9](docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)):**
  1. Members send `acoustic.report` (derived propagation times, delay window, bands) to the helper. The DJ app reports `{0, 0}` when the mixer drives the PA and `{0, look-ahead}` when the PA plays through projX.
  2. Helper-planner sessions: `attachSignaling` keeps one `AcousticPlanner` per session, solves when `dueAt()` says so (`solveDifferenceGraph`), sends each changed member its `acoustic.plan` and `acoustic.state`, and pushes `acoustic.status` to the host. Host-planner sessions: the helper forwards reports and acks to the DJ app, whose `PartyService` runs the same planner and sends plans and speaker state back through the helper.
  3. Each member verifies its entry (`acceptPlan` in the DJ app and `PlanAcceptance` in the speaker cores) and replies `acoustic.ack`. The simulator executes the delay with `DelayTrajectory` and applies the band gains through filters. The phones' debug builds execute plans in `ProgramPlayer` (§10.8).
  4. Speakers near the PA whose program cannot beat its wavefront are `late` (silent; the PA covers them). Far speakers nobody hears together with the PA play on its `wavefront` (§10), timed where their sound goes, up to the plateau; beyond the PA's reach they `relay` in zones around the plateau, at most 1.5 s (§10.5, P2P §57). Where a speaker intrudes at a microphone, its band is cut until masked there (the appointment field, P2P §56). A speaker in conflict is lowered per band before anyone is excluded. Where reports carry band levels, every speaker then comes down per band towards the party level at its zone's edge (§9.4 step 10, P2P §58).

Target party flow (**Planned** beyond the steps marked done):

1. The DJ app creates the party (done).
2. Phones discover parties nearby by location and join the nearest one in reach automatically, since reach grows with each joined speaker ([`PROTOCOL.md` §8](docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)). A session code, QR code, or LAN discovery is the fallback. Joining goes through the helper. The phone UI for this exists; the native and helper parts do not.
3. Clock probes produce a `ClockEstimate`.
4. Automatic calibration: phones correlate sounds already in the program, use the result to estimate arrival times, and report attributed observations to the planner.
5. The DJ app encodes the audio (Opus via WebCodecs) with reference-clock timestamps; the helper fans it out (done over the LAN, §10.8).
6. Each phone decodes it and schedules playback with `PlaybackSchedule` on its native audio engine (done in debug builds).

Simulator (development tool):

- `simulator/src/main.ts` → `startSimulator`, which starts:
  - an embedded helper (`createHelperServer`, `ws://127.0.0.1:8788/ws`);
  - the `Simulation` (scene, virtual DJs, simulated phones as helper peers);
  - an HTTP server on `127.0.0.1:8790`.
- **DJ app:** in **Remote helper** mode it connects to the embedded helper. Its session takes the booth PA, and simulated phones auto-join it through the §8 reach rule.
- **Phone UI:** `/phone/?device=<id>` serves `mobile-ui/www` with `phone-bridge.js`, which defines `ProjXNative`. The planned `party.*` bridge calls go to `POST /api/bridge`, which `Simulation.bridge` answers.
- **Calibration:** `runSoundings` (the per-band output check) and then `runCalibration` render each microphone recording, detect the signals with the `projx-dsp` `xcorr` kernel (after resampling, for moving devices), estimate, and score against the ground truth. The dashboard draws the report and the field maps.
- **Scenes:** the hill (default), the festival (`--scene festival`: 130 phones, oracle calibration), the garden (`--scene garden`: guests' loudspeakers of every kind, rendered calibration), the booth (`--scene booth`: four phones next to the DJ on a Bluetooth chain, for driving several phone apps at once), the countryside (`--scene countryside`: 400 devices over 1.5 km, the relay field), and the plain (`--scene plain`: 500 speakers within 1 km at every power and volume, level regulation).
- **Delivery (§10):** `simulateDelivery` measures each booth phone's delivery bound (cells, TCP or datagrams, Bluetooth mesh), which becomes its window minimum; `compareDelivery` plans every mode in process.
- **Alignment:** every booth device reports to the helper's planner. With `weighting: 'follow'`, `classifySpeakers` and `followFlow` ([`weights.ts`](simulator/src/party/weights.ts)) keep followers out of the reports and play them in step with the leaders' flow.

Trust boundaries:

- Renderer and WebView content is bundled but still treated as untrusted input by its native side.
- Helper peers are untrusted on both sides.
- The helper keeps state in memory only.

## Linked Source Tree and File Reference

Root-level files are described here. Each part has a per-file reference in its nested handbook.

### [`AGENTS.md`](AGENTS.md)

Project-wide agent handbook (this file). It owns identity, principles, shared contracts, and cross-part rules.

### [`CLAUDE.md`](CLAUDE.md)

Pointer that imports this handbook for Claude Code. The nested pointers are in [`dj-app/`](dj-app/CLAUDE.md), [`dsp/`](dsp/CLAUDE.md), [`node/`](node/CLAUDE.md), [`mobile-ui/`](mobile-ui/CLAUDE.md), [`ios/`](ios/CLAUDE.md), [`android/`](android/CLAUDE.md), and [`simulator/`](simulator/CLAUDE.md). They contain no instructions.

### [`package.json`](package.json)

npm workspace root (`node`, `dsp`, `dj-app`, `mobile-ui`, `simulator`), Node ≥ 24. `npm test` and `npm run check` run the scripts of the same name in every workspace that defines them.

### [`package-lock.json`](package-lock.json)

The single lockfile for all JavaScript workspaces. Commit it with every dependency change.

### [`.gitmodules`](.gitmodules)

Records the upstream URLs for the pinned [Kabootar](thirds/Kabootar) and [Bitchat](thirds/bitchat) research submodules under `thirds/`. Product builds use the native projX implementation.

### [`docs/PROTOCOL.md`](docs/PROTOCOL.md)

Normative synchronization model:

- §1 clocks; §2 clock sync; §3 acoustics (distances come from calibration); §4 scheduling.
- §5 connection modes, with the DJ app as host and the embedded LAN helper.
- §6 helper protocol v0.
- §7 automatic calibration (**Planned**).
- §8 nearby discovery and reach: phones are players by default and auto-join the nearest party in reach (**Planned**).
- §9 spatial alignment plans: bands and band controls, reports (band levels included), the delay solver and planner, level regulation, plan acceptance, and delay transitions (first slice implemented).
- §10 delay budget, live zone, and hybrid delivery (§10.8: the program over the LAN by datagram; §10.9: sharing the stream with a Bluetooth neighbour; §10.7: the DJ zone's look-ahead, booth link, band-limited program, and LAN clock probes): the PA plays at once or after its zone's short look-ahead, speakers play on its wavefront within 3 s, windows from the delivery bound, the internet and a Bluetooth mesh together, datagrams, and adaptive bitrate (§10.6: a ladder, a controller per receiver, one rung on the mesh) (planner side and LAN delivery implemented; the internet and Bluetooth Planned).

### [`docs/clock-sync-vectors.tsv`](docs/clock-sync-vectors.tsv)

Shared signed 64-bit clock sample vectors for the DJ app, iOS and Android (§2). The table gives `t0`–`t3` and the exact offset and RTT, or a rejection expectation.

### [`docs/acoustic-ranging-vectors.tsv`](docs/acoustic-ranging-vectors.tsv) and [`docs/calibration-check-vectors.tsv`](docs/calibration-check-vectors.tsv)

Shared §7 calibration cases. For two-way ranging, timestamps are ordered A-hears-A, A-hears-B, B-hears-B, B-hears-A. For one-way they are local arrival, reference emission and offset. For self latency they are local arrival and command. The second table gives coarse-gate distances and uncertainty in metres, or the two latency candidates in nanoseconds.

### [`docs/capture-clock-vectors.tsv`](docs/capture-clock-vectors.tsv) and [`docs/output-clock-vectors.tsv`](docs/output-clock-vectors.tsv)

Shared audio timestamp traces. The capture vectors cover rate, uncertainty, order, discontinuities and long-running clock origins in TypeScript, Swift and Kotlin. Output vectors exercise integer projections, route-counter reset, readiness, writable positions and drift in Swift and Kotlin.

### [`docs/playback-schedule-vectors.tsv`](docs/playback-schedule-vectors.tsv) and [`docs/delivery-window-vectors.tsv`](docs/delivery-window-vectors.tsv)

Shared Swift and Kotlin timing vectors for receiver deadline admission and delivery estimates. The schedule fixture gives host and local clock inputs and the expected local deadline or rejection. The delivery fixture lists counts in arrival groups, latencies and the expected availability bound and window minimum. Its test submits missing slots first, then slow slots, then fast slots.

### [`docs/program-playback-vectors.tsv`](docs/program-playback-vectors.tsv) and [`docs/frame-availability-vectors.tsv`](docs/frame-availability-vectors.tsv)

The playout trace exercises reordered and duplicated packets, missing frames, exact and missed deadlines, and the concealment and fade decisions in both cores. The availability vectors compare a frame's reference capture and local arrival, including signed boundary cases.

### [`docs/codec-delay-vectors.tsv`](docs/codec-delay-vectors.tsv)

Shared Swift and Kotlin cases for the announced `OpusHead` pre-skip and the codec delay in nanoseconds, including rounding, the high byte and the maximum.

### [`docs/program-stream-vectors.tsv`](docs/program-stream-vectors.tsv)

Shared examples of accepted and rejected program announcements for the helper and both native cores, including signed 64-bit sequences and the mono Opus header constraints.

### [`docs/program-receiver-vectors.tsv`](docs/program-receiver-vectors.tsv)

Shared trace of datagram arrivals, decoder completions, delivery finalizations and bound queries through the native receiver. It exercises reordering, late repair, duplicate copies, separate capture and PA presentation instants, and loss of the clock or plan.

### [`docs/program-output-vectors.tsv`](docs/program-output-vectors.tsv)

Shared Swift and Kotlin decode trace with a 312-sample Opus pre-skip. It covers the appointed output frame, a frame already written, late decode, concealment, fade, loss and recovery of playback eligibility, and the difference between a target past the projection horizon and an expired clock.

### [`docs/program-pcm-output-vectors.tsv`](docs/program-pcm-output-vectors.tsv)

Shared Swift and Kotlin PCM write trace. It gives the first hardware frame, sample count, fade endpoints and queue-clear decision for decoded frames, gaps and changes in playback eligibility.

### [`docs/program-pcm-queue-vectors.tsv`](docs/program-pcm-queue-vectors.tsv)

Shared examples of PCM range admission, zero padding, short transfers, elapsed frames and ring wraparound in the two native writers' queue.

### [`docs/program-opus-vectors.tsv`](docs/program-opus-vectors.tsv)

Shared examples of mono and stereo 10 ms Opus packet headers and corresponding loss packets, including multi-frame packets and rejected duration, stereo and incomplete headers.

### [`docs/band-equalizer-vectors.tsv`](docs/band-equalizer-vectors.tsv) and [`docs/program-renderer-vectors.tsv`](docs/program-renderer-vectors.tsv)

Shared traces of the band filter (gains, corrections and ramps; the `dsp` kernel and both cores) and of the renderer (appointments, drift, restarts and output samples; both cores, its first slot against the `dsp` resampler).

### [`docs/channel-mix-vectors.tsv`](docs/channel-mix-vectors.tsv), [`docs/channel-mixer-vectors.tsv`](docs/channel-mixer-vectors.tsv) and [`docs/surround-payload-vectors.tsv`](docs/surround-payload-vectors.tsv)

Shared §11 fixtures: accepted and rejected channel gains and offsets (helper and both cores), the mixer's output through ramps and gaps (both cores), and the framing of a surround datagram's three packets.

### [`docs/datagram-path-vectors.tsv`](docs/datagram-path-vectors.tsv), [`docs/program-repair-vectors.tsv`](docs/program-repair-vectors.tsv) and [`docs/clock-drift-vectors.tsv`](docs/clock-drift-vectors.tsv)

Shared §10.8 and §2 fixtures: the bytes of probes, replies and repair requests (helper and both cores), a trace of arrivals with the repairs a speaker asks for (both cores), and clock samples with drift, jitter and uneven trips and the resulting estimates (both cores).

### [`docs/program-bundle-vectors.tsv`](docs/program-bundle-vectors.tsv) and [`docs/neighbour-standing-vectors.tsv`](docs/neighbour-standing-vectors.tsv)

Shared §10.8 and §10.9 fixtures: bundles with the program datagrams they unpack to, malformed ones included (helper and both cores), and the standing messages of neighbours (both cores).

### [`docs/program-relay-vectors.tsv`](docs/program-relay-vectors.tsv)

Shared Swift and Kotlin trace for relay admission, first-copy deduplication, available sequences, repair timing and retirement across gaps and epoch changes.

### [`docs/program-have-map-vectors.tsv`](docs/program-have-map-vectors.tsv) and [`docs/program-mesh-vectors.tsv`](docs/program-mesh-vectors.tsv)

Shared Swift and Kotlin fixtures for have-map wire compatibility and per-link repair decisions. They cover bitmap edges, malformed messages, peer inventory progression, queue backpressure and window retirement.

### [`docs/P2P_SoundPropagationProtocol.md`](docs/P2P_SoundPropagationProtocol.md)

Exploratory model for a distributed acoustic field: frequency-dependent 3D radiation and environmental transfer maps, per-band attenuation and coverage, and a common speaker delay with bounded optional band corrections. §§46–49 give the step-by-step geometry/measurement/graph derivation, adaptive zone timing, continuous rate-based reacquisition, device/server budgets, and numerical examples. §§50–55 revise it with the simulator's findings (§54: the delay budget and hybrid delivery at festival scale; §55: guests' loudspeakers by power, aperture, and aim): speaker weights (leaders, followers that follow the flow without clock sync, islands, groups), loudspeakers pointing anywhere and Bluetooth output routes with a per-band output check, and pilots described over the network with rate-matched (Doppler) detection. A first slice (bands and band controls, the delay graph, quintic transitions, verify-then-execute plans, and §58's level regulation from §19–§23) is adopted, normatively, in [`PROTOCOL.md` §9](docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice); the rest remains proposed design, and the illustrative 3 ms inter-band limit still requires validation. §58 records level regulation: zone edges, the party level, the cost and solver (and why not §22's normalized step), never unmasking, the echo guard, and what 500 speakers on a plain show. §59 (a proposal) takes the cones' causal order seriously: the relay field's clamps and the pre-echoes they make, the three classes of two emissions, a speaker's deformation as a quadric (a parabolic channel downstream, a cone upstream), echo conservation around every loop of speakers that hear each other (timing moves lateness, only level removes it), time on hyperboloids against level on Apollonius spheres, what runs one way (level, wind as a Randers metric, the ear's precedence), and a planner computable from today's reports (no audible timelike pair, cuts against the flow, precedence compression, two-sided horizons).

### [`docs/graph/`](docs/graph/README.md)

Reference maps generated by `npm run maps -w projx-simulator` (never edit by hand): the hill's sync spread, echo risk, level regulation, tone and calibration round; the garden's echoes and level; the festival's planner states; the festival's echoes and pre-echoes; the countryside's local now, relief, planner states, echoes, pre-echoes, and what every microphone heard (PNG); the plain's level and six-band spread with and without level regulation, its echoes and pre-echoes, and who regulation turned down (PNG); and animated sound fronts with and without §9, the festival's wavefront, the garden's guests joining, the countryside's and the plain's fronts and echoes until they fade (GIF), every speaker's front fading out at its reach in each direction, through its pattern (60 dB). The committed countryside maps were made with `-- --music` (15 s of a local Beethoven album): every phone's microphone captured it. [`README.md`](docs/graph/README.md) is their generated index with the figures each shows.

### [`docs/screenshots/`](docs/screenshots)

Screenshots of the phone apps for the README (PNG, 540 px wide, dark mode): the iOS app (iPhone 17 simulator) in sync, its Sound check, and Settings; the Android app (Pixel 10 Pro emulator) picking a party, covered by the PA, and on a weak connection. The debug builds drive phones in the simulated festival through the simulator link: iOS on `f95` (relaying), Android on `f5` (covered) and `f40` (weak connection, then left to pick a party). Sound check examples use adaptive bitrate. Since the planner lowers rather than excludes, no festival phone stands by, so `android-standby.png` gave way to `android-weak-signal.png`. The current screenshots were captured on 2026-12-04 with `xcrun simctl io booted screenshot` (status bar overridden to 09:41 with `simctl status_bar`) and `adb exec-out screencap -p` (SystemUI demo mode: 12:05, full battery, Wi-Fi, no mobile icon), then downscaled with `sips --resampleWidth 540`. Retake them when the phone UI changes visibly.

### [`docs/BRIDGE.md`](docs/BRIDGE.md)

Phone web UI ↔ native bridge v1: origins, envelopes, error codes, and methods. The v1 methods are `app.info` plus **diagnostics only**. §4 lists the **Planned** discovery methods (`party.nearby`, `party.join`, `party.leave`) that the player screen already calls, including a joined phone's `details` (its Sound check) and the silent sync states. §5 is the debug-only venue simulator link that answers them from the simulator. §6 is the debug-only live helper link, which joins a real party and plays it.

### [`dj-app/AGENTS.md`](dj-app/AGENTS.md)

DJ desktop app handbook: process model, security baseline, audio engine and worklet, party service, build and smoke test. Scope: [`dj-app/`](dj-app).

### [`dsp/AGENTS.md`](dsp/AGENTS.md)

DSP kernel handbook: AssemblyScript rules, static memory, the compute-tiering rule, and planned kernels. Scope: [`dsp/`](dsp).

### [`node/AGENTS.md`](node/AGENTS.md)

Helper server handbook. Scope: [`node/`](node).

### [`mobile-ui/AGENTS.md`](mobile-ui/AGENTS.md)

Phone web UI handbook. Scope: [`mobile-ui/`](mobile-ui).

### [`simulator/AGENTS.md`](simulator/AGENTS.md)

Venue simulator handbook: world model, calibration prototype and its findings, the simulated bridge, DJ-app integration, and the dashboard. Scope: [`simulator/`](simulator).

### [`ios/AGENTS.md`](ios/AGENTS.md)

iOS shell and `ProjXCore` handbook. Scope: [`ios/`](ios).

### [`android/AGENTS.md`](android/AGENTS.md)

Android shell and `:core` handbook. Scope: [`android/`](android).

### [`.claude/launch.json`](.claude/launch.json)

Claude Code preview-pane servers:

- `mobile-ui` serves `mobile-ui/www` on `127.0.0.1:8080`, where the page runs in browser-preview mode without a bridge.
- `simulator` runs `npm start -w projx-simulator` (dashboard on `127.0.0.1:8790`), `simulator-festival` the 130-phone festival, `simulator-garden` the guests' loudspeakers, `simulator-booth` the booth, and `simulator-countryside` the 1.5 km countryside around a centre stage. `npm` must be on the launcher's PATH (it is not on this machine; start the simulator from a shell and open the URL).

### [`README.md`](README.md)

Public summary: what projX does, how it works (calibration, the appointment field, the relay field, level regulation), the reference maps from [`docs/graph`](docs/graph/README.md) that illustrate each step, and pointers to each part. Its figures quote the generated maps; update them when the maps change.

### [`.gitignore`](.gitignore)

Ignore rules for Xcode/Swift, Android/Gradle, Node/npm, JS build output (`dist/`, `build/`), macOS, Android Studio `.idea/` (except `.idea/codeStyles/`), `.env` files (except `.env.example`), and `.claude/settings.local.json`.

### [`.gitattributes`](.gitattributes)

`* text=auto` line-ending normalization.

## Features and Recurring Development Pitfalls

### DJ party control — Implemented

- **Behavior:**
  - Start/stop a party in one of two modes: an embedded LAN helper on a chosen port, or a remote helper URL.
  - Show the state, session code, speaker join URLs, complete live helper topology through graph-js (with fit/enlarge controls), and the live speaker list. The application is titled projX DJ Set. Graph nodes inspect existing connection and alignment state; they do not imply geographic placement or P2P links.
  - A one-column, always-dark "booth" layout for a busy DJ: a sticky status bar (state, selectable party code, speakers, how many music inputs are on, warning when a live party has none, and one big start/stop button whose second click confirms the stop), then Music in and Speakers. Setup (where the party runs, how the PA gets the music, and an Advanced fold for the port and planner), Connections (the helper topology and inspector) and the spectrum are folded away. Setup problems such as a missing helper address are caught before starting ([`dj-app/AGENTS.md`](dj-app/AGENTS.md)).
  - Speakers leads with one line ("18 of 24 speakers ready to play · 3 need attention"), then counts by state and how long after the PA the farthest speakers play (at most 3 s); individual chips expand on demand, sorted with refused, silenced and out-of-sync speakers first, equalized ready speakers have a separate count, and the Connections inspector shows the last planned six-band gains. Acknowledged plans (aligned, on the wavefront, or relaying) read "Ready to play"; a relaying chip reads "+0.60 s relay".
  - A real application menu (the platform's app, Edit, View and Window menus; developer tools only outside a packaged app). Closing the window or quitting while a party is live asks first, defaulting to keeping the party going, and the display and app stay awake while a party is live (`powerSaveBlocker`).
  - The DJ set through this computer (PROTOCOL §10.7): a look-ahead in Network (Off by default; up to 0.1–0.5 s) plays every input through a delay line to the output, declares the PA's window `{0, look-ahead}`, and moves the delay to each accepted plan along §9.6's ramp; Speakers shows "DJ set waits 0.22 s for its zone".
  - Network offers a PA output when the DJ set plays through projX. The output is prepared before starting and locked while live. Losing an explicitly selected route disconnects the PA mix and displays an error.
- **Owners:** [`party.ts`](dj-app/src/main/party.ts), [`party-panel.ts`](dj-app/src/renderer/ui/party-panel.ts), [`engine.ts`](dj-app/src/renderer/audio/engine.ts) (the DJ set's delay line).
- **Tests:** [`dj-app/test/party.test.ts`](dj-app/test/party.test.ts) and the smoke test.
- **Gaps:** No QR code for joining or speaker health (RTT, clock quality) yet. The PA's acoustic output latency is unmeasured. Its first look-ahead ramps for minutes (§9.6).

### DJ multi-input capture and analysis — Implemented

- **Behavior:** Capture any number of input devices (plus test tones) with per-channel peak/RMS meters and a 2048-point spectrum at 30 Hz.
- **Owners:** [`engine.ts`](dj-app/src/renderer/audio/engine.ts), [`analyzer-worklet.ts`](dj-app/src/renderer/audio/analyzer-worklet.ts), [`inputs-panel.ts`](dj-app/src/renderer/ui/inputs-panel.ts), and `projx-dsp`.
- **Tests:** the smoke test (a tone through the real worklet and WebAssembly).
- **Gaps:** Per-device channel count may be capped by Chromium. Loopback capture of DJ software is not wired.

### DSP kernels — Implemented (FFT, meter, probe cross-correlation, resampling, FAFT and its tone fit); SinWhisky, SWC, the component equalizer and SWL2 experimental

- **Owners:** [`dsp/assembly/`](dsp/assembly), [`dsp/src/index.ts`](dsp/src/index.ts).
- **Behavior:**
  - The `xcorr` kernel correlates a recording with the calibration probe in a band: GCC-PHAT or matched filter, analytic envelope, noise floor, and first-arrival peak with sub-sample refinement. Its reference bank correlates one transformed block with up to 16 coded announces.
  - The `resample` kernel reads a block at fractional positions `start + n·step` (64-tap windowed sinc), so a recording can be read at the rate that undoes a moving device's Doppler before correlation.
  - The simulator uses both; no product code does yet.
  - **Experimental:**
    - The `sw*` kernel reads a signal along SinWhisky's circles at any rate (faithful to the recovered 2014 C, with its defects repaired).
    - `swCircleNext` continues a circle one step without trigonometry.
    - The `swc*` kernel is SWC, a codec with a decimated core (48/24/16/12 kHz), a predictor chosen per frame among polynomials and the circle, encoder-only noise shaping, Rice codes, a noise-rebuilt high band, and 10 ms frames that decode on their own.
    - [`CODEC_EXPERIMENTS.md`](simulator/CODEC_EXPERIMENTS.md) measures both. Opus needs fewer bits (SWC needs about 1.3 times its bits on dance music, more on orchestral). SWC encodes and decodes faster than Opus through WebCodecs (up to several times at 48 kHz) and has 1 ms-class delay. SinWhisky interpolates between linear and cubic, and its circle is the best fixed predictor on smooth music.
  - The `faft*` kernel is FAFT (R. Cecchini's sinwhisky.rs): the Fourier transform of SinWhisky's circle curve (equal-angle arcs averaged per interval, through every sample) in closed form at any real frequency, the Hann window applied analytically, and continuous peaks refined by Newton with exact derivatives. It equals quadrature of the curve to 1e-10, finds a tone's frequency to 1e-8 rad/sample between any two bins, and gives its amplitude through the curve's known response (−0.45 dB at 1.23 rad/sample, −4 dB at 2.52). Arcs use sinwhisky.rs's endpoint form (one division per arc; the moment form within 0.05 rad/sample of resonance): values 1.3× faster, refined peaks 3.3–3.9×. The module is built with WebAssembly SIMD (two f64 frequencies per instruction; four f32 ones, about 1e-6, for the equalizer), and [`dsp/src/gpu.ts`](dsp/src/gpu.ts) runs dense scans on WebGPU (f32, an exact phase split; 7 ms against 44 ms on four f32 lanes for 4095 × 4095 in the DJ app's Electron, within 1.2e-6 of the strongest). The simulator reads a frequency pilot with it.
  - The `faftFit*` kernel (`tones.ts`) is sinwhisky.rs's jointly fitted tone model: each tone's own height with its neighbours' leakage removed (amplitudes equal a dense least-squares fit by quadrature to 1e-9), its significance, Newton refinement of the frequencies, and the residual's bound at every frequency.
  - **Experimental:** the `eq*` kernel is sinwhisky.rs's component equalizer as a stream (fixed latency, (lookahead + 2)·T/2 + 2 samples: 93 ms at the defaults): a tone 0.25 bins from an edge leaks 75 dB less than through Linkwitz–Riley and gains are right to 0.03 dB, at the cost of STFT-like pre-echo on clicks; 0.46× real time stereo on one core (sinwhisky.rs natively 2.2× mono), but a hop's analysis exceeds a render quantum, so it belongs on a worker.
  - **Experimental:** the `swl2*` kernel is SWL2's correction layer (sinwhisky.rs `layered`, version 4): its streams decode here and this encoder writes the same bytes, reproducing sinwhisky.rs's published sizes (lossless 13–15 % under FLAC); the LMS cascade in i32x4 and `i64x2.extmul` lanes decodes at 3–4 % of real time; a fast encoder runs at 0.3–0.9× real time. Gradient and anchor chunks are not ported.
- **Tests:** [`dsp/test/dsp.test.ts`](dsp/test/dsp.test.ts), [`dsp/test/xcorr.test.ts`](dsp/test/xcorr.test.ts), [`dsp/test/resample.test.ts`](dsp/test/resample.test.ts), [`dsp/test/sinwhisky.test.ts`](dsp/test/sinwhisky.test.ts), [`dsp/test/swc.test.ts`](dsp/test/swc.test.ts), [`dsp/test/faft.test.ts`](dsp/test/faft.test.ts), [`dsp/test/tones.test.ts`](dsp/test/tones.test.ts), [`dsp/test/eq.test.ts`](dsp/test/eq.test.ts), [`dsp/test/swl2.test.ts`](dsp/test/swl2.test.ts) (with sinwhisky.rs's streams as fixtures), and the DJ app's smoke test (FAFT on WebGPU against WebAssembly).
  - The component equalizer batched over a buffer (`Dsp.equalizeBatch`): every window's fit round by round, each round's FAFT values for all windows at once, from WebAssembly (bit-identical to the stream) or WebGPU (`FaftGpu.batchEvaluator`: the values 19–23× faster than four f32 lanes, the whole equalizer 3.8× on music-like sound, band levels within 0.000 dB). Codecs stay on the CPU: a 10 ms SWC frame decodes in about 10 µs, a GPU round trip takes 0.28–0.37 ms ([`dsp/AGENTS.md`](dsp/AGENTS.md#compute-tiering-project-rule)).
- **Gaps:** real-input FFT and dynamics; SIMD only in FAFT and SWL2. SWC has not been listened to on phones, and its high band is noise only. FAFT's GPU path (scans, the batched equalizer) is not used by product code. The equalizer and SWL2 have no product user and no listening test; SWL2's gradient and anchor layers are not ported. The module's static memory is now 6.1 MB per instance (1.5 MB before the tone fit, the equalizer and SWL2; zero pages are committed only when touched), the DJ app's analyzer worklets included.

### Venue simulator — Implemented (development tool)

- **Owners:** [`simulator/`](simulator/AGENTS.md).
- **Behavior:**
  - A hill venue with PA, phones, buildings and walls, echoes, noise, and air: delay, absorption, terrain and barrier diffraction, transmission through walls, ground impedance, loudspeaker response and distortion, directivity along an axis that can point anywhere (up included) with one aperture or separate horizontal and vertical ones, Bluetooth and wired external speakers (latency, codec cut), Doppler from moving devices, and direction.
  - Guests' loudspeakers: a catalogue by kind, power, and aperture, aimed by a direction vector; the garden party; and a sweep of one speaker at a time against the PA by power, aim, aperture, and distance, with the gain at which it stops echoing.
  - The countryside (`--scene countryside`): 400 devices 1.5 km around a centre stage in farmland with a ridge, a wooded hill, two hamlets of stone houses and a farm, 398 phones scattered at random (a dance floor, a camp, a bar, the hamlets, and groups of one to three everywhere), 200 of them on guests' loudspeakers of every kind drawn at random; calibrated by the oracle per band (six bands, each propagated at its centre; the PA timed by program correlation down to 20 dB under the noise, `hostInaudible` where not found), planned with and without the relay field.
  - Every microphone's capture ([`capture.ts`](simulator/src/calibration/capture.ts)): each phone's microphone (those playing through guests' loudspeakers included) records the program as the party plays it (every loudspeaker's distortion, band, path, planned delay and band gain, noise, its own clock) and correlates the program it knows with the `projx-dsp` kernel: to time the PA per band during calibration (replacing the oracle's assumption), and to hear what the plans produce. Run on the countryside at 399 microphones with a local track ([`COUNTRYSIDE_EXPERIMENTS.md`](simulator/COUNTRYSIDE_EXPERIMENTS.md), and the maps with `--music`).
  - A calibration prototype (§7) with one probe per slot or coded announces in shared slots (codes, colouring, cross-talk rejection, own-signal cancellation, rate-matched detection of moving devices), scored against the truth, including which speaker each detection named; and a frequency pilot read by FAFT, which gives a moving device's reading rate in one step (prototype, beside the rounds).
  - The plain (`--scene plain`): 500 speakers scattered within 1 km of the DJ set (modest 100 dB monitors: the reference point of propagation, not the loudest speaker), 220 on guests' loudspeakers, every owner at their own volume; planned with and without level regulation, measured per band at listener rings (5, 15, 30 m from every loudspeaker), each speaker's zone edge, and the party ground.
  - An optional [PCM experiment](simulator/PCM_EXPERIMENTS.md): a local music excerpt plus filtered 20.1–22.5 kHz codes, oversampled loudspeaker distortion, map propagation into every microphone, FFT detection with a code-coherence gate and no-signal controls, the real helper planner, and per-peer program and audibility diagnostics. It disables audible output checks; missing ultrasonic routes remain uncalibrated. This is a development experiment, not phone audio transmission or a guarantee of inaudibility.
  - An optional [calibration stress experiment](simulator/PCM_EXPERIMENTS.md#calibration-under-saturation-and-noise) renders seeded loudspeaker and ADC saturation, impulsive noise and in-band interference. It measures matched arrivals and resulting synchronization with simulated internet and Bluetooth slot validation, longer bursts, one retry and a paired leakage screen.
  - A per-band output check when a device joins (P2P §52): route latency, the bands it plays, per-band relevance, and the loudspeaker's axis.
  - The §9 loop end to end: reports from every booth device, the helper's plans, verification, acknowledgement, ramps, and the result at every measuring microphone. Optionally only leaders are planned and quiet speakers follow the leaders' flow (P2P §51).
  - Sync-spread, echo, level, tone, and direction maps, on the dashboard and as reference images in [`docs/graph`](docs/graph/README.md); pre-echoes (a copy more than 20 ms before the louder sound, P2P §59) in the results and maps; the plain's level and six-band maps; GIFs of sound fronts that fade out at each speaker's reach in each direction. Large scenes leave a phone's loudspeaker out of a listening point only where it stays under the ambient noise (until 2026-10-06, beyond a fixed 150–300 m, which hid guests' PA tops).
  - Listening: a track (a local file of any length named with `--music`, a random Apple Music preview, or a file picked in the browser) played in the dashboard as a listener at any point hears it: every speaker's paths with its planned delay, per-band level, direction, and §10 dropouts. Switch between the plans, the PA alone, and no alignment, and mute speakers, to hear where projX helps and where it echoes.
  - The real mobile UI on a simulated bridge.
  - The DJ app connected through an embedded helper, with simulated phones joining its party.
- **Tests:** [`simulator/test/`](simulator/test).
- **Findings:** recorded in [`simulator/AGENTS.md`](simulator/AGENTS.md#what-it-has-shown-so-far) and PROTOCOL §7–§8. The main ones:
  - Near-ultrasonic phone probes reach only about 50 m.
  - A matched filter beats GCC-PHAT outdoors.
  - PA pairs need one-way ranging.
  - Clock sync limits alignment: §9 aligns phones with the PA (to 0.14–0.41 ms) only when clock sync reaches about ±0.4 ms.
  - Aligning for one point echoes elsewhere; §9 aligns only speakers audible together.
  - Coded announces name speakers without confusion and cut calibration slots by 4×, but a device cannot hear neighbours while it sounds (26 dB of self-cancellation, about 50 dB needed), and the PA needs a slot of its own.
  - Orientation costs coverage: face-up phones leave the hill with 14 % of detections and no two-way pair (18 % and 4 facing the floor). A Bluetooth codec can remove the announce band; the per-band output check times such a route.
  - Movement makes detections wrong, not missing (0.1 m/s already); reading recordings at the matching rate fixes it, and the rate gives the radial speed.
  - Only the PA leads on the hill: quiet speakers can follow its flow in time and level with no clock sync (0.04–0.16 ms at ±1.4 ms sync), keeping echoes near the PA's own; far ones are islands, and dense crowds remain an open problem.
  - The relay field 1.5 km around a centre stage (the countryside): 355 of 398 phones and 177 of 200 guests' loudspeakers play since the DJ zone plays too (311 and 170 before; 82 and 36 following the PA's wavefront), the longest delay 1.5 s against the wavefront's 4.4 s; lowering rather than excluding is what makes it possible (143 phones otherwise), with an exclusion budget that grows with the component (with 8 per component, 85 speakers stayed incoherent). The PA carries over most of this party, so far speakers stop at the ceiling with its bands cut more than they relay. The price is echoes: strong echoes on 63 % of the party ground against 58 % following the wavefront, and strong pre-echoes on 28 % (21 %). Since 2026-10-06 every loudspeaker that rises over the night's noise counts; while phones' loudspeakers beyond 300 m of a listener were left out (guests' PA tops included) the echoes read 57 % and 25 %. The relay field holds 128 of its 355 playing phones at exactly the 1.5 s ceiling and 36 at the 0.6 s plateau, whatever their place, power or aim, and plays some before the PA's front or a neighbour's copy reaches their listeners (P2P §59).
  - Every microphone can time the PA from the music: from 2.7 s of a Beethoven excerpt, 385 of 399 microphones find it out to 1.5 km, median error 0.06 ms and 95th percentile 0.35 ms, no false detection with the PA silent; its bass (40–120 Hz) almost never times, 120–300 Hz to about a millisecond, 300 Hz–5 kHz to tens of microseconds. Plans from those measurements are close to the oracle's (182 of 200 guests' loudspeakers playing against 177). Listening back, microphones confirm the plan where the PA's front leads (first arrivals within 0.1 ms, strong echoes agreeing at 65–98 % of them; beyond 300 m the model predicts more strong echoes than they measure, 49–59 % against 29–39 %, once loud far speakers count), and in relay zones they agree with it at 45–77 % of microphones beyond 100 m; a program's own self-similarity (a beat, a held note) must be discounted or it reads as echoes.
  - The DJ zone (PROTOCOL §10.7): the dead zone around the DJ set was delivery, not the set's power (phones one Bluetooth hop from the laptop promised 0.25–0.45 s against its sound's 0.01–0.10 s). With a look-ahead of up to 0.3 s, the booth link and fronts within 1 ms, the festival's DJ set waits 0.21 s and 17 of 18 phones within 50 m play (121 of 130 in all, 84 before; freezes 0.26 against 0.63 s a minute), the plain's waits 0.22 s and 30 of 33 within 100 m play (447 of 500, 395 before; 19 on the band-limited program). The wait is set by the phones' own output latency (0.05–0.24 s), not the network.
  - Level regulation on the plain, around a modest DJ set (100 dB; until 2026-10-05 a 112 dB rig whose relay guard muted most far speakers' mids first): the party level is 61.0 dB at a zone's edge; PA tops come down 8 dB there and columns and boomboxes 7 dB (median), phones about 2 dB; the bands' spread at the 90th percentile falls from 19.5 to 16.9 dB, and listeners 5 m from a speaker over 85 dB from 4 % to 1 %. Echoes barely fall (46 → 40 % at 5 m, 79 → 78 % at 30 m, 85 % of the ground before and after, with strong pre-echoes on 43–46 % of it): evening levels makes incoherent neighbours alike; the echo guard (an option) trades echoes far from speakers for more near them. The relay guard mutes the mids (1 kHz) of 140 of 447 playing speakers (239 of 402 with the rig).
  - A frequency pilot read once by FAFT gives a dancer's radial speed within 0.01 m/s at 5–30 m, as the 45-rate search does, at about a thirtieth of its computation.
  - Adaptive bitrate ([`PHONE_EXPERIMENTS.md`](simulator/PHONE_EXPERIMENTS.md), §10.6): over the festival's crowded cells with datagrams, 1.0 s of freezes a minute at 76 kbit/s on average, against 4.7 s for one 128 kbit/s stream and 0.6 s for one 64 kbit/s stream; over TCP 2.0 s against 12.8 and 3.2. It adapts per cell (the busy mast's phones at 32 kbit/s through the rush, the quiet mast's at 128). Its controller must read the median delay rise, not a high percentile, and start low.
  - What a phone measures and receives ([`PHONE_EXPERIMENTS.md`](simulator/PHONE_EXPERIMENTS.md)): a phone that plays cannot measure the room (its own residual after 25 dB of cancellation is 75–85 dB against 57–72 dB of noise); silent, 6 of 10 hill phones measure it within 0.7 dB, and next to the PA none. Announces name 10 of 11 speakers 25–50 m away and 13 of 89 beyond. At the festival, Opus at 64 kbit/s in 10 ms frames misses 0.23 % of frames against 0.65 % at 128 kbit/s in 20 ms (offload over datagrams; 1.7 % against 10.1 % over the cell alone), and the busiest Bluetooth node pushes 407 kbit/s against 734 (over the 700 kbit/s assumed for a phone's radio). Air time costs frames at 128 kbit/s: with 200 kbit/s per radio it misses 1.18 % and 118 phones play (0.65 % and 121 with room to spare), while 64 kbit/s keeps 0.27 % and 123 phones. SWC's concealment costs only the lost frame; dropouts, not single losses, are what is heard.
  - Guests' loudspeakers: power decides first, aim second, aperture third. At full volume a boombox, PA top, column, or subwoofer 80 m out puts strong echoes on 33–58 % of the listeners around it; one turned back at the PA reinforces almost nothing at any safe level. The echo-safe level is a fixed margin over the PA's level at the speaker (about +22–24 dB on axis at 1 m aimed with the flow, +15 dB aimed back), so far or powerful speakers need more than §9's −24 dB floor. In the garden the planner excluded the PA top and subwoofer stack, and a far component with no PA observation was planned at 0 ms, 0.39 s ahead of the PA's sound.
- **Gaps:** first-order acoustics only; only the booth party is simulated acoustically; the announce design is not a contract yet; no dashboard UI tests; the speaker sweep is one speaker at a time, direct sound only; the oracle's program correlation (the PA timed 20 dB under the noise) is an assumption until §7's refinement is prototyped in the rendered modes.

### Spatial alignment plans — Implemented (first slice; no device reports yet)

- **Behavior:**
  - Members report derived propagation times; one planner per session (the helper by default, the DJ app as fallback) solves every member's common delay on a sparse graph and publishes versioned plan entries.
  - Components are anchored by fixed members, by the earliest member with an accepted plan, by the host's wavefront, or, in the host's own component (or a session without a host), by the latest-arriving speaker at 0 (which recovers §3). A group that hears neither the host nor its wavefront waits. Windows (causality, buffer, the undelayable PA) are enforced.
  - The appointment field (P2P §56): energy-weighted appointments at every microphone, lone speakers timed where their sound goes, and per-band equalization of intruders before anyone is excluded; incoherent speakers are equalized, then lowered, rather than mis-aligned or dropped.
  - The relay field (P2P §57): the wavefront up to a plateau of about 600 ms, then relay zones on the host's shifted cone, at most 1.5 s, with the bands the host still reaches cut; speakers lowered per band rather than excluded; `hostInaudible` members relay instead of waiting.
  - Level regulation (P2P §58): where reports carry band levels, every speaker comes down per band towards the party level at its zone's edge, under the hearing ceiling, after timing and without unmasking anything.
  - Devices verify every plan (hearing-safe gains, band-delay spread, window, version) and realign with rate-limited quintic ramps, never jumps.
- **Owners:** [`node/src/spatial/`](node/src/spatial) (planner, solver, level regulation, messages), [`signaling.ts`](node/src/signaling.ts), [`party.ts`](dj-app/src/main/party.ts), and `BandControls` / `DelayTransition` / `AcousticPlan` in both cores.
- **Tests:** [`node/test/spatial.test.ts`](node/test/spatial.test.ts), [`node/test/server.test.ts`](node/test/server.test.ts), [`dj-app/test/party.test.ts`](dj-app/test/party.test.ts), `BandControlsTests`/`DelayTransitionTests`/`AcousticPlanTests` (Swift) ⇄ `BandControlsTest`/`DelayTransitionTest`/`AcousticPlanTest` (Kotlin), [`simulator/test/plain.test.ts`](simulator/test/plain.test.ts), and the DJ app smoke test.
- **Gaps:** phones still need probe capture (§7), so their reports carry no measured placement. Level regulation targets the program's balance at zone edges and verifies it at microphones. Dominance between relay zones (P2P §58.8), comparing a far PA's bass with a speaker's mids, and activating plans at a shared instant remain open. The simulator runs the loop with simulated devices and plays their band gains. A 200-member session solves in about 3.6 s (200 passes).

### Program delivery and the delay budget — Planned (planner side implemented; simulator prototype)

- **Behavior (target, [`PROTOCOL.md` §10](docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented)):** the PA plays at once; each speaker plays when the PA's sound passes it, at most 3 s later, if its program arrived in time. The program goes over the internet and a Bluetooth mesh together: the DJ laptop seeds the booth, neighbours repair, and in a crowded cell only elected feeders take the internet stream. Frames are datagrams.
- **Implemented:** the planner's `late`, `wavefront`, and `relay` states, the relay field's plateau and ceiling, and lowering before exclusion (helper, DJ app); the simulator's delivery model, festival and countryside scenes, and comparison.
- **Owners:** [`planner.ts`](node/src/spatial/planner.ts), [`graph.ts`](node/src/spatial/graph.ts), [`simulator/src/transport/`](simulator/src/transport), [`festival.ts`](simulator/src/world/festival.ts), [`oracle.ts`](simulator/src/calibration/oracle.ts).
- **Tests:** [`node/test/spatial.test.ts`](node/test/spatial.test.ts), [`simulator/test/delivery.test.ts`](simulator/test/delivery.test.ts), [`simulator/test/festival.test.ts`](simulator/test/festival.test.ts).
- **Findings (festival, generated in [`simulator/RESULTS.md`](simulator/RESULTS.md)):** with the DJ set's look-ahead and the booth link (§10.7) the dance floor plays (17 of 18 within 50 m, the farthest late phone 60 m; before them a live zone of about 50–130 m where phones stayed silent, their screens saying the PA covers them); phones on the wavefront out to about 500 m, then relaying at the 1.5 s ceiling with the bands the PA still reaches cut (before the relay field: on the wavefront up to 2.88 s at 1 km), and the parking lot at the 0.6 s plateau instead of over the budget. In the festival run that includes a crowd rush, TCP to every phone froze 12.83 s per playing phone-minute, and Bluetooth offload with datagrams 0.26 s ([`simulator/AGENTS.md`](simulator/AGENTS.md#what-it-has-shown-so-far)).
- **The DJ zone (§10.7):** the planner's look-ahead and band-limited windows are implemented (helper, DJ app, both cores); the booth link (the DJ laptop's Wi-Fi serving its nearest phones first, low-latency frames) and the band-limited program are prototyped in the simulator's delivery model.
- **Gaps:** the DJ app produces local Opus packets with realized PA hardware positions and has a datagram writer and reliable stream-announcement path. The native receivers account for the announced codec delay. The program reaches speakers on the LAN (§10.8), and they report again when their delivery changes. The acoustic correction for PA presentation, delivery over the internet and Bluetooth, serving the nearest phones first, and a band-limited stream remain planned.

### Phone player and settings — Scaffold

- **Owners:** [`mobile-ui/www/js/views/`](mobile-ui/www/js/views), [`party.js`](mobile-ui/www/js/party.js).
- **Behavior:**
  - Every phone is a player (speaker) by default. Once joined, a Sound check card shows the facts native reports (BRIDGE §4 `details`): "Plays 1.30 s after the stage · relaying", the route, codec, bitrate and delivery bound, dropouts, room noise, and speakers heard; display only. The home screen shows a graph-js schematic centered on "You", with nearby party selection, a large Connect to party action, top-right settings, auto-join, and a party-code fallback. Both shells bundle this same UI. Before joining, peer previews are anonymous counts. After joining, optional privacy-filtered snapshots show nearby names and sync status, with farther/unlocated peers grouped. No precise coordinates or bearings are drawn; positions are schematic. BRIDGE §4 documents the browser/simulator prototype; native discovery remains planned.
  - Each sync state tells the person holding the phone what to do (keep it open, uncovered and still while it tunes in; move nearer other phones on a weak connection), and an in-sync phone reminds them that projX never plays louder than their volume. Leaving takes a second tap within 4 s. The Sound check is folded behind its "Plays … after the stage" line. A joined phone hides the party-code form; the form accepts pasted codes with spaces or dashes and explains a wrong length.
  - Settings holds auto-join, a note on volume (projX only turns it down), the privacy note (location for finding parties, the microphone listening to the party's music), and the phone DJ mode, marked "Coming later".
  - Returning from Settings draws the last normalized snapshot from launch-only memory immediately. Graph labels wrap and minimize overlap; opening the code fallback focuses its input and reveals the form.
  - There are no manual distance or temperature screens.
- **Tests:** [`mobile-ui/test/party.test.js`](mobile-ui/test/party.test.js).
- **Sync states:** connecting, tuning in, in sync, `covered` ("the PA covers you here", a phone `late` for the PA's wavefront, PROTOCOL §10.2), `standby` (the planner silenced it: a speaker next to it plays for its group), and `no_signal` (its program cannot arrive in time).
- **Gaps:** the discovery bridge methods are Planned ([`BRIDGE.md` §4](docs/BRIDGE.md#4-planned-party-discovery)). Inside the apps the screen shows "Coming soon" except in debug builds with the simulator or helper link. The browser preview and simulator exercise the UI on simulated data. With the helper link the screen shows the planner's state and measured delivery of a real party. Room measurements still have no source on phones.

### Web↔native bridge — Implemented (v1)

- **Owners:** `bridge.js`, `WebAppView.swift`, `BundleSchemeHandler.swift`, `WebAppHost.kt`, `JsonMaps.kt`, and both `BridgeRouter`s. The debug-only simulator link: `SimulatorLink` in both cores, and the two shells.
- **Tests:** router, `SimulatorLink`, and client suites. The host glue has run on the iOS Simulator and the Android emulator (through the simulator link), not on a physical device, and has no automated tests.

### Helper sessions, relay, clock probes, and audio fan-out — Implemented

- **Owners:** [`node/src/`](node/src). Used by the DJ app.
- **Gaps:** no phone client, authentication, rate limiting, or TLS.

### Clock sync, alignment, and scheduling math — Implemented

- **Timing path:** the embedded LAN helper answers probes on the DJ clock. For a remote helper, `PartyService` accepts only matching live replies and exposes the best recent RTT in Network. Losing the helper clears the session and its timing diagnostics.
- **DJ set through projX:** in a LAN party, five local exchanges map the renderer's hardware output timestamp onto the DJ clock. Network displays the IPC half-RTT separately from Chromium's output latency estimate.
- **Phone cores:** `SpeakerSession` matches replies to the current probe and exposes the clock estimate for the embedded LAN reference or RTT diagnostics for other helpers.
- **Gaps:** booth Wi-Fi measurements, cloud clock authority, and acoustic output-latency measurement.

### Pitfall: manual setup creeping back

- **Symptom:** A new screen asks users for a distance, delay, or offset.
- **Rule:** Placement comes from automatic calibration, and joining comes from nearby discovery. Manual values are diagnostics or failure fallbacks, clearly labelled, and never shown on the phone's main flow.
- **Status:** Regression risk.

### Pitfall: logic creeping into UI code

- **Symptom:** A view computes delay, gain, speed of sound, or spectrum values itself.
- **Rule:** Phone UIs format bridge results. DJ UI panels draw engine output. Math lives in the cores and in `dsp`.
- **Status:** Regression risk.

### Pitfall: audio-thread allocation or blocking

- **Symptom:** Clicks and dropouts under load, especially with many inputs.
- **Cause:** Allocating (arrays, objects, typed-array views) or awaiting inside `process()`.
- **Safe pattern:** Preallocate, reuse result objects (`analyzeLevel(samples, into)`), and post at a bounded rate.
- **Status:** Regression risk.

### Pitfall: platform math divergence

- **Symptom:** Devices disagree even though each suite passes.
- **Safe pattern:** Change the contract doc, then every implementation, then every test, with shared vectors. For example, the sample `(0, 1100, 1150, 250)` gives offset 1000 and RTT 200.
- **Status:** Regression risk.

### Pitfall: correlating a moving device's pilot at rest rate

- **Symptom:** A phone carried by a dancer ranges metres off, or is named as another speaker, without any detection failing.
- **Cause:** At 0.1 m/s (300 ppm) the announce's matched filter no longer peaks at its lag; a sidelobe wins.
- **Rule:** When the device or a sounding neighbour reports moving, read the recording at candidate rates first (P2P §53.3), and do not use a moving device's times for alignment.
- **Status:** Regression risk.

### Pitfall: one crowd using up the planner's exclusions

- **Symptom:** at festival scale, dozens of phones stay `incoherent` and silent although most of the venue is fine.
- **Cause:** phones a metre or two apart are never coherent at both microphones, so every group of friends needs a thinning. A limit per solve (the old 8) is spent on the first groups.
- **Rule:** exclusions are limited per component; phones that cannot play early enough are `late`, not excluded. Test at scale (the simulator's festival), not only on the hill.
- **Status:** Fixed; regression risk.

### Pitfall: a fixed exclusion budget in a giant component

- **Symptom:** in a relay zone of hundreds of speakers, a hundred or more stay `incoherent` (silent) although almost every conflict could be lowered.
- **Cause:** exclusions were capped at 8 per component; the relay field joins a whole party into one component, so the few speakers that cannot come down further use the budget up and the planner stops.
- **Rule:** the budget grows with the component (a tenth of its speakers, at least 8), and separate conflicts are lowered in the same pass. Test at scale (the countryside's 400 devices).
- **Status:** fixed; regression risk.

### Pitfall: solving hundreds of members from scratch

- **Symptom:** one plan takes minutes (the countryside's 400 members took over ten; now about 4 s).
- **Cause:** the solver pins window violators one at a time, and each pin re-ran a cold conjugate gradient over every microphone point (1 800 unknowns, badly conditioned).
- **Rule:** eliminate the unconstrained microphone points exactly before enforcing windows, warm-start every re-solve, and lower independent conflicts together; keep solves at scale in the tests (the countryside's run in `countryside.test.ts`).
- **Status:** fixed; regression risk.

### Pitfall: timing from music as from a probe

- **Symptom:** the PA timed one pitch period early, a false arrival every 85 ms, false detections in quiet passages, or echoes that are only the beat.
- **Cause:** music is tonal and repetitive: its correlation has sidelobes a period (a note, a beat, a bar) either side; a block-wise analytic envelope leaks at block edges when the signal is continuous; a matched filter normalized per chunk amplifies noise where a chunk is quiet in the band.
- **Rule:** whiten to time and match to level; weight chunks by their band energy; keep each block's centre; require the bands to agree; discount peaks that a stronger arrival's own program sidelobes explain (the phone knows the program); report σ from the band's correlation width (the bass times to milliseconds). See `simulator/src/calibration/capture.ts`.
- **Status:** prototyped in the simulator; carry into the §7 port.

### Pitfall: following the PA's wavefront across kilometres

- **Symptom:** far groups over the 3 s budget (`infeasible`), or planned seconds after the DJ, although the PA is inaudible where they stand.
- **Cause:** the wavefront grows with the distance (2.9 s at 1 km, 8.7 s at 3 km), and far from the PA the speakers next to a listener are what it hears.
- **Rule:** the relay field (P2P §57): follow the wavefront to the plateau, relay beyond it where the PA is faint, stop at 1.5 s where it is not, and cut the bands it still reaches. Test at scale (the simulator's countryside).
- **Status:** fixed; regression risk.

### Pitfall: relaying every group on its own

- **Symptom:** far groups all play at the plateau, yet listeners between groups a few tens of metres apart hear echoes everywhere.
- **Cause:** equal emission times are consistent only on the bisectors; groups no microphone hears together are separate components.
- **Rule:** speakers that hear each other at all (−40 dB, even masked) relay as one zone on one shifted cone, and masked neighbours inside a zone weigh by their energy. What remains between zones is for level targets, not timing.
- **Status:** mitigated (P2P §57.1); echoes between zones remain an open question.

### Pitfall: a flat delay clamp

- **Symptom:** far speakers all start at the same instant whatever their place, power or aim; some play before sound from their neighbours, or the PA, reaches their listeners (a pre-echo).
- **Cause:** the relay field's ceiling (1.5 s) and plateau (0.6 s) are constants, each relay zone is anchored on its own, and most zones are one to three friends. Where the PA turns faint the field steps down 0.9 s, faster than sound crosses the step. Masking at 13 dB is a rule for copies that arrive together, not for a copy a second early.
- **Rule:** an audible pair of emissions must never be further apart than sound travels between them, in the direction it is heard (P2P §59.2); judge masking by how early or late a copy is (P2P §59.6). Measure pre-echoes, not only late echoes (`preEchoDb`).
- **Status:** measured, not fixed (P2P §59.7 proposes the planner; the simulator counts the clamps and the pre-echoes in `RESULTS.md`).

### Pitfall: leaving speakers out by distance

- **Symptom:** echo maps and figures look better than the party sounds, most of all far from the stage.
- **Cause:** a fixed audible range for phones (150–300 m) also dropped the guests' PA tops and subwoofers that phones play through, which carry a kilometre. The countryside's echoes following the PA's wavefront read 25 % of the party ground instead of 58 %.
- **Rule:** prune by level, never by distance: leave a source out only where even its loudest possible copy (`loudestPossibleDb`) stays under the ambient noise (`audibleFloorDb`). Statistics of a speaker's own level (zone edges) ignore the noise floor.
- **Status:** fixed in the simulator (2026-10-06); regression risk.

### Pitfall: silencing instead of lowering

- **Symptom:** most speakers of a large party excluded, and far zones silent, although each would be fine a few dB down.
- **Cause:** exclusion as the answer to every conflict between equally loud speakers.
- **Rule:** lower the worst speaker per band until masked where it conflicts (its last band at −24 dB); exclude only when it cannot come down further; a lowered speaker whose timing would need to play before its window is `late`. In the countryside, exclusion instead of lowering leaves 143 of 398 phones playing instead of 311.
- **Status:** fixed; regression risk.

### Pitfall: one undelivered phone, or a row without weight, in a component

- **Symptom:** a relay group pinned at 3 s; a far group treated as part of the PA's component.
- **Cause:** a speaker whose delivery promises nothing reports a single instant, which pinned its whole component there; a zero-weight row (a muted band) connected components for the host check, though the solver ignores it.
- **Rule:** such a speaker is `late` before the solve; connectivity uses only rows with weight, as the solver does.
- **Status:** fixed; regression risk.

### Pitfall: a guest's loudspeaker at full volume

- **Symptom:** one boombox, PA top, or subwoofer brought by a guest makes echoes over half the area around it, though its delay is planned right.
- **Cause:** a speaker on the PA's wavefront is in step only downstream; upstream listeners hear it up to twice their distance from it over c late. Power, then aim, decides how much goes upstream.
- **Rule:** plan a level with every delay. Keep a speaker's level towards the PA's side within about 15 dB (at 1 m) of the PA's level where it stands; a speaker that needs more than −24 dB is excluded or muted, never played louder (hearing safety). Test with the simulator's sweep (`simulator/RESULTS.md`, "Speakers against the PA") and the garden's echo map ([`docs/graph`](docs/graph/README.md)).
- **Seen live (2026-09-27):** in the garden, a boombox facing the stage (`g5`, driven from the iOS app) made a neighbour's planned spread 281 ms against 135 ms unaligned; its leaving brought that point to 0 ms.
- **Status:** fixed where a microphone hears it: the planner equalizes intruders per band (P2P §56.4); the garden's strong echoes fall from about 69 % to 12 % with five guests playing. Open where no microphone listens, and for level targets beyond masking.

### Pitfall: dropping observations too coarse to verify

- **Symptom:** a speaker is planned "aligned" while a neighbour hears it hundreds of milliseconds late.
- **Cause:** an observation with `κσ > ε_t` cannot verify a 1 ms alignment, and the planner used to discard it entirely (the garden's boombox at the table speaker: σ 0.61 ms, relevance 0.39, 281 ms late).
- **Rule:** keep it as an echo guard: it adds no weight, but a pair with it fails when it certainly misses (`|Δt| − κσ > ε_t`).
- **Status:** fixed; regression risk.

### Pitfall: judging audibility against a silent speaker

- **Symptom:** echoes at the microphone of a device that is late, excluded, or waiting, which the planner calls masked.
- **Cause:** reported relevances are relative to the loudest contributor there, usually the device's own loudspeaker. When it is silent, its listeners hear whoever plays.
- **Rule:** rescale relevances to the loudest contributor that still plays (and under the planned gains); speakers that will get no plan are silent inside the solve.
- **Status:** fixed; regression risk.

### Pitfall: trusting a route's own announce

- **Symptom:** a subwoofer (or any route without the 17.6–20 kHz band) gets an output latency hundreds of milliseconds off.
- **Cause:** it cannot play its announce, so its microphone "hears" a louder neighbour's cross-talk as its own code.
- **Rule:** when the output check and the announce disagree on a route's latency by more than 20 ms, the output check wins (it timed the route in bands it plays).
- **Status:** fixed in the simulator's prototype; carry it into the §7 port.

### Pitfall: regulating levels where the microphones are

- **Symptom:** level regulation barely changes the party, or blasts and silences the wrong speakers.
- **Cause:** the microphones sit at the loudspeakers (a phone's 1 m, a guest's loudspeaker a metre or two), where every speaker is loud; the listeners stand around it. In the countryside the microphones' median level is 94 dB against about 60 dB over the party ground.
- **Rule:** regulate at each speaker's zone edge (its microphone's arrivals referred to half-way to the next speaker), set the party level from the speakers' own zone-edge levels, regulate after timing, and never unmask an arrival timing left masked (P2P §58).
- **Status:** fixed; regression risk.

### Pitfall: expecting even levels to remove echoes

- **Symptom:** after level regulation the loud speakers are down, yet the party ground echoes as much (the plain: 85 % before and after).
- **Cause:** an echo needs two incoherent copies within 10 dB; bringing loud neighbours down to the typical level makes them more alike, not less.
- **Rule:** echoes between zones need dominance (one speaker 10 dB over the others where they could echo) or fewer speakers; measure with rings around the speakers, not only the ground (the echo guard helps 30 m out and not 5 m).
- **Status:** open (P2P §58.8).

### Pitfall: a tone's amplitude from SinWhisky's curve

- **Symptom:** FAFT peaks read a near-ultrasonic pilot 4 dB low.
- **Cause:** the circle curve's fundamental is weaker than the sampled tone near Nyquist (−0.45 dB at 1.23 rad/sample, −4 dB at 2.52); the frequency is exact.
- **Rule:** use a peak's `amplitude` (the curve's measured response undone, `Dsp.faftToneGain`), not twice its magnitude.
- **Status:** handled in `projx-dsp`.

### Pitfall: SinWhisky where precision matters

- **Symptom:** timing or resampling errors of several µs or tens of dB, although the circles look smooth.
- **Cause:** a circle through three samples is not the band-limited signal. As an upsampler SinWhisky lands between linear and cubic interpolation, about 70 dB under a windowed sinc. As a peak refiner it is biased (3–4 times the parabola's error).
- **Rule:** use the `resample` kernel (windowed sinc) for precision reading, and sinc or parabolic refinement for timing. Use SinWhisky where its error hides under a codec's noise, and its circle as a predictor ([`CODEC_EXPERIMENTS.md`](simulator/CODEC_EXPERIMENTS.md)).
- **Status:** measured; regression risk.

### Pitfall: a window's analysis on the audio thread

- **Symptom:** an equalizer that measures well below real time still glitches in an AudioWorklet.
- **Cause:** the component equalizer fits a whole window when its last sample arrives, so one 128-sample block carries a hop's analysis (15.8 ms against 2.9 ms of audio, stereo).
- **Rule:** run windowed analyses on a worker behind a ring buffer, or spread a hop's work over its blocks; measure the longest block, not the mean.
- **Status:** design rule (the equalizer has no product user yet).

### Pitfall: TCP for the program

- **Symptom:** speakers freeze for seconds when a cell gets busy, although most frames arrive.
- **Cause:** one lost packet is retransmitted after a timeout, and TCP holds every frame behind it.
- **Rule:** send frames as datagrams with sequence numbers and conceal short gaps; use Bluetooth for path diversity ([`PROTOCOL.md` §10.4](docs/PROTOCOL.md#104-hybrid-delivery-internet-and-bluetooth)).
- **Status:** Design rule for the planned transmission (the helper's fan-out is WebSocket today).

### Pitfall: sharing out channels by a simple rule

- **Symptom:** a listener loses the instruments panned to one side, or hears left from the right.
- **Cause:** a listener next to one speaker hears mostly that one. Split by side, most listeners lose a channel. Alternating neighbours mirror about as many as they serve, because a row of speakers shares one image budget (P2P §60.2).
- **Rule:** every speaker plays the whole program and only leans, chosen by the planner at listeners all around it, behind the stage too. Judge a change with `npm run experiment:channels -w projx-simulator`.
- **Status:** Regression risk.

### Pitfall: a control loop that saturates before it has learned

- **Symptom:** a speaker drifts off by milliseconds although its clock estimate is right. Only some runs show it.
- **Cause:** the output's converter ran 1,294 ppm fast, more than the correction limit. A small early clock step pushed the correction to that limit, which froze the drift estimate.
- **Rule:** start from the converter's measured rate and leave the loop only what remains. Test with a far-off converter and a clock step together.
- **Status:** Fixed; regression risk.

### Pitfall: judging delivery by its worst moment

- **Symptom:** a phone falls silent for 30 s after a short stall, though every frame arrives.
- **Cause:** the reported minimum is the slowest 0.5 % of a 30 s window. A 0.2 s stall is enough to push it past the plan, most of all while the app is starting.
- **Rule:** keep a plan that 95 % of the frames still meet, and leave the first second out of the measurement.
- **Status:** Fixed; regression risk.

### Pitfall: solving plans on the thread that sends the music

- **Symptom:** frames arrive up to a second late whenever someone reports, worse with more speakers.
- **Rule:** the helper's planner runs on its worker (`plannerWorker`). A DJ app that plans itself still blocks its main thread.
- **Status:** Fixed in the helper; open for the DJ app's own planner.

### Pitfall: applying a delay change as a jump

- **Symptom:** Clicks, repeated or skipped audio, or neighbours drifting apart when a plan arrives.
- **Rule:** Never write a new delay into the audio path. Verify the plan (`PlanAcceptance`), then retarget the `DelayTrajectory` from the realized state; the callback reads its content rate. Never apply the same delay as both a buffer seek and a resampling ramp.
- **Status:** Regression risk.

### Pitfall: wrong clock domain

- **Symptom:** Drift after sleep, or constant offsets.
- **Safe pattern:** Use only monotonic clocks, convert via `ClockEstimate`, and re-sync after the app returns from the background.
- **Status:** Regression risk.

## Interface Ownership Map

- **DJ app:**
  - Main entry: [`dj-app/src/main/main.ts`](dj-app/src/main/main.ts).
  - IPC channels: [`src/shared/ipc.ts`](dj-app/src/shared/ipc.ts).
  - `window.projxDj`: [`preload.ts`](dj-app/src/preload/preload.ts).
  - AudioWorklet processor `projx-analyzer`: [`analyzer-worklet.ts`](dj-app/src/renderer/audio/analyzer-worklet.ts).
  - Local program encoding: [`program-tap-worklet.ts`](dj-app/src/renderer/audio/program-tap-worklet.ts) writes PCM for the [Opus worker](dj-app/src/renderer/audio/program-encoder-worker.ts). [`program-encoder.ts`](dj-app/src/renderer/audio/program-encoder.ts) connects the tap and publishes packets inside the renderer.
  - Sending the program: [`program-sender.ts`](dj-app/src/renderer/audio/program-sender.ts) over the `program:stream` and frame IPC in [`ipc.ts`](dj-app/src/shared/ipc.ts).
  - Phone playback: `ProgramPlaybackWorker` in [Swift](ios/ProjX/ProgramPlaybackWorker.swift) and [Kotlin](android/app/src/main/java/com/projx/app/ProgramPlaybackWorker.kt) is what `PartyConnection` in each shell starts and feeds. The cores' `ProgramPlayer` does the work.
  - Program datagram codec: [`program-datagram.ts`](dj-app/src/shared/program-datagram.ts), [`ProgramDatagram.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/ProgramDatagram.swift) and [`ProgramDatagram.kt`](android/core/src/main/kotlin/com/projx/core/ProgramDatagram.kt).
  - The `program:stream` IPC in [`ipc.ts`](dj-app/src/shared/ipc.ts) passes encoder metadata to [`PartyService`](dj-app/src/main/party.ts). The helper's [`signaling.ts`](node/src/signaling.ts) sends the resulting `program.stream` message to speakers for `SpeakerSession` to process.
- **DSP WebAssembly exports:** [`dsp/assembly/index.ts`](dsp/assembly/index.ts), wrapped by [`dsp/src/index.ts`](dsp/src/index.ts) (including `equalizeBatch` and `faftBatchValuesWasm`); FAFT on WebGPU in [`dsp/src/gpu.ts`](dsp/src/gpu.ts) (`projx-dsp/gpu`: `FaftGpu.scan`, `rect`, `batchEvaluator`).
- **Simulator:** entry [`simulator/src/main.ts`](simulator/src/main.ts) (`SIM_PORT`, `SIM_HELPER_PORT`, `SIM_SCENE` or `--scene`: `hill`, `festival`, `garden`, `booth`, `countryside`, `plain`, `moving-car`; `SIM_MUSIC` or `--music`); HTTP routes and API in [`simulator/src/server/app.ts`](simulator/src/server/app.ts), including `GET /api/delivery/compare`, `GET /api/listen`, and `POST /api/music/random`, `GET /api/music/local`, and `GET /api/music/audio` (ranges for the local track).
- **Phone apps' simulator link (debug builds):** iOS launch arguments `-ProjXSimulatorURL`/`-ProjXSimulatorDevice`; Android intent extras `projx.simulator.url`/`projx.simulator.device`. The bridge forwards `simulator.listen` and the native players handle `simulator.stopListening` ([`BRIDGE.md` §5](docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only)).
- **Phone apps' live helper link (debug builds):** iOS launch arguments `-ProjXHelperURL`, `-ProjXPartyCode` and `-ProjXStageMs`; Android intent extras `projx.helper.url`, `projx.helper.code` and `projx.helper.stageMs` ([`BRIDGE.md` §6](docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)).
- **Helper embedding:** `HelperServer.sessions()` (an in-process snapshot, never served) and `HelperServer.plannerStatus(code)` (the last `acoustic.status` sent to that session's host, in-process only) in [`node/src/app.ts`](node/src/app.ts).
- **Helper:** HTTP `GET /health` in [`node/src/app.ts`](node/src/app.ts). WebSocket messages in [`node/src/signaling.ts`](node/src/signaling.ts) and [`protocol.ts`](node/src/protocol.ts) include `acoustic.report`, `acoustic.ack`, `acoustic.plan`, private `acoustic.state` and host `acoustic.status` (including optional last-plan `bandGainDb`/`equalized`). `session.joined.datagrams` offers the UDP path of §10.8, `program.fallback` gives it up, and `program.delivery` chooses the bundle size and half. Package exports `./app`, `./config`, `./protocol`, `./spatial`, `./program`, and `./planner-worker`. Env vars `PROJX_PLANNER` and `PROJX_DATAGRAMS` (`on`/`off`).
- **Channels:** `PartyMode.programLayout` in [`src/shared/ipc.ts`](dj-app/src/shared/ipc.ts), `session.created.channelLayouts`, the reports' `channelLayout` and `hostSides`, and the plans' `channelGain` and `channelDelayNanos` ([`PROTOCOL.md` §11](docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned)).
- **DJ app alignment:** `PartyMode.planner`, `PartyMode.djSetLookaheadMs` (0–`MAX_DJ_SET_LOOKAHEAD_MS` 500), `PartyStatus.alignment` and `PartyStatus.djSet` in [`src/shared/ipc.ts`](dj-app/src/shared/ipc.ts); the DJ set's delay line in `AudioEngine.setDjSet` / `rampDjSet`.
- **DJ clock:** `PartyStatus.helperRoundTripNanos` and local `clock:probe` IPC in [`src/shared/ipc.ts`](dj-app/src/shared/ipc.ts), `djNowNanos` in [`party.ts`](dj-app/src/main/party.ts), the TypeScript estimator in [`clock-sync.ts`](dj-app/src/shared/clock-sync.ts), and the hardware mapping in [`output-clock.ts`](dj-app/src/renderer/audio/output-clock.ts).
- **Phone helper control:** [`SpeakerSession.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/SpeakerSession.swift) and [`SpeakerSession.kt`](android/core/src/main/kotlin/com/projx/core/SpeakerSession.kt). The cores consume decoded v0 control frames. `PartyLink` drives the session with `ProgramTransport`, and `PartyConnection` in the shells owns the sockets.
- [`ProgramReceiver.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/ProgramReceiver.swift) and [`ProgramReceiver.kt`](android/core/src/main/kotlin/com/projx/core/ProgramReceiver.kt) accept datagrams for the `ProgramStream` selected by the control session. The transport owns receipt times and repair deadlines. The audio engine owns decoding, current plan and hardware submission.
- [`ProgramRelayBuffer.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/ProgramRelayBuffer.swift) and [`ProgramRelayBuffer.kt`](android/core/src/main/kotlin/com/projx/core/ProgramRelayBuffer.kt) expose held sequences and deadline-gated packet lookup for the planned Bluetooth transport.
- [`ProgramMesh.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/ProgramMesh.swift) and [`ProgramMesh.kt`](android/core/src/main/kotlin/com/projx/core/ProgramMesh.kt) own the per-link inventory and repair policy. The native Bluetooth adapter will handle party binding, message boundaries and sending.
- **iOS entry:** [`ios/ProjX/ProjXApp.swift`](ios/ProjX/ProjXApp.swift).
- **Android launcher:** [`MainActivity.kt`](android/app/src/main/java/com/projx/app/MainActivity.kt).
- **Phone screens (`#/` player, `#/settings`):** [`mobile-ui/www/js/main.js`](mobile-ui/www/js/main.js).
- **Bridge methods:** the `BridgeRouter.handle` switch in [`BridgeRouter.swift`](ios/Packages/ProjXCore/Sources/ProjXCore/BridgeRouter.swift) and [`BridgeRouter.kt`](android/core/src/main/kotlin/com/projx/core/BridgeRouter.kt).

## Build, Run, Test, Debug, and Release

Prerequisites:

- Node.js 24+.
- macOS with Xcode 27+ (license accepted) for iOS.
- Android Studio 2026.1+ with SDK Platform and Build-Tools 36 for Android.
- The Electron binary: `node node_modules/electron/install.js` after `npm ci`, if `node_modules/electron/dist` is missing.

```sh
# JavaScript workspaces (from the repository root)
npm ci
npm run check                       # typecheck + tests across workspaces; verifies the graph-js browser bundle
npm run build:graph -w projx-mobile-ui # regenerate checked-in graph vendor asset after a dependency change
npm run smoke -w projx-dj-app        # headless Electron end-to-end (FAFT on WebGPU included)
npm run package:macos -w projx-dj-app -- --smoke # build the local macOS ZIP and test its extracted app
npm start -w projx-dj-app            # run the DJ app
npm start -w projx-node-helper       # standalone helper on 127.0.0.1:8787
npm start -w projx-simulator         # venue simulator: dashboard 127.0.0.1:8790, helper ws://127.0.0.1:8788/ws
npm run start:festival -w projx-simulator  # the 130-phone festival
npm run start:garden -w projx-simulator    # guests' loudspeakers of every kind
npm run start:booth -w projx-simulator     # four phones next to the DJ on a Bluetooth chain
npm run start:countryside -w projx-simulator  # 400 devices 1.5 km around a centre stage: the relay field
npm run start:plain -w projx-simulator        # 500 speakers within 1 km at every power and volume: level regulation
npm run experiment:countryside -w projx-simulator -- --music ~/Music/track.mp3   # every microphone's capture: simulator/COUNTRYSIDE_EXPERIMENTS.md (macOS, about 11 min)
npm run maps -w projx-simulator -- --music ~/Music/track.mp3   # the maps, with the countryside heard by every microphone
npm run start:garden -w projx-simulator -- --music ~/Music/set.mp3   # and a local track for the Listen panel
npm run results -w projx-simulator   # regenerate simulator/RESULTS.md (about 3 min; checked by the simulator's tests)
npm run maps -w projx-simulator      # regenerate the reference maps in docs/graph (PNG and GIF)
npm run experiment:pcm -w projx-simulator -- --scene garden --pcm <mono f32> --sample-rate 44100 --out <dir>   # simulator/PCM_EXPERIMENTS.md
npm run experiment:calibration-stress -w projx-simulator  # seeded fault, redundancy and leakage comparisons
npm run experiment:passive-calibration -w projx-simulator -- --music ~/Music/track.mp3 --offset 1200  # passive booth timing under capture faults, macOS
npm run experiment:moving-car -w projx-simulator  # continuous motion playout against the PA wavefront
npm run experiment:codec -w projx-simulator -- --out <dir> [--pcm <mono f32> --sample-rate 44100] [--opus]       # simulator/CODEC_EXPERIMENTS.md
npm run experiment:codec-delay -w projx-simulator -- --music ~/Music/track.mp3   # announced Opus pre-skip against decoded lag, macOS (about 2 min)
npm run experiment:phones -w projx-simulator   # simulator/PHONE_EXPERIMENTS.md: speakers heard, room noise, the program as data (about 25 s)
npm run experiment:phones -w projx-simulator -- --music ~/Music/track.mp3 --offset 1200  # booth reconnect with a local excerpt, macOS
npm run experiment:optimization -w projx-simulator # simulator/OPTIMIZATION_EXPERIMENTS.md: joint delay, level, stream and transport comparisons
npm run experiment:channels -w projx-simulator   # simulator/CHANNEL_EXPERIMENTS.md: stereo and surround across the party (about 20 s)
npm run experiment:playback -w projx-simulator -- --music ~/Music/track.mp3 [--live] [--kotlin]   # simulator/PLAYBACK_EXPERIMENTS.md: a phone's whole playback path, macOS (about 4 min)
npm run experiment:transport -w projx-simulator -- --music ~/Music/track.mp3   # simulator/TRANSPORT_EXPERIMENTS.md: the live LAN path, macOS (about 1 min); --mixed for internet and Bluetooth together; --load for a whole party; --serve 120 for the debug apps
npm run experiment:host-sides -w projx-simulator -- --music ~/Music/track.mp3   # simulator/HOST_SIDES_EXPERIMENTS.md: the stage's sides timed from the music, macOS (about 75 s)
npm run experiment:relay-dominance -w projx-simulator # compare fixed leaders and the edge echo guard
npm run experiment:eq-codec -w projx-simulator -- --out <dir> --track ~/Music/track.mp3 [--rust <swl2-reference>]   # simulator/EQ_CODEC_EXPERIMENTS.md (about 6 min)
CARGO_TARGET_DIR="$TMPDIR/swl2-reference" cargo build --release --offline --manifest-path simulator/src/experiments/swl2-reference/Cargo.toml   # sinwhisky.rs's reference tool (needs ../sinwhisky.rs)

# iOS
swift test --package-path ios/Packages/ProjXCore
xcodebuild -project ios/ProjX.xcodeproj -scheme ProjX -destination 'generic/platform=iOS Simulator' build

# Android (from android/)
./gradlew :core:test :app:assembleDebug
```

Verification record:

- **Bundles and shared streams (2026-12-30).** All 519 JavaScript workspace tests passed (helper 120, DSP 75, DJ app 69, mobile UI 51, simulator 204, including the seeded report), and so did the Electron smoke test. Swift passed 153 tests and Kotlin 164, with the playback trial skipped. The iOS app and both Android APKs built, debug and release. With Beethoven through the helper and the iOS app's own code on this Mac's muted output, a phone on a good link took 12.5 datagrams and 107 kbit/s instead of 100 and 145. For 250 speakers the helper's sending thread was busy 11 % of the time instead of 25 %. Over an internet-like network and simulated Bluetooth, two phones sharing the stream took 57 kbit/s each from the helper instead of 127, and a phone whose network failed for 4 s played on through its neighbour, with at most 0.3 s of fading in three runs. Without a neighbour it fell silent for the rest of the trial. The iOS Simulator and Android emulator apps joined a live party on bundles and read "In sync". On an emulator still busy with its first start, Android took 45 s to join and got no plan before the party ended. No Bluetooth radio, physical phone or real Wi-Fi took part, and nobody listened. [Transport experiment](simulator/TRANSPORT_EXPERIMENTS.md)

- **The program over the LAN, from the DJ app to the phones (2026-12-30).** All 515 JavaScript workspace tests passed (helper 117, DSP 75, DJ app 69, mobile UI 51, simulator 203, including the seeded report), and so did the Electron smoke test, whose own speaker joins the party and decodes 100 consecutive frames sent by UDP. Swift passed 140 tests and Kotlin 151, with the playback trial skipped. The iOS app and both Android APKs built, debug and release. Two excerpts of the local Beethoven album went through the DJ encoder, the real helper, five faulty links and the iOS app's own connection and playback code on this Mac's muted output. In the last run every frame arrived in the end, 95 % of windows were within 66–352 µs of their appointments, and the phones that lost their datagrams for 0.4 s or for good faded for about 0.3 s. Earlier runs reached 0.45 ms. With 250 speakers and the planner solving, 1.2 % of frames came over 20 ms late, against 51 % with the planner on the sending thread. The iOS app (iPhone 17 Simulator) and the Android app (Pixel 10 Pro emulator) joined a live party by UDP and played in sync for the 45 s watched, Android with one second of silence at its start. The playback experiment was rerun: the player alone is within 5 µs in 95 % of windows (40 before), and both cores played the same 11,738,248 frames. The trials found seven faults, all fixed. The DJ app itself was tested with the smoke test's speaker, not with the phone apps. No physical phone, no real Wi-Fi, nobody listened. [Transport experiment](simulator/TRANSPORT_EXPERIMENTS.md)

- **Continuous phone playback, and the stage's sides from the music (2026-12-23).** All 498 JavaScript workspace tests passed (helper 104, DSP 75, DJ app 68, mobile UI 51, simulator 200, including the seeded report), and so did the Electron smoke test. Swift passed 124 tests and Kotlin 133. One more Kotlin test, the playback trial, runs only with the experiment's traces. The iOS app and both Android builds succeeded. Two 30 s stereo excerpts of a local Beethoven album went through the DJ encoder, four seeded networks and clocks, and the phones' own playback code. With perfect clocks the music played within 49 µs of its appointment. With 50–400 µs of clock estimate error, 95 % of windows were within 75–459 µs, with no audible seam, and the Kotlin core played the same 11,738,248 frames as Swift. The iOS worker ran for 30 s on this Mac's real output, muted, and the Android worker for 30 s on an emulator, each on one writer. The trials found five faults, all fixed. [Playback experiment](simulator/PLAYBACK_EXPERIMENTS.md) In the simulated festival, 124–130 of 130 phones timed the stage's two stacks from six excerpts, with a median error of 2–3 µs, at most 0.53 ms, and no false report from a silent stage or a mono PA. [Host sides](simulator/HOST_SIDES_EXPERIMENTS.md) No physical phone was used, nothing in the apps starts the workers yet, and nobody listened to the result.

- **Stereo and surround (2026-12-22).** The planner, wire format, both phone cores, both Opus adapters and the DJ app support mono, stereo and 5.1. All 104 helper, 62 DSP, 68 DJ app and 51 mobile UI tests passed, as did all 192 simulator tests, with `RESULTS.md` unchanged. Swift passed 109 tests and Kotlin 118, and both debug apps built. The Electron smoke test encoded mono, stereo and surround at 48 and 44.1 kHz and found every channel within 0.6 samples of the announced delay. In the simulator the planned stereo field left at most 2 % of listeners in front of the stage without a channel, and surround at most 6 %. Stereo was in place for 5–23 % and mirrored for 1–15 %. Phones' times from the two sides were simulated. The updated decoders were compiled and not run, and nobody has listened to the result. [Channel experiment](simulator/CHANNEL_EXPERIMENTS.md)

- **Relay-zone dominance prototype (2026-12-08).** Two seeded runs returned identical festival, countryside and plain comparisons and preserved the reported masking and gain limits. The fixed leaders reduced strong ground echoes by 0.1–0.3 percentage points with a 60 dB near floor. The prototype remains in the simulator. The workspace suites passed across runs, including the seeded report comparison and five new prototype cases. Three existing integration cases failed in the first parallel run and passed in the lower-concurrency rerun. [Relay-zone trial](simulator/AGENTS.md#relay-zone-dominance-trial)

- **Native PCM writers (2026-12-08).** All 100 Swift and 109 Kotlin tests passed, with both debug app builds. The shared writer trace covers overlaps, zero padding, partial writes and elapsed positions. A local Chromium Opus trial decoded through the real adapters with one missing packet. An iOS Simulator render tap matched all 3,528 retained PCM samples and the silence between them at the scheduled frames. The Android emulator's streaming `AudioTrack` advanced past all eight scheduled slots through nonblocking writes, retired after an induced underrun and cleared its replacement on request. The trial exercised hardware-paced writer APIs with synthetic clock and program inputs. Physical audio paths, continuous rate correction and the live worker remain to be validated. [Writer contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)

- **Native Opus decoder adapters (2026-12-08).** All 98 Swift and 107 Kotlin tests passed, and both debug builds succeeded. A local trial passed Chromium Opus packets through each platform adapter and `ProgramReceiver` on the iOS Simulator and Android emulator. Each run checked eight scheduled slots with one gap, including the 312- and 347-sample startup trims for 48 and 44.1 kHz encoder inputs. Apple returned 120 fewer samples on the first raw decode. That prefix matched the reference Opus output at a 120-sample offset, and the adapter accounted for it before applying the rest of the announced pre-skip. Both platforms placed the concealed slot on the same hardware frames. Physical playback and transport still need validation. [Decoder contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)

- **Frame-addressed PCM preparation (2026-12-08).** All 95 Swift, 104 Kotlin and 451 JavaScript tests passed, including the seeded simulator report. The two cores ran the same 16-slot PCM trace, including Opus startup trim, timely concealment, late slots, fades and queue clears. Both debug builds passed. The Electron smoke test validated the upstream 10 ms Opus producer and PA clock. The moving-car reference reproduced a peak timing error of 0.787 ms with zero unavailable samples. Physical output still needs validation with the platform writer. [PCM contract](docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)

- **Native PCM audition (2026-12-05).** The iPhone 17 Simulator and Pixel 10 Pro emulator played, stopped and replayed the garden clip. Each play produced a pair of advancing output timestamps. The iOS diagnostic measured the render timeline and the Android diagnostic read `AudioTrack` presentation timestamps. Both debug builds passed, along with 93 Swift and 102 Kotlin tests. [Audition contract](docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only)

- **Phone and DJ interfaces for real use (2026-12-04).** The phone screen now says what to do in each sync state, confirms leaving, folds its Sound check, hides the code form while joined and validates typed codes. The DJ app warns about a live party with no music input, leads Speakers with a ready count, sorts problem speakers first, moves the topology into Connections, rewrites Setup in plain words and checks it before starting, and gains an application menu, a quit confirmation for a live party and a keep-awake blocker. All 448 JavaScript workspace tests passed (helper 91, DSP 62, DJ app 65, mobile UI 51, simulator 179, including the seeded report), and the Electron smoke test passed with the new status-bar, setup, headline and two-tap leave checks. Both screens were reviewed in the browser pane, the phone at 375 px against the preview party and the DJ app at 1000 px with a stubbed 24-speaker party. The native shells, the menu and the quit dialog were not exercised; the dialog does not run in the smoke test.

- **Measured DJ codec delay (2026-12-04).** The DJ encoder worker measures its own delay at startup and announces it as the Opus pre-skip. In the Electron smoke test an independent tone fed through the worker gave pre-skip 312 at 48 kHz, with a decoded lag of 312.01 samples. At 44.1 kHz it gave pre-skip 347 with a lag of 346.83. Decoders configured with the announced header produced audio aligned with the input within 0.17 samples. The smoke test and all 63 DJ tests passed, including four new codec-delay tests. Phone decoders were not run.

- **Opus codec delay (2026-12-04).** The DJ app's Electron round-tripped three 8 s excerpts of the local Beethoven MP3 through WebCodecs Opus at 64 and 24 kbit/s with the DJ encoder's settings. At 48 kHz the announced 312-sample pre-skip matched the decoded lag within 0.25 samples at 64 kbit/s, for whole streams and decoders that join at packet 300. One 24 kbit/s measurement differed by 1.38 samples with a correlation of 0.964. Decoders configured with the header trimmed the pre-skip, including late joiners. At 44.1 kHz the lag was 346.5–346.9 samples, 0.725 ms more than announced. Swift passed 87 tests and Kotlin 96, including nine shared vectors and the moved deadline and window minimum. All 439 JavaScript workspace tests passed, including the seeded simulator report. The iOS Simulator app and Android debug APK built. Phone decoders and live playback were not exercised. [Codec delay](simulator/CODEC_EXPERIMENTS.md#codec-delay)

- **Lower-rate passive timing and Bluetooth reconnection (2026-12-04).** All 438 JavaScript workspace tests passed, including the seeded simulator report. On two excerpts from the local Beethoven MP3, the 6 kHz pass timed 96 of 96 captures within 1 ms at 65 ms per paired measurement. The 48 kHz pass timed 95 of 96 at 585 ms. The reconnect trial decoded the same program through a 1 s last-hop interruption. Cellular fallback preserved every frame at the planned delay. Mesh-only playback had one dropout and recovered at that delay. Both trials were offline simulator runs. [Timing comparison](simulator/PCM_EXPERIMENTS.md#lower-rate-correlation) · [Reconnect comparison](simulator/PHONE_EXPERIMENTS.md#5-bluetooth-link-loss-and-reconnection)

- **Moving car festival and whisper playback (2026-12-03).** The Electron DJ app hosted 132 speaker phones and the floor reference on the simulator helper, with 125 playing in the delivery model. Both car routes received the 64 kbit/s program within their delivery windows. The real iOS app on iPhone 17 Simulator and Android app on the Pixel emulator started, stopped and replayed the cabin audition. A forced-exclusion booth fixture displayed a 41 dB cut in Android Sound check. The simulator tests verify the program in the listener render, the cut, and silence when delivery misses the appointment. The 430 workspace tests passed, including the seeded report. Vehicle hardware and live native program delivery remain to be tested. [App rehearsal setup](simulator/AGENTS.md#commands)

- **Moving car playback reference (2026-12-02).** The seeded track and a 15-second excerpt of local `hollywood.mp3` produced a 14-second pass at 100 km/h. Peak simulated cabin timing error was 0.787 ms with rate tracking and 418 ms with a fixed delay. Playback stayed at 0.9220–1.0784× with zero unavailable samples. All 5,250 rendered blocks in the MP3 trial took less than their 2.67 ms budget. The 426 existing workspace tests and both new motion tests passed, along with 84 Swift tests, 93 Kotlin tests, the Electron smoke test and both debug builds. Physical devices and vehicle audio routes still need validation. [Moving speaker trial](docs/PROTOCOL.md#moving-speaker-trial)

- **Planner lowering and passive program timing (2026-12-02).** All 426 JavaScript tests passed, including the seeded simulator report. The Electron smoke test passed. The 200-pair planner benchmark preserved all plans and status and reduced median time from 2.77 s to 2.26 s. The seeded plain also matched exactly. Across two excerpts from the local Beethoven MP3, rate correction brought the drifted booth captures from 51 to 70 of 72 arrivals within 1 ms. Two corrected captures missed the arrival, and none of the silent controls detected one. [Passive booth trial](simulator/PCM_EXPERIMENTS.md#passive-program-timing-under-capture-faults)

- **Standalone macOS DJ development app (2026-12-02).** All 59 DJ tests and the source-tree Electron smoke test passed. The Apple silicon archive passed recursive signature checks after extraction and ran the same smoke test outside the checkout with a fresh profile. That test brought up a LAN party, decoded the local Opus stream, and verified renderer isolation. Packaging left the source-tree build intact. Physical audio capture, network permission prompts, and Intel builds still need validation.

- **Noisy Garden Party on both phone apps (2026-12-02).** An iPhone 17 Simulator XCTest started and stopped the venue audition, and a Pixel 10 Pro emulator played it through the native Android bridge. Both apps hid stale Sound check data when the venue stopped and rejoined after a restart. In the seeded music-on and hybrid datagram trial, the simulated PA's 300 ms look-ahead budget raised planned playback from zero to eight of ten phones. All 84 Swift, 93 Kotlin and 424 JavaScript tests passed, including the seeded report. The Electron smoke test and both debug builds passed. Android release packaged with release lint excluded because the lint tools were unavailable offline. [Garden trial setup](simulator/AGENTS.md#commands)

- **Delivery finalization after repair (2026-12-02).** All 84 Swift, 93 Kotlin and 422 JavaScript tests passed, including the seeded simulator report. The Electron smoke test passed, and the iOS Simulator app and Android debug APK built. Tests cover arrivals at the deadline, late arrivals observed before finalization, unmeasurable slots, bounded catch-up and signed sequence exhaustion. The in-memory have-map exchange delivers a repair and verifies a 124 ms window minimum with fixture latencies. The live transport still needs to supply deadlines and publish measured windows.

- **Bluetooth inventory and repair policy (2026-12-02).** Swift passed 82 tests and Kotlin passed 91, including 11 shared wire vectors, a 55-step repair trace and an in-memory exchange that repairs the missing frame in `ProgramReceiver`. The iOS Simulator app and Android debug APK built. Snapshot traffic and repair timing on physical radios remain unmeasured.

- **Bluetooth repair buffer (2026-12-02).** The Swift and Kotlin cores passed 79 and 88 tests respectively. Both ran the 40-step shared trace and passed original datagrams through two in-memory relay hops into `ProgramReceiver`. Git initialized both research submodules at their pinned revisions. Live links and physical-device tests remain planned.

- **Realized PA output timestamps (2026-12-02).** All 422 JavaScript tests passed, including the seeded simulator report. The Electron smoke test matched Chromium's rendered impulses within 0.496 samples at 48 kHz and checked 900 live Opus packets through a 4 ms PA ramp and 25 IPC probes. The Swift and Kotlin core suites passed 77 and 86 tests. The three-seed calibration stress rerun reproduced all seven documented policy totals and the leakage screen. Capture timestamps, acoustic PA latency, and playback on physical phones remain to be measured or implemented.

- **Calibration under saturation and noise (2026-12-02).** All 418 JavaScript tests and the seeded report check passed. Across 72 phone observations per policy, either network route yielded 25 plans within 1 ms with one burst, 45 with a longer pair and 35 with an adaptive retry. The longer pair and retry each admitted one wrong arrival. Strict confirmation yielded 23 accurate plans and zero wrong arrivals. No-announce controls accepted zero candidates, and all 54 slot profiles failed the modeled leakage and clipping screen. These tests were offline, with simulated radios and no native or physical-device runs. [Booth experiment](simulator/PCM_EXPERIMENTS.md#calibration-under-saturation-and-noise)

- **Wind shear and directed ranging (2026-12-02).** The simulator models direct-ray bending, path levels and shadows with optional linear shear. At six downwind listeners the planner's worst mid-band spread fell from 1.908 ms with reciprocal estimates to 0.050 ms with directed observations and ideal clocks. The 130-phone festival spot check found fewer strong late echoes and more strong early copies. All 416 JavaScript tests passed across the workspace check and the simulator rerun. The workspace run verified the seeded report and exposed a booth test race between membership snapshots at the same plan version. All 161 other simulator tests passed on rerun after fixing the assertion. Native and physical-device tests were skipped for this simulator change. [Experiment setup and results](simulator/AGENTS.md#what-it-has-shown-so-far)

- **DJ clock drift and shorter offline calibration signals (2026-12-01).** Passed all 410 workspace tests, including the seeded simulator report, and the Electron smoke test with 901 packet stamps checked across 25 IPC probes. Two 15-minute synthetic clock traces held worst absolute error below 38 µs after 30 s. The fast 99.7 ms announce passed the offline garden experiment with no false detections in silence. The 40 ms pilot resolved the short-path fixtures and missed a formerly measurable 30 m path. The [paired PCM results](simulator/PCM_EXPERIMENTS.md#shorter-announces-2026-12-01) record lower detection coverage and the pre-existing timing outlier in the reference run. No physical acoustic tests were run.

- **Native program receiver (2026-12-01).** Both cores passed a 36-step shared trace from datagram intake through delivery and playout decisions, including repairs after decode, exact deadlines, concealment, fades and clock or plan loss. The focused tests also verify measurement resets and repeated or stale callbacks. Passed 77 Swift core tests, 86 Kotlin core tests, and 90 helper tests. The iOS Simulator and Android debug builds succeeded. The receiver still needs live datagrams, Opus decoding and hardware-clock playback in the phone apps.

- **Program stream announcements (2026-11-30).** The helper and both native cores agree on 18 shared fixtures for the epoch, exact first sequence and mono Opus header. The helper tests cover host authorization, stale epochs, party isolation, and replay after a late join or rejoin. The Electron smoke test sends real encoder configurations on startup and after an input gap, and decodes the PA mix at −29.01 dBFS RMS. All 405 workspace tests passed, including the seeded simulator report, along with 74 Swift tests and 83 Kotlin tests. The iOS Simulator app and Android debug APK built successfully. Physical-device playback and live media transmission remain planned.

- **Program datagrams (2026-11-30):** the DJ writer and both native readers agree on 11 shared byte vectors, including signed clock limits, an unknown version and invalid sizes. The native tests admit only the configured epoch and feed capture and presentation into the delivery estimator and playback deadline respectively. The Electron smoke test decoded real Opus packets after serialization with test timing values, measuring −29.02 dBFS RMS for a 0.05-amplitude tone. All 401 workspace tests passed, including the seeded simulator report, along with 72 Swift tests, 81 Kotlin tests, the iOS Simulator build and the Android debug build.

- **Native acoustic ranging (2026-11-30):** Swift and Kotlin implement two-way phone ranging, one-way PA ranging, self-path latency correction, the coarse-location gate and the output-check comparison. The 38 shared fixtures cover clock offsets, fractional nanoseconds and gate boundaries. The simulator exercises the checks with its rendered probes, including a guest subwoofer whose self-announce is a neighbour's echo. All 398 workspace tests passed, including the seeded simulator report, along with 69 Swift tests, 78 Kotlin tests, the iOS Simulator build and the Android debug build. Probe capture and emission in the apps remain planned.

- **Private speaker planner state (2026-11-30):** helper and host planning send the addressed speaker its own state. The booth integration test verified that a playing speaker goes silent on `late` and resumes at the same plan version. Helper and DJ tests covered private routing, malformed messages and older helpers. All 396 workspace tests passed, along with 66 Swift tests, 75 Kotlin tests, the Electron smoke test, the iOS Simulator build and the Android debug build. The native cores consume the message, and the production WebSocket and bridge wiring remain planned.

- **Native packet ordering and loss recovery (2026-11-30):** both cores buffer and deduplicate packets, measure availability from two clock domains, and choose concealment or fades after the playback deadline check. The shared trace covers 22 packet and playout steps, including recovery and a burst of losses. Another 10 vectors cover arrival-clock conversion and integer boundaries. All 64 Swift and 73 Kotlin tests passed. The iOS Simulator app and Android debug APK built successfully. Transport, Opus decoding and execution of the fade envelopes still need audio-engine integration.

- **Native receiver timing (2026-11-30):** both phone cores measure finalized 10 ms delivery slots and reject decoded frames that miss their calculated local submission deadline. Verified 26 shared delivery and deadline vectors, 60 Swift tests, 69 Kotlin tests, and the iOS Simulator and Android debug builds. These checks exercise the cores directly. Connecting the estimators and deadline checks to the datagram receiver and audio engines remains planned.

- **Selected program accounting and wind timing (2026-11-30):** the live festival test verifies the selected lighter program against the helper's plan, Sound check and listening freezes. Regenerated [`RESULTS.md`](simulator/RESULTS.md) and [`PHONE_EXPERIMENTS.md`](simulator/PHONE_EXPERIMENTS.md). The 5 m/s wind tests found a 4.24 ms one-way error from the reciprocal average at 100 m and 1.61 ms in a rendered 38 m probe pair. All 393 workspace tests passed, including the seeded report check, along with the Electron smoke test, 54 Swift tests, 63 Kotlin tests, the iOS Simulator build and the Android debug build. The radio runs model each program independently, and the wind prototype uses uniform flow with fixed path geometry.

- **Local LAN Opus producer (2026-11-29):** Electron encoded the live PA mix and decoded it at −29.03 dBFS RMS for a 0.05-amplitude tone. The packets kept exact 10 ms spacing on the LAN clock, a 44.1 kHz input gap restarted the decoder configuration at its original sequence, and stopping the PA ended the stream. The smoke test passed with a fresh Electron profile on the default audio route and with Chromium's silent output. All 389 workspace tests passed, including the seeded simulator report. Acoustic presentation timing remains to be measured.

- **Native speaker control (2026-11-29):** Swift and Kotlin joined a loopback helper, estimated its clock, sent a calibration report, acknowledged a plan, and cleared state when the host left. This passed with both helper and host planning. `npm run check` passed all 385 tests, the Electron smoke test passed, and the Swift and Kotlin suites passed 54 and 63 tests. The iOS Simulator and Android debug builds succeeded. Native app connections and booth Wi-Fi measurements remain planned.

- **DJ output and LAN audio clock (2026-11-28):** added PA route selection and mapped the renderer's hardware output timestamp onto the embedded LAN reference. `npm run check` passed 385 tests across all five workspaces, including the seeded simulator results. The Electron smoke test covered route rejection, default recovery, simulated route loss, and the live audio-clock diagnostics. The final smoke run observed 0.03 ms IPC half-RTT. Swift passed 48 core tests and Kotlin passed 57. A separate physical PA interface and acoustic loopback latency still need validation.

- **LAN clock and party lifecycle (2026-11-20):** the embedded helper shares the DJ clock, and the DJ app validates remote RTT replies and clears stale measurements. Swift, Kotlin and TypeScript use one signed-64-bit fixture. Fixed occupied-port recovery, cancelling a pending host connection, discarding ended-party state, and a pending DJ audio output reopening after stop. Root `npm run check` passed in all five workspaces. The final DJ check passed 39 tests, and the Electron smoke test passed, including clock display and output cancellation. Swift passed 48 tests, Kotlin passed 57, and the iOS Simulator and Android debug builds succeeded. Physical devices were not used.

- **Joint sound/delivery optimization (2026-10-10):** added a reproducible 49-case simulator sweep of delay/level settings, stream size and transport on the festival/countryside/plain, with two extra festival network seeds, and four dense festival checks (520 points on each listener ring, 841 ground points). Real Wasm SWC and Electron WebCodecs Opus encode/decode measured on the four-second dance loop. Findings and limitations: [`OPTIMIZATION_NOTES.md`](simulator/OPTIMIZATION_NOTES.md); generated reports alongside it. Simulator typecheck and full suite pass (146 tests), and all five focused experiment tests pass after final changes, including lighter-stream selection. Default scenes, planner and `RESULTS.md` are unchanged. No physical devices, listening by ear, native apps or other workspace test suites were run.

- **Delayed Bluetooth have-maps (2026-10-10):** opt-in simulator forwarding uses receipt knowledge at send time and counts admitted duplicate payloads. Simulator typecheck and full suite pass (141 tests), plus the new live-helper festival/Sound check test separately (1 test); the three focused forwarding tests pass after final edits. `experiment:phones` regenerated the 16 paired comparisons in `PHONE_EXPERIMENTS.md` §4; default `RESULTS.md` remains unchanged. Inventory overhead and a capacity-enforcing packet scheduler remain unmodelled. Native apps, physical radios and other workspace suites were not rerun (no product implementation changed).

- **DJ equalization visibility (2026-10-09):** host status carries optional last-plan six-band gains and a planner-derived `equalized` flag. Both planner modes feed the DJ overview, chips and connection inspector; unsupported bands and band-limited-only mutes do not count, and pending/silent/rejected plans do not count as ready. The inspector now identifies pending wavefront and relay plans as awaiting acknowledgement. Helper checks (86 tests), DJ checks (21 tests), Electron smoke (including the new DOM assertions), local Markdown links and `git diff --check` pass. Native shells and simulator suites were not rerun: phone plans, acceptance and planner calculations are unchanged.

- **The causal field prototyped (2026-10-06):** [`simulator/src/party/causal.ts`](simulator/src/party/causal.ts), P2P §59.7 on top of the relay field's plan, measured in `RESULTS.md` (P2P §59.9): festival strong echoes over the field 27 → 8 %, pre-echoes 9 → 2 %, 3 m from a phone 14 → 7 %, 113 of 130 playing (121); countryside 63 → 33 % and 28 → 13 % on the party ground but 309 of 398 playing (355) and near listeners worse (at 60 dB 81 → 59 %); the plain unchanged at 85 %, 334 of 500 playing (447). Five rules came from building it (compress against the last audible copy with the host's lead cap, audibility at zone edges but timing at microphones, horizons by whole steps, no band ahead of an audible host, fusion within ±30 ms), and §59.6's kernel was corrected (the early side at 30 ms, not 5). `npm run check -w projx-simulator` passes (138 tests, 4 new in `causal.test.ts`); `RESULTS.md` regenerated (only the new section changes). `PHONE_EXPERIMENTS.md` regenerated in the same session and its findings restated. Not done: the prototype in the helper, maps of it, listening by ear.
- **Pre-echoes, audibility by level, directional fronts, and P2P §59 (2026-10-06):** the simulator measures pre-echoes (`preEchoDb`: a copy within 20 / 10 dB more than 20 ms before the loudest arrival) in `RESULTS.md` (the festival's field, the countryside's party ground and groups, the plain's rings and ground) and in three new maps (`festival-echo.png`, `countryside-preecho.png`, `plain-echo.png`); counts the speakers the relay field holds at its ceiling and plateau; leaves a phone's loudspeaker out of a listening point only where its loudest possible copy stays under the ambient noise in a critical band (`skipInaudiblePhones`, replacing `phoneAudibleRangeM`'s 150–300 m, which hid guests' PA tops and subwoofers); draws every speaker's front fading out at its reach in each direction through its pattern and the air; and compares a microphone's capture only with model copies that arrive while it listens. P2P §59 written (proposal), PROTOCOL §10.5 notes the measured pre-echoes (no normative change). `npm run check` passes in every workspace (helper 86, dsp 62, DJ app 20, mobile UI 47, simulator 134 with 6 new tests: the pre-echo metric, the loudness bound on every hill path, the ambient skip, a ring's per-angle alpha, fronts by direction; `RESULTS.md` current). Regenerated: `RESULTS.md` (3 min), the reference maps with `-- --music` (15 s of the local Beethoven album, 14 min) and `COUNTRYSIDE_EXPERIMENTS.md` (11 min; stale since the DJ zone, so its plan states moved too). Checked by hand: on a sample of 286 plain listeners 5 m from a speaker, the ambient floor gives a median band spread of 16.9 dB against 16.5 dB counting every loudspeaker and 19.4 dB with the old 250 m cutoff; zone-edge levels ignore the floor (with it, 20 quiet speakers dropped out of the statistic); the countryside dashboard's field takes about 4 s. Figures that moved with the cutoff are restated in the handbooks, P2P §57–§58 and the README, with the old values in brackets. Not done: the planner of P2P §59.7, wind, listening by ear, the DJ app smoke test, the Swift and Kotlin cores and the phone apps (nothing they use changed). `PHONE_EXPERIMENTS.md`, stale since the DJ zone (2026-10-05), was regenerated in a follow-up: 121–122 of 130 festival phones now play in every offload row (84–89 before), 64 kbit/s still misses fewer frames than 128 kbit/s at every radio capacity (128 kbit/s reaches 7.1 % at 200 kbit/s per radio), and the adaptive ladder now sits between the two fixed streams over datagrams while still beating both over TCP; the findings quoting it are restated.

- **The DJ zone and the equalizer on WebGPU (2026-10-05):** the planner's adaptive DJ set look-ahead, band-limited windows and audible fronts (PROTOCOL §9.4, §10.7) in the helper and the DJ app's fallback; `bandLimited` in reports and plan acceptance in both cores; the DJ app playing the DJ set through its output with the look-ahead (a ramped delay line); the simulator's booth link and band-limited program, the DJ set drawn in every map; `Dsp.equalizeBatch` with WebAssembly and WebGPU evaluators. `npm run check` passes in every workspace (helper 86, dsp 62, DJ app 20, mobile UI 47, simulator 128 with `RESULTS.md` current), the Swift core (46 tests) and the Kotlin core (55), and the DJ app smoke test: the DJ set's ramp to 145 ms scheduled over exactly §9.6's 271.9 s; the equalizer over 10 s of music-like sound, 249–255 ms per second of audio as a stream, bit-identical batched with WebAssembly values, 64.9–67.2 ms/s batched with WebGPU values (their values 12.1–14.4 ms/s against 271–277 on f32 lanes; band levels within 0.000 dB, output within 6.6e-3 of its RMS); a GPU round trip at least 0.28–0.37 ms. `RESULTS.md` and every reference map regenerated (with `-- --music`, the local Beethoven album). Live on the plain with the real DJ app (Electron, driven through its DevTools port: Remote helper, DJ set look-ahead 0.3 s): its DJ set waited 0.22 s, 446–453 speakers ready, 23–24 covered (80–90 before); the iOS app (Debug, iPhone 17 Simulator) on dance-floor phone `n7`, 12 m from the DJ set: in sync, "34 ms after the stage · in step with the stage", the program in 35 ms over the booth link (covered before); the Android app (Debug, Pixel 10 Pro emulator) on `n66`, 75 m out: "218 ms after the stage · as the stage's sound passes · lighter stream", Opus 24 kbit/s in 210 ms. Fixed from the runs: a dance-floor microphone's own loudspeaker read as an early arrival in the capture's listening check (a phone listening while it plays now cancels its own output, as the scene's 25 dB says), a band-limited speaker could end with no band (its gains now restart on its program), a lone audible-front rule at 2 ms let poor clock sync play (now 1 ms), and the Sound check showed the full program's bitrate for a band-limited phone. Not done: pinging the DJ laptop for clock sync (§10.7, proposed only), the booth link and band-limited program on devices, the DJ set's output device and latency, listening by ear, physical devices; the booth Wi-Fi still reads "Internet" in the Sound check (BRIDGE §4 has no route for it).

- **The plain around a modest DJ set, with the DJ app and both phone apps (2026-10-05):** the plain's centre is now the DJ set (100 dB monitors, quieter than a boombox at full: the reference point of propagation, not the loudest speaker; it was a 112 dB rig). `RESULTS.md` (plain section only) and the reference maps regenerated with `-- --music` (15 s of the local Beethoven album; the plain's four maps change, the countryside's move by a pixel or a speaker since the Bluetooth air-time change: 262 of 398 microphones agree in relay zones, was 263). `plain.test.ts` restated for the quieter DJ set (boomboxes now come down only into the dead zone over the party level, 64.3 → 62.4 dB against 60.3; columns must come down too). `npm run check` passes in every workspace (helper 84, dsp 61, DJ app 19, mobile UI 47, simulator 125), the Swift core (44 tests), and Gradle's `:core:test :app:assembleDebug` (52 Kotlin tests, up to date). Live: `npm run start:plain` with the real DJ app (Electron, driven through its DevTools port: Network → Remote helper → Start party): all 500 phones and the floor reference joined its party by reach; it showed 395 ready to play, 80 covered by the DJ set, 24 excluded, 1 waiting, the longest delay 1.50 s, and the topology of 501 peers (in process: 395 playing, 90 late, 15 excluded). The iOS app (Debug, iPhone 17, iOS 27 Simulator, panel attached) on `n43` (984 m out: "In sync", "Playing 11 dB softer", "1.35 s after the stage · relaying", Bluetooth 73 %) and the Android app (Debug, Pixel 10 Pro emulator) on `n31` (a boombox 658 m out: "805 ms after the stage · relaying", 5 dB softer) and `n2` (the dance floor: "the PA covers you here"), through the debug simulator link. Fixed from the run: in a DJ-app party the simulator never saw the helper planner's status, so relaying phones read "in step with the stage" and covered or excluded ones "Tuning in"; the helper now exposes `plannerStatus(code)` in process (tested in `node/test/server.test.ts` and the simulator's DJ-app takeover test). FAFT, the equalizer and the codecs: the DJ app smoke test (FAFT 4095 × 4095 in 139 ms scalar, 94 ms SIMD, 46 ms on f32 lanes, 7.8 ms on WebGPU, within 1.2e-6; the equalizer's batch 0.83 ms on f32 lanes against a 4.05 ms GPU round trip), `experiment:eq-codec` with the track and sinwhisky.rs's native tool (every table's sizes, errors, SNR and LSD as in `EQ_CODEC_EXPERIMENTS.md`; all nine SWL2 streams byte-identical with sinwhisky.rs's), and `experiment:codec --opus` on the dance loop (as in `CODEC_EXPERIMENTS.md`, faster timings; the Beethoven rows need `--pcm` and were not rerun). Not run: listening by ear, physical devices, the phone apps' leave and rejoin (unchanged since 2026-09-27).

- **sinwhisky.rs's FAFT improvements, equalizer and SWL2 (2026-10-05):** the endpoint kernel (values against quadrature on both sides of its guard, peaks identical to the moment form's within 1e-15 rad/sample), the joint tone fit, the component equalizer and SWL2's correction layer in `dsp`, with the experiment [`EQ_CODEC_EXPERIMENTS.md`](simulator/EQ_CODEC_EXPERIMENTS.md). `npm run check -w projx-dsp` passes (61 tests, 19 new), `npm run check` in every workspace (helper 84, dsp 61, DJ app 19, mobile UI 47, simulator 125 with `eq-codec.test.ts`; `RESULTS.md` unchanged), and the DJ app smoke test (FAFT on WebGPU within 1.2e-6 after the endpoint change, the equalizer-sized batch timed on both tiers). SWL2: every stream of the experiment (three excerpts, three tolerances) and the fixtures were byte-identical with sinwhisky.rs's, built from the sibling checkout with `simulator/src/experiments/swl2-reference`. Not run: the phone apps, the Swift and Kotlin cores (nothing they use changed), listening tests.

- **Phone app screenshots (2026-10-03):** six dark-mode screenshots in [`docs/screenshots`](docs/screenshots) and the README's "The phone app", from the iOS app (Debug, iPhone 17, iOS 27 Simulator, live panel attached) and the Android app (Debug, Pixel 10 Pro emulator) on the festival with adaptive bitrate. Fixed from them: Android's WebView stayed light in dark mode (a night `Theme.ProjX`), and a crowded dance floor's graph labels overlapped (the inner ring widens). `npm run check -w projx-mobile-ui` (47 tests) and the DJ app smoke test pass.

- **Adaptive bitrate (2026-10-03):** PROTOCOL §10.6 (Planned) and the simulator's prototype (`network.adaptive`, the dashboard's Bitrate setting). `npm run check` passes in every workspace (simulator 119 tests, three new); `RESULTS.md` is unchanged (one stream is still the scenes' default, and gives the same arithmetic); `PHONE_EXPERIMENTS.md` regenerated with the comparison. Tuned on the festival from the runs: a 95th-percentile delay signal drove every phone to the lowest rung (the busy mast's jitter), and starting at the top cost players; the median and a 64 kbit/s start fixed both. Not run on devices or in the phone apps (nothing native changed).

- **Bluetooth air time in the delivery model (2026-10-03):** each radio gives the mesh `capacityKbps` (700, an assumption); a node's offered load queues its sends and, above capacity, drops the excess. `npm run check` passes in every workspace (simulator 116 tests, one new). `RESULTS.md` regenerated: the festival's freezes move by a hundredth, and the countryside's relay field plays 311 phones (was 313) and 170 guests' loudspeakers (was 171). Not regenerated, so slightly stale: the reference maps in `docs/graph` and `COUNTRYSIDE_EXPERIMENTS.md` (both need the local track used before; its oracle row's states move by two speakers). The iOS app was checked again with the Simulator's live panel attached (the whole Sound check scrolls into view on `f95`).

- **The phone's Sound check and the program as data (2026-10-03):** `npm run check` passes in every workspace (helper 84, dsp 42, DJ app 19, mobile UI 46 with 5 new for `details`, the silent states and the Sound check's formatting, simulator 115 with `ambience.test.ts` and `stream.test.ts`, and the hill and festival end to end checking every sync state and a phone's `details`), and the DJ app smoke test passes (it runs the shared player view). `RESULTS.md` is unchanged; `PHONE_EXPERIMENTS.md` generated (about 25 s). The festival ran live: in the browser pane at 375 px (`f95` relaying, `f37` standing by, `f1` covered; no horizontal overflow, no console errors), in the iOS app (Debug, iPhone 17, iOS 27 Simulator, on `f95`) and in the Android app (Debug, Pixel 10 Pro emulator, on `f37`) through the debug simulator link, which passes `details` through unchanged. With `xcode-select` on the Command Line Tools the build used `DEVELOPER_DIR` and the Simulator's live panel could not attach (it needs `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`); screenshots came from `simctl io`. The Swift and Kotlin cores were not rerun (nothing in them changed).

- **Level regulation, 500 speakers on a plain, FAFT, and fading fronts (2026-10-02):** `npm run check` passes in every workspace (helper 84 tests, 6 new for level regulation and `bandLevelDb`; dsp 42, 6 new for FAFT; DJ app 19; mobile UI 41; simulator 108, with `plain.test.ts` and `pilot.test.ts`), the Kotlin core passes (52 tests, `bandLevelDb` encoding and range), and the DJ app smoke test passes with FAFT on WebGPU (Apple Metal 3: within 1.2e-6 of the WebAssembly f64 reference; scan of 4095 × 4095 in 195 ms scalar, 126 ms SIMD, 6–11 ms GPU). The Swift core passes (44 tests, `bandLevelDb` encoding); while the maps rendered in the background, `swift test` twice failed to load the Swift Testing macro plugin (`TestingMacros` not found) and passed again on an idle machine. `RESULTS.md` regenerated (new: the plain; the hill gains an aligned microphone, the garden's guests are regulated, the countryside's 313 players are mostly lowered), the reference maps regenerated with `-- --music` (15 s of the local Beethoven album; new: the plain's level, bands, volume and fronts; every GIF's fronts fade at their reach; the GIF palette weights colours by √count), and `COUNTRYSIDE_EXPERIMENTS.md` regenerated (listening agreement in relay zones 42–72 %). Not measured by ear; the phone apps were not run (nothing they execute changed; their cores only gained the optional report field).

- **The countryside around a centre stage, heard by every microphone (2026-09-28):** `npm run check` passes in every workspace (helper 78 tests, 4 new for the solver and planner; dsp 36; DJ app 19; mobile UI 41; simulator 102, `countryside.test.ts` rewritten with a capture test), and the DJ app smoke test passes. `RESULTS.md` regenerated (the countryside rewritten; the festival moves slightly: 129 of 130 play with ideal delivery). `npm run experiment:countryside` and `npm run maps -- --music` ran with 15 s of a local Beethoven album at 1 200 s (about 10 min each): [`COUNTRYSIDE_EXPERIMENTS.md`](simulator/COUNTRYSIDE_EXPERIMENTS.md) and the countryside maps, including what every microphone heard and the fronts until they fade. The countryside ran live through the embedded helper (`npm run start:countryside`): all 398 phones joined, 314 plans acknowledged (199 relaying), the dashboard loaded in the browser pane. Fixed from the runs: the planner needed over ten minutes for one 400-member plan (now about 4 s: microphone points eliminated, warm starts, parallel lowering); a fixed budget of 8 exclusions left 85 speakers incoherent (now a tenth of the component); the embedded helper's 256-member session cap cut the party at 255; a helper connection timing out during a long solve killed the simulator (now retried); the scene generator could strand a crowd out of reach (now asserted). Not measured by ear; the phone apps and the Swift and Kotlin cores were not run (nothing they execute changed).

- **The relay field and the 3 km countryside (2026-09-28):** `npm run check` passes in every workspace (helper 74 tests, 8 new for P2P §57; dsp 36; DJ app 19; mobile UI 41; simulator 101, with `countryside.test.ts`), the Swift core (43 tests, `hostInaudible`) and the Kotlin core pass, and the DJ app smoke test passes. `RESULTS.md` and the reference maps regenerated (new: the countryside's local now, its relief beyond the ridge, who plays, echoes, and its sound fronts). The countryside ran live through the embedded helper (`npm run start:countryside`): all 198 phones joined by reach, 158 play and acknowledged their plans (100 relaying), the longest delay 1.5 s, a phone 2.5 km out relaying at 0.61 s where the PA's wavefront would need 7.4 s and its screen reading "In sync"; the dashboard was checked in the browser pane (no errors beyond the expected 404 for a missing local track). Fixed from the runs: an undelivered phone pinned its relay zone at 3 s; a zero-weight row made a far zone look connected to the PA; a lowered speaker timed only upstream was planned at 0 ms (now `late`); the countryside's reach (400 m) left the valley beyond the riverside unjoined (now 500 m). Not measured by ear; the phone apps were not run (nothing they execute changed beyond the optional report field, which they do not send yet).

- **SinWhisky and the SWC codec (2026-09-27):**
  - `npm run check` passes for `dsp` (36 tests, 15 new: SinWhisky 7, SWC 8) and the simulator (98, with `codec.test.ts`). The DJ app smoke test passes with the larger module (about 32 KB, about 180 KB more static memory per instance).
  - The codec experiment ran on the dance loop and a Beethoven excerpt with Opus through WebCodecs. Its tables are in [`simulator/CODEC_EXPERIMENTS.md`](simulator/CODEC_EXPERIMENTS.md).
  - The SinWhisky kernel reproduces the white paper's page-8 example to 4·10⁻⁶.
  - The phone apps were not run; nothing they use changed.

- **Four phone apps on the booth's Bluetooth mesh (2026-09-27):** `npm run check -w projx-simulator` passes (94 tests, with `booth.test.ts`). The booth scene ran with two iOS apps (iPhone 17 on `b1`, iPhone Air on `b3`; Debug, iOS 27 Simulator) and two Android apps (two read-only Pixel 10 Pro emulators on `b2` and `b4`, Android 17), every one joined and reading "covered". The mesh formed the laptop → `b1`/`b2` → `b3` → `b4` chain; `b3` leaving from its screen cut `b4` off Bluetooth (bound 154 → 237 ms), and reconnecting restored it. The exchange is the simulator's delivery model: neither app has a Bluetooth stack, and the iOS Simulator has no Bluetooth. Fixed from the run: the simulator's delivery view stayed `waiting` when every phone was `late` (no plan, so no version bump).

- **The appointment field and equalization (2026-09-27):** the helper planner follows P2P §56 (energy weights, echo guards, per-band equalization of intruders, silent speakers, waiting far groups, direction-aware wavefronts); 65 helper tests, 19 DJ app tests, 92 simulator tests, the Swift (42) and Kotlin cores unchanged and passing. `RESULTS.md` and the reference maps regenerated (new: the appointment field of the hill and the garden). Whole-field comparison against the first slice: the garden's strong echoes 69 % → 12 % (five guests playing, three with band cuts; PA alone 8 %), the festival's 11 % → 10 % (63 of 130 phones playing, 65 before), the hill unchanged (41 %: its echoes fall where no microphone listens).

- **Complete simulation with a local track (2026-09-27):** `npm run check` passes in every workspace (helper 58, dsp 21, DJ app 19, mobile UI 41, simulator 92 tests), the Swift core (42 tests, 9 suites) and the Kotlin core pass, and the DJ app smoke test passes. The garden, hill and festival ran live together (the garden and hill with a 97-minute local Beethoven MP3 for the Listen panel); their rounds, plans and delivery match `simulator/RESULTS.md`. The PCM experiment on two 60 s excerpts of the same track reproduced `PCM_EXPERIMENTS.md` exactly (garden 13/17/0, hill 13/14/0 of 144 arrivals, no wrong arrival, no detection without announces). The iOS app (Debug, iPhone 17, iOS 27 Simulator) drove the garden's `g5` and the Android app (Pixel 10 Pro emulator, Android 17) its `g6` through the debug link: leave and rejoin were re-planned. New reference maps in [`docs/graph`](docs/graph/README.md) (`npm run maps`), checked in a browser (the GIFs decode and loop).

- **UI improvements (2026-09-27):** 41 mobile tests, 19 DJ tests and all DJ TypeScript checks pass. The Electron smoke test passes with immediate cached mobile rendering, code-field reveal, two-line graph labels and the 130-speaker overview/list lifecycle. Browser review at 375 px (joined phone, 131 speakers, six nearby peers; Settings/back and code reveal) and 900 px (DJ, 130 speaker states) passes without horizontal overflow. The native shells were not rerun for these shared UI changes.

- **Hearing the simulator:** `npm run check -w projx-simulator` passes (81 tests, with `auralize.test.ts`, the listening and music routes, and local-track ranges). In a browser preview of the garden, the Listen panel streamed a 97-minute local MP3 (`--music`: preselected, jumped to a random point, playing in real time) and loaded random Apple Music previews through the simulator, played them, and moved the listener on a map click; an offline render of the same graph gave −12 dBFS RMS at the dance floor. Listening by ear was not possible in the preview pane; try it in a desktop browser.

- **Guests' loudspeakers and both phone apps in use:** `npm run check -w projx-simulator` passes (72 tests, with `speakers.test.ts`), `RESULTS.md` regenerated (garden and sweep sections; the hill and festival figures unchanged), `npm run check -w projx-mobile-ui` passes. The garden dashboard was checked in a browser preview (coverage wedges, route details, no console errors). Both apps were rebuilt and used by hand against the simulator: iOS (xcodebuild Debug, iPhone 17, iOS 27 Simulator) and Android (`assembleDebug`, Pixel 10 Pro emulator, Android 17), on hill and garden phones: auto-join, in sync, leave, pick and connect, settings and back, the party-code error, and the late/excluded states. Fixed from that use: Android's page under the status bar (a WebView ignores its own padding; a container takes the insets) and under the keyboard (IME insets), iOS's white safe areas and bounce (the page's background painted behind the web view), the raw helper error for an unknown party code, and a 39 px back link. `./gradlew :app:lintDebug` ran for the first time: 11 warnings, none an error (see [`android/AGENTS.md`](android/AGENTS.md)).

- **Graph UI integration:** mobile graph/discovery tests and DJ typechecks/tests pass; Electron smoke covers the projX DJ Set title, complete 200-peer rendering, selection, focus, peer removal, anonymous mobile previews and private joined details cleared on leave. Browser review at 375 px (mobile) and 900 px (DJ) has no horizontal overflow. iOS/Android bridge fixtures show the unavailable discovery state without demo data. Native shells were not run for this UI change.

- **Generated results (2026-09-26):** [`simulator/RESULTS.md`](simulator/RESULTS.md) now records the hill's round, plans and spreads, and the festival's players by distance and area and every delivery mode; the handbooks quote it, and `results.test.ts` fails when it is stale. Fixes from the runs: late phones read `covered` (BRIDGE §4, mobile UI, simulator), followers are no longer offered a wavefront plan, `ideal` delivery puts no phone on a cell, and `/api/state` dropped from 418 KB to about 200 KB on the festival. `npm run check` passes in every workspace.
- **§10 and festival scale (2026-09-26):** helper, simulator, and DJ app checks pass, with the new planner rules, the delivery model, and the 130-phone festival end to end through the helper. The festival dashboard was checked in a browser preview (delivery summary, comparison table, cells, no console errors). Swift core tests (9 suites) and Kotlin core tests pass; the Android debug and release APKs build (INTERNET in debug only); the iOS app sources typecheck in Debug and Release with `swiftc`. **First run of both phone apps:** the iOS app (xcodebuild Debug, iPhone 17, iOS 27 Simulator) and the Android app (`installDebug`, Pixel 10 Pro emulator, Android 17) each drove a festival phone through the debug simulator link: iOS a far phone shown "In sync" on the wavefront (1.40 s, 480 m), Android a dance-floor phone shown "Tuning in to the room…" (late, 27 m). `party.leave` and `party.join` went through the link on both, and the rejoined phones were re-planned (iOS 1 399.2 ms against a true 1 399.6 ms). App Transport Security did not block `http://127.0.0.1`. Two issues seen: on Android 17 the status bar overlaps the page top, and a late phone's screen reads the same as one still calibrating (bridge sync states have no late state).
- **JavaScript workspaces:** root `npm run check` passes (helper, dsp, dj-app, mobile-ui, simulator), including the §9 planner end to end over WebSocket in both planner modes.
- **Simulator:** `npm run check -w projx-simulator` passes (64 tests, including the 130-phone festival and §10 delivery; §9 end to end in both weightings and the phone peer-map privacy projection). Checked in a browser preview: the dashboard with structures, loudspeaker axes and Bluetooth speakers, plans, weights and output checks, following the flow live, the tone map and "Where §9 aligned", the simulated phones' real UI ("In sync" once a plan is accepted or while following), and auto-joining. The DJ app's booth takeover is covered by an automated test with a fake host; the Electron app itself was not driven against the simulator.
- **DSP:** `npm run check -w projx-dsp` passes, including the resampler.
- **UIs in a browser preview:** the mobile player flow (locate, auto-join, sync states, leave, settings) at 375 px, and the DJ booth layout at 1280 and 900 px with a stubbed `projxDj` (test tone meters, spectrum, two-click stop).
- **DJ app smoke test (Electron 44.4.5, macOS arm64):** passes. Tone analysis matches −6.02 / −9.03 dBFS, the LAN party goes live with the embedded helper as planner, and `crossOriginIsolated` is true. The booth layout with speaker alignment chips was checked at 1280 and 900 px with a stubbed `projxDj`.
- **iOS:** `swift test` passes (9 suites). `xcodebuild` builds the app for the iOS Simulator.
- **Android:** the Gradle build and tests pass.
- **Not yet run:** either phone app on a physical device. The DJ app on Windows or Linux.

Graph UI: `@guinetik/graph-js` 0.0.5 is bundled locally in `mobile-ui/www/js/vendor` with its licenses and shared with the DJ app via `projx-mobile-ui/network-graph`. The mobile `check` command verifies reproducibility. No CDN or new permissions are needed; upstream persistent logging is disabled. The optional joined peer-map prototype is documented in BRIDGE §4 without changing native bridge v1.

Network use: dependency installation (npm registry, Gradle and Maven repositories), the Electron binary download from GitHub releases, and the simulator's listening panel, which fetches a random Apple Music preview (the public iTunes Search API and `*.apple.com`) only when asked, keeping it in memory. The macOS development packager uses the installed Electron runtime and signs locally.

## Test Ownership Map

| Contract | Tests |
| --- | --- |
| Clock sync, acoustics, alignment, scheduling, bridge routing, band controls, delay transitions, plan acceptance | Swift [`ProjXCoreTests/`](ios/Packages/ProjXCore/Tests/ProjXCoreTests) ⇄ Kotlin [`core/src/test/`](android/core/src/test/kotlin/com/projx/core) (mirrored names) |
| Acoustic ranging, location gate and output-latency selection | [Ranging vectors](docs/acoustic-ranging-vectors.tsv), [calibration checks](docs/calibration-check-vectors.tsv), the native `AcousticRanging` suites and [simulator estimator tests](simulator/test/estimate.test.ts) |
| Simulator external-aperture fit, directional ambiguity and omnidirectional control, plus the reflected guest-speaker sweep | [Output check tests](simulator/test/sounding.test.ts) and [speaker sweep tests](simulator/test/speakers.test.ts) |
| Clock vector parity, embedded LAN reference, remote probe validation and expiry, party startup and disconnect | [Shared vectors](docs/clock-sync-vectors.tsv), the Swift and Kotlin clock suites, [`clock-sync.test.ts`](dj-app/test/clock-sync.test.ts), and [`party.test.ts`](dj-app/test/party.test.ts) |
| Speaker join and teardown, rebased probes and clock freshness, report capability checks and plan acknowledgements | [`SpeakerSessionTests.swift`](ios/Packages/ProjXCore/Tests/ProjXCoreTests/SpeakerSessionTests.swift) ⇄ [`SpeakerSessionTest.kt`](android/core/src/test/kotlin/com/projx/core/SpeakerSessionTest.kt) |
| Private planner state, authorization, legacy helper support and playback gating | Both `SpeakerSession` suites, [helper server tests](node/test/server.test.ts), [DJ party tests](dj-app/test/party.test.ts), and [simulator booth tests](simulator/test/booth.test.ts) |
| DJ hardware clock mapping, long-set drift, anchor expiry, PA routing and realized look-ahead through clock refreshes | [Clock tests](dj-app/test/output-clock.test.ts), [delay tests](dj-app/test/dj-set-delay.test.ts), and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| Shorter offline recognition signals and motion pilot | [PCM tests](simulator/test/program.test.ts) and [frequency-pilot tests](simulator/test/pilot.test.ts) |
| Seeded capture faults, network descriptor deadlines, retry agreement and leakage screening | [Calibration stress tests](simulator/test/calibration-stress.test.ts) |
| Passive program timing at 48 and 6 kHz, capture timestamp rate estimation and silent controls | [Passive calibration tests](simulator/test/passive-calibration.test.ts) |
| Passive capture rate parity and hardware frame projection from a playback appointment | [Capture clock vectors](docs/capture-clock-vectors.tsv), [output clock vectors](docs/output-clock-vectors.tsv), both `CaptureClock` and `PlaybackSchedule` suites, and the simulator's passive calibration tests |
| Sound check room noise from one recording, band leakage, masking and clipping | [Ambience tests](simulator/test/ambience.test.ts) |
| Moving car PCM timing, monotonic cursor, rate continuity, stale observations, silent recovery, and helper-backed native audition payload | [Moving car tests](simulator/test/moving-car.test.ts) |
| Whisper playback after planner exclusion, rendered levels, the delivery gate and relay ceiling | [Booth tests](simulator/test/booth.test.ts) and [hill alignment tests](simulator/test/alignment.test.ts) |
| Local Opus program sequencing, gaps, PA clock tags and decoded level | [`program-buffer.test.ts`](dj-app/test/program-buffer.test.ts), `output-clock.test.ts`, and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| Program datagram bytes, field validation, epoch admission and clock use | [Shared byte vectors](docs/program-datagram-vectors.tsv), [DJ codec tests](dj-app/test/program-datagram.test.ts), both native `ProgramDatagram` suites, and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| Reliable program announcements, permissions, late joins and epoch resets | [Shared stream vectors](docs/program-stream-vectors.tsv), both native `ProgramDatagram` and `SpeakerSession` suites, [helper tests](node/test/server.test.ts), [DJ party tests](dj-app/test/party.test.ts), and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| Codec delay from the announced pre-skip, its deadline shift and window minimum | [Shared codec-delay vectors](docs/codec-delay-vectors.tsv), both native `ProgramDatagram` and `ProgramReceiver` suites, and the [codec-delay bench test](simulator/test/codec.test.ts) |
| The DJ encoder's measured pre-skip at 48 and 44.1 kHz | [`codec-delay.test.ts`](dj-app/test/codec-delay.test.ts) and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| The LAN program path: wire bytes, cookies, expiry, fallback, repair budget, the planner worker and its replacement | [Wire vectors](docs/datagram-path-vectors.tsv), [`node/test/datagrams.test.ts`](node/test/datagrams.test.ts), both `ProgramTransport` suites with the [repair trace](docs/program-repair-vectors.tsv), and the [Electron smoke test](dj-app/src/renderer/smoke.ts) |
| Bundles: bytes, sizes, halves, repairs, arrival times | [Bundle vectors](docs/program-bundle-vectors.tsv) in [`node/test/datagrams.test.ts`](node/test/datagrams.test.ts) and both `ProgramTransport` suites |
| Sharing with a neighbour: pairing, halves, a cut-off neighbour, lost and slow links, the reported minimum | [Standing vectors](docs/neighbour-standing-vectors.tsv), both `NeighbourExchange` and `PartyLink` suites, and the [mixed trial](simulator/TRANSPORT_EXPERIMENTS.md#internet-and-bluetooth-together) |
| A speaker's party connection: effects, delivery reports, the bridge's `joined`, launch settings; Android's WebSocket client | Both `PartyLink` suites and [`HelperSocketTest.kt`](android/core/src/test/kotlin/com/projx/core/HelperSocketTest.kt) |
| Speaker clock drift | [Shared drift vectors](docs/clock-drift-vectors.tsv) and both `ClockDriftEstimator` suites |
| The live path with music, faulty links and a whole party's load | [Transport experiment](simulator/TRANSPORT_EXPERIMENTS.md) and its [link tests](simulator/test/transport.test.ts) |
| Receiver deadline admission and rolling delivery bounds | [Playback vectors](docs/playback-schedule-vectors.tsv), [delivery vectors](docs/delivery-window-vectors.tsv), and both native cores' `PlaybackSchedule` and `DeliveryWindowEstimator` suites |
| Receiver packet ordering, gap decisions and arrival clock conversion | [Playout trace](docs/program-playback-vectors.tsv), [availability vectors](docs/frame-availability-vectors.tsv), and both native cores' `ProgramFrameBuffer` and `DeliveryWindowEstimator` suites |
| Integrated receive path, repair deadline boundaries, bounded catch-up, delivery resets and stale decode callbacks | [Shared receiver trace](docs/program-receiver-vectors.tsv), [`ProgramReceiverTests.swift`](ios/Packages/ProjXCore/Tests/ProjXCoreTests/ProgramReceiverTests.swift), and [`ProgramReceiverTest.kt`](android/core/src/test/kotlin/com/projx/core/ProgramReceiverTest.kt) |
| Hardware-framed decode decisions, output reset and continued delivery measurement | [Shared output trace](docs/program-output-vectors.tsv) and the two `ProgramReceiver` suites |
| PCM placement including pre-skip, appointed concealment, fades and queue clears | [Shared PCM trace](docs/program-pcm-output-vectors.tsv) and the two `ProgramReceiver` suites |
| PCM queue overlap, short writes, elapsed frames and ring wraparound | [Shared queue trace](docs/program-pcm-queue-vectors.tsv) and the two `ProgramPcmQueue` suites |
| Opus packet duration, local concealment framing and decoder startup trim | [Shared Opus vectors](docs/program-opus-vectors.tsv) and the two `ProgramOpusDecoderState` suites |
| Continuous playback, band filter, output clock rate | [Renderer trace](docs/program-renderer-vectors.tsv) and [band filter vectors](docs/band-equalizer-vectors.tsv) in both `ProgramRenderer` and `ProgramPlayer` suites, the `dsp` [bank tests](dsp/test/bank.test.ts), and the [playback experiment](simulator/PLAYBACK_EXPERIMENTS.md) with its [measurement tests](simulator/test/playback.test.ts) |
| The stage's two sides timed from a stereo program, with silent and mono controls | [Kernel tests](dsp/test/sides.test.ts) and [festival tests](simulator/test/host-sides.test.ts) |
| Relay deduplication, repair deadlines, signed limits, retirement, and delivery through two in-memory hops | [Shared relay trace](docs/program-relay-vectors.tsv), [`ProgramRelayBufferTests.swift`](ios/Packages/ProjXCore/Tests/ProjXCoreTests/ProgramRelayBufferTests.swift), and [`ProgramRelayBufferTest.kt`](android/core/src/test/kotlin/com/projx/core/ProgramRelayBufferTest.kt) |
| Have-map framing, stale inventory, backpressure, per-link repair limits and delivery measurement after an in-memory mesh repair | [Shared wire vectors](docs/program-have-map-vectors.tsv), [shared mesh trace](docs/program-mesh-vectors.tsv), both `ProgramHaveMap` suites and both `ProgramRelayBuffer` suites |
| Simulator band-limited delivery accounting, periodic inventory airtime, reconnect and helper-backed Sound check | [`delivery.test.ts`](simulator/test/delivery.test.ts), [`stream.test.ts`](simulator/test/stream.test.ts), and [`festival.test.ts`](simulator/test/festival.test.ts) |
| Wind shear, refraction, rendered two-way ranging bias and directed estimates under clock residuals | [`world.test.ts`](simulator/test/world.test.ts) and [`calibration.test.ts`](simulator/test/calibration.test.ts) |
| Spatial alignment in TypeScript (§9 vectors, solver, planner, messages, the relay field and lowering of P2P §57, level regulation of P2P §58) | [`node/test/spatial.test.ts`](node/test/spatial.test.ts), with the same vectors as the Swift and Kotlin suites |
| Stereo and surround: safe mixes, places, the channel field, payload framing, the mixer, and what listeners hear | [Channel mixes](docs/channel-mix-vectors.tsv), [payloads](docs/surround-payload-vectors.tsv) and the [mixer trace](docs/channel-mixer-vectors.tsv) in both `ChannelMix` suites, [helper channel tests](node/test/channels.test.ts), [DJ party tests](dj-app/test/party.test.ts), the [Electron smoke test](dj-app/src/renderer/smoke.ts) and the [simulator's channel tests](simulator/test/channels.test.ts) |
| Experimental relay zone leaders, coverage floors, mask preservation and abstention on uncertain timing | [Dominance tests](simulator/test/relay-dominance.test.ts) and the [seeded trial](simulator/AGENTS.md#relay-zone-dominance-trial) |
| Phone bridge client, player discovery logic (sync states, `details`), graph model, formatting (the Sound check) | [`mobile-ui/test/`](mobile-ui/test) |
| Helper protocol, sessions, config, planning, end to end | [`node/test/`](node/test) |
| FFT calibration and parity, meter, probe cross-correlation, resampling, SinWhisky (the paper's example, reference parity), the SWC codec (lockstep, frame independence, loss, untrusted packets), FAFT (the curve, quadrature parity on both sides of the endpoint guard, SIMD and f32 parity, tones and peaks, validation), the tone fit (against a dense least-squares fit by quadrature, the residual bound, refinement, banded against dense), the component equalizer (exact completeness, block and channel independence, selectivity, gains, the zero-phase response), SWL2 (sinwhisky.rs's streams decoded and re-encoded byte for byte, tolerances, key segments, corrupt input) | [`dsp/test/`](dsp/test) |
| FAFT on WebGPU against WebAssembly, with timings; the equalizer batched with WebAssembly values (bit-identical to the stream) and WebGPU values (band levels, timings); the DJ set's delay line and ramp | the DJ app smoke test |
| Simulator physics (terrain, structures, ground, devices, directivity, the loudest possible copy and the ambient floor), what a listener hears (echoes and pre-echoes), the causal field's planner (prototype), estimators, announces and Doppler detection, the output check, calibration accuracy, speaker weights, the §9 loop end to end, reach rule, server and bridge, §10 delivery and the 130-phone festival, guests' loudspeakers (apertures, placements, the sweep against the PA, the garden's routes), the booth's Bluetooth chain, the countryside and the relay field (400 devices over 1.5 km), every microphone's capture (the PA timed from the program, listening back, the silent control), the plain and level regulation (500 speakers, regulation moving no delay, never louder, the loud brought down at their zone edges, the bands' spread), the frequency pilot (speeds from one FAFT reading, no false pilot, as good as the rate search), a phone's room noise (ambience) and sound check, causal have-map suppression and duplicate payload accounting, the program as data (real SWC packets, concealment, bitrate against cell load, Bluetooth air time), the codec experiment's bench, the generated [`RESULTS.md`](simulator/RESULTS.md) being current, the reference maps' PNG and GIF encoders, speakers' fronts reaching by direction through their pattern | [`simulator/test/`](simulator/test) |
| Debug simulator link, audible venue clip and connection loss | `SimulatorLinkTests.swift` ⇄ `SimulatorLinkTest.kt`, [booth tests](simulator/test/booth.test.ts), [party-source tests](mobile-ui/test/party.test.js) |
| Canonical simulator WAV and signed PCM bytes | `SimulatorLinkTests.swift` ⇄ `SimulatorLinkTest.kt` |
| DJ party service (both planner modes, the DJ set's look-ahead), app:// protocol and security headers, speaker-state overview and equalization display | [`dj-app/test/`](dj-app/test), including [`speaker-overview.test.ts`](dj-app/test/speaker-overview.test.ts) |
| DJ app end to end (worklet + WebAssembly + party + isolation + shared graph/mobile DOM interactions) | [`dj-app/src/renderer/smoke.ts`](dj-app/src/renderer/smoke.ts) via `npm run smoke -w projx-dj-app` |
| macOS archive round trip, nested code signatures, and packaged DJ app startup | [`dj-app/scripts/package-macos.mjs`](dj-app/scripts/package-macos.mjs) via `npm run package:macos -w projx-dj-app -- --smoke` |

Known test gaps:

- No full UI regression suite; the Electron smoke test covers shared graph interactions and the DJ network panel.
- No phone WebView-host tests.
- The §3 alignment examples are still duplicated in language-specific tests.
- No CI.

## Data, Security, Privacy, and Compatibility Boundaries

- **Persistence:** none anywhere.
- **The simulator's outbound request:** its listening panel fetches Apple Music previews on request (Apple hosts only, no redirects, no user data); nothing is stored on disk. Product code makes no such request.
- **Secrets:** none exist. Signing material and `.env` files MUST NOT be committed.
- **Sensors:** see the privacy principle. Calibration microphone audio and precise location never leave the device. Only derived values do.
- **Untrusted input:** bridge calls, IPC arguments, helper frames, and everything received from peers are validated before use.
- **Alignment reports:** propagation times between peer ids, uncertainties, capabilities, and per-band levels at the reporter's point only; never audio, coordinates, or maps. Many pairwise times constrain relative geometry, so the helper keeps them in memory for the session only.
- **The stage's sides:** `hostSides` gives two propagation times, which place a member relative to the stage. The planner uses the places during a solve and neither stores nor sends them.
- **Speaker state:** each speaker receives only its own state. The helper checks the sender is the session host for host-planned updates and validates and strips the forwarded body. Other members' states and the full alignment status stay on the host path.
- **Compatibility:**
  - Helper frames carry `"v": 0`, and a breaking change bumps it.
  - The bridge reports its version through `app.info`.
  - The phone web UI ships with its native shell.
  - The DJ app and the phone apps may run different versions, so they MUST negotiate through the protocol version.
- **DJ audio output:** output device IDs and hardware timing diagnostics stay in the DJ app. The local clock IPC returns two monotonic timestamps to the bundled renderer. Output selection uses the browser's available devices under the existing permissions.
- **DJ local encoder:** the shared PCM buffer and Opus packets stay in the renderer and its dedicated worker. The tap uses the same DJ-selected sources as the PA mix.
- **Program datagrams:** the header carries only an epoch scoped to the program, a sequence and two reference-clock positions. Native readers reject invalid sizes and framing. The helper retains only the latest epoch's decoder metadata in the session; media payloads stay out of the announcement path.
- **Bluetooth have-maps:** snapshots carry an epoch and frame inventory. Link identifiers and receipt times stay local. The transport binds each link to the joined party before the mesh core accepts inventory.
- **Debug-only permission:** Android debug builds declare `INTERNET` for the simulator link (cleartext HTTP to the development machine only) and the live helper link (private IPv4 addresses only). The iOS Debug configuration has `NSLocalNetworkUsageDescription`. Release builds declare neither.
- **Program on the LAN:** the program's datagrams are not encrypted, so anyone on the same Wi-Fi can listen. A speaker's token travels over the unencrypted control connection.
- **Neighbours:** a standing carries the epoch and a rank drawn at random for each connection. A neighbour's frames are not authenticated yet, so an adapter must link only members of the party.
- **Venue audition:** debug builds play a bounded, synthesized recording from the venue simulator on explicit request. The clip stays in memory. It contains the simulated program and noise and uses no device microphone or location data.
- **Planned permissions** (add each only with its feature, together with its purpose string):
  - Microphone on phones (calibration) and on the DJ app (capture; `NSMicrophoneUsageDescription` in packaged macOS builds).
  - Location on phones (coarse placement).
  - Local network.
  - Android `INTERNET`.
  - Background audio.
  - Bluetooth.

## Current Status and Known Gaps

### Shipped

- Nothing has been released to users.

### Implemented and tested

- Native timing and acoustics cores.
- The bridge.
- Helper protocol v0.
- DSP FFT, meter, and probe cross-correlation kernels.
- The venue simulator (a development tool).
- DJ app party control and multi-input analysis.
- DJ audio-clock mapping for embedded LAN parties and PA output selection for sets played through projX.
- Local Opus encoding of the DJ PA mix with LAN clock positions and capture-gap handling.
- Versioned program datagram writer and native readers with epoch-specific packet intake.
- Native speaker control sessions for helper joining, LAN clock probes, reports, and plan acknowledgements.
- Spatial alignment plans, first slice (§9): cores, helper planner, DJ app planner fallback.

### Experimental / Scaffold

- Phone app shells. The player screen runs in a desktop browser on simulated parties; inside the apps it waits for the discovery bridge methods, except in debug builds with a development link.
- The DJ app booth UI.

### Known Gaps

- The live program path (§10.8) has run on one Mac, the iOS Simulator and the Android emulator. Phones, real Wi-Fi and listening by ear remain. One copy of the program per speaker takes about 14 Mbit/s for 130 speakers in bundles of 8, before Wi-Fi's own overhead. Sharing with neighbours ([§10.9](docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)) needs a Bluetooth adapter on each platform, proof that a neighbour belongs to the party, and measurements beside Bluetooth audio. Release builds of the phone apps cannot join a party yet.
- The apps still need passive phone microphone capture and calibration control messages ([`PROTOCOL.md` §7](docs/PROTOCOL.md#7-automatic-calibration--planned)). Native ranging estimators and the `dsp` correlation kernel exist. The simulator tests calibration from rendered program audio and dedicated offline signals.
- **Open decisions:**
  1. Cloud clock authority. In embedded LAN mode the reference is the DJ app's main-process clock, so the booth Wi-Fi path can probe it directly. Sub-millisecond sync on physical phones, probes over a Bluetooth hop, and any mapping to a cloud timing reference remain open.
  2. How to test reach without sharing precise coordinates: coarse cells, BLE or acoustic proximity, or a combination ([`PROTOCOL.md` §8](docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)).
  3. Which ML model(s), and for what purpose.
  4. "Audio compression": the transport codec (Opus) vs. dynamics processing. Both are planned; confirm priorities. Measured for the codec ([`CODEC_EXPERIMENTS.md`](simulator/CODEC_EXPERIMENTS.md)):
     - Opus at 48–64 kbit/s with 10 ms frames beats the experimental SWC on bits.
     - SWC wins on compute and delay.
     - SWL2 (sinwhisky.rs's lossless and near-lossless coder, ported 2026-10-05) is 13–15 % under FLAC losslessly and within 16 PCM16 units at 90–260 kbit/s stereo, but its state crosses segments of at least 93 ms, it has no concealment, and its white error costs it on log-spectral distance: a codec for archiving and the LAN, not for 10 ms datagrams ([`EQ_CODEC_EXPERIMENTS.md`](simulator/EQ_CODEC_EXPERIMENTS.md)).
     - §10's delivery model still assumes 128 kbit/s and a 26.5 ms encoder by default; whether to plan at the lower rate, or with the adaptive ladder of §10.6 (a setting in the simulator), is open. [`PHONE_EXPERIMENTS.md`](simulator/PHONE_EXPERIMENTS.md) supports it: at the festival 64 kbit/s in 10 ms frames misses about a third of the frames, needs about half the Bluetooth air time of 128 kbit/s in 20 ms, and keeps as many phones playing or more at every radio capacity swept (1 400–200 kbit/s; at 200 kbit/s the 128 kbit/s profile misses 1.18 % of frames with the lighter program counted where selected). The adaptive ladder (§10.6) sits between them on a crowded cell over datagrams (1.0 s of freezes a minute at 76 kbit/s, against 4.7 s at 128 and 0.6 s at 64) and beats both over TCP (2.0 s against 12.8 and 3.2).
  5. Reach versus probe range: the 100 m reach exceeds the ~50 m range of near-ultrasonic phone probes, measured in the simulator ([`PROTOCOL.md` §8](docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)).
  6. Alignment beyond one listening point: the simulator shows echoes across most of the hill when every speaker is aligned for the dance floor.
  7. Dense crowds of phones (P2P §51.5): planning them finds them incoherent, and following smears a few milliseconds for a few dB; a group decision (common offset, level trim, or thinning) is still to be chosen. The planner lowers all but one of each group of friends per band where they conflict (P2P §57.4; it thinned them before).
  8. The §10 transport over the internet: which protocol (QUIC/WebTransport or WebRTC data channels; the LAN uses plain UDP, §10.8), and the Bluetooth link layer (BLE L2CAP or classic). [Program datagram v1](docs/PROTOCOL.md#program-datagram-v1) defines the media bytes, and the [program announcement](docs/PROTOCOL.md#program-stream-announcement) defines the reliable decoder configuration.
  9. Guests' loudspeakers louder than §9 can tame: a PA top or column 160 m from the PA, or a subwoofer 80 m out, needs more than −24 dB to stop echoing. Where a microphone hears it, the planner now mutes the band (P2P §56.4) or thins the speaker; where none does, should its owner be told to turn it down (a manual step the automatic-calibration principle discourages)?
  10. **Decided:** a far component with no PA observation waits (`unmeasured`) instead of anchoring at 0 ms (P2P §56.5), unless its members report `hostInaudible` (they listened and the PA is not there), when it relays at the plateau (P2P §57.2). Timing the PA from its program far out (§7's continuous refinement) is what will let it play.
  11. The relay field's settings (P2P §57): the plateau (600 ms), the ceiling (1.5 s, as asked; 3 s where the PA still carries removes some echoes), and the faint threshold (−40 dB). The simulator's sweeps are in `simulator/RESULTS.md`; they need confirming by ear and on real phones.
  12. Echoes between relay zones persist because the total lateness around each loop is fixed by geometry (P2P §59.4). The simulator compares a fixed-leader dominance prototype with the edge echo guard. Between-zone observations and the helper's choice of echo guard still need validation. [Relay-zone trial](simulator/AGENTS.md#relay-zone-dominance-trial)
  13. Rhythm across bands: reports can now carry each band's level (`bandLevelDb`), so the planner can weigh a far PA's bass against a speaker's mids; levels above the noise, and how the relay decisions should use them, are not designed.
  14. The party level: the median speaker's own level at its zone's edge (61.0 dB on the plain) or a level the DJ sets; and the hearing ceiling (96 dB SPL per band, unweighted) against a standard's A-weighted limit.
  15. Stereo and surround by ear: whether the modest image (P2P §60.5) is worth more bitrate than mono, and how much mirroring is acceptable for more of it (`mirrorWeight`).
- **Decided:** phones keep a DJ mode for later, hidden in Settings. Players are the default, and the DJ desktop app is the host today.
- The DJ app's macOS development package is ad-hoc-signed. Developer ID signing, notarization, and auto-update remain planned. Windows and Linux packages still need implementation and testing. Multichannel capture per device may be limited by Chromium.
- The phone apps have run only on the iOS Simulator and the Android emulator (driving simulated phones), never on a device. A speaker aimed back at the PA reads "In sync"; silent phones say why only where native knows the planner's state (in the simulator, its booth party, whether the simulated DJ or the DJ app holds it with the helper planning).
- The simulator measures room noise in one broadband capture with the phone's own loudspeaker silent. It rejects clipped captures and masks bands still dominated by the program residual. Real phone echo cancellation and crowd noise that follows the music remain unmeasured.
- AGP is pinned at 9.0.0 (9.4.1 exists).
- The helper has no authentication, rate limiting, TLS, or mDNS.
- No app icons, placeholder bundle and application IDs, no CI, no license or roadmap.

### Planned

Each part's own next steps, ordered by the simulator's results, are in [`mobile-ui/AGENTS.md`](mobile-ui/AGENTS.md#next-steps), [`ios/AGENTS.md`](ios/AGENTS.md#next-steps), [`android/AGENTS.md`](android/AGENTS.md#next-steps), and [`dj-app/AGENTS.md`](dj-app/AGENTS.md#next-steps).

1. Transmission: the program plays over the LAN in debug builds ([§10.8](docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). Validate its timing and sound on phones over real Wi-Fi, measure the air time of many speakers, and add encryption. The producer stamps the PA's realized hardware position. Measure capture and the PA's acoustic latency. The DJ announces its measured codec delay and the receivers account for it. The codec experiment points to 48–64 kbit/s for Bluetooth relays; SWC remains a fallback to evaluate on phones.
2. Phone clocks: validate phone offset and link latency on booth Wi-Fi, then model the measured residuals to see which phones §9 can verify beyond its audible-front fallback. Resolve cloud authority and Bluetooth probe timestamps separately.
3. The DJ zone on devices (PROTOCOL §10.7): the booth link (the DJ app's LAN helper on its own Wi-Fi, 10 ms frames as datagrams to its nearest phones first), the band-limited program (a rung with §9 bands 0–3; phones report `bandLimited` and subscribe to it when a plan says so), and measuring the selected DJ set output's acoustic latency.
4. Automatic calibration:
   - Use both cores' capture rate fit to resample timestamped microphone PCM for `dsp` program correlation and report observations through `SpeakerSession`. Program cancellation and position estimation remain prototype work.
   - Stereo and surround on phones: measure `hostSides` on devices with the simulator's estimator (§11.2), separate the sides while other speakers play, and let guests' stereo loudspeakers play both sides.
   - On-device microphone capture and location-assisted grouping support passive timing and leave unsupported paths unmeasured.
5. Party join in release builds: the helper client exists behind the debug launch settings. Add the discovery bridge methods, location-based discovery with the reach rule and auto-join ([`PROTOCOL.md` §8](docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)) and the session code, QR code, and LAN discovery fallbacks.
6. Phone DJ mode (hosting from a phone), reached from Settings.
7. DJ app distribution: extend the local macOS package to Developer ID signing and notarization, add Windows and Linux packages, and implement loopback capture.
8. ML features through a worker and ONNX Runtime Web (WebGPU), once a model is chosen.
9. Program delivery (§10): a cloud helper's encrypted datagram transport, the Bluetooth mesh on both platforms (seed from the DJ app, repair, feeder offload), supplying repair deadlines from the active transport, reporting measured windows, and re-planning when delivery degrades.
   - **Implemented in the native cores:** bounded relay storage, [have-map v1](docs/PROTOCOL.md#bluetooth-have-map-v1), per-link repair selection with fresh inventory, deadlines and one accepted enqueue per slot, and delivery finalization against local repair deadlines.
   - Compare BLE discovery and cross-platform links using the [mesh references](#bluetooth-mesh-references). Implement `NeighbourRadio` in both shells for the exchange of [§10.9](docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet), and establish hop limits for more than pairs.
   - Measure discovery and reconnect latency, snapshot cadence, control and payload airtime, and frames delivered before deadline on mixed iOS and Android devices. The simulator compares periodic snapshots and scripted hop outages. Include link churn, contention and an active Bluetooth audio route in device testing.
10. Continue [`docs/P2P_SoundPropagationProtocol.md`](docs/P2P_SoundPropagationProtocol.md) beyond the §9 slice:
   - Send `acoustic.report` built from calibration on phones, in place of the debug builds' given placement.
   - Use offline coded-announce trials to compare timing signatures, code separation and self-cancellation. The [passive booth trial](simulator/PCM_EXPERIMENTS.md#passive-program-timing-under-capture-faults) estimates the capture rate from simulated frame positions and timestamps during drift, capture faults and restricted bandwidth. Validate rate estimates and route responses on devices. Live peer recognition uses the network.
   - The causal field (P2P §59, proposed, prototyped in the simulator): no audible pair of emissions further apart than sound travels between them, a masking kernel asymmetric in time (precedence), cuts by level against the flow, and precedence compression with horizons instead of the relay field's flat clamps. The prototype cuts the festival's echoes by two thirds and halves the countryside's party-ground echoes. Keep more speakers where the PA still carries and add dominance before proposing it to the helper. The wind trial compares directed estimates with simulated clock residuals. Validate wind-shear propagation and clock residuals on measured paths.
   - The relay field (P2P §57, implemented in the planner): evaluate dominance with reporting microphones between zones, building on the simulator's fixed-leader trial; each band's level above the noise in reports (rhythm across bands); a gentler ramp from the wavefront to the plateau where the PA still carries; `hostInaudible` from real program correlation (§7); warm-started solves or several lowerings per pass (200 members take about 3.6 s).
   - Beyond masking (P2P §56.4) and the party level (P2P §58, implemented): tone targets other than the program's balance, phones measuring and reporting band levels (`bandLevelDb`) from the output check or the program, then per-band corrections once a device's filters are calibrated; validate the 3 ms trial cap. Start from the simulator's echo-safe margin for guests' loudspeakers, and plan a stack (a subwoofer beside a top) as one speaker.
   - Group activation at a shared instant, after the clock-authority decision; zone field deformation (P2P §46.5); pilot assignment (P2P §16).
   - Speaker roles (P2P §51): the planner classifies leaders, followers, islands, and groups, and sends followers a "follow" entry with a level cap; followers lock to the leaders' flow from their microphones (a contract change, after validation on real phones).
   - Moving car playback. Validate estimates from device position and passive audio against the [moving speaker trial](docs/PROTOCOL.md#moving-speaker-trial), then drive the native hardware-clock resampler from those observations. Measure curve and stop tracking, clock and route changes, buffer pressure, and timing and gain where the car overlaps other speakers.
   - Estimate per-band relevance, output latency and Bluetooth route response from the program audio. Measure Doppler and rate matching with the `dsp` resampler. Compare the faster pilot and codes offline (P2P §53.3–§53.4).

## Task Start and Handoff Checklist

1. Read this file and the nested handbook for every directory you will touch, and check `git status`.
2. Find the owning files and focused tests in the nested file reference and the [Test Ownership Map](#test-ownership-map).
3. If the task touches timing, calibration, acoustics, the protocol, or the bridge, read the relevant document in [`docs/`](docs) and plan the change for every implementation.
4. Check the principles (timing, automatic calibration, interop, one phone UI, compute tiering, hybrid networking, hearing safety, privacy, pure cores).
5. Implement, then run the focused tests for every part you changed (for DJ app audio changes, also `npm run smoke -w projx-dj-app`), or report precisely why you could not.
6. Update the handbooks in the same change:

| Change | Handbook update |
| --- | --- |
| Add, move, rename, or delete a file | Its `###` entry in the owning handbook. |
| Change shared math, protocol, calibration, or bridge | The contract doc, Critical Implementation Contracts, affected nested handbooks, Test Ownership Map. |
| New screen, IPC channel, bridge method, helper message, kernel export, permission, or env var | Interface Ownership Map, Data/Security boundaries, the nested handbook. |
| New dependency, SDK, toolchain, or command | Build section here and in the nested handbook; verify the command. |
| Move a kernel to SIMD or GPU | Record the profiler measurement in `dsp/AGENTS.md`; add a parity test. |
| Feature reaches users | Move it from Planned or Scaffold to Shipped only after verification. |
| Discovered pitfall | Add or merge a pitfall entry. |
| New nested `AGENTS.md` | Add a sibling `CLAUDE.md` pointer and link both here. |

7. Validate local Markdown links and run `git diff --check` before handing off.
