# AppX Simulator — Agent Reference

Scope: everything under `simulator/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **simulator** is a development tool, never shipped. It stands in for the parts of a real party that are not built yet or cannot be tested at a desk:

- **A venue:** a 400 × 300 m hill with a few metres of relief, the DJ booth's PA, ten speaker phones, a floor reference device, reflecting surfaces (echo sources), buildings and walls (a club house, a container row, a tent), noise sources, and air (temperature, humidity).
- **Acoustics:** propagation delay, spreading, ISO 9613-1 air absorption, knife-edge diffraction over the hill, a ground bounce with frequency-dependent ground impedance (Delany–Bazley), first-order reflections off reflectors and facades, and PA directivity. Buildings and walls pass sound through their walls (mass law), over their roofs and around their corners (ISO 9613-2 barrier attenuation). Every path has its delay, level, phase, and arrival direction, all depending on frequency.
- **Devices:** each loudspeaker has a band-pass response and soft clipping (phones play no bass, some barely reach 17–20 kHz, and they distort); each microphone has a high-frequency roll-off.
- **Calibration:** a prototype of [`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned), in two modes:
  - `probe`: every device emits the same chirp in its own time slot.
  - `announce` (default): devices sound **coded announces** in a few shared slots, and each microphone tells them apart by code (P2P model §12 and §16). Codes and slots come from a graph colouring. A sounding device cancels its own announce before listening.
  - Every recording is rendered with noise, and signals are detected with the `appx-dsp` cross-correlation kernels (its reference bank for announces). The estimators recover distances, output latencies, source levels, positions and directions, the §3 alignment, and the §9 observations. Everything is scored against the ground truth, including which speaker each detection was attributed to.
- **Spatial alignment end to end ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)):** after each round every booth device reports to the party's planner (the embedded helper by default), verifies and acknowledges its plan, and ramps to the accepted delay. The `planned` playback and the "Where §9 aligned" table show the result against the truth.
- **Phones running the real mobile UI:** `mobile-ui/www` is served unchanged, with a simulated native bridge that answers the planned `party.*` methods ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)) for a chosen scene phone.
- **The DJ app:** an embedded helper from [`node/`](../node). The DJ app connects in **Remote helper** mode, and its party takes over the booth PA. Simulated phones then discover it and join it through the reach rule ([`PROTOCOL.md` §8](../docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)).
- **A dashboard:** a map with terrain contours and structures; sync-spread, echo-risk, level, tone, and sound-direction overlays; party reach circles; draggable devices; the selected phone's screen; calibration, air, and clock-sync settings; the calibration report with each device's plan; and the alignment at every measuring microphone.

**Status:** implemented and tested (`npm run check -w appx-simulator`), and verified in a browser preview. The acoustic model is a first-order engineering model, not a room-acoustics solver. Its results guide design decisions; they do not certify an installation.

## What it has shown so far

These findings come from the default hill scene. Re-check them after changing the model.

- **Near-ultrasonic probes are short-range.** Air absorbs about 0.38 dB/m at 19 kHz. A phone's 72 dB probe reaches about 50 m in quiet air, and less with music. The 100 m reach rule of §8 is longer than that, so far phones join but stay silent ("Tuning in to the room…").
- **GCC-PHAT fails outdoors.** Whitening every bin discards the matched filter's time-bandwidth gain (about 20 dB for 50 ms × 2 kHz). The default detector is therefore a band-limited matched filter with a noise-floor (CFAR) threshold. PHAT stays selectable for comparison.
- **The DJ's microphone cannot hear phones next to a PA.** The PA's own music buries the phones' probes there, even after the program cancellation that every device can apply because it knows the audio. PA pairs therefore use **one-way** ranging from the PA, where the DJ app holds the reference clock. Two-way ("BeepBeep") ranging is used between phones, and it cancels clock offsets and output latency.
- **Coarse location removes false detections.** A range that disagrees with the GPS distance by more than 4σ (at least 15 m) is rejected. This is §7's "location seeds the acoustic search".
- **Clock sync, not acoustics, limits alignment.** Two-way ranging reaches a few centimetres. The spread left at the listening point is the phones' §2 clock-sync residual, set to ±1.4 ms in the scene.
- **Alignment for one point echoes elsewhere.** Delays chosen for the dance floor make copies arrive more than 50 ms apart across most of the hill (see the echo-risk overlay). §9 aligns per zone instead: only where speakers are measured together.

