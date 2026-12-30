# projX iOS — Agent Reference

Scope: everything under `ios/`. Read the root [`AGENTS.md`](../AGENTS.md) first. This file adds iOS-specific ownership, commands, and pitfalls, and does not repeat the project principles.

The iOS app is a thin **Swift 6** shell for **iOS 17.0+** (iPhone and iPad):

- A SwiftUI `App` hosts one `WKWebView`.
- The web view shows the shared UI from [`mobile-ui/www`](../mobile-ui/www), bundled as `www/` and served at `projx://app/`.
- It answers bridge calls ([`docs/BRIDGE.md`](../docs/BRIDGE.md)) through `BridgeRouter` in the local Swift package **`ProjXCore`**, which also holds all timing and acoustics logic.

## Layout and Ownership

- [`ProjX.xcodeproj`](ProjX.xcodeproj): hand-authored project (object version 77). [`ProjX/`](ProjX) is a **file-system-synchronized group**, so every file under it is compiled or bundled automatically. `www` is a **folder reference** to `../mobile-ui/www`, copied into the app bundle as a directory.
- [`ProjX/`](ProjX): the native shell. It owns the web view, the scheme handler, and, in the future, audio I/O, networking, and permissions. **No feature UI in SwiftUI.**
- [`Packages/ProjXCore/`](Packages/ProjXCore): the platform-free core (Foundation only, never SwiftUI, UIKit, WebKit, AVFoundation, or Network). It mirrors [`android/core`](../android/core).

## Local Rules

- New shell source goes under `ProjX/`, with no manual `PBXFileReference` for it. New logic goes in `ProjXCore`, with a Swift Testing test and a Kotlin twin.
- Web UI changes happen in [`mobile-ui/`](../mobile-ui), never in the app bundle. Xcode copies the folder at build time.
- Core API used by the app must be `public`. Core value types are `Sendable` (Swift 6 strict concurrency). `BridgeResponse` holds `[String: Any]` and is deliberately not `Sendable`; use it on the main actor only.
- Tests use **Swift Testing** (`@Test`, `#expect`, `#require`). `#expect` cannot wrap a call to a `mutating` method: call it first, then assert on the result (see `estimatorRejectsImpossibleSamples`).
- Info.plist is generated (`GENERATE_INFOPLIST_FILE = YES`). Add keys as `INFOPLIST_KEY_*` build settings in both target configurations of [`project.pbxproj`](ProjX.xcodeproj/project.pbxproj).
- After hand-editing `project.pbxproj`, run `plutil -lint`, then build.

## Linked File Reference

### [`ProjX.xcodeproj/project.pbxproj`](ProjX.xcodeproj/project.pbxproj)

Project definition: one application target, `ProjX`.

- **Key subparts:**
  - `PBXFileSystemSynchronizedRootGroup` `ProjX` (`…05`): synchronized sources.
  - `PBXFileReference` `www` (`…13`, `lastKnownFileType = folder`, `path = "../mobile-ui/www"`, `sourceTree = SOURCE_ROOT`) and its Resources-phase `PBXBuildFile` (`…14`): copy the web UI into the bundle as `www/`.
  - `XCLocalSwiftPackageReference` `Packages/ProjXCore` (`…10`), `XCSwiftPackageProductDependency` `ProjXCore` (`…11`), and the Frameworks-phase `PBXBuildFile` (`…12`): link the core.
  - Build settings: `IPHONEOS_DEPLOYMENT_TARGET = 17.0`, `SWIFT_VERSION = 6.0`, `PRODUCT_BUNDLE_IDENTIFIER = com.projx.app` (placeholder), `MARKETING_VERSION = 0.1.0` (reported by `app.info`), `CODE_SIGN_STYLE = Automatic` with no team.
- **Object IDs:** hand-assigned `AA000000000000000000000N`; the target is `…06`. New objects need unique 24-hex-digit IDs.
- **Common mistakes:**
  - Turning `www` into a synchronized group or a regular group. Resources would then be flattened, and `js/views/*.js` would lose their paths.
  - Editing only one of the Debug and Release configurations. `INFOPLIST_KEY_NSLocalNetworkUsageDescription` is in Debug alone on purpose, until a release build uses the network.

### [`ProjX.xcodeproj/xcshareddata/xcschemes/ProjX.xcscheme`](ProjX.xcodeproj/xcshareddata/xcschemes/ProjX.xcscheme)

Shared scheme `ProjX`. Build, run, and archive use the app target. The test action runs the package's `ProjXCoreTests` (`container:Packages/ProjXCore`).

### [`ProjX.xcodeproj/project.xcworkspace/contents.xcworkspacedata`](ProjX.xcodeproj/project.xcworkspace/contents.xcworkspacedata)

Standard embedded workspace. Do not edit it.

### [`ProjX/ProjXApp.swift`](ProjX/ProjXApp.swift)

`@main` `ProjXApp`: one `WindowGroup` containing `WebAppView`, with `WebAppView.pageBackground` behind it under the safe areas. App-wide native services, such as a future session or audio service, get created here and passed to the coordinator.

### [`ProjX/WebAppView.swift`](ProjX/WebAppView.swift)

`UIViewRepresentable` that builds and configures the `WKWebView`.

