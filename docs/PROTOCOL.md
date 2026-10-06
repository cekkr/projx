# AppX Synchronization Model and Wire Protocol

**Status:** Draft v0.

- §2–§4: the timing math is implemented and unit-tested in both native cores.
- §6: the helper protocol is implemented in [`node/`](../node). The DJ app uses it as host (session create and peer list); the phone apps do not speak it yet.
- §5: the direct device-to-device transport is **Planned**.
- §7: automatic calibration (microphone and location) is **Planned**. A prototype runs in the [simulator](../simulator/AGENTS.md), with the detection kernel in [`dsp/`](../dsp).
- §8: nearby discovery and reach is **Planned**. The phone UI already displays it, using simulated data in desktop-browser previews only.
- §9: spatial alignment plans (a first slice of [`P2P_SoundPropagationProtocol.md`](P2P_SoundPropagationProtocol.md)). Band controls, plan acceptance, and delay transitions are implemented and unit-tested in both native cores; the solver and planner are implemented in the helper and the DJ app. No device measures or plays yet; the [simulator](../simulator/AGENTS.md) runs the whole loop with simulated devices.
- §10: the delay budget, the live zone, the relay field beyond the PA's reach, and hybrid internet + Bluetooth delivery. The planner's side (`late`, `wavefront`, and `relay`, §9.4) is implemented in the helper and the DJ app; delivery itself is **Planned**, with a prototype in the simulator.

This document is the cross-platform contract between the iOS app ([`ios/`](../ios)), the Android app ([`android/`](../android)), the DJ desktop app ([`dj-app/`](../dj-app)), and the Node.js helper ([`node/`](../node)). A DJ device and speaker devices from different platforms must interoperate, so every implementation MUST produce the same results for the same inputs. Change this document first, then every implementation and its tests, in the same change. The separate web-UI↔native contract is [`BRIDGE.md`](BRIDGE.md).

## 1. Vocabulary and time base

- **Host / DJ:** the device that owns the session and the audio source. "DJ" is the user-facing name; code uses `host`.
- **Speaker:** a peer device that joins a session and plays the audio through its own output (built-in speaker, Bluetooth/wired speaker, etc.).
- **Helper:** the optional Node.js server in [`node/`](../node). It runs either on the venue network or in the cloud (§5).
- **Listening reference point:** the location where wavefronts from all speakers must arrive aligned and at equal level (normally the dance floor centre).
- **Local clock:** each device's monotonic clock, in signed 64-bit **nanoseconds**. Wall-clock time (`Date`, `System.currentTimeMillis`) MUST NOT be used for scheduling.
  - iOS: `clock_gettime_nsec_np(CLOCK_UPTIME_RAW)`, the same base as `mach_absolute_time` / `AVAudioTime.hostTime`.
  - Android: `System.nanoTime()` (`CLOCK_MONOTONIC`), the same base as `AudioTimestamp.nanoTime`.
  - Helper: `process.hrtime.bigint()` measured from process start (`helperNowNanos`).
- **Reference clock:** the clock that scheduled instants are expressed in. Direct sessions use the host's local clock. Which clock helper-mediated sessions use is an open decision (§5).

## 2. Clock synchronization

A speaker estimates `offset = referenceClock − localClock` with NTP-style (Network Time Protocol) four-timestamp exchanges:

| Symbol | Meaning | Clock |
| --- | --- | --- |
| `t0` / `clientSend` | speaker sends request | local |
| `t1` / `hostReceive` | reference receives request | reference |
| `t2` / `hostSend` | reference sends reply | reference |
| `t3` / `clientReceive` | speaker receives reply | local |

- `offset = ((t1 − t0) + (t2 − t3)) / 2`
- `roundTrip = (t3 − t0) − (t2 − t1)`
- Integer division truncates toward zero (Swift `/` and Kotlin `/` on `Int64`/`Long` both do this).
- A sample is rejected when `t3 < t0`, `t2 < t1`, or `roundTrip < 0`.
- The estimator keeps the most recent `windowSize` (default 32) accepted samples and uses the one with the **smallest round trip**; the first such sample wins ties. Its uncertainty bound is `roundTrip / 2`.
- Conversions: `local = reference − offset`, `reference = local + offset`.

## 3. Acoustic compensation

- Speed of sound in dry air: `c(T) = 331.3 · sqrt(1 + T / 273.15)` m/s, `T` in °C, `T > −273.15`. The default temperature is 20 °C (≈ 343.2 m/s).
- Propagation delay: `distance / c(T)` seconds. Distances are metres from a speaker to the listening reference point, finite and `≥ 0`.
- **Delay alignment:** for speakers at distances `dᵢ` with farthest distance `D`, speaker `i` adds `(D − dᵢ) / c(T)` of delay so all wavefronts reach the reference point together. The farthest speaker adds 0. Delay is rounded to the nearest nanosecond.
- **Level alignment (free-field inverse-square law):** speaker `i` applies `gainDb = 20 · log10(max(dᵢ, 0.5) / max(D, 0.5))`, clamped to `≥ −24 dB`. Gains are never positive; the farthest speaker plays at 0 dB. Linear gain is `10^(gainDb / 20)`.
- Device loudness differences and room reflections are **not** modelled yet.
- **Where distances come from:** users MUST NOT be asked to type distances or delays. Distances, and ideally the full per-speaker delay, come from automatic calibration (§7). The phone UI has no manual distance inputs; the bridge's `acoustics.preview` and `alignment.compute` methods remain as native diagnostics only.

## 4. Playback scheduling

Given a start instant `S` on the reference clock, a speaker submits its first audio frame at local time:

`submitLocal = (S − offset) + compensationDelay − outputLatency`

where `outputLatency` is the local device's measured output latency (the time from submitting a frame to sound leaving the speaker).

## 5. Connection modes

AppX uses a hybrid model. The DJ runs the **DJ desktop app** ([`dj-app/`](../dj-app)), which is the session host: it captures and transmits the music and creates the party. The phones join as speakers. The same session concepts (host, speakers, clock probes, relayed control, audio frames) run over three transports:

| Mode | Status | Transport | Typical use |
| --- | --- | --- | --- |
| **Helper, cloud** | Helper implemented (§6); DJ app host connection implemented; phone client **Planned** | WebSocket over TLS to a public helper | Practical default: works across networks and with no venue setup. |
| **Helper, LAN** | Implemented in the DJ app, which embeds the helper (bound to `0.0.0.0`); phone client **Planned** | WebSocket to the DJ computer on the venue Wi-Fi | Lowest latency. The helper runs in the DJ's own process. |
| **Direct** | **Planned** | DNS-SD/Bonjour `_appx._udp` discovery on the local network, UDP for probes and audio; later a Bluetooth peer network | Sessions with no helper at all. |

The program itself reaches the speakers over the internet **and** a Bluetooth mesh at once, in every mode (§10.4).

Rules for every mode:

- Enum values on the wire are lower-case strings: `"host"`, `"speaker"`.
- Every message carries a protocol version (`"v"`), so mixed app versions can refuse incompatible peers.
- **Open decision: clock authority in helper-mediated sessions.** Speakers can probe either the host (through the relay) or the helper directly (§6 `clock.probe`). Relayed probes cross two network paths, and their asymmetry inflates error, which cloud round trips can push into audible echo (above about 10 ms). Probing the helper directly makes the helper the reference clock for both host and speakers. In LAN mode the helper runs inside the DJ app, so "helper clock" and "host clock" are the same process. Decide, implement, and document this before playback is wired to a helper.

## 6. Helper protocol v0 — implemented in `node/`

- **Endpoint:** WebSocket at `ws(s)://<helper>/ws`, plus `GET /health` (JSON status) on the same HTTP server.
- **Framing:** text frames are JSON control messages carrying `"v": 0`. Binary frames are audio payloads, opaque to the helper.
- **Limits:** the maximum frame size is 64 KiB. Display names are optional, at most 40 characters, and trimmed.
- **Session codes:** 6 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, with no `0`/`O`/`1`/`I`. Input is case-insensitive.

