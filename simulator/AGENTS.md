# AppX Simulator — Agent Reference

Scope: everything under `simulator/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **simulator** is a development tool, never shipped. It stands in for the parts of a real party that are not built yet or cannot be tested at a desk:

- **A venue:** a 400 × 300 m hill with a few metres of relief, the DJ booth's PA, ten speaker phones, a floor reference device, reflecting surfaces (echo sources), noise sources, and air (temperature, humidity).
- **Acoustics:** propagation delay, spreading, ISO 9613-1 air absorption, knife-edge diffraction over the hill, ground bounce, first-order reflections, PA directivity, and the arrival direction of every path.
- **Calibration with inaudible probes:** a prototype of [`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned). Every device emits a chirp in its own slot. Every microphone recording is rendered with noise, and probes are detected with the `appx-dsp` cross-correlation kernel. The estimators then recover distances, output latencies, source levels, positions and directions, and the §3 alignment. Everything is scored against the ground truth.
- **Phones running the real mobile UI:** `mobile-ui/www` is served unchanged, with a simulated native bridge that answers the planned `party.*` methods ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)) for a chosen scene phone.
- **The DJ app:** an embedded helper from [`node/`](../node). The DJ app connects in **Remote helper** mode, and its party takes over the booth PA. Simulated phones then discover it and join it through the reach rule ([`PROTOCOL.md` §8](../docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)).
- **A dashboard:** a map with terrain contours; sync-spread, echo-risk, level, and sound-direction overlays; party reach circles; draggable devices; the selected phone's screen; air and probe settings; and the calibration report.

**Status:** implemented and tested (`npm run check -w appx-simulator`), and verified in a browser preview. The acoustic model is a first-order engineering model, not a room-acoustics solver. Its results guide design decisions; they do not certify an installation.

## What it has shown so far

These findings come from the default hill scene. Re-check them after changing the model.

- **Near-ultrasonic probes are short-range.** Air absorbs about 0.38 dB/m at 19 kHz. A phone's 72 dB probe reaches about 50 m in quiet air, and less with music. The 100 m reach rule of §8 is longer than that, so far phones join but stay silent ("Tuning in to the room…").
- **GCC-PHAT fails outdoors.** Whitening every bin discards the matched filter's time-bandwidth gain (about 20 dB for 50 ms × 2 kHz). The default detector is therefore a band-limited matched filter with a noise-floor (CFAR) threshold. PHAT stays selectable for comparison.
- **The DJ's microphone cannot hear phones next to a PA.** The PA's own music buries the phones' probes there, even after the program cancellation that every device can apply because it knows the audio. PA pairs therefore use **one-way** ranging from the PA, where the DJ app holds the reference clock. Two-way ("BeepBeep") ranging is used between phones, and it cancels clock offsets and output latency.
- **Coarse location removes false detections.** A range that disagrees with the GPS distance by more than 4σ (at least 15 m) is rejected. This is §7's "location seeds the acoustic search".
- **Clock sync, not acoustics, limits alignment.** Two-way ranging reaches a few centimetres. The spread left at the listening point is the phones' §2 clock-sync residual, set to ±1.4 ms in the scene.
- **Alignment for one point echoes elsewhere.** Delays chosen for the dance floor make copies arrive more than 50 ms apart across most of the hill (see the echo-risk overlay). Per-zone alignment is an open design question.

## Local Rules

- **Tool, not product.** Nothing here ships, and product code must not import from `simulator/`. The estimators in [`src/calibration/estimate.ts`](src/calibration/estimate.ts) are a prototype of §7. The product versions belong in the native cores and in `dsp`, with shared test vectors; move them there when §7 is implemented, and then make the simulator call or match them.
- **Contracts stay single-sourced:**
  - Signal processing (correlation, peak picking) comes from `appx-dsp`, never a second implementation here.
  - The speed of sound and the alignment rule are oracle copies of PROTOCOL §3, tested against the native cores' vectors ([`test/estimate.test.ts`](test/estimate.test.ts)).
  - Auto-join decisions reuse `describePlayer` from `appx-mobile-ui/party`.