- **Key symbols:**
  - `makeUIView`:
    - Locates `www` in the bundle; it calls `fatalError` if the folder reference is missing.
    - Installs `BundleSchemeHandler` for `projx`.
    - Registers `Coordinator` as the reply-capable script handler `projx` in `.page`.
    - Enables Web Inspector in Debug (`isInspectable`).
    - Paints `pageBackground` (the web UI's `--bg`, light and dark) behind the page, its scroll view, and under it, so the safe areas and a bounce show the page's colour, not white.
    - Loads `BundleSchemeHandler.startURL`.
  - `Coordinator`, which implements `WKScriptMessageHandlerWithReply` and `WKNavigationDelegate`:
    - `userContentController(_:didReceive:) async -> (Any?, String?)` checks the main frame and the `projx://app` security origin, then returns `router.handle(message.body).envelope`. With a simulator link (debug builds only), the simulator methods are forwarded instead (`forward`, `URLSession`, 5 s).
    - `simulator.listen` validates and decodes the canonical WAV through `SimulatorLink.auditionPCM`, then starts `SimulatorAudition`. `simulator.stopListening`, joining, leaving, and WebView teardown invalidate outstanding audition requests and stop the clip.
  - `helperLink()`: in `#if DEBUG` only, `HelperLink.parse` of the `ProjXHelperURL`, `ProjXPartyCode` and `ProjXStageMs` launch arguments (BRIDGE §6). With it, `party.*` is answered by `PartyConnection`.
  - `simulatorLink()`: in `#if DEBUG` only, `SimulatorLink.parse` of the `ProjXSimulatorURL` and `ProjXSimulatorDevice` user defaults (launch arguments `-ProjXSimulatorURL … -ProjXSimulatorDevice …`), BRIDGE §5.
    - `webView(_:decidePolicyFor:)` allows only the `projx` scheme.
    - `router` is a `BridgeRouter(platform: "ios", appVersion: CFBundleShortVersionString)`.
- **Common mistakes:**
  - Returning a non-nil error string for bridge failures. Failures are envelopes with `ok: false`; the error string is reserved for origin rejection.
  - Loading `file://` URLs. ES modules fail there, so use the scheme handler.

### [`ProjX/BundleSchemeHandler.swift`](ProjX/BundleSchemeHandler.swift)

`WKURLSchemeHandler` serving files under the bundled `www/` for host `app`.

- **Key symbols:**
  - `scheme`, `host`, and `startURL`.
  - `webView(_:start:)`: maps `/` to `index.html`, standardizes the path, **rejects paths that escape the root**, and responds 200 with `mimeType(forExtension:)` and `Cache-Control: no-cache`.
  - `mimeType(forExtension:)`: static table (html, css, js/mjs, json, svg, png, jpg, woff2).
- **Common mistakes:**
  - Removing the prefix check, which would allow path traversal into the app bundle.
  - Serving `.js` with a non-JavaScript MIME type, which blocks module loading.

### [`ProjX/Assets.xcassets`](ProjX/Assets.xcassets)

`AppIcon` (a single 1024 pt slot with no image yet) and `AccentColor`.

### [`ProjX/SimulatorAudition.swift`](ProjX/SimulatorAudition.swift)

The debug clip uses a mono `AVAudioPCMBuffer` at 48 kHz, played by an `AVAudioPlayerNode` through the engine mixer. Completion and engine reconfiguration return to the main actor for cleanup. A bounded diagnostic reads the output node's render timestamps, converts host ticks using the integer Mach timebase, and checks an advancing pair with `OutputClock`. The engine owns PCM timing. These observations describe the render timeline.

### [`ProjX/ProgramOpusDecoder.swift`](ProjX/ProgramOpusDecoder.swift)

`ProgramOpusDecoder` drives a packetized `AVAudioConverter` on a serialized decode worker. It accounts for AudioToolbox discarding 120 samples at startup and retires a converter that returns an unexpected slot result. A stereo or surround program uses one codec per stereo pair, and a failure in one retires them all. Use one instance per codec lifetime and pass its direct or concealed PCM to `finishDecodeForPcmOutput` with the original slot. `ProgramPlaybackWorker` drives it.

### [`ProjX/ProgramAudioOutput.swift`](ProjX/ProgramAudioOutput.swift)

`ProgramAudioOutput` combines the `AVAudioPlayerNode` render clock with explicit scheduling in 48 kHz player frames. `ProgramPlaybackWorker` pumps its queue and gives its anchors to `OutputClockTracker`. Future-dated render observations become anchors when their uptimes pass, and the first uptime given for a frame counts, because Core Audio may revise it. A write whose first frames have elapsed loses only those. Pumping drops elapsed positions, keeps a render quantum of lead and checks writability again before scheduling. Engine reconfiguration, counter regression and a queue-clear decision retire the writer. Create a fresh writer and reset receiver playback after retirement. The output clock conversion is also used by the simulator audition.

### [`ProjX/PartyConnection.swift`](ProjX/PartyConnection.swift)

`PartyConnection` connects a debug build to a party's LAN helper ([`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)) and plays its program. `PartyLink` decides what to send. This class owns the two sockets and the playback worker: Network framework, on one serial queue. The helper's pings arrive as messages without data. Treating them as a lost connection made the app rejoin every 30 s. It joins again 2 s after losing the connection. It takes an optional `NeighbourRadio`, which the app does not give it yet. No automated tests. The iOS file also runs in the simulator's [transport experiment](../simulator/TRANSPORT_EXPERIMENTS.md).

### [`ProjX/NeighbourRadio.swift`](ProjX/NeighbourRadio.swift)

The interface a Bluetooth adapter has to implement for `PartyConnection`: start, stop, send a whole message, and say how many bytes a link takes now. It reports links and messages as `NeighbourEvent`. No adapter exists; the transport experiment implements one over a simulated link.

### [`ProjX/ProgramPlaybackWorker.swift`](ProjX/ProgramPlaybackWorker.swift)

`ProgramPlaybackWorker` plays one announced epoch on a serial queue. It connects `ProgramPlayer`, `ProgramOpusDecoder` and `ProgramAudioOutput`, and starts a new writer after a route change or a queue clear. It wakes twice a slot, and those wake-ups only decide when to do work: every frame is placed on the hardware clock. Use `offer`, `follow`, `finalizeDueDeliverySlots` and `status`, and `stop` it when the epoch or the party ends. Nothing in the app starts it yet, because there is no transport. The simulator's [playback experiment](../simulator/PLAYBACK_EXPERIMENTS.md) compiles this file, the decoder and the writer for the Mac, so they must build on macOS too.

### [`Packages/ProjXCore/Package.swift`](Packages/ProjXCore/Package.swift)

SwiftPM tools 6.0. Platforms are iOS 17 and macOS 14; macOS is there for `swift test`. It declares product/target `ProjXCore` and test target `ProjXCoreTests`. There are no external dependencies. Adding one requires user approval.

### [`Packages/ProjXCore/Sources/ProjXCore/BridgeRouter.swift`](Packages/ProjXCore/Sources/ProjXCore/BridgeRouter.swift)

Bridge method dispatcher ([`docs/BRIDGE.md`](../docs/BRIDGE.md) §3).

- **Key symbols:**
  - `BridgeResponse` (`.success` / `.failure(code:message:)`, with `envelope`).
  - `BridgeRouter.handle(_:)`: validates the envelope (`bad_request`), dispatches `app.info` / `acoustics.preview` / `alignment.compute`, and maps `InvalidParams` to `invalid_params`.
  - Limits: `maxDistanceMeters`, `min/maxTemperatureCelsius`, `maxSpeakers`, and `bridgeVersion`.
  - `number(_:)`: accepts `NSNumber` but **rejects `CFBoolean`**, because WebKit delivers JS booleans as `NSNumber`.
- **Tests:** [`BridgeRouterTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/BridgeRouterTests.swift).
- **Common mistakes:** Using `as? Double` for parameters. It accepts booleans and misses native `Int`.

### [`Packages/ProjXCore/Sources/ProjXCore/MonotonicClock.swift`](Packages/ProjXCore/Sources/ProjXCore/MonotonicClock.swift)

- `MonotonicClock` protocol.
- `HostTimeClock` uses `clock_gettime_nsec_np(CLOCK_UPTIME_RAW)`, the same base as `AVAudioTime.hostTime`, and pauses during sleep. Do not switch to `mach_continuous_time` or `Date`.

### [`Packages/ProjXCore/Sources/ProjXCore/DeviceRole.swift`](Packages/ProjXCore/Sources/ProjXCore/DeviceRole.swift)

`DeviceRole` (`host`, `speaker`). `rawValue` is the wire name.

### [`Packages/ProjXCore/Sources/ProjXCore/ClockSync.swift`](Packages/ProjXCore/Sources/ProjXCore/ClockSync.swift)

`ClockSample` (t0–t3, `offsetNanos`, `roundTripNanos`), `ClockEstimate` (`hostToLocal`/`localToHost`), and `ClockSyncEstimator` (value type, window of 32, minimum-RTT selection; `add` returns `false` on rejection).

- **Tests:** [`ClockSyncTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ClockSyncTests.swift) runs the [shared signed 64-bit vectors](../docs/clock-sync-vectors.tsv), including rejection of overflowing differences, as well as window eviction and tie handling.

### [`Packages/ProjXCore/Sources/ProjXCore/SpeakerSession.swift`](Packages/ProjXCore/Sources/ProjXCore/SpeakerSession.swift)

`SpeakerSession` processes decoded helper messages on one connection. It validates the welcome and join, builds probe and report messages, verifies plans against the advertised capabilities, and returns acknowledgements. The caller serializes access and stamps sends and receives with `HostTimeClock`. Pass LAN reference authority only for the DJ app's embedded helper. Reset the clock on wake and create a fresh session after closing the socket.

While joined it accepts a validated `program.stream` descriptor when its epoch is newer than the current one. The descriptor is cleared on disconnect and survives a clock reset on the same connection.

- **Tests:** [`SpeakerSessionTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/SpeakerSessionTests.swift), mirrored in Kotlin.

### [`Packages/ProjXCore/Sources/ProjXCore/ClockDriftEstimator.swift`](Packages/ProjXCore/Sources/ProjXCore/ClockDriftEstimator.swift)

`ClockDriftEstimator` is a speaker session's clock (`PROTOCOL.md` §2). It takes the fastest trip each way in every 5 s and fits a line through 60 s of them. [`ClockDriftEstimatorTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ClockDriftEstimatorTests.swift) runs the [shared vectors](../docs/clock-drift-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramTransport.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramTransport.swift) and [`Packages/ProjXCore/Sources/ProjXCore/ProgramRepair.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramRepair.swift)

`ProgramTransport` is the speaker's side of the datagram path ([§10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)): probes, cookies, whether the path is open, the fallback after half a second of silence, and the repair requests of `ProgramRepair`, which also gives each slot's repair deadline. No sockets: it takes and returns bytes. [`ProgramTransportTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramTransportTests.swift) runs the [wire](../docs/datagram-path-vectors.tsv) and [repair](../docs/program-repair-vectors.tsv) vectors.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramBundle.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramBundle.swift)

