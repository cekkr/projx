# projX Web UI ↔ Native Bridge

**Status:** Bridge version 1. Implemented on iOS and Android, and exercised by the shared web UI in [`mobile-ui/`](../mobile-ui).

Both apps are thin native shells. They show the same HTML/CSS/JS user interface from [`mobile-ui/www`](../mobile-ui/www) inside a WebView, and they expose native capabilities through this bridge. The bridge exists so the UI is written once while timing, audio, networking, and platform permissions stay native.

Change this document first, then [`mobile-ui/www/js/bridge.js`](../mobile-ui/www/js/bridge.js), both `BridgeRouter` implementations, and their tests, in the same change.

## 1. Rules

- **The UI never computes timing or acoustics.** The JavaScript UI MUST NOT reimplement anything in [`PROTOCOL.md`](PROTOCOL.md); it asks the native core through the bridge. This keeps the Swift and Kotlin cores the only two implementations.
- **Native validates everything.** Bridge input is untrusted. `BridgeRouter` validates parameters and returns `invalid_params` instead of calling a core function that would trap or throw.
- **Only bundled content gets the bridge.** The WebView loads only the bundled `www/` directory from a fixed origin. Navigation to any other origin is cancelled, and the bridge is registered only for that origin and the main frame.

| Platform | Page origin | JS entry point | Native owner |
| --- | --- | --- | --- |
| iOS | `projx://app/` (custom `WKURLSchemeHandler` serving the bundle's `www/`) | `window.webkit.messageHandlers.projx.postMessage(request)` returns a Promise of the response envelope | `WebAppView.swift` and `BundleSchemeHandler.swift` in `ios/ProjX/` |
| Android | `https://appassets.androidplatform.net/assets/www/` (`WebViewAssetLoader`) | `window.ProjXNative.postMessage(json)`; replies arrive on `ProjXNative.onmessage` | `WebAppHost.kt` in `android/app/` |
| Desktop browser (development) | any | none; calls reject with `bridge_unavailable` | `bridge.js` |

## 2. Envelopes

A request is `{ "method": string, "params": object }`. On Android it also carries a numeric `"id"`, serialized as a JSON string because `ProjXNative.postMessage` accepts only strings.

A response is one of:

- `{ "ok": true, "result": object }`
- `{ "ok": false, "error": { "code": string, "message": string } }`

On Android the response echoes `"id"`. On iOS the reply handler resolves the promise directly, so no id is needed.

Error codes:

| Code | Meaning |
| --- | --- |
| `bad_request` | The envelope is not an object, or `method`/`params` has the wrong type. |
| `unknown_method` | No such method in this bridge version. |
| `invalid_params` | A parameter is missing, has the wrong type, or is out of range. |
| `bridge_unavailable` | Raised by `bridge.js` only, when no native bridge exists. |
| `invalid_response` | Raised by `bridge.js` only, when a reply is malformed or the native side rejected the call. |
| `timeout` | Raised by `bridge.js` only (Android), when no reply arrives within 10 s. |

Numbers are JSON numbers. Nanosecond values fit exactly in a double for the magnitudes used here (below 2⁵³).

## 3. Methods (version 1)

### `app.info`

- **Params:** none.
- **Result:** `{ "platform": "ios" | "android", "appVersion": string, "bridgeVersion": 1 }`.

### Diagnostics only

`acoustics.preview` and `alignment.compute` take manually entered distances. They exist to exercise the native math and MUST NOT become the user-facing setup flow; placement comes from automatic calibration ([`PROTOCOL.md` §7](PROTOCOL.md#7-automatic-calibration--planned)). No phone screen calls them any more; they remain covered by the router tests.

### `acoustics.preview`

- **Params:**
  - `distanceMeters`: number, finite, 0–1000.
  - `temperatureCelsius`: number, optional, finite, −50 to 60. Defaults to 20.
- **Result:** `{ "speedOfSoundMetersPerSecond": number, "propagationDelayMilliseconds": number }`.

### `alignment.compute`

- **Params:**
  - `speakers`: 1–64 items of `{ "id": non-empty string, "distanceMeters": number 0–1000 }`.
  - `temperatureCelsius`: number, optional; same rule as above.
- **Result:** `{ "speakers": [ { "id", "delayNanos", "gainDb", "linearGain" } ] }`, in input order. Computed by `SpeakerAlignment.compensate`.

Parameter limits are `BridgeRouter` constants. Keep both platforms and this table identical.

## 4. Planned: party discovery

Status: **Planned**, not part of bridge version 1. The player screen ([`mobile-ui/www/js/views/player.js`](../mobile-ui/www/js/views/player.js)) already calls these methods. Today both apps answer `unknown_method`, and the screen shows "Coming soon". In a desktop browser, [`preview-party.js`](../mobile-ui/www/js/preview-party.js) simulates them. Implementing them bumps the bridge to version 2 and needs this section, both `BridgeRouter`s, both platform hosts, and their tests in one change. Behavior follows [`PROTOCOL.md` §8](PROTOCOL.md#8-nearby-discovery-and-reach--planned).

A **set** is `{ "sessionCode": string, "name": string, "speakerCount": number, "distanceMeters": number | null, "reachable": boolean }`. It contains no coordinates: location stays on the device.

#### Peer previews and privacy (UI / simulator prototype)

Before joining, the graph uses only `speakerCount` to draw anonymous speaker markers and an aggregate remainder. These are a count illustration, not individual identities or positions. Discovery must return only parties the viewer may discover.

A joined set may additionally contain `peerMap: { "nearby": [{ "peerId": string, "name": string, "sync": "joining" | "calibrating" | "in_sync" | "covered" | "standby" | "no_signal" }], "fartherCount": number, "unlocatedCount": number }`. All counts and entries exclude the viewing phone; they describe speaker peers only. `peerId` is random per connection. Names are optional, at most 40 characters. Missing `peerMap` means peer detail is unavailable, not that the party is empty.

- The producing device must filter **before** returning the bridge result: only confirmed nearby speakers may have individual entries. Farther or unlocated speakers expose counts only: no identifiers, names, coordinates, bearings, distances, or per-peer links. Uncertain proximity defaults to unlocated. Turning location/proximity off removes individual entries on the next snapshot.
- The simulator prototype uses a conservative horizontal distance of at most 25 m to classify nearby speakers; real-device proximity still needs the planned native calibration/discovery work. This threshold is a UI disclosure rule, independent of party reach and audio scheduling.
- The UI copies known fields only and repeats the minimization. Graph placement is schematic, including for nearby peers; it must never derive geography from peer IDs or hidden fields. Leaving removes peer details immediately.
- The DJ sees the complete session membership graph, with every peer, role and alignment state. Completeness does not override the project rule that exact device coordinates remain on-device.

These optional shapes (`peerMap`, and `details` under `party.nearby`) are implemented by the browser preview and simulator. Native bridge v1 still answers `unknown_method` to `party.*`, except in debug builds with a link of §5 or §6; implementing native discovery remains a version-2 change across both platform hosts, routers and tests. This addition does not activate those methods or weaken that parity requirement.

The simulator receives each speaker's own `acoustic.state` from the helper and uses it to report planner-dependent sync states in both planner modes. The native control cores accept the same message, and a debug build joined to a live helper (§6) reports from it. [Helper protocol](PROTOCOL.md#6-helper-protocol-v0--implemented-in-node)

### `party.nearby`

- **Params:** none.
- **Result:** `{ "location": "searching" | "ready" | "denied" | "unavailable", "sets": [set], "joined": null | set + { "sync": "joining" | "calibrating" | "in_sync" | "covered" | "standby" | "no_signal", "details"?: details } }`.
  - `sync`: `joining` until the helper accepts the phone; `calibrating` while it is measured or waits for a plan; `in_sync` while it plays an accepted plan (or follows the flow), on the PA's wavefront or relaying beyond its reach ([`PROTOCOL.md` §10.5](PROTOCOL.md#105-the-relay-field-a-plateau-and-waves-beyond-the-pas-reach-p2p-57)); `covered` when the planner found it `late` ([`PROTOCOL.md` §10.2](PROTOCOL.md#102-delivery-bound-and-the-live-zone)): it stays silent because the PA reaches its listeners before its program could; `standby` when the planner silenced it (`excluded`, `incoherent`, or `infeasible`): another speaker plays for its listeners; `no_signal` when its delivery promises no delay at all (more than 5 % of the program never arrives, PROTOCOL §10.2), whatever the planner then says. An unknown value reads as `joining`.
  - `details` (optional, joined only): what this phone does and measures, as facts for display. Every member is optional and may be `null` when unknown; the UI shows only what is present, computes nothing from it, and never offers it as a setting:
    - `playback`: `{ "afterStageMs": number ≥ 0, "timing": "stage" | "wavefront" | "relay", "softerDb": number ≥ 0, "bandLimited"?: true }`. `afterStageMs` is the accepted plan's delay after the PA plays (PROTOCOL §9–§10; after the DJ set's own look-ahead, §10.7); `bandLimited`, present only when true, says the plan put the phone on the band-limited program (PROTOCOL §10.7), which the screen calls the lighter stream; `timing` is the planner state behind it (`aligned` reads `stage`); `softerDb` is how far the plan's loudest playing band is under the level the user set (0 when one band plays at full level; band gains never go above it).
    - `delivery`: `{ "route": "internet" | "bluetooth" | "both" | "offline", "codec": string (at most 16 characters), "kbps": number, "latencyMs": number, "bluetoothPercent": 0–100, "lossPercent": 0–100, "dropoutsPerMinute": number ≥ 0 }` (PROTOCOL §10): where the program's first copies come from (`bluetooth` at 90 % or more over the mesh, `internet` at 10 % or less, `both` between), the stream's codec and the bitrate it receives (with adaptive bitrate, PROTOCOL §10.6, the rung most of its frames came at), the delivery bound (the time within which 99.5 % of frames arrive, from capture), the frames lost while measuring, and gaps longer than concealment hides at the delay it plays (`null` while it does not play). The simulator measures each of these from its own pipelines ([`simulator/PHONE_EXPERIMENTS.md`](../simulator/PHONE_EXPERIMENTS.md)).
    - `room`: `{ "noiseDb": number | null, "speakersHeard": integer ≥ 0 }`. The microphone measures ambient noise while its own loudspeaker is silent, after cancelling the party's program and removing the expected residual. `noiseDb` sums the usable §9 bands in dB SPL. The simulator measures all six bands in one recording and returns `null` when the recording clips or the residual masks more than half the bands. `speakersHeard` counts the other speakers the microphone identified in the last calibration round. The bridge returns only counts and levels.
  - `sets` is ordered nearest first, and `reachable` follows the reach rule of `PROTOCOL.md` §8.
  - Native requests location permission when discovery starts, not earlier.
- **Polling:** the screen calls it every 2 s while visible. A later version may push updates instead.

### `party.join`

- **Params:** `sessionCode`: string, validated by native with the helper's session-code rule (`PROTOCOL.md` §6).
- **Result:** `{}`. It switches parties if the phone is already in one. Helper errors (for example `session_not_found`) come back as bridge errors with the same code.

### `party.leave`

- **Params:** none.
- **Result:** `{}`.

## 5. Development: the venue simulator link (debug builds only)

Status: implemented in both shells, **debug builds only**. It is a development tool, not bridge version 2: native `party.*` is still Planned (§4), `app.info` still reports `bridgeVersion: 1`, and release builds behave exactly as described above.

A debug build can drive one simulated phone of the [venue simulator](../simulator/AGENTS.md). The phone UI then runs inside the real native shell and WebView, against the simulator's parties, reach rule, and plans.

- **Enabling it:** the build must be debuggable, and the launch must name the simulator and a scene phone. Otherwise the link does not exist.
  - iOS: launch arguments `-ProjXSimulatorURL http://127.0.0.1:8790 -ProjXSimulatorDevice f40`.
  - Android: intent extras `projx.simulator.url` = `http://10.0.2.2:8790` (the emulator's name for the development machine) and `projx.simulator.device` = `f40`.
- **Validation** (`SimulatorLink.parse` in both cores): `http` only; host `127.0.0.1`, `localhost`, or `10.0.2.2`; an explicit port; no user, path, query, or fragment. The device id is 1–32 characters from `A–Z a–z 0–9 _ -`. Anything else leaves the link off.
- **Forwarded methods:** `party.nearby`, `party.join`, `party.leave`, and the venue audition below use `POST <url>/api/bridge?device=<id>` with `{ method, params }`. The shell handles `simulator.stopListening` locally. Other methods stay with `BridgeRouter`.
- **Replies:** the simulator's envelope is checked (`SimulatorLink.response`) and copied field by field: `ok`, then `result` (an object) or `error` (`code` from `a–z` and `_`, and `message`). Anything else becomes `invalid_response`. When the simulator cannot be reached within 5 s, the code is `simulator_unreachable`.
- **Network:** Android declares `INTERNET`, with cleartext allowed to those three hosts only, in the debug manifest ([`android/app/src/debug/`](../android/app/src/debug)); the release manifest has no network permission. iOS makes the request only in `#if DEBUG` code.
- **Venue audition:** `joined.details.simulatorAudio: true` makes **Hear the simulated venue** available when the joined booth has a calibration round. The browser phone preview omits the flag. On `simulator.listen` (no params), the simulator renders four seconds of its synthetic DJ track at the virtual phone's microphone. The render includes the PA, any speakers executing their plans, echoes and venue noise. It returns `waveBase64`, a fixed-size 48 kHz mono PCM16 WAV with attenuated, faded ends. The native shell holds it in memory, plays it on demand, and returns `{}` once playback starts. The shell reports errors through the usual bridge envelope, with `simulator_audio_unavailable` outside a calibrated booth and `simulator_audio_cancelled` when stopped before playback. `simulator.stopListening` (no params, result `{}`) cancels pending or active playback. Joining, leaving, hiding the view, and route cleanup also stop the audition. This recording is a development monitor of the venue's current plans. The live program plays through the helper link (§6) instead.
- **Native PCM and timing rehearsal:** the audition checks the canonical 44-byte WAV header and decodes the samples in memory. iOS plays a PCM buffer through `AVAudioEngine`. Android writes a static `AudioTrack` buffer. Each backend can read two advancing frame and monotonic timestamp pairs from its output path and validates them with `OutputClock` for local diagnostics. The iOS timestamps describe the output node's render timeline. Android uses `AudioTrack` presentation timestamps. The clock read is observational. The audio backend controls playback and completion independently of diagnostics.
- **Moving car scene:** the two car phones `c1` and `c2` join the festival crowd. Their audition plays four seconds of the [car cabin reference](PROTOCOL.md#moving-speaker-trial), centred on closest approach and mixed with simulated venue and road noise. The festival phones keep their venue audition. A DJ app takeover waits for the new booth's calibration before enabling audition again. Both native shells use the existing WAV path.
- **Whisper playback:** when a phone plays at whisper level, Sound check shows the fallback delay and attenuation in the existing `details.playback` fields. The native audition includes the quiet program as rendered by the simulator.
- **Connection loss:** if a poll fails, a joined screen shows that it is checking the connection and hides the Sound check until a fresh snapshot arrives.

## 6. Development: a live helper (debug builds only)

Status: implemented in both shells, **debug builds only**. Like §5 it leaves bridge version 1 and release builds unchanged. A phone with it joins a real party, receives its program and plays it on its own speaker ([`PROTOCOL.md` §10.8](PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). It stands in for discovery (§8 there) and calibration (§7 there), which do not exist yet.

- **Enabling it:** the build must be debuggable, and the launch must name the helper.
  - iOS: launch arguments `-ProjXHelperURL ws://192.168.1.20:8787/ws -ProjXPartyCode ABC234 -ProjXStageMs 35`.
  - Android: intent extras `projx.helper.url`, `projx.helper.code` and `projx.helper.stageMs` with the same values. From the emulator the development machine is `10.0.2.2`.
- **Validation** (`HelperLink.parse` in both cores): `ws://<address>:<port>/ws`, where the address is IPv4 and either loopback (127/8) or private (10/8, 172.16/12, 192.168/16). Host names are refused. The code and the stage time are optional. With a code the phone joins at once, otherwise when the user types one. Anything else leaves the link off.
- **Stage time:** 0–3,000 ms, how long the PA's sound takes to reach this phone. The phone reports it as its measurement of the PA, because the planner gives no plan without one. It exists only as a launch setting and appears on no screen. Without it the phone receives the program, reports its delivery, and stays silent in `calibrating`.
- **Methods:** the shell answers `party.nearby`, `party.join` and `party.leave` itself, ahead of §5's link when both are set. `party.nearby` gives `location: "ready"`, no `sets`, and the joined party, whose `distanceMeters` is `null`. `sync` and `details.playback` come from the planner's state and the accepted plan, `details.delivery` from the last 30 s (`codec`, `lossPercent`, `latencyMs`). `route` and `bluetoothPercent` appear once neighbours bring more than a tenth of the frames ([`PROTOCOL.md` §10.9](PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)), which needs a Bluetooth adapter that neither shell has yet.
- **Join errors:** `invalid_params`, `cancelled` (left or joined elsewhere meanwhile), `helper_unreachable`, `session_closed`, or the helper's own code.
- **Lost connection:** the shell joins again every 2 s until the party is over or the user leaves. The screen reads `joining` meanwhile.
- **Screen:** it stays on while the link exists, because background playback is not implemented.
- **Rehearsal:** `npm run experiment:transport -w projx-simulator -- --music <file> --serve 120` hosts a party on this machine and prints its address and code.