- **Ground truth and estimate are separate.** `Device` fields such as `outputLatencyS`, `syncErrorS`, `selfDistanceM` and `mic` are the truth, and estimators must not read them. Estimators use only recordings and `scene.estimator` (what devices would assume or know), plus the device kind. Scoring code compares the two.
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

`startSimulator({ host, port, helperPort, scene, calibrationDebounceMs })` returns `{ url, helperUrl, simulation, close }`. It starts the helper (`createHelperServer`), loads `appx-dsp.wasm`, starts the `Simulation`, and serves:

| Route | Purpose |
| --- | --- |
| `GET /` and `/web/*` | Dashboard files from [`web/`](web). |
| `GET /phone/?device=<id>` | `mobile-ui/www/index.html`, with `/web/phone-bridge.js` injected before `js/main.js`. |
| `GET /phone/*` | Other `mobile-ui/www` files. |
| `GET /api/state` | Scene, parties, phones, settings, the last report, and `version`. |
| `GET /api/terrain` | A 160 × 120 height grid. |
| `GET /api/field?mode=estimated\|ideal\|none` | An 80 × 60 grid of sync spread, echo, level, and direction. |
| `POST /api/bridge?device=<id>` | Android-style bridge envelope `{ id, method, params }` → `{ id, ok, result \| error }`. |
| `POST /api/device` | `{ id, x?, y?, locationOff? }`. |
| `POST /api/settings` | Air, probe, detector, music, cancellation, auto players, and playback mode. |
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
  - Booth-party phones move from `calibrating` to `in_sync` only once a calibration round aligns them.
  - Phones in other parties are not simulated acoustically; they report `in_sync` after 3 s.
- **Calibration:**
  - Members are the PA, the reference device, and the booth's phones.
  - A membership or scene change schedules a round (debounced).
  - `field(mode)` is cached until the next change, and `version` tells the dashboard to refetch.
- **Bridge:** `bridge(deviceId, method, params)` implements `app.info` and `party.nearby`/`join`/`leave`, with `invalid_params`, helper error codes, and `unknown_method`.

### [`src/party/helper-peer.ts`](src/party/helper-peer.ts)

`HelperPeer.connect(url)` waits for `welcome`. It also provides `request(message, replyType)`, which rejects on `error` with a `HelperError`, `onMessage`, and `close`.

### [`src/party/reach.ts`](src/party/reach.ts)

`nearbySets(phone, parties, reachMeters)`: the §8 rule. The distance is horizontal, to the nearest member other than the phone itself; sets are in reach within R; results are nearest first.

### [`src/world/`](src/world)

- [`scene.ts`](src/world/scene.ts):
  - Types: `Device`, `Reflector`, `NoiseSource`, `ProbeSpec`, `VirtualParty`, `EstimatorAssumptions`, and `Scene`.
  - `PROBES`: `ultrasonic` 18–20 kHz, `high` 14–16 kHz, and `audible` 2–6 kHz, all 50 ms.
  - `hillScene()`: the default venue. The PA's microphone is 3 m in front of it; phones have varied latencies (45–240 ms) and sync residuals (±1.4 ms).
  - `bandLevelDb` and `sumDb`.
- [`terrain.ts`](src/world/terrain.ts): `heightAt` (a tilted plane plus Gaussian hills), `obstruction` (worst Fresnel–Kirchhoff ν along the ray, with ITU-R P.526 knife-edge loss), and `groundImage`.
- [`atmosphere.ts`](src/world/atmosphere.ts): `speedOfSound` (§3) and `airAbsorptionDbPerMeter` (ISO 9613-1; tested against the ISO 9613-2 table).
- [`propagation.ts`](src/world/propagation.ts):
  - `propagate(scene, source, receiver, frequency, { ground, reflections })` returns paths with kind, length, delay, gain, and arrival azimuth and elevation.
  - `directivityDb`: the PA's horns ((1 + cos θ)/2)², floored at −25 dB.
  - `devicePosition` and `micPosition`.
- [`field.ts`](src/world/field.ts):
  - `arrivalsAt` and `metricsFor`. The metrics are spread (direct arrivals within 10 dB of the loudest), echo (a copy more than 50 ms after the first, within 20 dB), level, and the direction of the loudest arrival.
  - `computeField` evaluates the metrics on the grid, at 1 kHz.