Unpacks a bundle into its original program datagrams, and packs consecutive ones for a neighbour ([§10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). `ProgramArrival` is one frame with its sequence and the time it counts as received. `ProgramTransportTests.swift` runs the [shared vectors](../docs/program-bundle-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/NeighbourExchange.swift`](Packages/ProjXCore/Sources/ProjXCore/NeighbourExchange.swift)

Trades program frames with Bluetooth neighbours ([§10.9](../docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)): standings and have-maps, pairing, the two halves, and frames for a neighbour that is cut off. No radio: it takes and returns bytes for each neighbour, and the caller says how much a link takes. [`NeighbourExchangeTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/NeighbourExchangeTests.swift) runs the [standing vectors](../docs/neighbour-standing-vectors.tsv) and pairs, third parties, lost links and slow links in memory.

### [`Packages/ProjXCore/Sources/ProjXCore/PartyLink.swift`](Packages/ProjXCore/Sources/ProjXCore/PartyLink.swift)

`PartyLink` joins `SpeakerSession`, `ProgramTransport` and the delivery reports of §10.2 into one party connection. Give it what arrives and call `tick` every few milliseconds, then perform the effects it returns: send a control message, open datagrams, send a datagram, play a frame, send a message to a neighbour. It also chooses the bundle size from the slack between plan and delivery, and starts and ends sharing. `snapshot` builds the bridge's `joined` object. Tests: [`PartyLinkTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/PartyLinkTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/HelperLink.swift`](Packages/ProjXCore/Sources/ProjXCore/HelperLink.swift)

The debug-only launch settings of [`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only): validates the address, the party code and the stage time. Tested with `PartyLink`.

### [`Packages/ProjXCore/Sources/ProjXCore/SpeakerPlanningState.swift`](Packages/ProjXCore/Sources/ProjXCore/SpeakerPlanningState.swift)

`SpeakerPlanningState` validates the recipient's private `acoustic.state` snapshot. `SpeakerSession.playablePlan` gates the accepted plan by the state's version and whether it plays. Silence suppresses playback without erasing the accepted plan. The session tests cover same-version recovery, stale or invalid state, disconnect, and accepted-plan behavior with older helpers.

### [`Packages/ProjXCore/Sources/ProjXCore/AcousticModel.swift`](Packages/ProjXCore/Sources/ProjXCore/AcousticModel.swift)

`speedOfSound(temperatureCelsius:)` and `propagationDelaySeconds(distanceMeters:temperatureCelsius:)`. `precondition` on invalid input, so validate first.

- **Tests:** [`AcousticModelTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/AcousticModelTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/AcousticRanging.swift`](Packages/ProjXCore/Sources/ProjXCore/AcousticRanging.swift)

`AcousticRanging` computes two-way and one-way propagation and self latency in integer nanoseconds. It keeps local clock differences exact and rounds the acoustic self-path correction once. `passesLocationGate` uses derived coarse distance and uncertainty. `selectOutputLatencyNanos` falls back to a valid output check when the announce is missing or differs by more than 20 ms.

- **Tests:** [`AcousticRangingTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/AcousticRangingTests.swift) uses the [shared ranging vectors](../docs/acoustic-ranging-vectors.tsv) and [calibration checks](../docs/calibration-check-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/SpeakerAlignment.swift`](Packages/ProjXCore/Sources/ProjXCore/SpeakerAlignment.swift)

`SpeakerPlacement`, `SpeakerCompensation` (`delayNanos`, `gainDb`, `linearGain`), and `SpeakerAlignment.compensate`, with `minimumDistanceMeters = 0.5` (applied to gain only) and `minimumGainDb = −24`.

- **Tests:** [`SpeakerAlignmentTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/SpeakerAlignmentTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/BandControls.swift`](Packages/ProjXCore/Sources/ProjXCore/BandControls.swift)

`FrequencyBands` (`count`, `edgesHz`, `bandIndex(frequencyHz:)`) and `BandControls` (`gainsDb`, `delaysNanos`, `neutral(supportedBands:)`, `spreadNanos`, `violation`) for [`PROTOCOL.md` §9.2](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice): gains `nil` or −24…0 dB, band delays starting at 0 with a spread of at most `min(limit, maximumSpreadNanos)`.

- **Tests:** [`BandControlsTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/BandControlsTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/DelayTransition.swift`](Packages/ProjXCore/Sources/ProjXCore/DelayTransition.swift)

§9.6 transitions: `TransitionLimits` (`.default`: 0.001 and 0.0005/s), `DelayTransition` (the quintic ramp, `minimumDurationNanos`, `delayNanos(atNanos:)`, `contentRate(atNanos:)`), `DelayTrajectory` (the current ramp plus one queued target; `retarget` never restarts a ramp), and `ResamplingRatio` (`sourceFramesPerOutputFrame`, `dacDrift`, `pitchShiftCents`). `ProgramPlayer` drives it.

- **Tests:** [`DelayTransitionTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/DelayTransitionTests.swift).
- **Common mistakes:** Replacing the delay directly instead of calling `retarget`, which jumps the content cursor.

### [`Packages/ProjXCore/Sources/ProjXCore/AcousticPlan.swift`](Packages/ProjXCore/Sources/ProjXCore/AcousticPlan.swift)

§9.3 and §9.5 on the device: `PlanRejection` (raw values are wire codes), `AcousticLimits`, `SpeakerCapabilities` (with the optional `BandLimitedWindow`: a lighter program's bands, a subset of the supported ones, and an earlier `minDelayNanos`, PROTOCOL §10.7; sent in the report as `bandLimited`, and `PlanAcceptance` takes a plan below the window when it fits it with every other band `nil`), `SpeakerPlan.parse` (untrusted messages; rejects `CFBoolean`), `PlanAck.message`, `PlanAcceptance.evaluate` / `decide`, `ArrivalObservation`, and `AcousticReport.message` (with the optional `hostInaudible`, sent only when true: the device found the host's program under its noise, P2P §57.2; and the optional `bandLevelDb`, six levels in dB SPL or `nil` (sent as `null`) within `minBandLevelDb`–`maxBandLevelDb` 0–160, sent only when given: the loudest contributor's level per band, for the planner's level regulation, PROTOCOL §9.3 and §9.4 step 10). Messages omit `v`, which `SpeakerSession` adds when it sends reports and acknowledgements.

- **Tests:** [`AcousticPlanTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/AcousticPlanTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/SimulatorLink.swift`](Packages/ProjXCore/Sources/ProjXCore/SimulatorLink.swift)

The debug-only venue simulator link ([`BRIDGE.md` §5](../docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only)): `parse(url:device:)` validates the loopback launch settings, `forwards(_:)` and `response(fromReply:)` check bridge messages, and `auditionPCM` checks the canonical four-second mono PCM16 WAV and decodes it into native samples. The shell does the request and owns the audition. Mirrors `SimulatorLink.kt`.

- **Tests:** [`SimulatorLinkTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/SimulatorLinkTests.swift).

### [`Packages/ProjXCore/Sources/ProjXCore/CaptureClock.swift`](Packages/ProjXCore/Sources/ProjXCore/CaptureClock.swift)

`CaptureClock.rateRatio` intersects the rate ranges from timestamped microphone frame positions. Pass mapped reference times and their uncertainty from one capture. It shares [vectors](../docs/capture-clock-vectors.tsv) with the simulator and Kotlin. [`CaptureClockTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/CaptureClockTests.swift) covers long-running timestamps and rejected fits.

### [`Packages/ProjXCore/Sources/ProjXCore/OutputClock.swift`](Packages/ProjXCore/Sources/ProjXCore/OutputClock.swift)

`OutputClock` projects from two advancing hardware timestamps to the first output frame at or after a target. Supply a bounded horizon and discard the mapping on route changes or discontinuities.

`OutputClockTracker` turns one writer's timestamps into that mapping ([PROTOCOL §4](../docs/PROTOCOL.md#4-playback-scheduling)). It measures the rate over the last 8 s, ignores a repeated position, drops an anchor more than 0.5 % off nominal, and returns false when the counter goes backwards. Use a new tracker with each writer. `frameDuration` gives the converter's measured rate to the renderer.

### [`Packages/ProjXCore/Sources/ProjXCore/PlaybackSchedule.swift`](Packages/ProjXCore/Sources/ProjXCore/PlaybackSchedule.swift)

`localSubmitTimeNanos` computes the trusted first-frame time (§4). `frameSubmitTimeNanos` checks a decoded frame against its earliest local submission instant and handles signed nanosecond overflow. `frameOutputPosition` maps an acoustic appointment to an exact hardware frame and checks that it is still writable. Pass hardware-to-acoustic latency for the frame-addressed path.

- **Tests:** [`PlaybackScheduleTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/PlaybackScheduleTests.swift) runs the [shared deadline vectors](../docs/playback-schedule-vectors.tsv) and [output clock vectors](../docs/output-clock-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/DeliveryWindowEstimator.swift`](Packages/ProjXCore/Sources/ProjXCore/DeliveryWindowEstimator.swift)

`DeliveryWindowEstimator.finalizeFrame` records a completed 10 ms sequence slot once. `finalizeReceivedFrame` accepts the capture reference time and local arrival with the receipt's clock estimate. `estimate` measures availability over the rolling window and `DeliveryBound.minimumDelayNanos` incorporates decoder and output latency. The receiver queries it from its control path and starts a new instance after a stream epoch or clock-mapping reset. `isReliable` says whether 95 % of the window came within a time, which lets a speaker keep its plan through a short outage.

- **Tests:** [`DeliveryWindowEstimatorTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/DeliveryWindowEstimatorTests.swift) uses the [shared delivery vectors](../docs/delivery-window-vectors.tsv) and [arrival-clock vectors](../docs/frame-availability-vectors.tsv), and checks rollover and invalid slots.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramDatagram.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramDatagram.swift)

`ProgramDatagram.parse` validates the binary header and exposes the Opus payload, sequence and both reference-clock instants. `ProgramDatagramBuffer` wraps `ProgramFrameBuffer` and admits only packets from its configured stream epoch.

`ProgramStream` validates the [control announcement](../docs/PROTOCOL.md#program-stream-announcement). `makeBuffer(startingAt:)` anchors a fresh buffer at the first intended slot at or beyond the announced sequence. The [shared announcement vectors](../docs/program-stream-vectors.tsv) cover exact sequences and header validation. `preSkip` reads the header's little-endian pre-skip, and `codecDelayNanos` converts it to nanoseconds at 48 kHz, rounding half away from zero ([PROTOCOL §10.2](../docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)). The [shared codec-delay vectors](../docs/codec-delay-vectors.tsv) cover its rounding and range.

- **Tests:** [`ProgramDatagramTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramDatagramTests.swift) checks the [shared byte vectors](../docs/program-datagram-vectors.tsv), epoch resets and the two timing inputs through delivery measurement and the playback deadline.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramFrameBuffer.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramFrameBuffer.swift)