Client → helper:

| `type` | Fields | Effect |
| --- | --- | --- |
| `session.create` | `name?`, `planner?` (`"helper"`, the default, or `"host"`) | Creates a session with the sender as host. Replies `session.created`. `planner` chooses who plans spatial alignment (§9.1). |
| `session.join` | `sessionCode`, `name?` | Joins as a speaker. Replies `session.joined`. |
| `session.leave` | none | Leaves. Replies `session.left`. If the host leaves, the session closes. |
| `clock.probe` | `t0` (integer ns, sender's clock) | Replies `clock.reply` with `t1`/`t2` on the helper clock. |
| `relay` | `to`, `payload` (object) | Forwards `{ type: "relay", from, payload }`. A speaker may address only `"host"` or the host's peer id. The host may address a speaker's peer id or `"all"`. |
| *(binary frame)* | audio bytes | Host only. Forwarded unchanged to every speaker. A speaker whose send buffer exceeds 1 MiB misses that frame (counted in `/health`). |
| `acoustic.report` | §9.3 fields | Any member. Helper planner: replaces the member's previous report and schedules a solve. Host planner: forwarded to the host with `from`; the host itself gets `forbidden`. |
| `acoustic.ack` | `version`, `accepted`, `reason?` (§9.5) | Any member. Helper planner: recorded in `acoustic.status`. Host planner: forwarded to the host with `from`; the host itself gets `forbidden`. |
| `acoustic.plan` | `to`, §9.5 fields | Host only, in host-planner sessions only (otherwise `forbidden`). Forwarded to speaker `to` without `to` (`unknown_peer` if it is not a speaker of the session). |

Helper → client:

- `welcome` `{ peerId, protocolVersion }`: first message on every connection.
- `session.created` `{ sessionCode, peerId, planner }`: `planner` is the effective planner (§9.1).
- `session.joined` `{ sessionCode, peerId, hostPeerId }`
- `session.peers` `{ sessionCode, peers: [{ peerId, role, name }] }`: sent to every member after each membership change. The host is listed first.
- `session.left` `{ sessionCode }`
- `session.closed` `{ sessionCode, reason: "host_left" }`
- `clock.reply` `{ t0, t1, t2 }`
- `relay` `{ from, payload }`
- `acoustic.plan` §9.5 fields: the recipient's own plan entry, from the helper planner or forwarded from the host.
- `acoustic.report` `{ from, …§9.3 fields }` and `acoustic.ack` `{ from, version, accepted, reason? }`: to the host of a host-planner session.
- `acoustic.status` `{ planVersion, coherent, maxArrivalSpreadNanos, speakers: [{ peerId, state, delayNanos, planVersion, ackedVersion, reason, bandLimited? }] }`: to the host of a helper-planner session, after each solve, acknowledgement, or membership change that alters it. `state` is `waiting` (no report yet), `unmeasured`, `aligned`, `wavefront` (plays on the host's wavefront, §10.3), `relay` (plays off the host's wavefront, in the relay field, §10.5), `late` (would have to play earlier than its window allows, §10.2), `excluded`, `incoherent`, `infeasible`, or `rejected` (§9.4–§9.5). `coherent` is true when some member is `aligned`, `wavefront`, or `relay` and none is `excluded`, `incoherent`, `infeasible`, or `rejected` (`late` is expected around the host). `delayNanos` is the last planned delay or `null` (the host's included: the DJ set's look-ahead, §10.7); `bandLimited` is present, `true`, for a speaker planned on its band-limited program (§10.7); `maxArrivalSpreadNanos` is the largest arrival difference at any point of an aligned component, or `null`.
- `error` `{ code, message }`. Codes: `bad_message`, `unsupported_version`, `already_in_session`, `not_in_session`, `session_not_found`, `session_full`, `server_full`, `forbidden`, `unknown_peer`.

The helper keeps no persistent state. Sessions live in memory and disappear when the host disconnects or the helper restarts. Authentication, rate limiting, and TLS termination are not implemented (see [`node/AGENTS.md`](../node/AGENTS.md)).

## 7. Automatic calibration — Planned

Status: **Planned** (design intent). In product code, only the `dsp` kernels exist: the FFT, and the band-limited cross-correlation that detects probes. The [simulator](../simulator/AGENTS.md) runs a prototype of everything below on a simulated hill, and its findings are recorded under "Ranging design" below.

Speaker placement and the per-speaker delay and gain MUST be detected automatically. Manual entry is a fallback for failures and a debugging aid, never the normal flow.

- **Acoustic time of flight (precise, primary):**
  1. During calibration, the DJ app plays a known broadband probe signal through the main PA (for example an exponential sine sweep or a maximum-length sequence) at a scheduled reference-clock instant. Probes should be inaudible to the crowd where possible: near-ultrasonic bands that phone microphones still capture, or low-level sequences masked by the program music. Which one works on real phone microphones and PAs is still to be measured.
  2. Each speaker phone records it with its microphone.
  3. The phone finds the arrival time by cross-correlation (GCC-PHAT, computed with the `dsp` FFT).
  4. `arrival − emission` gives the acoustic delay from the PA to that phone. Converted with `c(T)` (§3), it gives the distance.
  5. The same method with each phone emitting a short probe measures that device's actual output latency (§4). Bluetooth latency varies too much to trust nominal values.
  - Accuracy target: < 1 ms (≈ 34 cm).
- **Ranging design (from the simulator; still Planned):**
  - **Two-way ranging** between devices whose microphone sits at their loudspeaker (phones). Each device emits the probe in its own slot, and every device timestamps every arrival on its own clock. Then `d = c/2 · ((t_A←B − t_A←A) − (t_B←B − t_B←A)) + (self_A + self_B)/2`, where `self` is the loudspeaker-to-microphone distance. Clock offsets and output latency cancel.
  - **One-way ranging from the PA.** The DJ app holds the reference clock, and its microphone is not at the PA, so PA pairs use `c · (arrival on the reference clock − estimated emission)`. The receiver's §2 clock-sync residual enters the result.
  - **Output latency** comes from each device hearing its own probe: `arrival − command − self/c`.
  - **Detection:** a band-limited matched filter on the correlation envelope. An arrival must exceed 5 × the envelope's mean noise floor, and the first arrival is the earliest peak at or above 0.3 × the strongest peak. GCC-PHAT suits reverberant rooms, but outdoors it discards the time-bandwidth gain and fails.
  - **Location gate:** a range that disagrees with the coarse location distance by more than 4σ (at least 15 m) is a false detection.
  - **Masking:** every device knows the program audio, so it subtracts it before detection, like acoustic echo cancellation.
  - **Range:** air absorbs about 0.38 dB/m at 19 kHz, so a phone's near-ultrasonic probe reaches about 50 m. See the open decision in §8.
- **Coded announces (from the simulator; still Planned, not a wire contract):** instead of one device per slot, devices sound in a few shared slots and a microphone tells them apart by code. The simulator's design and findings:
  - Codes: 17.6–20 kHz split into 17 sub-bands; code k (1–16) plays chip i in sub-band `k·i mod 17`, a 7.08 ms up-chirp (one over the sub-band width; longer chips create a grating lobe ahead of the peak), at a pseudo-random phase. Worst autocorrelation sidelobe 0.22 and cross-talk 0.14 of the peak.
  - Detection: the `dsp` reference bank correlates each block with every expected code for one forward FFT. Every code's strongest copy is a leak source; a copy under the root-sum-square of nearby sources' leak bounds (0.25 each) is not a speaker. Codes in use per slot come from a graph colouring (P2P §16); devices more than 12 dB apart in level never share a slot, and devices in a slot start 250 ms apart.
  - A sounding device hears itself first (for its latency), cancels itself (26 dB with a distorting phone loudspeaker; about 50 dB would let it hear neighbours meanwhile), and ignores what its own announce and echoes can explain.
  - In the simulator this ranges as accurately as one probe per slot in a quarter of the slots, and names the wrong speaker 0 times on the hill.
- **Local PCM experiment (simulator only, not a wire contract):** [`PCM_EXPERIMENTS.md`](../simulator/PCM_EXPERIMENTS.md) tests real program samples mixed with filtered 20.1–22.5 kHz codes before oversampled speaker distortion and map propagation. A normalized matched-code gate rejects transient music that the CFAR-only prototype can name as a speaker; no-announce controls verify false detections. Audible output checks are disabled, so unsupported routes remain uncalibrated. Spectral skirts, nonlinear intermodulation, and Doppler still prevent assuming that an above-20-kHz signal is inaudible. No product calibration behavior is specified by this experiment.
- **Routes, orientation, and motion (from the simulator; still Planned, not a wire contract; P2P §52–§53):**
  - A device playing through a Bluetooth speaker has its microphone metres from its loudspeaker, so it ranges one-way from its route, like the PA. Its latency estimate is high by the route distance over `c`, and so is its playback, so the two cancel. A codec's low-pass (SBC often near 16 kHz) can remove the announce band entirely.
  - **Output check:** when a device joins it sounds one soft chirp per §9 band (0.1 s each, 15 dB under its program level) through its route. Its own microphone gives the route latency and the bands the route plays. Its neighbours give per-band levels (per-band relevance for §9.3, and the loudspeaker's axis) and audible-band arrival times for routes the announces cannot use.
  - Loudspeakers point anywhere: a phone lying face up loses about 6 dB of announce level towards its neighbours, and costs calibration coverage.
  - **Movement:** an announce 300 ppm off its reference (0.1 m/s) no longer peaks at its lag, and at walking speed detections come out wrong rather than missing. A microphone that is moving, or that hears a moving device (from its accelerometer), reads its recording at candidate rates with the `dsp` resampler before correlating: 200 ppm apart, within ±3σ of the path speed the devices' shared GNSS velocities predict. The matching rate gives the radial speed.
- **Location (coarse, secondary):** OS location and proximity signals (GPS, Wi-Fi/BLE ranging, UWB where available) group devices, detect when a phone has moved enough to need recalibration, and seed the acoustic search window. GPS alone (≈ 5 m, i.e. ≈ 15 ms) is too coarse to set delays.
- **Temperature:** from the DJ app's configuration or a weather lookup by location, default 20 °C. It enters only through `c(T)`.
- **Continuous refinement (later):** re-estimate from the program material itself (cross-correlating the known transmitted audio against the microphone signal) so drift and movement are corrected without new probe sounds.
- **Privacy:** microphone audio and precise location are processed on the device that captured them. Only derived values leave the device: delay (ns), distance (m), and a coarse zone identifier. Nothing is recorded or persisted. See the root handbook's privacy principle.

## 8. Nearby discovery and reach — Planned

Status: **Planned** (design intent). The phone UI shows this flow through the planned bridge methods in [`BRIDGE.md` §4](BRIDGE.md#4-planned-party-discovery), but no native, helper, or DJ-app code implements it yet.

Phones are **players** (speakers) by default. They find DJ sets around them and join the nearest one in reach, automatically unless the user turned auto-join off. A set's reach grows with its speakers, so a party spreads like a network: the more phones join, the larger the area it covers and the easier it is for the next phone to join.

- **Reach rule:** a set's footprint is the union of circles of radius `R` around the DJ and around every speaker already in the set. A phone is **in reach** when it is inside the footprint. `R` defaults to 100 m. Later it may depend on each device's output power and measured acoustic coverage.
- **Order and auto-join:** sets are listed nearest first, by the distance from the phone to the set's nearest member. Auto-join picks the first set in reach. A set the user left during the current visit is not joined again automatically.
- **Joining:** a phone joins through helper protocol `session.join` (§6) with the set's session code. Discovery by location needs new helper messages, which are not designed yet. A party code typed by the user is the fallback when location is off.
- **When a phone plays:** joining starts clock sync (§2) and automatic calibration (§7). A phone plays only once both are done, scheduled as in §4.
- **Where the math runs:** the reach test and distances are computed natively, with shared test vectors like the rest of this document. The phone web UI only displays `reachable` and `distanceMeters`.
- **Open decision: reach versus probe range.** A 100 m reach exceeds the ~50 m range of a phone's near-ultrasonic probe (§7). Phones can then join but not calibrate. Choose between a shorter `R`, louder or longer probes, a lower (audible but masked) probe band, and relaying calibration through intermediate phones.
- **Open decision: privacy of the reach test.** The test needs member positions, but precise coordinates MUST NOT leave a device. Candidates: members publish only coarse cells (for example geohash cells) and reach is tested at cell granularity; proximity comes from BLE or acoustic signals instead of GPS; or a combination. Decide before implementing.

## 9. Spatial alignment plans — Implemented (first slice)

Status: this section adopts a first slice of the exploratory model in [`P2P_SoundPropagationProtocol.md`](P2P_SoundPropagationProtocol.md) (cited below as "P2P §n"): bands and band controls (P2P §13–§14, §19), measurement weights, the delay graph and its checks (P2P §46.2–§46.7), jump-free transitions (P2P §47), and verify-then-execute plans (P2P §48.2).

- **Implemented:** band controls, plan acceptance, delay transitions, and report encoding (band levels included) in both native cores; the same checks, the solver, and the session planner in TypeScript ([`node/src/spatial/`](../node/src/spatial), exported as `appx-node-helper/spatial`), used by the helper and the DJ app. The planner follows the **appointment field** of P2P §56 (the "waving delay", below), **equalizes** per band where a speaker cannot be timed right (§9.4 step 6), **lowers** a speaker per band rather than exclude it (step 8), beyond the host's reach plays the **relay field** of P2P §57 (§10.5): zero latency at the DJ, the host's wavefront out to a plateau of about 600 ms, and relay zones around that plateau, never more than 1.5 s, instead of a delay that grows with the distance, and **regulates levels** per band where reports carry band levels (step 10, P2P §19–§23 and §58): every speaker comes down towards the session's party level at its zone's edge, a six-band EQ that only attenuates.
- **Not implemented:** probe capture and playback on the devices (§7), so no device sends reports yet; transfer maps, pilot assignment, tone targets other than the program's own balance, explicit zone field deformation (P2P §46.5), and group activation at a shared instant, which waits for the clock-authority decision (§5).

**The appointment field (P2P §56).** Sound is not synchronized to one clock everywhere: every listener has its own "now", the moment the program reaches it. The host (the PA) plays at once, with zero added latency, and around it every listener's now is the PA's sound cone (the DJ zone). Elsewhere a listener's now is the energy-weighted arrival of what it hears. The planner places each speaker's emission so that its sound meets those appointments wherever it goes, per band, including where its loudspeaker points; the result is a surface of delays over the venue that waves around the speakers (rising upstream of one, dipping where one leads a masked PA), not the PA's cone alone. What cannot be timed right at a listening point is equalized there: the intruding speaker's band is attenuated until masked, never boosted. A speaker's sound travels at the speed of sound; the plan only chooses when each one starts (classical spacetime geometry: sound cones and local simultaneity, no time dilation).

### 9.1 Planner

- One **planner** per session collects **reports** (derived timing measurements, §9.3) from the members, solves every member's common delay (§9.4), and sends each member its **plan** (§9.5). The device verifies a plan before executing it and acknowledges it.
- The planner is the **helper** by default. The host may ask for `"host"` in `session.create`. A helper whose planner is disabled (`APPX_PLANNER=off`) makes the host the planner, and so does a helper that predates this section: `session.created.planner` gives the effective planner, and a missing value means `"host"`.
- Members never need to know which one plans: they send `acoustic.report` and `acoustic.ack` to the helper and receive `acoustic.plan`. In host-planner sessions the helper forwards these messages (§6).
- A plan proposes; it carries no clock instant and confers no timing authority (§5). A member that loses the planner keeps executing its last accepted plan.
- **Privacy:** reports carry propagation times between peer ids, their uncertainty, and capabilities. They never carry audio, coordinates, or maps. Many pairwise times do constrain the members' relative geometry; the helper keeps them in memory for the session only.

### 9.2 Bands and band controls

- **Bands:** edges 40, 120, 300, 800, 2000, 5000, and 16 000 Hz. Band `b` covers `[edge_b, edge_{b+1})`; band 5 includes 16 kHz. Other frequencies belong to no band.
- **Controls:** `bandGainDb[6]` and `bandDelayNanos[6]` (the band corrections ε). A band is **active** when the device supports it and its gain is not `null`.
- **Gains (hearing safety):** `null` mutes the band. Otherwise a gain is finite and `−24 ≤ g ≤ 0` dB. An unsupported band must have a `null` gain.
- **Band delays:** integers. Inactive bands have 0. Active bands have values `≥ 0` whose minimum is 0, and `max − min` of `ℓ_b + ε_b` over the active bands is at most `min(maxBandSpreadNanos, 3 000 000)`, where `ℓ_b` is the device's calibrated residual chain delay (0 when uncalibrated). The limit applies to every pair of bands: corrections of 0, 1, and 3 ms fit a 3 ms limit; 0, 2, and 4 ms do not. The 3 ms cap is a trial value, not a validated threshold, and the default limit is 0 (every band shares the common delay).
- **Planner output:** 0 dB for supported bands unless equalized (§9.4 step 6: a cut to the next 0.1 dB down, or `null` below −24 dB), lowered (§9.4 step 8), cut by the relay guard (§10.5), or regulated (§9.4 step 10: towards the party level, per band, never under −24 dB but for the echo guard's mutes), `null` for unsupported bands, and all band delays 0. Tone targets other than the program's own balance are **Planned**.

### 9.3 Reports

| Field | Meaning |
| --- | --- |
| `delayWindow` `{ minNanos, maxNanos }` | Common delays this member can execute, relative to the content epoch (causality and buffer, P2P §46.7). Integers, magnitude ≤ 60 s, `min ≤ max`. A PA that AppX cannot delay reports `{ 0, 0 }`. A speaker's minimum is its delivery bound and its maximum the delay budget (§10.1–§10.2). |
| `bands` | Six booleans: the bands the member can reproduce. |
| `maxBandSpreadNanos` | Integer, 0 to 3 000 000 (§9.2). |
| `observations` | Up to 32 `{ peerId, band, propagationNanos, sigmaNanos, ageNanos, relevance }`, at most one per `(peerId, band)`. |
| `hostInaudible` | Optional boolean, sent only when true: the member listened for the host's program at its microphone (the continuous refinement of §7, seconds of the known program correlated) and found it under its noise in every band. The host is inaudible there, not merely unmeasured, so the member may relay (§10.5). Meaningless with an observation of the host. |
| `bandLimited` | Optional `{ bands, minNanos }`, sent only when offered (§10.7): with only `bands` delivered (six booleans, a non-empty subset of `bands` above), a lighter program at a lower bitrate, the member's delivery bound is shorter and its window would start at `minNanos`, an integer below `delayWindow.minNanos`. The planner uses it only for a speaker that would otherwise be `late` (§9.4). |
| `bandLevelDb` | Optional, six numbers or `null`: per band, the level in dB SPL (0 to 160) at this member's listening point of the loudest contributor it observed in that band, the level its observations' `relevance` is relative to, for the program at an equal level in every band, at the members' set volumes and neutral band gains; `null` where it observed nothing. Absent: the planner regulates no level at this member's point (§9.4 step 10). |

- A member always includes its observation of the host when it has one, even masked, ahead of the others: it places the member on the host's wavefront (§10.3).
- An observation is the first reliable arrival, at this member's microphone and in `band`, of the probe emitted by `peerId` (possibly the member itself). It is given as a propagation time: arrival minus the estimated acoustic emission, after clock and latency compensation (§7).
- Ranges: `propagationNanos` 0 to 10 s, `sigmaNanos` (one standard deviation) 0 to 1 s, `ageNanos` (time since the measurement, on the reporter's clock) 0 to 1 h, and `relevance` 0 to 1.
- `relevance` is how loud the emitter's program is for a listener at this point relative to the loudest emitter there (an amplitude ratio), times the point's listening priority (1 by default), at neutral gains. The planner rescales it under its planned gains and relative to the loudest contributor that still plays there (a silent device's listeners hear whoever plays); below 0.25 the emitter is masked there (§9.4 step 1).
- With `bandLevelDb`, an observation's level is `bandLevelDb[band] + 20·log10(relevance)` dB SPL, comparable across points and bands. A device measures it as it measures relevance (the output check's per-band chirps, or the program it correlates, §7), referred to a listener as relevance is (its own loudspeaker at 1 m). Levels are derived values: no audio leaves the device. Microphone sensitivity is factory data, so levels carry a few dB of uncertainty between devices.
- A new report replaces the member's previous one.

### 9.4 Solving the common delay and the band gains

Planner defaults: tolerance `ε_t` = 1 ms, `κ` = 2, `σ₀` = 100 µs, `T_valid` = 60 s, deadband 100 µs, settle 2 s, masking margin 1 dB, intruder margin 3 dB, wavefront lead 20 ms, an audible host's front within 1 ms; the DJ zone's look-ahead (step 0): coverage 90 %, deadband 20 ms; the relay field (§10.5): plateau 600 ms, ceiling 1.5 s, faint host −40 dB (relevance 0.01), relay zone −40 dB (relevance 0.01); level regulation (step 10): the party level the median speaker's own level at its zone's edge (within 50–93 dB SPL), over it free up to 3 dB and under it up to 6 dB, hearing ceiling 96 dB SPL per band at a microphone, zones 4–40 m with groups of 8 m, spectral weight 0.1, restraint 0.1, the echo guard off.

0. **The host's delay (the DJ zone's look-ahead, §10.7):** a host whose window allows a delay (`maxNanos > minNanos`) waits as long as its nearest speakers' delivery needs, and is held there for the solve. For every speaker that hears the host at its own microphone (relevance at least −40 dB, not faint), in its most precise band, its **need** is its window minimum less its own front (the host's time to its microphone less its own loudspeaker's): the host delay at which its program meets the host's sound there. Of the needs within the host's window (above its minimum, at most its maximum), the host takes the smallest that covers 90 % (`hostLookaheadCoverage`), rounded up to a nanosecond; it comes down only when that frees more than 20 ms (`hostLookaheadDeadbandNanos`), and rises at once. A host held in a transition keeps its planned delay. Without a look-ahead (or `hostLookahead: false`) the host keeps its previous plan or its window minimum, as in the first slice. Wavefronts (§10.3) start from this delay. A host already plays before its first plan, at its window minimum, so its first plan is a transition from there (step 11).
1. **Effective relevance and weights:** at each point (reporter, band), an observation's effective relevance is its relevance times its emitter's planned linear band gain, divided by the loudest such value among emitters that still play (neither `late`, `excluded`, nor silent for want of an appointment, step 3). It **counts** when its emitter plays and it is at least 0.25; below, the emitter is masked there. A counting observation is **precise** when `κσ ≤ ε_t`; precise ones weigh `w = effective² / (σ² + σ₀²) · exp(−age / T_valid)` (energy: a listener's now is the energy-weighted arrival of what it hears). The age includes the time since the planner received the report. Imprecise ones are **guards**: they add no weight but take part in step 5. Observations of peers that have not reported are ignored.
2. **Rows:** the unknowns are one delay `δ` per reporting member and one arrival appointment `ψ` per (reporter, band) point: the appointment field sampled at the microphones. Each weighted observation gives the row `δ_i − ψ_kb ≈ −(τ_ikb + ε_ib)`, and the planner minimizes `Σ w·r²`, so every `ψ` is the energy-weighted arrival there. A member inside its hold time (step 11) is fixed at its planned delay; a fixed member outside its window makes its component `infeasible`.
3. **Components and anchoring:** rows connect members into components. A member whose component holds no other reporting member (in no row, or linked only to its own microphone) is alone. Differences leave a component without fixed members free to shift as a whole (P2P §46.4), and the shift is chosen within the range that fits every window:
   - If some members have an accepted plan, the earliest-joined of them keeps its planned delay. One member's changed measurements then move only the members they concern (P2P §49.1: B arriving 3 ms late lowers B's delay by 3 ms and leaves A's).
   - Otherwise, in a component without the host, members with a wavefront (§10.3) set the shift: the `1/(σ² + σ₀²)`-weighted mean of (delay − target) is 0, where each target is the member's wavefront, or, with the relay field, its wavefront shifted with its relay zone's (§10.5).
   - Otherwise the tightest member sits at its window minimum. With windows starting at 0, the latest-arriving speaker gets 0, which recovers §3's `(D − d)/c`. **With a host in the session this applies only to the host's own component:** a component that neither holds the host nor has a wavefront has no appointment to meet, and its members wait (`unmeasured`) instead of playing ahead of the host's sound. So does a speaker alone without a wavefront inside its window. Both are **silent** for step 1 and are taken out before the solve is repeated.
   - If no shift fits, violators are judged with the member of narrowest window at its minimum (an undelayable host), and the worst is fixed at its nearest bound; the same happens when a fixed member leaves another outside its window. The component is solved again, at most once per member. A member still outside its window makes the component `infeasible`.
4. **Method:** Jacobi-preconditioned conjugate gradient on the weighted Laplacian, anchored by the fixed members or, when there are none, by one member held at 0 before the shift (P2P §46.4). Point nodes without a window (microphones) are first eliminated exactly: minimizing over a point whose rows are `x_i − x_p ≈ t_i` with weights `w_i` (sum `W`) leaves rows `x_i − x_j ≈ t_i − t_j` of weight `w_i·w_j / W` between its speakers, and afterwards `x_p = Σ w_i·(x_i − t_i) / W`. Each re-solve (a pin, a pass) may start from the previous values; that changes the speed, not the result. No convergence also means `infeasible`. Delays are rounded half away from zero to integer nanoseconds.
5. **Coherence:** at every point, every pair of counting observations is checked with the delays that would be sent, `Δt = (δ_i + ε_i + τ_i) − (δ_j + ε_j + τ_j)`. Two precise ones must satisfy `|Δt| + κ·√(σ_i² + σ_j²) ≤ ε_t`. A pair with a guard fails only when it certainly misses: `|Δt| − κ·√(σ_i² + σ_j²) > ε_t` (**echo guard**: an observation too coarse to verify 1 ms still proves a 100 ms echo). A component with a failing pair is incoherent, and steps 6–8 resolve it in that order, solving again after each.
6. **Equalization (P2P §56.4):** in each failing pair, the **intruder** is attenuated in that band until it is masked at that point: its level times its new gain at most `0.25 · 10^(−1/20)` of the loudest other contributor that plays there. The intruder is the speaker of the pair when the other is the host (the host's cone is the reference), or, between two speakers, the one at least 3 dB quieter there (equally loud speakers are a timing conflict for step 8). The host and members inside a hold are never attenuated; no speaker is attenuated for a point at its own microphone (its own listeners' now), nor in a band where it fails against another speaker at its own microphone (two friends' phones would only cut each other down: step 8 thins one). Gains are the smallest (most attenuating) over all its failing points, rounded down to 0.1 dB; a cut below −24 dB mutes the band (`null`), unless that would leave the speaker no band. Gains only ever come down, and start neutral at each solve.
7. **Late:** every speaker (not the host, not fixed) that the solver fixed at its window **minimum** and that still fails a pair is `late` (§10.2): all of them leave together, and do not count as exclusions. So is a speaker whose window is a single instant (its delivery promises nothing, §10.2): it is taken out before the solve rather than pin its component to that instant. **Before any of them is `late`, a speaker that offers `bandLimited` (§9.3) takes it** (§10.7): its window starts at `bandLimited.minNanos`, every band outside `bandLimited.bands` is muted, its gains restart neutral on the bands that remain, and the solve is repeated; only a speaker already on its band-limited program, or without one, is `late`. The same holds for a lowered speaker pinned at its minimum (step 8) and a lone speaker whose wavefront is earlier than its window (step 9). With the relay field the planner also runs the **relay guard** here (§10.5).
8. **Lowering, then exclusion (P2P §57.4):** otherwise, in each incoherent component, the planner takes the speaker with the largest violation (never the host or a fixed member; ties go to the most recent joiner), and with it the worst speaker of every other conflict in the component that shares no speaker and no point with those already taken (a party of many independent conflicts is lowered in parallel; a component with one conflict gives the same single speaker), and **lowers** each: in every band where it fails a pair, its gain comes down until it is masked at each failing point (`0.25 · 10^(−1/20)` of the loudest other contributor there, its own microphone included), below −24 dB muting the band, its last band kept at −24 dB. A lowered speaker keeps playing; its masked observations still time it, with their small energy, without being checked for coherence; if that timing would put it before its window opens, it is `late`. Only a component's worst speaker that cannot be lowered any further is **excluded** (one per component per pass), up to 8 per component (as first connected) per solve, or a tenth of that component's speakers when that is more (`maxExclusionShare`: a relay zone of hundreds of speakers holds as many independent conflicts as a festival of small components). Late and excluded speakers receive no new plan; a component that stays incoherent keeps its previous plans. Two phones a metre or two apart can never be coherent at both microphones (each hears itself first), so in a group of friends all but one are lowered where they conflict (P2P §51.5), and the one left is equalized where its friend stood. `thinByLevel: false` excludes instead (the first §9 slice).
9. **Lone speakers:** a speaker whose component holds no other speaker plays on the host's wavefront when it has one (§10.3; a band-limited program first, step 7): at the wavefront if that is inside its window (`wavefront`), not at all if the wavefront is earlier than its window (`late`) or later (`infeasible`). With the relay field it plays at its target (§10.5): `relay` when that is off its wavefront by more than the 20 ms lead.
   - Example (P2P §49.2): rows A − B = 40, B − C = 20, and A − C = 50 ms give A = 53.333, B = 16.667, and C = 0 ms, with residuals of ∓3.333 ms. That is the least-squares minimum, but it is not coherent at 1 ms; the three are equally loud, so none is equalized and B is excluded.
10. **Level regulation (P2P §19–§23, §58),** once delays and states are settled (it moves neither), for the reports that carry `bandLevelDb`. Each observation's energy is `10^(L/10)` with `L` its level (§9.3). Listening points, per band:
    - Each playing speaker's **zone edge**: its own microphone's arrivals referred to a listener `r` away, each from `d` (its propagation time × 343 m/s, at least 1 m) to `√(d² + r²)`, so its own loudspeaker and its group fall by about `20·log10(r)` and far sources barely change. The zone reaches half-way to its nearest playing speaker more than 8 m away (friends' phones within 8 m play as one group), at least 4 m, at most 40 m.
    - Each microphone of a playing speaker under the **hearing ceiling** (96 dB SPL per band), weighing ten zone edges; the microphone of a silent member (a listener, a late or waiting speaker) held to the party level as a zone edge is.
    - The **party level** `T`: the median, over playing speakers, of their own level at their zone's edge in bands 2–3 at neutral gains (the typical speaker's reach), within [50, 93] dB SPL.
    - The cost at a point of level `L` (the energy sum of what plays there, the host and held members fixed) is `(L − T − 3)²` above `T + 3` dB, `(T − 6 − L)²` below `T − 6` dB (zone edges only), and nothing between; each speaker's adjacent active bands are tied by `0.1·(g_b − g_{b+1})²` (an EQ, not a notch), and every cut costs `0.1·g²` (cut only as far as needed). Gains `g` in dB move between −24 dB and the gain steps 6–8 left (never above, never above 0), by Gauss–Seidel coordinate Newton steps of at most 6 dB, in member and band order, until no gain moves 0.01 dB (at most 200 sweeps).
    - Optionally (`levelEchoGuard`), at every zone edge an arrival that may land more than 50 ms off the loudest there (a source farther than `r` anywhere within ±r/c of its arrival at the microphone, its own loudspeaker r/c later) is cut to 10 dB under it, the loudest yielding under the host instead; below −24 dB such a band is muted while the speaker keeps another.
    - The result is checked like step 5 with the delays already chosen: where a pair now fails because a regulated cut unmasked an arrival, the arrivals other than the point's loudest under the step-8 gains come down with it until masked again; one that cannot (the host, a held member, one at −24 dB) raises that loudest back towards its gain and keeps it there. Without a fix in sight the step-8 gains stand. So regulation never adds an echo a microphone hears.
11. **Publishing:** a solved delay within the deadband of the planned one keeps the planned one. Members whose entry (delay or band gains) changed, or who have none yet, receive it under the next session plan version (1, 2, …). A member whose delay changed by `Δ` is then held for `minimumDuration(Δ) + settle` (§9.6); after its first plan, for `settle`.
12. **Rate:** a solve runs 250 ms after the last report or membership change, and at most once per second.

### 9.5 Plans and acceptance

- `acoustic.plan` fields: `version` (integer ≥ 1), `delayNanos` (integer, magnitude ≤ 60 s), `bandGainDb` (six numbers or `null`), and `bandDelayNanos` (six integers).
- The member checks, in this order, and rejects with the first failing code:
  1. `bad_plan`: malformed.
  2. `stale_version`: `version` is not above the last version it accepted.
  3. `out_of_window`: `delayNanos` is outside its delay window. A delay below the window's minimum fits when the member offers `bandLimited` (§9.3), the delay is at or after its `minNanos`, and every band outside its `bands` has a `null` gain: the plan puts it on its band-limited program (§10.7), which it then subscribes to.
  4. `unsupported_band`, `unsafe_gain`, `band_delay`: §9.2, against its own capabilities.
- It then sends `acoustic.ack` `{ version, accepted, reason? }` (`reason` is the rejection code). An accepted plan becomes a delay transition from the member's realized state (§9.6).

### 9.6 Delay transitions

- A change of common delay follows `d(t) = d₀ + (d₁ − d₀)·P(v)`, with `P(v) = 10v³ − 15v⁴ + 6v⁵` and `v = (t − t_s)/H`. The content advances at rate `r = 1 − ḋ`: speeding up (`r > 1`) reduces the delay, and slowing down increases it.
- **Minimum duration:** `H = max(15|Δ| / (8·r_max), √(10√3·|Δ| / (3·a_max)))`, rounded up to a whole nanosecond. The defaults `r_max = 0.001` and `a_max = 0.0005 s⁻¹` are design values to validate. For `Δ = −12 ms`, `H = 22.5 s` and the peak rate is 1.001 (+1.73 cents with plain resampling); for `Δ = +12 ms` it is 0.999.
- **Evaluation:** `d₀ + round((d₁ − d₀)·P(v))`, with `v` computed from integer nanosecond differences and `P` evaluated as `v·v·v·(10 + v·(−15 + 6·v))`.
- A member that is not playing yet starts at the target. A new target that arrives during a transition starts when the current one ends: a ramp is never restarted, so the content cursor and its first two derivatives stay continuous. Band delays do not change during a transition.
- The output resampler reads `R = (f_src / f_out) · r / (1 + ρ)` source frames per output frame, where `ρ = (frames / f_nominal) / elapsed − 1` is the DAC drift (P2P §28, §47.4). The delay is never applied a second time as a buffer seek.

## 10. Delay budget, live zone, and hybrid delivery — Planned (planner side implemented)

Status: the planner's side (`late`, `wavefront`, and the relay field's `relay`, §9.4 and §10.5) is implemented in the helper and the DJ app. Transmission (§4 and the codec) is not implemented, so the delivery rules below are **Planned**. The [simulator](../simulator/AGENTS.md) prototypes them with 130 phones (its festival scene) and 200 devices over 3 km (its countryside scene), and records its findings.

A DJ cannot wait for the network: the PA plays the music the moment the DJ does. Speakers near it play later, when the PA's sound reaches them, which gives the network the time sound takes to travel. Beyond the PA's reach they relay around a plateau instead (§10.5), so no delay grows with the size of the party.

### 10.1 Budget

- The host (the PA, the DJ set) plays at once when the mixer drives it: its window is `{ 0, 0 }`. When it plays through AppX it may declare a **look-ahead**, its window `{ 0, L }` (the DJ app offers up to 500 ms; the simulator's scenes 300 ms), and the planner makes it wait only as long as its nearest speakers' delivery needs (§9.4 step 0, §10.7). The DJ's own monitoring (headphones, the mixer's booth out) stays live either way. Around the host the appointment field is the host's own sound cone, from its delay (the DJ zone, §9).
- A speaker buffers at most **3 s** after the PA: its window maximum. Sound takes about 2.04 s to cross 700 m at 20 °C, so 3 s leaves room for temperature and routes.
- With the relay field (§10.5, the default), the planner plays a speaker at most **1.5 s** after the PA (`relayMaxDelayNanos`), or at its window minimum when its delivery needs longer. Without it (`relay: false`, the first §10 slice), speakers follow the wavefront to the end of their window, and farther than `c(T) · 3 s` (about 1 030 m) a speaker's wavefront is beyond the budget (`infeasible` alone; clamped to 3 s in a group).

### 10.2 Delivery bound and the live zone

- **Content epoch:** the instant the PA plays a frame. A frame is captured, encoded (20 ms Opus frames plus look-ahead), and sent at once; the PA plays it after its own output latency.
- **Availability:** from a frame's capture to its arrival in a speaker's buffer, over any route. A speaker measures it for every frame (on the reference clock, §2).
- **Delivery bound:** the 99.5 % quantile of availability over the last 30 s of frames that arrived. A speaker that lost more than 5 % of them promises nothing.
- **Window minimum:** bound + 20 ms margin + its output latency + decode − the PA's output latency. A speaker that cannot promise any delay reports `minNanos = maxNanos`.
- **Never late:** a speaker plays a frame only when it arrives by its deadline. Short gaps are concealed (Opus packet-loss concealment, up to 2 frames). A longer one is a freeze: the speaker fades out and back in, rather than play late, which would be an echo.
- **Live zone:** near the PA, the wavefront arrives before the program can unless the DJ set waits (§10.7). The planner marks those speakers `late` and they stay silent; the PA covers them. The phone's screen says so (`covered`, [`BRIDGE.md` §4](BRIDGE.md#partynearby)). **Planned:** a speaker learns its own planner state from the helper; today only the host receives `acoustic.status`, so a late speaker cannot tell itself apart from one still waiting for a plan. The zone's radius is about `c · window minimum`: in the simulator's festival with the DJ set playing at once (no look-ahead, no booth link), no phone played within 50 m and phones were late out to 131 m with Bluetooth offload over datagrams, 436 m over a cell alone with TCP; with them, the nearest playing phone is 20 m from the stage and the farthest late one 60 m (§10.7) ([`simulator/RESULTS.md`](../simulator/RESULTS.md)).
- **Planned:** a speaker whose recent availability no longer fits its planned delay reports a new window, and the planner re-plans it (`late` if it no longer keeps up). Windows shrink slowly (hysteresis), so a speaker is not re-planned at every fluctuation.

### 10.3 Wavefront

- A speaker's **wavefront** is when the host's sound passes it: the host's delay + its observation of the host (`propagationNanos`) − its own loudspeaker-to-microphone time. There the speaker joins the PA's sound for the listeners beyond it, so delays grow outwards with distance, to seconds.
- It is taken only when its own microphone has an observation of the host that is **masked** there (relevance below 0.25) and at most 10 ms uncertain (`wavefrontMaxSigmaNanos`). Where the host is audible together with the speaker, §9 must verify the alignment to 1 ms instead; an audible observation too uncertain to verify (`κσ > ε_t`, clock sync near the DJ set) still places the speaker on its front when it is at most 1 ms uncertain (`wavefrontAudibleMaxSigmaNanos`, §10.7): the two copies then stay within a couple of milliseconds, fused, instead of the speaker waiting in silence for a verification no observation can give.
- **Timed where its sound goes (P2P §56.3):** the wavefront averages that own-microphone value with every other microphone that hears the speaker and the host in the same band (each at most 10 ms uncertain, and not a point where both are audible and precise, which §9 verifies): host delay + the host's time to that microphone − the speaker's time to it, weighted by the speaker's energy there (effective relevance² / (σ_host² + σ² + σ₀²)); the own term weighs 1 / (σ_host² + σ_self² + σ₀²). A speaker aimed away from its own microphone is thus timed by the listeners it actually reaches. By the triangle inequality the average is never later than the front at its own position; it is kept at most 20 ms ahead of it (`wavefrontMaxLeadNanos`, inside the precedence effect's fusion window, so the masked host still fuses with it).
- Where it applies: lone speakers (§9.4 step 9), and the free shift of components without the host (§9.4 step 3). A component with an accepted plan keeps its prior first. With the relay field it applies up to the plateau, or up to 1.5 s where the host still carries (§10.5).
- Far from the PA, the host is measured by correlating the known program over seconds (§7's continuous refinement). Planned; the simulator's oracle assumes it finds the PA down to 20 dB under the ambient noise, with an uncertainty that grows as the program sinks into it, and reports `hostInaudible` (§9.3) where it finds it in no band. The simulator also prototypes the measurement itself (`simulator/src/calibration/capture.ts`, [`COUNTRYSIDE_EXPERIMENTS.md`](../simulator/COUNTRYSIDE_EXPERIMENTS.md)): from rendered captures of 2.7 s of a classical excerpt, 385 of 399 microphones time the PA out to 1.5 km with a median error of 0.06 ms, correlating whitened for time and matched for level, each band checked against the others; the lowest band does not time in seconds of music, so a report's host observations may start at band 1.

### 10.4 Hybrid delivery: internet and Bluetooth

Every speaker takes the program over two networks at once.

- **Internet:** the helper's fan-out, over a cell or the venue Wi-Fi.
- **Bluetooth mesh:** each phone links to up to 4 others within reach (about 20 m in a crowd). The DJ laptop links to up to 8 (a class 1 radio, about 30 m). Phones exchange have-maps of the next 3 s of frames.
  - **Booth seed:** the DJ laptop sends every frame over Bluetooth at once, and phones within 3 hops forward it at once. The booth's phones then get the program without a cellular round trip, which shrinks the live zone.
  - **Repair:** a neighbour sends a frame the phone still lacks 60 ms after the neighbour got it.
  - **Offload:** in a crowded cell, only elected **feeders** take the internet stream (best signal first, until every phone has two feeders within two hops). The others get it from feeders over Bluetooth, forwarded at once. A relay takes each frame from the first of its feeders, and that path diversity, not the saved bandwidth alone, is what stops freezes in a saturated cell.
- **Transport:** frames go as datagrams (QUIC or WebRTC data channels, unordered and unreliable, with sequence numbers), and a lost frame is asked for again once. A TCP stream (the helper's WebSocket fan-out today) holds every frame behind a lost one, so a single retransmission freezes the speaker.
- **Open design:** the Bluetooth link layer (BLE L2CAP channels or classic RFCOMM), feeder election on the devices, and the helper's datagram transport and frame format (sequence, presentation timestamp on the reference clock) are not designed yet. Bluetooth needs its own permission and purpose string on both platforms.
- **Privacy:** mesh links use random per-session identifiers, and have-maps carry frame numbers only. No location crosses the mesh.

### 10.5 The relay field: a plateau and waves beyond the PA's reach (P2P §57)

The wavefront of §10.3 makes every delay grow with the distance from the PA: 2.9 s at 1 km, 8.7 s at 3 km. A party spread over kilometres cannot follow it, and far from the PA its sound no longer rules what listeners hear: the speakers next to them do. The relay field keeps zero latency at the DJ, follows the PA's cone out to a **plateau** (the "right average delay"), and beyond it lets the delay **wave** around the plateau instead of growing. Planner option `relay` (default on).

- **Plateau:** `relayDelayNanos`, 600 ms by default, raised to the 90th percentile of the relayed speakers' window minimum when their delivery needs more, and never above the ceiling `relayMaxDelayNanos`, 1.5 s. One plateau per session, so groups no microphone hears together still meet on it.
- **Faint host:** a speaker hears the host faint when, in most of the bands it is heard in, the host's relevance at every point it is heard is under `relayFaintRelevance` (0.01, −40 dB against a listener 1 m from a phone's loudspeaker: the host's late copy stays about 20 dB under the speaker within 10 m of it). A member reporting `hostInaudible` (§9.3) hears it faint with no front at all.
- **Relay zones:** speakers that hear the host faint and hear each other at all, at `relayZoneRelevance` (0.01) or more at any microphone even masked, form one zone. The zone plays on the host's wavefront shifted as a whole: target = wavefront + (anchor − zone average), with the anchor at the plateau (or at the zone's own front when that is earlier), later only as far as the members' windows need, the latest at most at the ceiling. One consistent cone per zone, so its listeners downstream hear its speakers together. Inside a zone, masked observations between its speakers weigh by their energy (`effective² / (σ² + σ₀²)`) without being checked for coherence: a quiet speaker leans towards the louder ones it hears.
- **Where the host still carries:** a component that does not hear the host faint follows the wavefront up to the ceiling (`relayMaxDelayNanos`), and every speaker's window is capped there unless its minimum is later. Past the ceiling a pair with the host fails and is equalized (§9.4 step 6).
- **Relay guard:** a relayed speaker is off the host's front, so wherever it is heard and the host is still audible there (relevance at least `relayFaintRelevance`, masked so §9's pairs do not see it) and the two certainly miss each other, that band is cut until the host masks it there. Bands the host no longer reaches (the treble it lost to the air far out) keep playing. The last band stays at −24 dB. Gains only ever come down (hearing safety).
- **States:** a speaker that plays off its wavefront by more than the 20 ms lead is `relay`; a lone speaker that hears the host faint is never `late` (a faint host's late copy is harmless): it plays at its target or its window minimum.
- **Limits** (measured in the simulator's countryside and plain, [`simulator/RESULTS.md`](../simulator/RESULTS.md#countryside)): timing cannot make two comparable speakers arrive together everywhere, only one source's cone is consistent everywhere. Between relay zones and between groups a few tens of metres apart that no microphone hears together, copies arrive up to their distance over c apart, so echoes rise where many speakers play. Level regulation (§9.4 step 10) brings loud speakers to the party level at their zone's edge, which shrinks their reach, but evening levels between incoherent neighbours does not remove those echoes (P2P §58); the echo guard at zone edges trades echoes far from speakers for some near them. With `bandLevelDb` the planner compares levels across bands (a far host's bass against a speaker's mids); levels above the noise are not reported yet.
- **Pre-echoes** (measured, not yet addressed): the ceiling and the plateau are constants, and each relay zone is anchored on its own, so far speakers sit at one of two instants whatever their place (in the simulator's countryside 128 of 355 playing phones at 1.5 s, 36 at 0.6 s), and the field steps down by 0.9 s where the host turns faint. Some speakers then play before the host's front, or a neighbour's copy, reaches their listeners: a copy more than 20 ms before the louder sound, heard on its own (strong pre-echoes on 28 % of the countryside's party ground, 43 % of the plain's, 9 % of the festival's field). The relay guard's 13 dB holds for copies that arrive together, not for copies a second early. [P2P §59](P2P_SoundPropagationProtocol.md#causal-field) proposes the fix (no audible pair of emissions further apart than sound travels between them, a masking threshold that depends on how early or late a copy is, and precedence compression with two-sided horizons instead of the flat clamps). It is prototyped in the simulator (P2P §59.9: the festival's echoes fall by two thirds, the countryside's party ground halves at the cost of speakers muted where the host still carries, the plain gains nothing), not adopted.

### 10.6 Adaptive bitrate — Planned (simulator prototype)

A cell shared with a crowd has no fixed capacity left for the program: the drop sends everyone to it at once. One stream at a fixed rate is either too much in the rush or too little the rest of the time. The program is therefore a **ladder**, and each receiver takes the rung its path carries.

- **Ladder (simulcast):** the DJ app encodes the program at several bitrates at once (proposed: Opus 128, 96, 64, 48, and 32 kbit/s), every rung with the same frames, sequence numbers, and presentation timestamps. Any rung of a frame plays in its place, so switching rung happens at any frame and never moves a speaker's delay (its delay comes from its delivery bound, §10.2, not from its rung). The helper forwards each internet subscriber the rung it asks for.
- **A receiver's controller:** every phone on a cell decides once a window (1 s) from what it can observe without clock sync: the share of frames missing, and its median delay over the lowest it has seen (the cell's queue). It steps down one rung at 10 % missing or 50 ms of rise, two rungs at twice either, and up one rung after 5 to 10 clean windows (under 2.5 % missing and 25 ms of rise), the number drawn per phone so a cell's phones do not climb together. A run of missing frames of 300 ms or more is an outage (a handover), not congestion: the window holds its rung. A phone starts at 64 kbit/s and climbs: a phone measuring its delivery bound at the top rung would load the cell while every other phone measures too.
- **The mesh carries one rung:** repairs and offload stay interchangeable only if every copy of a frame on the mesh is the same packet, and a radio's air time is the mesh's limit (§10.4). The mesh rung is the highest whose air time keeps every radio's offered load under 0.8 of what it can carry, from the radios' reported loads; a phone on the mesh takes no more than that rung over its cell. Feeders' loads, not the crowd's average, decide it.
- **What a phone shows:** the rung it receives (`details.delivery.kbps`, [`BRIDGE.md` §4](BRIDGE.md#partynearby)).
- **Measured in the simulator** ([`simulator/PHONE_EXPERIMENTS.md`](../simulator/PHONE_EXPERIMENTS.md), the festival): over a crowded cell alone with datagrams, the ladder freezes a phone 1.0 s a minute at 76 kbit/s on average, against 4.7 s at one 128 kbit/s stream and 0.6 s at one 64 kbit/s stream; over TCP 2.0 s against 13.4 and 3.2; with Bluetooth offload it keeps 121 players (122 for a 64 kbit/s stream) at 82 kbit/s on average, the mesh at 96 kbit/s. Phones on the busier mast spend the rush and its recovery at the lowest rung while the quieter mast's stay at the top: the ladder adapts per cell.
- **Open design:** the ladder's rungs and the DJ app's encoding cost (five Opus encoders in WebCodecs), whether a rung change needs a decoder cross-fade on real phones, the helper's subscription message, how radios report their load, and whether delivery bounds should be re-measured when a cell's rungs settle.

### 10.7 The DJ zone: look-ahead, the booth link, the band-limited program — planner side implemented

Status: the planner's side (the host's look-ahead, the band-limited window, audible fronts) is implemented in the helper and the DJ app, the report field and plan acceptance in both cores; the DJ app plays the DJ set through its output with the planned delay (`dj-app/AGENTS.md`). The booth link and the band-limited program are **Planned** in transmission and prototyped in the simulator's delivery model.

Near the DJ set, the set's sound reaches listeners in tens of milliseconds while the program reaches the phones beside them in a few hundred: without help, every phone there is `late` and silent (the live zone, §10.2), a dead zone where the DJ set, not necessarily a powerful one, plays alone. Three things fill it, and a fourth is proposed:

- **The DJ set waits a little** (§9.4 step 0): when it plays through AppX, its window is `{ 0, L }`, and the planner chooses the smallest delay that lets 90 % of the speakers it can help meet its sound. The DJ hears the music live (headphones, the mixer's booth out); only the room waits. A change of its delay ramps like any member's (§9.6: 145 ms takes about 4.5 min at `r_max`), so the planner holds it there and changes it only for more than 20 ms.
- **The booth link:** the DJ laptop serves the phones nearest it first, over its own Wi-Fi (the embedded LAN helper, §5), with low-latency frames (10 ms Opus frames or SWC) as datagrams. In the simulator (40 phones within 40 m, 40 Mbit/s, 3 ms one way) their bounds fall from 0.25–0.45 s to 0.09–0.12 s, so the DJ set's look-ahead is set by the phones' own output latency (0.05–0.24 s), not by the network.
- **The band-limited program:** a lighter program with the same frames for a subset of the bands (proposed: §9 bands 0–3, 40 Hz–2 kHz, at 24 kbit/s) loads a crowded mesh or cell less, so a phone's bound for it can be shorter. A phone reports it (`bandLimited`, §9.3) when it is at least 10 ms earlier; the planner gives it to a speaker that would otherwise be `late`, muting the bands it lacks (§9.4 step 7, §9.5). The phone's screen says it plays the lighter stream (`details.playback.bandLimited`, [`BRIDGE.md` §4](BRIDGE.md#partynearby)).
- **Audible fronts:** a phone that hears the DJ set loud but whose observation of it is too uncertain to verify a 1 ms alignment (clock sync near the DJ set: 0.4–1.4 ms in the simulator's festival) plays on its front when that uncertainty is at most 1 ms (§10.3), rather than wait.
- **Planned, proposed: ping the DJ laptop directly.** The DJ zone's uncertainty is the phones' clock-sync residual (§2), not the acoustics. Phones on the booth link (or one Bluetooth hop from the laptop) can run §2's probes against the laptop itself, over one quiet local hop with no cell or helper in the path, where the minimum round trip is a fraction of a millisecond: their clock offset, and so their one-way observation of the DJ set, would become precise enough for §9 to verify instead of falling back on the audible front. The same pings give each phone's link latency (half the minimum round trip) at once, so the look-ahead can be chosen before 30 s of frames are measured. Open: whether the laptop or the helper is the clock authority in the DJ zone (Known Gaps, open decision 1), and Bluetooth timestamps on the devices.
- **Measured in the simulator** ([`simulator/RESULTS.md`](../simulator/RESULTS.md)): with a 0.3 s look-ahead, the booth link and the band-limited program, the festival's DJ set waits 0.21 s and 17 of the 18 phones within 50 m play (1 before), 121 of 130 in all (84); the countryside plays 355 of 398 phones (311); the plain's DJ set waits 0.22 s, 30 of its 33 speakers within 100 m play (2), 447 of 500 in all (395), 19 of them on the band-limited program.