Coded announces (see [`announce.ts`](src/calibration/announce.ts)):

- **Frequency-hopped chips must last exactly one over the sub-band width.** The first design (10 ms chips over 218 Hz) had a grating lobe at half the peak's height 4.6 ms ahead of it, and every first arrival came out 4.6 ms early.
- **Linear hopping needs random chip phases.** Its constant hop step builds a sidelobe ridge (0.41 of the peak with structured phases). Random phases, with the seed picked from 40, bring the worst sidelobe to 0.22 (the flat spectrum's own) and cross-talk to 0.14 (−17 dB). A loudspeaker's distortion barely changes either.
- **Cross-talk adds up, and near-far is the limit.** Leaks from several codes add in power, so the detector compares each code with the root-sum-square of every nearby source's leak, strongest first. A device more than 12 dB louder than its neighbours (the PA, 32 dB above a phone) must sound in its own slot.
- **A device cannot hear its neighbours while it sounds.** A linear canceller removes 26 dB of its own announce; distortion and echoes limit it, and a neighbour 13 m away would need about 50 dB. Devices sharing a slot therefore start 250 ms apart.
- **Result:** in a quiet field, announces range every pair as accurately as one probe per slot (phone pairs within 4 cm) in 3 slots instead of 5. On the hill, they range more pairs than probes (11 against 9, median error 12 cm against 31 cm) in 3 slots instead of 12, and name the wrong speaker 0 times.

Spatial alignment (§9):

- **Only speakers audible together can be aligned together.** At a phone, its own loudspeaker dominates; at the dance floor, the PA does (30 dB above a phone). Where the PA and a phone are within 12 dB (next to the phones), §9 aligns them to 0.14–0.41 ms (100–300 ms unaligned).
- **That takes clock sync to about ±0.4 ms.** A one-way PA-to-phone time carries the phone's §2 uncertainty, and the planner accepts only what it can verify to 1 ms. With the scene's ±1.4 ms residuals it aligns nothing with the PA, and the phones stay silent. The simulator starts at 0.3 × those residuals, as a quiet LAN gives.
- **Next to the phones, the phones do the waiting.** Each is nearer its own listeners than the PA is, so it only ever adds delay, and on the hill the PA plays at 0 ms even with today's DJ app (the mixer drives the PA; look-ahead 0). Only a phone farther than the PA from a listener who hears both needs the PA to wait, which takes AppX feeding the PA with a look-ahead; with look-ahead 0 the planner excludes such a phone (see the helper's planner tests). The simulated DJ assumes 1 s.
- **Buildings make the sound dull behind them** (the tone map): bass comes through the walls and around, the treble does not.

## Local Rules

- **Tool, not product.** Nothing here ships, and product code must not import from `simulator/`. The estimators in [`src/calibration/estimate.ts`](src/calibration/estimate.ts) are a prototype of §7. The product versions belong in the native cores and in `dsp`, with shared test vectors; move them there when §7 is implemented, and then make the simulator call or match them.
- **Contracts stay single-sourced:**
  - Signal processing (correlation, peak picking) comes from `appx-dsp`, never a second implementation here.
  - The speed of sound and the alignment rule are oracle copies of PROTOCOL §3, tested against the native cores' vectors ([`test/estimate.test.ts`](test/estimate.test.ts)).
  - Auto-join decisions reuse `describePlayer` from `appx-mobile-ui/party`.