`ProgramFrameBuffer.start` anchors a 300-slot, first-copy buffer for validated packets in one epoch. The receiver calls `takeNext` at the decode decision and consumes each slot once. The delivery estimator finalizes outcomes independently.

- The relay also looks up individual slots and advances across expired repair slots in this buffer.
- **Tests:** [`ProgramFrameBufferTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramFrameBufferTests.swift) checks wraparound, exhaustion and the [shared playout trace](../docs/program-playback-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/PlaybackGapTracker.swift`](Packages/ProjXCore/Sources/ProjXCore/PlaybackGapTracker.swift)

`PlaybackGapTracker.advance(frameReady:)` makes the per-frame concealment and fade decision after the submission check. The audio engine owns PCM and gain envelopes. The shared playout trace covers all five actions.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramReceiver.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramReceiver.swift)

`ProgramReceiver.start` anchors both cursors to an intended sequence of the announced stream. `offer` admits packets independently for decode and receipt-time measurement. `finalizeDueDeliverySlots` closes up to 300 consecutive slots per call using local repair deadlines supplied by the transport. It uses receipt timestamps to exclude copies received after their cutoff, even during catch-up. `restartDelivery` discards receipts and measurements after a clock reset. `beginDecode` and `finishDecode` pair the pending slot with its decoder completion. The deadline is for the decoded frame, which starts the stream's codec delay before the slot's PA presentation instant. No deadline is given if that subtraction underflows. A stereo or surround program is also due the mixer's 20 ms lead earlier (§11.4). `renderLatencyNanos` at the start adds what the engine holds back, such as the band filter's latency. `skipPlayback` retires slots that will not be decoded. `minimumDelayNanos` reports the window minimum with the codec delay and that lead added to decoding. Pass the current clock and realized delay only when the speaker is eligible. Schedule ready frames and gap actions on the hardware clock. A decoder configured with the `OpusHead` trims its first frame by the pre-skip, including after a late join. Place its samples after the deadline by that same amount.

