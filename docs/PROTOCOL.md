# AppX Synchronization Model and Wire Protocol

**Status:** Draft v0.

- §2–§4: the timing math is implemented and unit-tested in both native cores.
- §6: the helper protocol is implemented in [`node/`](../node). The DJ app uses it as host (session create and peer list); the phone apps do not speak it yet.
- §5: the direct device-to-device transport is **Planned**.
- §7: automatic calibration (microphone and location) is **Planned**. A prototype runs in the [simulator](../simulator/AGENTS.md), with the detection kernel in [`dsp/`](../dsp).
- §8: nearby discovery and reach is **Planned**. The phone UI already displays it, using simulated data in desktop-browser previews only.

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
| `session.create` | `name?` | Creates a session with the sender as host. Replies `session.created`. |
| `session.join` | `sessionCode`, `name?` | Joins as a speaker. Replies `session.joined`. |
| `session.leave` | none | Leaves. Replies `session.left`. If the host leaves, the session closes. |
| `clock.probe` | `t0` (integer ns, sender's clock) | Replies `clock.reply` with `t1`/`t2` on the helper clock. |
| `relay` | `to`, `payload` (object) | Forwards `{ type: "relay", from, payload }`. A speaker may address only `"host"` or the host's peer id. The host may address a speaker's peer id or `"all"`. |
| *(binary frame)* | audio bytes | Host only. Forwarded unchanged to every speaker. A speaker whose send buffer exceeds 1 MiB misses that frame (counted in `/health`). |

Helper → client:

- `welcome` `{ peerId, protocolVersion }`: first message on every connection.
- `session.created` `{ sessionCode, peerId }`
- `session.joined` `{ sessionCode, peerId, hostPeerId }`
- `session.peers` `{ sessionCode, peers: [{ peerId, role, name }] }`: sent to every member after each membership change. The host is listed first.
- `session.left` `{ sessionCode }`
- `session.closed` `{ sessionCode, reason: "host_left" }`
- `clock.reply` `{ t0, t1, t2 }`
- `relay` `{ from, payload }`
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