- **Ground truth and estimate are separate.** `Device` fields such as `outputLatencyS`, `syncErrorS`, `selfDistanceM`, `mic`, and `clockDriftPpm` are the truth, and estimators must not read them. Estimators use only recordings, `scene.estimator` (what devices would assume or know), the device kind, `probeLevelDb`, `clockUncertaintyS` (what its §2 estimator reports), and its own `speaker` response (factory data, for the bands it reports). Scoring code compares the two.
- **Deterministic.** All randomness comes from `mulberry32` seeded by `scene.seed` and a per-capture hash. The same scene gives the same report.
- **TypeScript without a build step,** as in [`node/`](../node/AGENTS.md): erasable syntax only, `.ts` extensions in imports, and `allowJs` for the mobile UI's plain-JavaScript `party.js`.
- **I/O boundaries:**
  - `src/world` and `src/calibration` are pure.
  - `src/party/simulation.ts` owns state and helper connections (Node's built-in `WebSocket`).
  - `src/server/app.ts` owns HTTP and has no process-level side effects.
  - [`src/main.ts`](src/main.ts) is the only file that reads the environment, prints, or handles signals.
- **Loopback only.** The simulator and its helper bind `127.0.0.1`. The API validates every body (64 KiB limit, ranges in `updateSettings`), and static routes cannot leave `web/` or `mobile-ui/www`.
- **The dashboard is display only.** [`web/dashboard.js`](web/dashboard.js) draws API values and computes no acoustics. It builds DOM with `h()` (text nodes), and its CSP allows only `'self'`.
- **No new dependencies.** The simulator uses workspace packages and Node built-ins only.

## Linked File Reference

### [`package.json`](package.json)

Workspace `appx-simulator`: private, `"type": "module"`, Node ≥ 24.

- **Scripts:** `start` (builds `appx-dsp`, then `node src/main.ts`), `test` (builds `appx-dsp`, then `node --test`), `typecheck`, `check`.
- **Dependencies:** `appx-dsp`, `appx-mobile-ui`, `appx-node-helper` (workspaces). **Dev dependencies:** `typescript`, `@types/node`.

### [`tsconfig.json`](tsconfig.json)

The helper's strict settings, plus the `dom` lib (for `WebAssembly` types) and `allowJs`. Covers `src` and `test`.

### [`src/main.ts`](src/main.ts)

Entry point. `SIM_PORT` (default 8790) sets the dashboard port and `SIM_HELPER_PORT` (default 8788) the embedded helper port. It prints the dashboard, helper, and phone URLs.

### [`src/server/app.ts`](src/server/app.ts)

`startSimulator({ host, port, helperPort, scene, calibrationDebounceMs, plannerOptions })` returns `{ url, helperUrl, simulation, close }`. It starts the helper (`createHelperServer`), loads `appx-dsp.wasm`, starts the `Simulation`, and serves:

| Route | Purpose |
| --- | --- |
| `GET /` and `/web/*` | Dashboard files from [`web/`](web). |
| `GET /phone/?device=<id>` | `mobile-ui/www/index.html`, with `/web/phone-bridge.js` injected before `js/main.js`. |
| `GET /phone/*` | Other `mobile-ui/www` files. |
| `GET /api/state` | Scene (with structures and the calibration, look-ahead and clock-sync settings), parties, phones, settings, the last report, the alignment (`Simulation.alignment()`), and `version`. |
| `GET /api/terrain` | A 160 × 120 height grid. |
| `GET /api/field?mode=planned\|estimated\|ideal\|none` | An 80 × 60 grid of sync spread, echo, level, direction, and tone. |
| `POST /api/bridge?device=<id>` | Android-style bridge envelope `{ id, method, params }` → `{ id, ok, result \| error }`. |
| `POST /api/device` | `{ id, x?, y?, locationOff? }`. |
| `POST /api/settings` | Air, probe, detector, music, cancellation, auto players, playback mode, `calibrationMode`, `announceSlots` (1–6), `paLookaheadS` (0–2), and `clockSyncScale` (0.05–2). |
| `POST /api/calibrate` | Runs a calibration round now and returns the report. |

### [`src/party/simulation.ts`](src/party/simulation.ts)

`Simulation`: the live state.

- **Parties:**
  - Virtual DJs (`scene.parties`) are real helper sessions.
  - Any session the simulator did not create belongs to the **DJ app**. The first one takes the booth PA, and the simulated booth DJ is then closed. It reopens when the DJ app leaves.
- **Phones:**
  - Each scene phone joins sessions through its own `HelperPeer`.
  - `update()` (every second) auto-joins phones with no open screen using `describePlayer`.
  - A phone whose screen polled within 5 s is driven by that screen.
  - Leaving declines every party on screen, as in the mobile UI.
- **Sync state:**
  - Booth-party phones are `in_sync` only while they hold an accepted §9 plan, and `calibrating` otherwise.
  - Phones in other parties are not simulated acoustically; they report `in_sync` after 3 s.
- **Calibration:**
  - Members are the PA, the reference device, and the booth's phones.
  - A membership or scene change schedules a round (debounced).
  - `field(mode)` is cached until the next change, and `version` tells the dashboard to refetch.
- **Alignment (§9):**
  - The floor reference joins the booth party as a listener (`#reconcileListener`). The simulated booth DJ reports its PA as soon as it creates the party, like the DJ app, and keeps the helper planner's `acoustic.status`.
  - After each round, `#sendReports` sends every booth device's `report.observations` through its `AlignmentClient`, mapping scene ids to peer ids (the PA to the booth host, the DJ app's included).
  - `#plannedPlayback` plays every device at the delay it accepted (a DJ-app PA at 0), with its real clock and latency errors. `alignment()` returns each device's plan, the planner status, the listening-point spread, and `measuredPoints`: at each reporting microphone, the true spread of the speakers audible together there (relevance ≥ 0.25), planned and unaligned.
  - `clockSyncScale` scales every device's sync residual and reported uncertainty (default 0.3).
