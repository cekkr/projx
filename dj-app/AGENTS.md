# projX DJ App — Agent Reference

Scope: everything under `dj-app/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **DJ app** is the cross-platform desktop application (Electron: macOS, Windows, Linux) that the DJ uses to create the party (the "rave party instance") and transmit the music to the speaker phones. It is the session **host**. The application and window title are **projX DJ Set**.

**Status:**

- **Implemented and verified:**
  - Party start/stop in two modes: embedded LAN helper, or a remote helper.
  - Embedded LAN parties use the DJ main-process clock. Remote parties show measured helper RTT in Network.
  - For a LAN party that plays through this app, Network shows the audio hardware clock's link to the DJ reference and Chromium's output latency estimate.
  - An on-demand local encoder produces 10 ms Opus packets (stereo by default, or mono or 5.1 surround) from the PA mix with undelayed LAN clock timestamps. The Electron smoke test runs this path.
  - The local encoder refreshes the output clock, tracks rate drift without timestamp jumps, and expires stale mappings.
  - Local Opus packets also carry the realized hardware output position, including the PA's look-ahead ramp. The smoke test checks the mapping against Chromium's rendered delay line and uses the live hardware stamp with fixture capture and acoustic corrections to serialize, parse and decode packets.
  - The encoder worker measures its whole Opus delay at startup and announces it as the `OpusHead` pre-skip ([`PROTOCOL.md` §10.2](../docs/PROTOCOL.md#102-delivery-bound-and-the-live-zone)). That is 312 samples at 48 kHz and 347 at 44.1 kHz, where Chromium's header omits its resampler. The smoke test verifies both rates end to end.
  - The DJ chooses the music's channels in Setup ([`PROTOCOL.md` §11](../docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned)). The PA reports that layout, the planner leans each speaker towards some of the channels, and Connections shows a speaker's share of each. A helper without `channelLayouts` gets the mono downmix.
  - While a LAN party plays through this computer, the encoded program goes to every speaker: one datagram per 10 ms, over the control connection to the embedded helper, which sends it on by UDP ([`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). The smoke test joins as a speaker and receives it.
  - The encoder consumer announces its decoder configuration. `PartyService` allocates an epoch and sends the metadata to a helper that advertises support.
  - Live session code, join URLs, the graph-js network view, a speaker-state overview with the longest planned delay, and an expandable speaker list with each speaker's alignment.
  - Spatial alignment ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)): the helper plans by default. When the DJ chooses this computer, or the helper does not plan, `PartyService` runs the same planner. The PA takes part with a fixed 0 ms delay, unless the DJ set plays through this computer.
  - The DJ set through this computer ([`PROTOCOL.md` §10.7](../docs/PROTOCOL.md#107-the-dj-zone-look-ahead-the-booth-link-the-band-limited-program--planner-side-implemented)): with a look-ahead chosen in Network (up to 0.1–0.5 s), every input is mixed into a delay line to this computer's output, the PA's window becomes `{0, look-ahead}`, the planner makes it wait only as long as its nearest speakers need, and the delay line moves to each accepted delay along the §9.6 ramp. The DJ's headphones and the mixer's booth out stay live. Off by default (the mixer drives the DJ set).
  - Before starting a party with that look-ahead, the DJ can select the PA output available to Chromium. A rejected route prevents startup. Disconnecting a selected route during the set silences the PA mix until a route is prepared for a new party.
  - A one-column "booth" UI for dark venues: a status bar (with a warning when a live party has no music input), then music inputs, then speakers led by a ready count; Setup, Connections and Spectrum fold away.
  - An application menu, a confirmation before closing or quitting during a live party, and a power-save blocker that keeps the display and app awake while a party is live.
  - Capture from any number of audio input devices, with per-channel peak/RMS meters and a spectrum, computed by the `projx-dsp` WebAssembly kernels in an AudioWorklet.
  - A headless smoke test.
  - A standalone macOS development ZIP with an ad-hoc signature and an opt-in smoke test of the extracted app.
- **Not implemented:**
  - Sending the program over the internet or Bluetooth.
  - Automatic calibration. Phones connect in debug builds only, and real devices do not feed acoustic observations to the planner yet.
  - Measuring the PA's acoustic output latency.
  - ML.
  - Windows and Linux packaging, Developer ID signing, notarization, and auto-update.

## Architecture

| Process | Entry | Owns | Must not |
| --- | --- | --- | --- |
| Main (Node + Electron) | [`src/main/main.ts`](src/main/main.ts) → `dist/main.cjs` | Window, `app://dj` protocol, permissions, IPC, `PartyService` (which embeds the helper from [`node/`](../node) in LAN mode) | Do DSP, or trust renderer arguments |
| Preload (sandboxed) | [`src/preload/preload.ts`](src/preload/preload.ts) → `dist/preload.cjs` | Exposes `window.projxDj` (`DjApi`) via `contextBridge` | Expose `ipcRenderer` or Node APIs |
| Renderer (Chromium) | [`src/renderer/main.ts`](src/renderer/main.ts) → `dist/renderer/main.js` | UI panels, `AudioEngine`, drawing | Use Node; load remote content |
| Audio rendering thread | [`src/renderer/audio/analyzer-worklet.ts`](src/renderer/audio/analyzer-worklet.ts) → `dist/renderer/analyzer-worklet.js` | Per-block metering and FFT via `projx-dsp` | Allocate per block, block, or post more than about 30 messages/s |
| Program encoder worker | [`src/renderer/audio/program-encoder-worker.ts`](src/renderer/audio/program-encoder-worker.ts) | Opus encoding and stream restarts on capture gaps | Block the audio render thread |

Data flow:

- **Capture:** `getUserMedia` (processing off) → `MediaStreamAudioSourceNode` → `AudioWorkletNode('projx-analyzer')` → muted sink → `port.postMessage(AnalyzerReport)` → `AudioEngine.onAnalysis` → `inputs-panel` meters and spectrum (`requestAnimationFrame`).
- **Party:** `party-panel` → `window.projxDj.party.start` → IPC `party:start` → `parsePartyMode` → `PartyService.start` → (LAN) `createHelperServer` + host WebSocket → `session.create` (with `planner`) → status pushes over `party:status-changed`.
- **The DJ set:** with a look-ahead, every source's output also feeds `AudioEngine`'s DJ set mix → `DelayNode` → the output; `PartyStatus.djSet.delayMs` (the PA's accepted plan) → `main.ts` → `engine.rampDjSet`.
- **LAN audio clock:** `AudioEngine.measureDjSetClock` takes five IPC samples against `djNowNanos` and maps the current hardware output timestamp into the party clock. The renderer refreshes the diagnostic during the live LAN set.
- **Sending the program:** `ProgramSender` turns each Opus packet into a program datagram and passes it through `projxDj.program.sendFrame` to `PartyService`, which writes it to the host connection. Frames keep the order they were encoded in, after their announcement.
- **Local program encoding:** `ProgramSender` taps the PA mix before its delay line. A silent worklet writes complete 10 ms mono blocks into a bounded shared buffer. The encoder worker reads them and posts Opus packets to the consumer. Stopping the PA closes the tap and worker.
- **Alignment:** on `session.created`, the PA's report (`paReport(look-ahead)`, `PA_REPORT` without one) goes to the helper planner, or into this app's own `AcousticPlanner` when `planner` is `host`.
  - Helper planner: `acoustic.status` → `PartyStatus.alignment`; the PA's `acoustic.plan` → `acceptPlan` → `acoustic.ack`.
  - Host planner: forwarded `acoustic.report` / `acoustic.ack` → planner → a timer at `dueAt()` → `acoustic.plan` and private `acoustic.state` per speaker through the helper. The PA's own entry is verified locally.

## Local Rules

- **Security baseline (do not weaken):**
  - `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
  - Only `app://dj/` content is loaded.
  - Navigation away and `window.open` are blocked.
  - Permission handlers grant only **audio** `media` to `app://dj`.
  - Every IPC handler calls `assertTrustedSender` and validates its arguments.
  - The CSP (`SECURITY_HEADERS`) allows `'self'` plus `'wasm-unsafe-eval'` and nothing else.
- **Cross-origin isolation:** the protocol sends COOP/COEP, and the smoke test asserts `crossOriginIsolated`. Keep it, because lock-free `SharedArrayBuffer` rings between the worklet and workers depend on it.
- **Audio thread:** processing uses `projx-dsp` kernels, preallocated buffers, and reused result objects. Heavy or asynchronous work (ML, encoding, GPU) runs in dedicated workers, never in `process()`. Tiering follows [`dsp/AGENTS.md`](../dsp/AGENTS.md#compute-tiering-project-rule).
- **No DSP math in UI code:** panels only draw values delivered by the engine.
- **Booth UI (the DJ is busy, in the dark):**
  - One column, top to bottom. The sticky status bar (state, selectable party code, speaker count, music inputs on, one large start/stop button) is always visible. It is followed by **Music in** and **Speakers**.
  - Setup, diagnostics and analysis (Setup, Connections, Spectrum) stay in folded `<details>` sections; rarely changed settings (port, planner) sit in Setup's own Advanced fold. New controls go there unless the DJ needs them mid-set.
  - Plain words for the DJ: say what a speaker does ("covered by the PA", "silenced to avoid echoes"), not the planner's state names, and keep peer ids to tooltips and the Connections inspector.
  - Catch setup mistakes the DJ can fix (no helper address, a bad port) before starting, in the bar's error line; main still validates every argument.
  - Always dark (`color-scheme: dark`, no light override). High contrast without pure white. Colour is reserved for state: green live, amber busy, red error and clipping.
  - Large targets (the main button is at least 64 px tall, input rows at least 52 px). Keyboard focus is visible.
  - Destructive actions need confirmation. Stopping a live party takes a second click within 4 s, and speaker-list pushes do not cancel that confirmation.
  - The layout must work at the window's `minWidth` (900 px) without horizontal scrolling.
- **Shared contracts:**
  - Party messages come from `projx-node-helper/protocol` ([`PROTOCOL.md` §6](../docs/PROTOCOL.md#6-helper-protocol-v0--implemented-in-node)).
  - Clock sync follows [`PROTOCOL.md`](../docs/PROTOCOL.md) §2. The TypeScript estimator shares integer test vectors with Swift and Kotlin. The local audio-clock mapping uses that estimator. Program datagrams carry instants of the same clock (§10.8).
  - Spatial alignment (§9) comes from `projx-node-helper/spatial`, never a second implementation here. Frames from the helper are untrusted, so the service validates `acoustic.*` bodies with its parsers.
- **Four TypeScript programs:** `tsconfig.main.json` (Node and Electron), `tsconfig.renderer.json` (DOM), `tsconfig.worklet.json` (AudioWorklet globals), and `tsconfig.worker.json` (dedicated worker). Shared analyzer and program types live in [`analyzer-types.ts`](src/renderer/audio/analyzer-types.ts) and [`program-buffer.ts`](src/renderer/audio/program-buffer.ts). Worklet and worker entry points execute in their own contexts.
- **Build output:** `dist/` is generated by [`scripts/build.mjs`](scripts/build.mjs); never edit it.

## Linked File Reference

### [`package.json`](package.json)

Workspace `projx-dj-app`: `"type": "module"`, `main: dist/main.cjs`.

- **Scripts:**
  - `build`: builds `projx-dsp`, then runs esbuild.
  - `start`: build, then `electron .`.
  - `smoke`: build, then `electron . --smoke-test`.
  - `package:macos`: build a versioned ZIP with the installed Electron runtime. Pass `-- --smoke` to launch a scratch extraction and run the headless test.
  - `test`: `node --test`.
  - `typecheck`: the four programs.
  - `check`: typecheck + test.
- **Dependencies:** `projx-node-helper`, `projx-dsp`, `projx-mobile-ui` (shared graph-js adapter), `ws`. **Dev dependencies:** `electron` 44, `esbuild`, `typescript` 7, `@types/node`, `@types/ws`, `@types/audioworklet`.

### [`scripts/build.mjs`](scripts/build.mjs)

esbuild bundles six entries: the helper's planner worker, main (CJS, `electron` external, plus `ws`'s optional native add-ons `bufferutil`/`utf-8-validate` external), preload (CJS), renderer (ESM), worklet (ESM), and program encoder worker (ESM). It then copies `index.html`, `styles.css`, the shared graph stylesheet and third-party licenses, and `projx-dsp.wasm` (resolved via `import.meta.resolve('projx-dsp/projx-dsp.wasm')`) into `dist/renderer/`.

- **Common mistakes:** Emitting main as ESM. The bundled CommonJS `ws` would then fail on dynamic `require`.
- Packaging passes a fresh output directory to the same builder, so it leaves the developer's `dist/` available.

### [`scripts/package-macos.mjs`](scripts/package-macos.mjs) and [`scripts/macos-audio-input.plist`](scripts/macos-audio-input.plist)

The macOS packager copies the installed workspace Electron runtime, checks its version and architecture, and builds the app into the copy's `Contents/Resources/app`. The app uses its own bundle identifier and purpose strings for selected audio inputs and local helper connections. The packager signs the nested executables and frameworks before the app and applies the audio-input entitlement to the app. It verifies both the staged bundle and the extracted ZIP before replacing the previous archive. `--smoke` uses a temporary profile outside the checkout and requires Electron to report that it is packaged. [Electron application packaging](https://www.electronjs.org/docs/latest/tutorial/application-distribution), [Apple code signing](https://developer.apple.com/documentation/xcode/creating-distribution-signed-code-for-the-mac).

### [`src/shared/ipc.ts`](src/shared/ipc.ts)

The IPC contract.

- `IPC` channel names, including `clock:probe` with a `DjClockReply` of two main-process clock timestamps and `program:stream` for the live host's Opus descriptor.
- `PartyMode` (`lan` + port | `remote` + URL, each with an optional `planner`, `programLayout` (default `stereo`) and `djSetLookaheadMs`, at most `MAX_DJ_SET_LOOKAHEAD_MS` 500), `PlannerChoice`, `PartyState`, `PartyStatus` (with `alignment`, and `djSet`: the look-ahead and the delay of the last plan the PA accepted, null when the mixer drives the DJ set), `AlignmentStatus`, `SpeakerAlignment`, `PartyPeer`, `AppInfo`, and `SmokeReport`.
- `DjApi`: the `window.projxDj` shape.
- `idleStatus()`.

The contract has no Node or DOM references.

### [`src/main/main.ts`](src/main/main.ts)

- **Key subparts:**
  - `protocol.registerSchemesAsPrivileged` for `app` (standard, secure, fetch, CORS).
  - `serveAppProtocol`: reads files via `resolveAppFile` and adds `SECURITY_HEADERS`.
  - `restrictPermissions`: permission request and check handlers.
  - `assertTrustedSender`.
  - `registerIpc`: app info, local clock probe, party start/stop/status, program announcements, and status broadcast.
  - `registerSmokeHarness`: forwards the renderer console, exits with code 0 (pass), 1 (fail), 2 (timeout after 30 s), or 3 (renderer crash).
  - `createWindow`: hidden until `ready-to-show`; never shown in the smoke test.
  - `installMenu`: the platform's app (macOS) or File menu, Edit (so the party code can be copied), View (zoom, full screen; developer tools only when not packaged) and Window. No Help menu with Electron's links.
  - `confirmCloseWhileLive`: closing the window (or quitting, which closes it) during a starting or live party shows a dialog whose default keeps the party going; confirming stops the party, then closes. Not installed in the smoke test.
  - `keepAwakeWhileLive`: `powerSaveBlocker.start('prevent-display-sleep')` while a party is starting or live, released when it stops, so App Nap and display sleep cannot throttle clock replies or audio.
  - `web-contents-created` navigation guards.
  - Quits when all windows close, stopping the party first.
- **Configuration:** `--smoke-test` enables the autoplay switch and binds the LAN helper to `127.0.0.1`. Normal runs bind `0.0.0.0`, which is reachable on the LAN while a party is running.

### [`src/main/app-files.ts`](src/main/app-files.ts)

Pure protocol helpers.

- `APP_ORIGIN` (`app://dj`) and `START_URL`.
- `SECURITY_HEADERS`: CSP, COOP/COEP/CORP, `nosniff`, `no-cache`.
- `resolveAppFile(root, url)`: rejects other hosts and paths escaping the root. The URL parser also collapses `..` segments.
- `mimeType`: `.wasm` → `application/wasm`.
- **Tests:** [`test/app-files.test.ts`](test/app-files.test.ts).

### [`src/main/party.ts`](src/main/party.ts)

`PartyService`: the party instance and its part in spatial alignment. Electron-free.

- **Key symbols:**
  - `start(mode)`:
    - LAN: `createHelperServer` bound to `lanBindAddress` uses `djNowNanos()` as the source for its clock replies; join URLs come from `lanIPv4Addresses()`.
    - Remote: uses the given URL.
    - Then `#openHostConnection`: after a compatible `welcome` it sends `session.create` with the chosen `planner`, and resolves on a `session.created` matching the connection's peer id. Its `planner` (missing means `host`) starts `#startAlignment`.
    - Failures leave the service in `error` with a message and allow a new start.
  - `stop()` cancels startup, waits for cleanup, and coalesces simultaneous stops.
  - `onStatus(listener)`.
  - `session.peers` updates the member list (and the host planner's members). Losing the helper clears the code, join URLs, planner and probe state.
  - `#startClockProbes`: remote helpers only. Sends a probe every 2 s, accepts only a matching reply within that interval, and exposes the lowest recent RTT as `PartyStatus.helperRoundTripNanos`. At the first probe tick after 6 s without a valid reply, it clears the estimate and starts a fresh window.
  - `PA_REPORT`: the PA's capabilities when the mixer drives it, with the delay window `{0, 0}`; `paReport(lookaheadMs, layout)`: `{0, look-ahead}` when the DJ set plays through this app (§10.7), with the `channelLayout` of a stereo or surround party.
  - `#applyOwnPlan`: `acceptPlan` against the party's PA report, then the acknowledgement (to the helper, or to the local planner), and `djSet.delayMs` for the renderer.
  - `#schedulePlanning`: host-planner sessions only; solves at the planner's `dueAt()` with a monotonic `process.hrtime` clock.
  - `#publishHostAlignment` updates the DJ's view and sends changed per-speaker state after the plans when the helper advertised `session.created.speakerState`. Older helpers receive the existing plan messages.
  - `announceProgramStream` validates the live host peer id, the first sequence and the Opus header, whose channel count must match the party's layout. It allocates a strictly increasing epoch per party and sends `program.stream` when the helper advertised support. An encoder consumer calls `projxDj.program.announceStream` on start or reset.
  - Program frames from the renderer are checked against the announced epoch and dropped while more than 64 KiB wait on the host connection. A late frame is worth nothing.
  - The embedded helper solves plans on a worker thread. This app's own planner (`planner: "host"`) still solves on the main thread, up to a second with 250 speakers, and holds up the program meanwhile.
  - `parsePartyMode(unknown)`: IPC validation; the port is 0–65535, URLs must be `ws:`/`wss:`, `planner` is `helper` (default) or `host`, and `djSetLookaheadMs` an integer 0–500 (default 0).
  - `plannerOptions`: planner tuning for this app's planner and the embedded helper's (tests set no debounce).
- **Tests:** [`test/party.test.ts`](test/party.test.ts) covers the look-ahead with both planners, LAN joins and clock probes across restarts, remote clock diagnostics and expiry, helper loss, protocol-version mismatch, an unreachable helper followed by a retry, stop during startup and alignment in both planner modes.
- **Common mistakes:** Importing Electron here, which breaks the Node tests. Binding LAN to `0.0.0.0` in tests.

### [`src/preload/preload.ts`](src/preload/preload.ts)

Builds the `DjApi` object from `ipcRenderer.invoke`/`send`/`on` and exposes it as `projxDj`. `onStatus` returns an unsubscribe function.

### [`src/shared/clock-sync.ts`](src/shared/clock-sync.ts)

`measureClockSample` and `ClockSyncEstimator` compute offset, RTT and its half-RTT uncertainty using `bigint`. The minimum of the last 32 accepted samples wins, with ties resolved in arrival order. Main uses it for the remote helper and the renderer uses it for local IPC. [`test/clock-sync.test.ts`](test/clock-sync.test.ts) runs the [shared signed 64-bit vectors](../docs/clock-sync-vectors.tsv) and checks window eviction.

### [`src/shared/program-datagram.ts`](src/shared/program-datagram.ts)

`encodeProgramDatagram` and `parseProgramDatagram` implement [§10.4](../docs/PROTOCOL.md#program-datagram-v1). The codec preserves both timestamps and the sequence as `bigint` and caps the complete frame at 1,024 bytes. [`test/program-datagram.test.ts`](test/program-datagram.test.ts) checks the [shared bytes](../docs/program-datagram-vectors.tsv) against the native readers.

### [`src/shared/program-layout.ts`](src/shared/program-layout.ts)

`PROGRAM_FORMATS` gives each layout's channels, the channels per Opus stream and the bitrates (mono 64, stereo 96, surround 96 + 64 + 64 kbit/s). `joinPackets` frames a slot's packets into one datagram payload (§11.1).

### [`src/renderer/index.html`](src/renderer/index.html), [`src/renderer/styles.css`](src/renderer/styles.css)

The shell page, with module entry `main.js`, and the booth styles: always dark, with the tokens `--bg`, `--surface`, `--raised`, `--text`, `--muted`, `--border`, `--accent`, `--live`, `--busy`, and `--danger`. The CSP comes from the protocol headers, not a meta tag. `main.ts`'s window `backgroundColor` matches `--bg`.

### [`src/renderer/main.ts`](src/renderer/main.ts)

Reads `app.info` and lays out the one-column flow: `renderParty`'s status bar, then the Music in and Speakers sections, then the folded Setup, Connections (with a hint until the party is live) and Spectrum sections and a version footer (Electron, Chromium and platform in its tooltip). It forwards the number of inputs on to the status bar. It runs `runSmokeTest` when `info.smokeTest` is set, and declares `window.projxDj: DjApi`.

### [`src/renderer/audio/engine.ts`](src/renderer/audio/engine.ts)

`AudioEngine`.

- **Key symbols:**
  - `ensureStarted()`:
    - Creates one `AudioContext` (`latencyHint: 'interactive'`).
    - Fetches the `projx-dsp.wasm` bytes and runs `addModule('analyzer-worklet.js')`.
    - Creates a muted sink.
  - `addInputDevice(device)`: `getUserMedia` with `echoCancellation`, `noiseSuppression`, and `autoGainControl` off, and `channelCount` ideal 32. The actual count comes from `track.getSettings()`.
  - `addTestTone(frequency, amplitude)`.
  - `setDjSet(maxDelayS | null, layout)`: the DJ set through this computer: every source (and every later one) into a mix → a `DelayNode` of the look-ahead's length → the output, starting at 0 (its window minimum); null stops it. `rampDjSet(targetS)` schedules the §9.6 curve through `DjSetDelay`. `djSetDelayS`: the delay now.
  - Starting output rechecks the latest request after the audio context initializes. Stopping disconnects each source from the mix and removes the output graph. The renderer applies only the current party status after an asynchronous start.
  - `listDjSetOutputs()` and `prepareDjSetOutput(deviceId)`: enumerate available routes and apply the selected sink before the party starts. `disableDjSetOutput()` disconnects the mix and prevents a plan from reopening it after route loss.
  - `measureDjSetClock(probe)`: samples the live PA output clock and discards the result if that mix stops or is replaced during the exchange.
  - `startProgramEncoding(probe, onPacket, onError)` takes a fresh clock measurement for the active LAN PA and opens one local encoder consumer with periodic refresh. Its stop function detaches the consumer. Stopping the PA releases it with the mix.
  - `removeSource`, `close`, `sources`, and `onAnalysis`.
  - `static listInputDevices()`.
  - `FFT_SIZE = 2048`, `REPORTS_PER_SECOND = 30`.
- **Common mistakes:**
  - Leaving browser audio processing on, which corrupts the program signal.
  - Not connecting analyzers to the sink; unpulled nodes may not process.

### [`src/renderer/audio/dj-set-delay.ts`](src/renderer/audio/dj-set-delay.ts)

`DjSetDelay` schedules each §9.6 quintic as a 512-segment Chromium `AudioParam` curve. It keeps the same float values to solve `input = output − delay(output)` for the first input sample of each encoder frame. Ramps queue behind active ramps and begin at or after the last output position stamped for the encoder. Completed curves are discarded once their final input position has passed. [Delay tests](test/dj-set-delay.test.ts) cover both ramp directions, queued targets and retargeting with frames in the delay line.

### [`src/renderer/audio/output-clock.ts`](src/renderer/audio/output-clock.ts)

`captureOutputClock` brackets five IPC probes with `performance.now()`, uses the best sample to map a fresh `getOutputTimestamp()` pair, and returns integer audio-context and reference nanoseconds. The IPC half-RTT covers the clock exchange. Chromium's `outputLatency` describes the browser's estimate for the output device. `ProgramOutputClock` maps the 10 ms input grid and the realized output position onto the same LAN clock. A rate change is anchored at the last issued output position, and earlier segments are retained until the undelayed frame grid passes them. It fits the current rate over recent anchors and uses an 8 s horizon for phase correction and freshness. [Clock tests](test/output-clock.test.ts) cover 15-minute drift and jitter traces, sequence gaps, signed offsets, delayed positions crossing a rate change, and invalid or expired mappings.

### [`src/renderer/audio/program-buffer.ts`](src/renderer/audio/program-buffer.ts) and [`program-tap-worklet.ts`](src/renderer/audio/program-tap-worklet.ts)

The `projx-program-tap` worklet is bundled beside the analyzer. It fills a bounded single-producer/single-consumer buffer, one plane per channel, on the audio context's 10 ms sample grid. The worklet allocates its views at setup and drops whole blocks if the reader falls behind. [`test/program-buffer.test.ts`](test/program-buffer.test.ts) covers varying render block boundaries, overflow, and input discontinuities.

### [`src/renderer/audio/program-encoder.ts`](src/renderer/audio/program-encoder.ts) and [`program-encoder-worker.ts`](src/renderer/audio/program-encoder-worker.ts)

The renderer owns the tap, worker lifetime, and reference-clock mapping. It services clock refreshes every 2 s while the consumer is open and stops the tap when the clock expires. The worker runs one Opus encoder per channel pair (one for mono), publishes a slot when every encoder has coded it, and supplies the decoder configuration on each new Opus stream. Before reading frames, it measures the encoder's delay with a 300 ms test tone at the context's rate (`measureEncoderDelay`). The worker decodes the tone without the header and writes the rounded lag into each stream's `OpusHead` pre-skip. A stream whose header pre-skip differs from the measured encoder's stops with an error. It encodes frames captured during the measurement. When the buffer filled during the measurement, frames after them were dropped, so it discards them rather than start a stream the gap would restart. A bounded number of packets are allowed in the encoder and renderer message queue. After a gap, the worker starts a new stream and checks the codec's relative timestamps to within 1 µs. The renderer delivers `referenceNanos` on the undelayed grid and `outputReferenceNanos` through the PA delay line. Both are hardware positions, before an acoustic correction (§10.2).

### [`src/renderer/audio/program-sender.ts`](src/renderer/audio/program-sender.ts)

`ProgramSender` sends the DJ set's encoded program to the live LAN party. It announces each new stream, stamps each datagram with its capture (the undelayed position minus the output latency Chromium reports at the start, also announced as `paLatencyNanos`) and its realized PA position, and starts again a second after the clock or the encoder failed.

### [`src/main/smoke-speaker.ts`](src/main/smoke-speaker.ts)

The smoke test's speaker. It joins the live party over the network like a phone, opens its datagram path, and returns the consecutive frames it received. Only the smoke test's IPC reaches it.

### [`src/renderer/audio/codec-delay.ts`](src/renderer/audio/codec-delay.ts)

Pure helpers for the encoder's delay measurement. `calibrationTone` and `toneSum` are sums of log-spaced tones defined at any rate. `measureLag` applies normalized cross-correlation at 48 kHz, 0–30 ms over 150 ms, with a parabola. A peak at either end of the search is not refined. `opusPreSkip` and `withPreSkip` read and rewrite a mono or stereo `OpusHead`. `announcedPreSkip` rounds the measurement and rejects weak measurements, ones more than 2 samples short of the header, or ones more than a frame long. [`test/codec-delay.test.ts`](test/codec-delay.test.ts) covers rate consistency, integer and fractional lags, the plausibility limits and header rewriting.

### [`src/renderer/audio/analyzer-worklet.ts`](src/renderer/audio/analyzer-worklet.ts)

Registers the `projx-analyzer` processor.

- The constructor compiles the wasm bytes synchronously (`Dsp.fromModule`), configures the FFT, and preallocates the ring and accumulators.
- `process()`: per-channel `analyzeLevel` into a reused object, then a mono mix into the ring. Every `reportIntervalFrames` it calls `#report`.
- `#report()`: unrolls the ring into the FFT input, calls `computeSpectrum`, and posts peak/RMS dB plus a transferred copy of the spectrum.

### [`src/renderer/audio/analyzer-types.ts`](src/renderer/audio/analyzer-types.ts)

`AnalyzerOptions` (processor options) and `AnalyzerReport` (the posted message).

### [`src/renderer/ui/party-panel.ts`](src/renderer/ui/party-panel.ts)

`renderParty(api)` returns the pieces of the layout, all fed by one `party.onStatus` subscription:

- `bar`: the state dot and label, the party code (selectable, so Edit › Copy works), the speaker count, the music inputs on (`showMusicInputs`; "None" in amber while live), the main button, and the error line. The main button's stop needs a second click within `STOP_CONFIRM_MS` (4 s).
- `speakers`: a headline (`speakerHeadline`: "12 of 24 speakers ready to play · 6 need attention"), counts of ready (separating equalized plans), covered by the PA, getting ready, silenced (excluded), cannot align (infeasible), out of sync (incoherent) and refused speakers, and how long after the PA the farthest speakers play (at most 3 s), with the PA's planned wait when it plays through this computer ("the PA waits 0.22 s for the phones around it"). "Ready to play" means an acknowledged plan; transmission is still unimplemented. Individual speaker chips live in a collapsed `Show all N speakers` disclosure, rendered only while expanded and sorted by `speakerRank` (refused, then silenced or out of sync, then getting ready, then ready, then covered); membership pushes preserve its open state, and stopping clears it. Each chip has the speaker's name (its peer id in the tooltip) and alignment (`describeAlignment`: the planned delay in green once acknowledged, in seconds past 1 s and marked "wavefront" for a phone on the PA's wavefront (PROTOCOL §10.3) or "relay" for one relaying beyond the PA's reach (§10.5, P2P §57); amber "settling on …" while pending, or silenced or out of sync; "covered by the PA" in grey for a `late` phone in the live zone; red when the phone refused its settings), or a hint. The DJ app's own host-planner fallback runs the helper's planner with its defaults, the relay field included.
- `connections`: the live helper topology, with selectable nodes and a member inspector, for the folded Connections section. The network graph shows `late` peers as neutral, not busy, and `relay` peers as live once acknowledged.
- `network` and `networkSummary`: Setup. Where the party runs (this computer on the venue's network, or an online helper's address), how the PA gets the music (from the mixer at once, or through projX waiting up to 0.1, 0.2, 0.3 or 0.5 s: the DJ set's look-ahead), the music's channels (stereo, surround 5.1 or mono), and an Advanced fold with the local network port and the planner radios (helper, recommended, or this computer), all locked while live, and the join URLs. Start checks the helper address and port first and shows a problem in the bar without calling main. The summary names the effective planner when it is this computer. Setup identifies the local reference in LAN mode or displays the remote helper's measured round trip when available.
- The PA output selector appears when projX drives the set. The route is prepared before the party starts. Opening Network and device-list changes refresh the options. Chromium can show additional outputs after capture is enabled for an input. A live local audio-clock sample adds the IPC half-RTT and estimated output latency to Network.

### [`src/renderer/ui/network-model.ts`](src/renderer/ui/network-model.ts)

`partyNetwork` maps live `PartyStatus` to the shared graph-js presentation model. The helper is central; edges represent real session membership through the helper, never P2P or acoustic links. Every peer is drawn and available in the inspector; there is no speaker cap. Plan acknowledgements control node tones. Non-live states clear the graph.

### [`src/renderer/ui/speaker-overview.ts`](src/renderer/ui/speaker-overview.ts)

Pure `summarizeSpeakers` presentation model and `SPEAKER_GROUPS` labels/tones, with `speakerGroup` (a speaker's group), `speakerRank` (list order, problems first) and `speakerHeadline` (the ready count out of everyone joined, and how many need attention). Counts current speaker peers only, separates pending acknowledgements from ready plans and equalized ready plans, keeps incoherence and rejections visible, and reports the longest aligned/wavefront/relay plan delay. Old delays for silent or departed members and the host are ignored; non-live states clear the model. It computes no timing or acoustic plan.

### [`test/speaker-overview.test.ts`](test/speaker-overview.test.ts)

Covers all alignment states, the headline, list order, equalized readiness without double counting or counting stale/silent plans, missing reports, pending acknowledgements, current membership versus stale entries, null/zero delays, inactive sessions and 130-speaker counts. The Electron smoke test covers collapsed/expanded list rendering, live removal, clearing on stop and preserving stop confirmation.

### [`src/renderer/ui/network-panel.ts`](src/renderer/ui/network-panel.ts)

`renderNetwork` draws the current network within Speakers, from the existing party subscription. Node and dropdown selection inspect peer IDs, helper connection, alignment state, all six last-planned band gains (muted bands included) and each channel's planned share. Pending aligned, wavefront and relay entries all say they await acknowledgement. Selection survives updates and resets when a peer leaves. The complete map fits its viewport by default; Enlarge map enables scrolling at readable node size, and selecting a peer brings it into view. No new IPC, disconnect command, or protocol is introduced.

### [`test/network-model.test.ts`](test/network-model.test.ts)

Covers helper edges, accepted/pending/rejected plans, peer removal, helper loss, idle state, and complete 200-speaker membership. The Electron smoke test also covers shared SVG rendering, safe text, keyboard selection, focus retention, and panel lifecycle.

### [`src/renderer/ui/inputs-panel.ts`](src/renderer/ui/inputs-panel.ts)

`renderMusic(engine)` returns `{ music, spectrum, onActiveChange }`; `onActiveChange` reports how many inputs are on, now and after each change:

- `music`: one toggle row per input device (refreshed on `devicechange`), plus a 440 Hz test-tone row. Each active row shows horizontal per-channel meters: an RMS fill and a peak line over −60…0 dB. A peak at or above −1 dBFS turns the meter red for 1.5 s.
- `spectrum`: a source `<select>` and the canvas. It is drawn only while its `<details>` is open.
- Unplugging an active device stops its capture.
- The `requestAnimationFrame` paint loop drives both.

### [`src/renderer/ui/spectrum.ts`](src/renderer/ui/spectrum.ts)

`drawSpectrum`: Canvas 2D, a log-frequency axis from 20 Hz to Nyquist, and −100…0 dB. Move to WebGL/WebGPU only if profiling requires it.

### [`src/renderer/ui/dom.ts`](src/renderer/ui/dom.ts)

`h()` element builder. Text children are text nodes, so peer names and device labels cannot inject markup.

### [`src/renderer/smoke.ts`](src/renderer/smoke.ts)

`runSmokeTest(api, engine)` checks:

1. A tone at bin 43 (`43·fs/2048` Hz, amplitude 0.5) peaks at bin 43 with a −6.02 dBFS spectrum and peak, and a −9.03 dBFS RMS (±0.5 dB).
2. A LAN party goes live with a valid code, with the embedded helper as its planner, and stops.
3. `crossOriginIsolated` is true.
4. Shared graph rendering escapes names, supports keyboard selection, preserves focus, and removes stale nodes; the network panel retains all 200 test speakers, updates membership and hides when stopped. The title is projX DJ Set.
5. The shared mobile view renders native-shaped snapshots, draws cached joined state before a delayed poll, focuses and reveals the code fallback, blocks duplicate joins, exposes nearby details only after joining, asks for a second tap to leave and then removes identities, hides farther identities, and handles unavailable discovery without simulated data. It starts the venue audition through a stubbed native bridge and stops it when a poll fails. Long graph labels use two safe text lines.
6. The status bar warns when a live party has no music input, and Start catches an online helper without an address before calling main. The speaker overview shows its headline, equalized ready counts and chips, six last-planned gains in the inspector, and pending relay acknowledgement; it counts 130 speakers with its list collapsed, renders all members on expansion, preserves expansion through membership updates, clears on stop, and keeps the two-click stop confirmation through updates.
7. The DJ set through this computer: its delay line, a ramp to 145 ms scheduled over §9.6's limit (271.9 s), and silence after cancelling a pending output start. The smoke test covers output selection, a failed route and default recovery, simulated route loss, and the real hardware clock mapping through IPC. The Network panel shows the LAN reference and a remote measurement and clears an unavailable measurement.
8. FAFT's compute tiers ([`dsp/AGENTS.md`](../dsp/AGENTS.md#compute-tiering-project-rule)): a 4096-sample program-like window scanned at 4095 frequencies with the Hann window in WebAssembly (scalar, two f64 lanes, four f32 lanes) and on WebGPU (`projx-dsp/gpu`), the GPU within 2e-4 of the strongest of the f64 reference; the line reports the four timings. A second line times one equalizer fit's batch (144 values on a 2048-sample window) on four f32 lanes and as a WebGPU round trip. A third runs the component equalizer over 10 s of music-like sound three ways (the stream; `equalizeBatch` with WebAssembly values, which must be bit-identical; with WebGPU values, whose band levels must agree within 0.1 dB and output within 1e-2 of its RMS), with the timings, and a GPU round trip's floor. Without a WebGPU adapter it reports that and passes (the WebAssembly paths still run). The `app://` scheme is registered secure, so `navigator.gpu` exists in the renderer.
9. The live PA mix produces decodable 10 ms Opus packets with LAN-clock timestamps and source levels. The stamps follow a 4 ms PA ramp through clock refreshes. An offline Chromium render compares predicted output positions with impulse peaks on rising and falling ramps. Stopping the party ends the stream. At 48 and 44.1 kHz, an independent tone fed through the worker lags by the announced pre-skip without the header and is aligned with it (within 0.6 samples). A separate 44.1 kHz input test verifies 48 kHz Opus output and keeps the frame positions across an input gap. The rate check runs for mono, stereo and surround and tells each channel by its own tones. Both encoding checks send the encoder's real `OpusHead` over the announcement IPC.
10. A speaker joins the live party over the network, and receives 100 consecutive frames by UDP that decode to the tone's level.

### [`tsconfig.main.json`](tsconfig.main.json), [`tsconfig.renderer.json`](tsconfig.renderer.json), [`tsconfig.worklet.json`](tsconfig.worklet.json), [`tsconfig.worker.json`](tsconfig.worker.json)

The four type-check programs described above. All are erasable-syntax, strict, and `noEmit`; esbuild does the emitting.

## Commands

Run from the repository root.

```sh
npm ci                                  # all workspaces
node node_modules/electron/install.js      # fetch the Electron binary (checksum-verified) if dist/ is missing
npm run check -w projx-dj-app            # typecheck + Node tests (verified 2026-12-30)
npm run smoke -w projx-dj-app            # headless end-to-end run (verified 2026-12-30, macOS arm64)
npm run package:macos -w projx-dj-app -- --smoke # standalone local ZIP and extracted-app smoke test
npm start -w projx-dj-app                # run the app
```

Electron 44 no longer downloads its binary during `npm install`. Debugging: the renderer has DevTools (View → Toggle Developer Tools once a menu exists, or `--remote-debugging-port=9222`).

To look at the renderer layout without Electron, serve a copy of `dist/renderer/` from a scratch directory, with a page that defines a stub `window.projxDj` before importing `main.js`. The test tone runs through the real worklet and WebAssembly. Keep such harnesses out of the repository.

## Known gaps and platform notes

- **Multichannel capture:** Chromium may cap a single `getUserMedia` track at 2 channels on some platforms and drivers, even when the interface exposes more. Capturing several devices at once works. If a DJ interface's 4–8 channels are needed from one device, add a native capture add-on (miniaudio or PortAudio), which needs user approval. Verify with the target hardware first.
- **System audio / DJ software output:** capturing Traktor, Rekordbox, etc. needs a loopback device (BlackHole on macOS, virtual cables or WASAPI loopback via `desktopCapturer` on Windows). This is not wired yet.
- **macOS permissions:** the local app bundle has `NSMicrophoneUsageDescription`, `NSLocalNetworkUsageDescription`, and the audio-input entitlement. Source-tree runs use Electron's own Info.plist. A physical input and LAN permission prompts still need validation from the packaged app. [Apple local network privacy](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)
- **Not implemented:**
  - Windows and Linux packaging, public distribution signing and notarization, and auto-update.
  - Program delivery beyond the LAN.
  - Passive acoustic calibration from program material ([`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned)).
  - Physical phone timing and acoustic PA latency measurements.
- **ML:** no model is chosen. When one is, run it in a worker through ONNX Runtime Web (WebGPU backend, WASM fallback). This is an approval-gated dependency.

## Next steps

Ordered by what the simulator's festival showed ([`simulator/RESULTS.md`](../simulator/RESULTS.md)). Run the DJ app against the festival (`npm run start:festival -w projx-simulator`, then **Remote helper** `ws://127.0.0.1:8788/ws`) to see a 131-speaker party.

The speaker overview is implemented (2026-09-27): acknowledged plans are "Ready to play", silent and unsuccessful states have separate counts, the longest planned delay is shown, and individual chips expand on demand. Infeasible plans are labelled "Cannot align" because infeasibility can also mean an incompatible window or non-convergence, not only exceeding the budget. Verified with 19 DJ tests/typechecks, the Electron smoke test and a 900 px browser review of 130 simulated speaker states without horizontal overflow. Native shells were not rerun for the shared mobile changes.

1. **Transmission (§10).** The program reaches speakers on the LAN ([§10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). Try it on real Wi-Fi with phones, run this app's own planner off the main thread, and choose the encrypted transport for a cloud helper (WebTransport or WebRTC data channels). Measure capture and the PA's acoustic path. The announced pre-skip states the encoder's measured delay, and phones schedule with it. At the simulated festival, the Bluetooth mesh with datagrams reduced freezes from 15.0 s per phone-minute on TCP to 0.74 s.
2. **The DJ set's output.** Output selection and a LAN clock mapping are implemented. Measure the selected PA route from its program audio (§7) before using its latency in the delivery model. The first look-ahead ramps for minutes (§9.6). The DJ set's cone remains the appointment field's reference (P2P §56).
3. **Show equalization — implemented (2026-10-09).** Optional `bandGainDb` and `equalized` in host status (§6) carry the last plan's gains and whether the planner cut supported bands, with both planner modes. Acknowledged playing speakers are counted as "Ready · equalized" separately from "Ready to play"; chips mark equalization, and the connection inspector lists six last-planned gains. Unsupported bands and the lighter program's omitted bands alone do not count. Older helpers keep their existing display; pending or rejected plans never count as ready.
4. **The Bluetooth seed.** The laptop sends every frame to phones in range, forwarded for three hops; in the festival it moved the farthest late phone (TCP) from 436 m to 216 m. Electron's Web Bluetooth is central-only, so this needs a native module or a companion (an approval-gated dependency).
5. **Delivery health per speaker.** Once phones report their delivery bound and freezes, show the few speakers that freeze and why (cell, no Bluetooth neighbour), not a number per chip.
6. **Passive calibration (§7).** Use the LAN audio clock mapping to compare the PA's program positions against passive microphone observations.
7. **Guests' loudspeakers in the overview.** The simulator's garden (`npm run start:garden -w projx-simulator`) shows why the DJ needs to see them: a guest's PA top or boombox at full volume echoes over half the area around it, and the planner may silence a whole delay stack or, far from the PA, plan it 0.39 s early. Once phones report their route kind (Bluetooth or cable) and their output check, flag the loud external routes, which ones the planner excluded and why, and any component planned without a PA observation.
8. **Time the PA from its program.** The PA's near-ultrasonic announce is planned for about 140 m (`announceRangeM`) and reached no microphone 130 m out in the garden, while its music is clearly audible there; far phones need a PA observation from the program (§7's continuous refinement) or the planner has no wavefront for them.