[`ProgramReceiverTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramReceiverTests.swift) runs the [shared receiver trace](../docs/program-receiver-vectors.tsv) with a zero pre-skip. It tests Chromium's 312-sample codec delay against the deadline and window minimum, as well as deadline boundaries, unmeasurable receipts, bounded catch-up, delivery reset and stale completions.

`finishDecodeForOutput` returns a `ProgramOutputDecision` with the action and, for timely decoded audio, the hardware frame at the start of the untrimmed slot. Pass the current `OutputClock`, the hardware-to-acoustic latency, and the first writable frame. Call `resetPlayback` on a route discontinuity and clear scheduled PCM in the engine. The [shared output trace](../docs/program-output-vectors.tsv) covers codec delay, an already written frame, concealment and fades, and unavailable or expired output clocks. The receiver tests also verify that reset retires a decode without clearing delivery measurements or future packets.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramPcmOutput.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramPcmOutput.swift)

`finishDecodeForPcmOutput` takes a `ProgramPcmFrame` with the mixed mono PCM16 and trimmed prefix for one 48 kHz slot. It prepares the write and fades outside the audio callback. Supply a verified appointment when concealing a missing packet with no received PA presentation instant. A queue-clear decision means the engine lost playback eligibility. The platform writer still owns route changes and its final writable-range check. The receiver suite uses the [shared PCM trace](../docs/program-pcm-output-vectors.tsv) and covers a fully trimmed slot and a retired decode.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramPcmQueue.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramPcmQueue.swift)

`ProgramPcmQueue` admits non-overlapping writes in frame order and transfers a bounded prefix into caller-owned scratch storage. Holes are zero and a short acceptance commits only its prefix. Use one queue per writer timeline. [Queue tests](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramPcmQueueTests.swift) · [Shared trace](../docs/program-pcm-queue-vectors.tsv)

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramOpusDecoderState.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramOpusDecoderState.swift)

`ProgramOpusDecoderState` validates the packet's 10 ms duration and that its stereo flag matches the stream's channels, interleaves two channels, tracks its last usable configuration for loss concealment, and applies the announced pre-skip after crediting any prefix discarded by the platform. [Opus state tests](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramOpusDecoderStateTests.swift) · [Framing vectors](../docs/program-opus-vectors.tsv)

### [`Packages/ProjXCore/Sources/ProjXCore/ChannelMix.swift`](Packages/ProjXCore/Sources/ProjXCore/ChannelMix.swift)

Stereo and surround on the device ([PROTOCOL §11](../docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned)). `ProgramLayout` gives the channels, codec streams and downmix of a program and splits a surround payload into its three packets. `ChannelMix` holds a plan's gains and offsets, `HostSides` the reported times from the host's two sides. `ChannelMixer` turns the decoded channels of each 480-frame slot into the one signal the loudspeaker plays. It holds the program 20 ms, moves offsets along §9.6's ramp and ramps gains over a second. Create one per decoded stream and call it on the decode worker, before `finishDecodeForPcmOutput`. `ProgramPlayer` calls it.

- **Tests:** [`ChannelMixTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ChannelMixTests.swift) runs the [mixes](../docs/channel-mix-vectors.tsv), the [surround payloads](../docs/surround-payload-vectors.tsv) and the [mixer trace](../docs/channel-mixer-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/BandEqualizer.swift`](Packages/ProjXCore/Sources/ProjXCore/BandEqualizer.swift)

`BandEqualizer` applies a plan's band gains and corrections to 480-frame slots ([PROTOCOL §9.7](../docs/PROTOCOL.md#97-the-band-filter)). The six linear-phase bands add back to the program, so neutral controls only delay it by `latencyFrames` (784). New controls cross-fade over a second, and a plan that arrives meanwhile waits. Pass it controls that plan acceptance has verified. The `dsp` kernel `bank` is the reference, through [shared vectors](../docs/band-equalizer-vectors.tsv).

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramRenderer.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramRenderer.swift)

`ProgramRenderer` plays consecutive slots on the output's frame counter without a seam ([PROTOCOL §4.1](../docs/PROTOCOL.md#41-continuous-playback)). One fractional cursor reads the content through `SincReader`, the `dsp` `resample` kernel's interpolator. Its rate starts from the output clock's measured rate and follows each slot's output frame through drift, clock corrections and delay changes. An error over 240 frames fades out and starts again. Its constants are design values.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramPlayer.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramPlayer.swift)

`ProgramPlayer` is one speaker's playback of one stream epoch. It owns `ProgramReceiver`, `ChannelMixer`, `BandEqualizer`, `ProgramRenderer` and the plan's `DelayTrajectory`. Call `offer` for each datagram, `follow` for each playable plan, `nextSlot` to learn what to decode now, and `finish` with the decoded slot to get the PCM write. `ProgramOutputState` carries the writer's clock, its first writable frame and the acoustic latency. After a queue-clear decision, start a new writer and call `resetOutput`. Serialize every call on the decode worker. `minimumDelayNanos` is the window minimum to report. `measuredDelivery` leaves out the first 100 slots, and `minimumDelayNanos` keeps the plan's delay while it is reliable (§10.2).

- **Tests:** [`ProgramRendererTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramRendererTests.swift) runs the [renderer trace](../docs/program-renderer-vectors.tsv) and the band filter's vectors, and checks drift, delay ramps, restarts and the output clock's rate. [`ProgramPlayerTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramPlayerTests.swift) plays a stream from datagrams to PCM through plans, gaps and resets.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramRelayBuffer.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramRelayBuffer.swift)

`ProgramRelayBuffer` retains first-copy wire datagrams for an announced epoch. `availableSequences` supplies inventory and `repairDatagram` checks the monotonic repair wait and latest useful send instant. The transport calls `advanceWindow` as slots close and discards the buffer when the stream or session ends.

[`ProgramRelayBufferTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramRelayBufferTests.swift) runs the [shared relay trace](../docs/program-relay-vectors.tsv) and verifies two in-memory hops into the receiver.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramHaveMap.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramHaveMap.swift)