- **Bridge:** `bridge(deviceId, method, params)` implements `app.info` and `party.nearby`/`join`/`leave`, with `invalid_params`, helper error codes, and `unknown_method`.

### [`src/party/helper-peer.ts`](src/party/helper-peer.ts)

`HelperPeer.connect(url)` waits for `welcome`. It also provides `request(message, replyType)`, which rejects on `error` with a `HelperError`, `send`, `onMessage`, and `close`.

### [`src/party/alignment.ts`](src/party/alignment.ts)

A simulated device's side of §9. `AlignmentClient.report(observations, peerIdOf)` sends `acoustic.report` (observations in band 5, the announce band's nearest §9 band). On `acoustic.plan` it verifies with `acceptPlan` (the TypeScript twin of the cores' `PlanAcceptance`), acknowledges, and retargets its `DelayTrajectory`. `capabilitiesOf(device, paLookaheadS)`: phones buffer 2 s, the PA its look-ahead, the floor reference plays nothing; `supportedBands` from the loudspeaker response.

### [`src/party/trajectory.ts`](src/party/trajectory.ts)

Oracle copy of the cores' `DelayTransition` and `DelayTrajectory` (§9.6), tested against their vectors.

### [`src/party/reach.ts`](src/party/reach.ts)

`nearbySets(phone, parties, reachMeters)`: the §8 rule. The distance is horizontal, to the nearest member other than the phone itself; sets are in reach within R; results are nearest first.

### [`src/world/`](src/world)

- [`scene.ts`](src/world/scene.ts):
  - Types: `Device` (with `speaker` response and drive, `micHighCutHz`, `clockUncertaintyS`), `Reflector`, `NoiseSource`, `ProbeSpec`, `VirtualParty`, `EstimatorAssumptions`, and `Scene` (with `structures`, `paLookaheadS`, `announce.slots`, `calibrationMode`).
  - `PROBES`: `ultrasonic` 18–20 kHz, `high` 14–16 kHz, and `audible` 2–6 kHz, all 50 ms.
  - `hillScene()`: the default venue. The PA's microphone is 3 m in front of it; phones have varied latencies (45–240 ms), sync residuals (±1.4 ms), loudspeakers (250–330 Hz up to 16.5–21.5 kHz, drive 0.4–1.3); a club house, a container row and a tent.
  - `bandLevelDb` and `sumDb`.
- [`terrain.ts`](src/world/terrain.ts): `heightAt` (a tilted plane plus Gaussian hills), `obstruction` (worst Fresnel–Kirchhoff ν along the ray, with ITU-R P.526 knife-edge loss), `groundImage`, and `groundReflection` (Delany–Bazley impedance, plane-wave reflection coefficient; `flowResistivityKPa`, grass 200 by default).
- [`structures.ts`](src/world/structures.ts): `Structure` (convex `building` or `wall` polyline, height, surface density, facade loss); `crossing`, `wallLossDb` (mass law, capped at 60 dB), `barrierAttenuationDb` (ISO 9613-2 eq. 14, 20 dB single / 25 dB double edge), `overPath`, `aroundPaths` (hull of the two ends and one side's corners), `convexHull`, and `facades` (outward-only for buildings).
- [`atmosphere.ts`](src/world/atmosphere.ts): `speedOfSound` (§3) and `airAbsorptionDbPerMeter` (ISO 9613-1; tested against the ISO 9613-2 table).
- [`propagation.ts`](src/world/propagation.ts):
  - `propagate(scene, source, receiver, frequency, { ground, reflections })` returns paths with kind (`direct`, `diffracted`, `transmitted`, `over`, `around`, `ground`, `reflection`), length, delay, gain, phase, and arrival azimuth and elevation. Other structures on a detour add their over-the-top loss (series approximation); an echo whose leg another structure blocks is dropped.
  - `isPrimary`, `directivityDb` (the PA's horns ((1 + cos θ)/2)², floored at −25 dB), `responseDb`, `speakerResponseDb`, and `micResponseDb`.
  - `devicePosition` and `micPosition`.
- [`field.ts`](src/world/field.ts):
  - `arrivalsAt` (with the loudspeaker's response at the frequency) and `metricsFor`. The metrics are spread (primary arrivals within 10 dB of the loudest), echo (a copy more than 50 ms after the first, within 20 dB), level, and the direction of the loudest arrival.
  - `toneAt`: treble (8 kHz) minus bass (100 Hz), for a program equal in both.
  - `computeField` evaluates the metrics on the grid at 1 kHz, plus the tone.
- [`random.ts`](src/world/random.ts): `mulberry32`, `gaussian`, and `hashSeed`.

### [`src/calibration/`](src/calibration)

- [`probe.ts`](src/calibration/probe.ts): `Waveform` (a known signal, evaluable at any time and carrier phase, with per-segment centre frequencies), the analytic Hann-tapered chirp (`probeAt`, `probeWaveform`), `waveformSamples`, `probeSamples`, and `PROBE_RMS`. Signal levels are RMS over the signal.
- [`announce.ts`](src/calibration/announce.ts): `ANNOUNCE` (17.6–20 kHz, 17 sub-bands and chips of 7.08 ms, 120 ms), `ANNOUNCE_CODES` (16), `hopPattern` (code·chip mod 17), `chipPhase` (seeded 32-bit hash), `announceWaveform`, `NEAR_FAR_DB`, `STAGGER_S`, and `assignAnnounceColors` (the §16 greedy colouring over slots and codes, with near-far slot separation, code reuse only between devices out of each other's range, and staggered offsets).
- [`render.ts`](src/calibration/render.ts):
  - `renderMix`: several emitters at once; every path at its exact fractional delay and phase, on the emitter's and the receiver's drifting clocks, through the emitter's loudspeaker (`softClip`, response, per-segment air absorption) and the receiver's microphone, plus white noise scaled to the in-band noise level, then clipping at ±1. `renderCapture` is one emitter's probe.
  - `bandNoiseDb` / `probeBandNoiseDb`: ambient noise, microphone self-noise, noise sources, and PA music minus `programCancellationDb`.
  - `localTime`, `splToDigital`, `signalPaths` / `probePaths` (with the self path and a device's own echoes).
- [`detect.ts`](src/calibration/detect.ts): over `appx-dsp`, one detector per `Dsp` at a time.
  - `ProbeDetector`: overlap-save blocks of 8192 samples. `matched` finds the first peak at or above max(5 × median block floor, 0.3 × the strongest peak); `phat` at or above max(0.3, 0.2 × the strongest). A peak straddling two blocks is searched on into the next. It reports the lag, the margin in dB, and the matched-filter gain.
  - `AnnounceDetector`: one transform per block, every expected code from the kernel's bank. Every code's strongest copy is a leak source (`CROSS_TALK_RATIO` 0.25 of its gain within one announce length, added in power over sources); a code's strongest copy is sought among lags above that bound (`#maskedMaxima`), and its first arrival at ≥ 0.35 of it (`ANNOUNCE_FIRST_ARRIVAL_RATIO`, above the codes' 0.22 sidelobes), skipping leaks. `KnownSignal`s (a device's own cancelled announce: `SELF_LEAK_RATIO` 0.1, `SELF_ECHO_S` 0.1 s tail) mask the same way.
  - `subtractCopy`: a device cancels its own announce (linear, from its estimated lag and gain).
- [`estimate.ts`](src/calibration/estimate.ts): `twoWayDistance`, `oneWayDistance`, `selfLatency`, `sourceLevel`, `localize` (SMACOF per connected group, then Procrustes onto GPS), `procrustes`, `bearingDeg`, `angleDifference`, and `alignment` (§3, clamped at −24 dB).
- [`run.ts`](src/calibration/run.ts): `runCalibration(scene, dsp, { deviceIds })` returns a `CalibrationReport`:
  - **Slots and recordings:** 1.7 s slots with 1.5 s recordings (announce slots grow by their last offset). Announce mode colours devices over `scene.announce.slots` (conflicts within the sum of `announceRangeM`), detects each slot's codes, cancels a sounding device's own announce first, resolves a shared code by coarse location, and scores `misidentified`, `ambiguous`, `crossTalkRejected`, and `selfCancellationDb` against the true paths.
  - **Per pair:** the ranging method is two-way when all four detections exist, and one-way (PA pairs always one-way from the PA) otherwise. A pair can also be rejected by the GPS gate.
  - **Per device:** latency, level, position (GPS → estimated), bearing error, and alignment. Uncalibrated speakers stay silent.
  - **Overall:** the detection rate, the slots used, the listening-point spread, and the `estimated`, `ideal`, and `none` playback maps for `field`.
  - **`observations`:** per receiving device, the §9 observations: propagation time from each ranged playing device and itself (never the floor reference), `sigmaS` (two-way: 60 µs floor plus matched-filter jitter; one-way: plus both devices' clock uncertainty), and `relevance` as a listener 1 m from the device would hear the program.
  - `firstArrival(paths)`: the earliest path within 10 dB of the strongest, the truth for ranging.

### [`web/`](web)

- [`index.html`](web/index.html) and [`dashboard.css`](web/dashboard.css): the dashboard page (dark, CSP `'self'`).
- [`dashboard.js`](web/dashboard.js):
  - Polls `/api/state` every second and refetches the field when `version` or the playback mode changes.
  - Draws the terrain (hillshade and 1 m contours), the structures, and the overlays on a canvas. Shows each device's plan, the announce statistics, and "Where §9 aligned".
  - Drag moves a device. The selected phone's screen sits in its own slot, so its iframe never reloads on refresh.
- [`phone-bridge.js`](web/phone-bridge.js): defines `window.AppXNative` (the Android shape) and forwards each request to `/api/bridge?device=…`.

### [`test/`](test)

- `world.test.ts`: speed of sound, ISO absorption, hill obstruction, path geometry, directivity, structures (crossings, mass law, barrier attenuation, detours, the treble shadow behind a house, facade echoes), ground reflection, and loudspeaker response.
- `estimate.test.ts`: two-way and one-way ranging, the native alignment vectors, localization, and Procrustes.
- `announce.test.ts`: hop codes (each sub-band once, at most one coincidence), sidelobes < 0.22 and cross-talk < 0.15 through the kernel, four concurrent phones found with no ghost, a loud neighbour's leak never named, own-announce cancellation > 18 dB and no confusion while sounding, and the colouring.
- `calibration.test.ts`: a quiet flat field with probes (all heard; phone pairs within 8 cm; PA pairs within 0.5 m; latency within 0.3 ms; delay within 0.5 ms) and with announces (every pair, 3 slots, PA alone, 0 misidentified), the §9 observations, the hill in both modes, the planner at poor and good clock sync, the ultrasonic range limit, and no detections in pure noise.
- `trajectory.test.ts`: the oracle transitions against the cores' vectors.
- `alignment.test.ts`: end to end on the hill: reports, helper plans, acknowledgements, spreads under 1 ms at every measuring microphone (over 50 ms unaligned), phone sync states, and the planned field.
- `reach.test.ts`: reach growing with speakers, ordering, and self-exclusion.
- `server.test.ts`: the bridge methods and errors, DJ-app booth takeover with auto-joining phones, the injected phone page, path traversal, and settings validation.

## Commands

Run from the repository root.

```sh
npm run check -w appx-simulator   # typecheck + tests (verified 2026-09-25)
npm start -w appx-simulator       # dashboard on http://127.0.0.1:8790, helper on ws://127.0.0.1:8788/ws
```

Testing the DJ app against the simulator:

1. Start the simulator.
2. Run `npm start -w appx-dj-app`.
3. In the DJ app, open **Network**, choose **Remote helper** `ws://127.0.0.1:8788/ws`, and start the party.

The DJ app's party takes the booth PA, and simulated phones join it and appear in its speaker list. The Claude Code preview entry `simulator` in [`.claude/launch.json`](../.claude/launch.json) runs `npm start -w appx-simulator`, so `npm` must be on the launcher's PATH.

## Known gaps

- **Acoustics:**
  - First-order reflections only; no reverberation tail, weather gradients, wind, or crowd absorption.
  - Terrain diffraction uses a single knife edge. Buildings are convex with flat roofs; several structures on one path combine as a series of over-the-top losses; noise sources ignore structures.
  - Path levels and phases use the signal's band centre, corrected per announce chip for air and device response only.
- **Devices:**
  - Phones are omnidirectional. Distortion is memoryless soft clipping of the device's own signal; a loudspeaker playing music and an announce at once (intermodulation) is not modelled.
  - The DJ microphone's position is a fixed offset.
- **Calibration:**
  - One round at a time; the colouring uses coarse location, not what the previous round heard.
  - The own-announce canceller is linear, so devices cannot listen while they sound; no continuous refinement from program material, or recalibration on movement.
  - Announce timing (17.6–20 kHz) is reported as §9 band 5; the lower bands' own paths (bass through walls) are not measured.
- **Parties:** only the booth party is simulated acoustically, and the DJ app's own audio is not transmitted (transmission is not implemented).
- **Alignment:** plans set delays only (neutral gains). The planner's status is visible only for the simulated DJ; the DJ app receives its own. A DJ-app PA plays at 0 ms, since today's DJ app accepts nothing else.
- **Tests:** no browser tests of the dashboard.