- [`random.ts`](src/world/random.ts): `mulberry32`, `gaussian`, and `hashSeed`.

### [`src/calibration/`](src/calibration)

- [`probe.ts`](src/calibration/probe.ts): the analytic Hann-tapered linear chirp (`probeAt`), `probeSamples`, and `PROBE_RMS`. Probe levels are RMS over the probe.
- [`render.ts`](src/calibration/render.ts):
  - `renderCapture`: every path at its exact fractional delay on the receiver's drifting ADC clock, plus white noise scaled to the in-band noise level, then clipping at ±1.
  - `probeBandNoiseDb`: ambient noise, microphone self-noise, noise sources, and PA music minus `programCancellationDb`.
  - `localTime`, `splToDigital`, and `probePaths`, which include the self path and a device's own echoes.
- [`detect.ts`](src/calibration/detect.ts): `ProbeDetector` over `appx-dsp`.
  - Overlap-save blocks of 8192 samples.
  - `matched` finds the first peak at or above max(5 × median block floor, 0.3 × the strongest peak).
  - `phat` finds the first peak at or above max(0.3, 0.2 × the strongest peak).
  - It reports the lag, the margin in dB, and the matched-filter gain.
- [`estimate.ts`](src/calibration/estimate.ts): `twoWayDistance`, `oneWayDistance`, `selfLatency`, `sourceLevel`, `localize` (SMACOF per connected group, then Procrustes onto GPS), `procrustes`, `bearingDeg`, `angleDifference`, and `alignment` (§3, clamped at −24 dB).
- [`run.ts`](src/calibration/run.ts): `runCalibration(scene, dsp, { deviceIds })` returns a `CalibrationReport`:
  - **Slots and recordings:** 1.7 s slots with 1.5 s recordings.
  - **Per pair:** the ranging method is two-way when all four detections exist, and one-way (PA pairs always one-way from the PA) otherwise. A pair can also be rejected by the GPS gate.
  - **Per device:** latency, level, position (GPS → estimated), bearing error, and alignment. Uncalibrated speakers stay silent.
  - **Overall:** the detection rate, the listening-point spread, and the `estimated`, `ideal`, and `none` playback maps for `field`.

### [`web/`](web)

- [`index.html`](web/index.html) and [`dashboard.css`](web/dashboard.css): the dashboard page (dark, CSP `'self'`).
- [`dashboard.js`](web/dashboard.js):
  - Polls `/api/state` every second and refetches the field when `version` or the playback mode changes.
  - Draws the terrain (hillshade and 1 m contours) and the overlays on a canvas.
  - Drag moves a device. The selected phone's screen sits in its own slot, so its iframe never reloads on refresh.
- [`phone-bridge.js`](web/phone-bridge.js): defines `window.AppXNative` (the Android shape) and forwards each request to `/api/bridge?device=…`.

### [`test/`](test)

- `world.test.ts`: speed of sound, ISO absorption, hill obstruction, path geometry, and directivity.
- `estimate.test.ts`: two-way and one-way ranging, the native alignment vectors, localization, and Procrustes.
- `calibration.test.ts`: a quiet flat field (all probes heard; phone pairs within 8 cm; PA pairs within 0.5 m; latency within 0.3 ms; delay within 0.5 ms), the ultrasonic range limit, and no detections in pure noise.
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
  - Diffraction uses a single knife edge.
  - Probe paths use the band-centre frequency (narrow-band approximation).
- **Devices:**
  - Phones are omnidirectional, with flat microphone and loudspeaker responses.
  - The DJ microphone's position is a fixed offset.
- **Calibration:**
  - The alignment treats the floor reference device as the listening point.
  - No per-zone alignment, continuous refinement from program material, or recalibration on movement.
- **Parties:** only the booth party is simulated acoustically, and the DJ app's own audio is not transmitted (transmission is not implemented).
- **Alignment planning:** the embedded helper plans by default ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)), but calibration results are not sent as reports, so the planner never sees the simulated phones yet.
- **Tests:** no browser tests of the dashboard.