Encodes and validates the [54-byte inventory](../docs/PROTOCOL.md#bluetooth-have-map-v1). `has` returns `nil` outside the advertised window. [`ProgramHaveMapTests.swift`](Packages/ProjXCore/Tests/ProjXCoreTests/ProgramHaveMapTests.swift) verifies the shared byte vectors.

### [`Packages/ProjXCore/Sources/ProjXCore/ProgramMesh.swift`](Packages/ProjXCore/Sources/ProjXCore/ProgramMesh.swift)

The transport registers links for one stream epoch and synchronously enqueues eligible repairs from the latest inventory. Discard link state on disconnect and create a fresh mesh on epoch change. The relay buffer suite exercises the [shared mesh trace](../docs/program-mesh-vectors.tsv) and an inventory exchange that repairs a gap in `ProgramReceiver` and verifies the resulting delay bound.

## Commands

Run from the repository root.

```sh
# Core tests on macOS (verified 2026-12-30: 27 suites, 153 tests pass)
swift test --package-path ios/Packages/ProjXCore

# Validate a hand-edited project file
plutil -lint ios/ProjX.xcodeproj/project.pbxproj

# Build the app (verified 2026-12-30 for an iPhone 17 simulator, iOS 27.2; use -destination 'platform=iOS Simulator,id=<udid>' to install it)
xcodebuild -project ios/ProjX.xcodeproj -scheme ProjX -destination 'generic/platform=iOS Simulator' build
```

Typecheck fallback when `xcodebuild` is unavailable (verified 2026-09-25). It checks that the app sources compile but does not build or bundle the app. Build the core module first, then typecheck the app sources against it:

```sh
xcrun swiftc -emit-module -module-name ProjXCore -parse-as-library -swift-version 6 -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios17.0-simulator ios/Packages/ProjXCore/Sources/ProjXCore/*.swift -emit-module-path /tmp/projx-mods/ProjXCore.swiftmodule
```

```sh
xcrun swiftc -typecheck -parse-as-library -swift-version 6 -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios17.0-simulator -I /tmp/projx-mods -D DEBUG ios/ProjX/*.swift
```

Debugging the web UI: in a Debug build, open Safari → Develop → *simulator/device* → projX.

Driving a simulated phone of the venue simulator from a Debug build on the iOS Simulator (BRIDGE §5):

```sh
xcrun simctl launch booted com.projx.app -ProjXSimulatorURL http://127.0.0.1:8790 -ProjXSimulatorDevice f40
```

Joining a live party ([BRIDGE §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only); verified 2026-12-30 on the iPhone 17 simulator against `experiment:transport -- --serve`):

```sh
xcrun simctl launch booted com.projx.app -ProjXHelperURL ws://127.0.0.1:8787/ws -ProjXPartyCode ABC234 -ProjXStageMs 400
```

Scene phones are `p1`–`p10` on the hill, `f1`–`f130` in the festival, and `g1`–`g10` in the garden (for example `g6`, the PA top the planner excludes, and `g5`, a boombox facing the stage). Verified 2026-09-26 on the hill and the garden: auto-join, in sync, leave, pick and connect, settings and back, and the party-code form. Verified again 2026-09-27 on the garden's `g5` (a Debug build from `xcodebuild -destination 'platform=iOS Simulator,id=<udid>' -derivedDataPath <dir>`, launched with `simctl launch`): in sync, leave (the planner re-planned the garden without it), and connect again (the same plan). Verified again 2026-10-03 on the festival's `f95` (relaying): "In sync" and the Sound check (BRIDGE §4 `details`, passed through the link unchanged). With `xcode-select` on the Command Line Tools, prefix `xcodebuild` and `xcrun simctl` with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`. The first screenshot after a cold boot can be blank while the WebView starts; take another a few seconds later.

Driving the app by hand: a bridge call through the link takes about a second, so check the screen a second after a tap (`xcrun simctl io booted screenshot` reads it reliably); screenshots taken at once can show the state before the tap, which looks like a missed tap.

## iOS-Specific Pitfalls

### Synchronized group vs. folder reference

- **Rule:** Swift files belong in `ProjX/`, which is synchronized. Web assets stay in `mobile-ui/www`, which is a folder reference. Never copy web files into `ProjX/`: they would be flattened and duplicated.
- **Status:** Regression risk.

### Audio session and background (Planned work)

- `PartyConnection` sets the `.playback` category, and the screen stays on while the debug link exists.

- **Rule:** When audio output lands, use `AVAudioSession` category `.playback` and `INFOPLIST_KEY_UIBackgroundModes = audio`. A backgrounded WKWebView is suspended, so playback MUST be native and must not depend on JavaScript running.
- **Status:** Planned.

### Local network permission (Planned work)

- **Rule:** LAN helper or direct mode requires `NSLocalNetworkUsageDescription` and `NSBonjourServices` (`_projx._udp`). The Debug configuration has the first, for the live helper link (BRIDGE §6). Release has neither.
- **Status:** Planned.

## Next steps

Ordered by what the simulator's festival showed ([`simulator/RESULTS.md`](../simulator/RESULTS.md)); each contract change goes first to `docs/`, with the Kotlin twin in the same change.

1. **Native discovery and joining (bridge v2).** Implement `party.nearby`, `party.join`, and `party.leave` in `BridgeRouter` and the host ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)), with the helper's session join and location-based reach (§8, once its privacy decision is made). The debug simulator link (§5) stays a development tool; it is not the product path.
2. **The helper client.** `PartyConnection` does it in debug builds ([`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)). Release builds need discovery (step 1), the network permissions and the app lifecycle: reset the clock on wake, and keep playing in the background.
3. **Playback on phones.** The program arrives and plays through [§10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds) on this Mac, the iOS Simulator and the Android emulator. Run it on phones over real Wi-Fi. Measure the route's acoustic latency and the clock residuals on phones, then listen to it.
4. **Datagrams, not TCP, for the program.** TCP froze 15.0 s per phone-minute at the drop against 0.74 s for datagrams over the Bluetooth mesh ([`simulator/RESULTS.md`](../simulator/RESULTS.md)); on the LAN they are UDP (§10.8). The transport over the internet is an open decision (root Known Gaps), and any library needs approval.
5. **The Bluetooth mesh (§10.4).** Implement `NeighbourRadio` with party-scoped links: the exchange behind it ([§10.9](../docs/PROTOCOL.md#109-sharing-the-stream-with-a-neighbour--implemented-in-the-cores-no-bluetooth-radio-yet)) runs over simulated ones. Then measure inventory cadence, repair deadlines and hop limits. Evaluate CoreBluetooth L2CAP channels using the [mesh references](../AGENTS.md#bluetooth-mesh-references). Request `NSBluetoothAlwaysUsageDescription` with the feature and measure background suspension. Add feeder election and the DJ laptop's booth seed after validating repairs.
6. **Passive calibration (§7).** Correlate existing program material against on-device microphone capture, pass measured timing and route data to the native estimators, and send derived values through `acoustic.report`. Read the output route kind from `AVAudioSession.currentRoute`. Dedicated acoustic test signals stay offline.
7. **Host tests.** XCUITest cases that launch the debug build with the simulator link and check the player screen (the host glue still has no automated tests), including the edges fixed by hand (no white safe areas, light and dark).
8. **iOS specifics.** `NSLocalNetworkUsageDescription` and Bonjour for LAN mode; the `audio` background mode for playback; App Transport Security needed no exception for the loopback simulator link, but a LAN or cloud helper needs TLS.
