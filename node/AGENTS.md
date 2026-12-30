# projX Node Helper — Agent Reference

Scope: everything under `node/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **helper** is an optional Node.js server that projX sessions can use in two deployment modes ([`docs/PROTOCOL.md`](../docs/PROTOCOL.md) §5):

- **Cloud:** reachable over the internet. This is the practical default.
- **LAN:** a laptop or mini-PC on the venue Wi-Fi.

It provides:

- session rendezvous with 6-character codes;
- peer signaling and a control-message relay between the DJ and speakers;
- host-authorized Opus configuration and stream-epoch announcements, with a snapshot for late joiners;
- a clock-probe responder;
- fan-out of the DJ's binary audio frames to speakers, by UDP datagram where a speaker's path is open, with repair of lost frames ([`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds));
- spatial-alignment planning ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)): by default it collects members' reports, solves their common delays and band gains (masking, the relay guard, lowering, and level regulation), and sends each member its plan. In host-planner sessions it only forwards.

It speaks helper protocol v0 ([`PROTOCOL.md` §6](../docs/PROTOCOL.md#6-helper-protocol-v0--implemented-in-node)).

**Status:**

- Implemented and tested end to end with WebSocket and UDP clients.
- The DJ desktop app ([`dj-app/`](../dj-app)) uses it in two ways: it **embeds** it in LAN mode (via `createHelperServer`), and it connects to it as host in both modes.
- The [simulator](../simulator/AGENTS.md) embeds it too. The DJ app connects to it in remote mode, and simulated phones join as speakers.
- The phone apps connect to it in debug builds only ([`BRIDGE.md` §6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)). Their reports carry a placement given at launch, not measured.
- Not hardened for public exposure: there is no authentication, rate limiting, or TLS (see [Known gaps](#known-gaps)).

The helper is **not** a music source, a user-account system, or a timing authority for direct sessions. Its plans propose delays and carry no clock instant. It stores nothing on disk.

## Local Rules

- **TypeScript without a build step:**
  - Node ≥ 24 runs `.ts` files directly using type stripping. Only **erasable** TypeScript is allowed: no `enum`, no `namespace`, and no constructor parameter properties. `tsconfig.json` enforces this (`erasableSyntaxOnly`).
  - Relative imports include the `.ts` extension.
  - Type-only imports use `import type` / `type` (`verbatimModuleSyntax`).
- **I/O-free core:**
  - [`protocol.ts`](src/protocol.ts), [`sessions.ts`](src/sessions.ts), and [`src/spatial/`](src/spatial) never touch sockets, timers, or the process. The planner takes the clock as an argument.
  - [`datagrams.ts`](src/datagrams.ts) and [`planning.ts`](src/planning.ts) take the send function, the clock and the worker from their caller.
  - [`signaling.ts`](src/signaling.ts) does socket I/O and runs the planners' solve timers through `planning.ts`.
  - [`app.ts`](src/app.ts) wires components and has no process-level side effects.
  - [`server.ts`](src/server.ts) is the only file that reads `process.env`, handles signals, or logs startup.
- **Never trust frames:**
  - Every text frame goes through `parseClientMessage`, which never throws.
  - `ws` rejects frames above `maxMessageBytes`.
  - Relay permissions are enforced in `relay()`.
  - Add validation for any new message type in the parser, with tests.
- **Clock:** only `helperNowNanos` (monotonic `process.hrtime`). Never use `Date.now()` for protocol timestamps. `Date` is used only for `/health` uptime.
- **Dependencies:** the only runtime dependency is `ws`. Adding one requires user approval. This package is an npm workspace; the lockfile is the root [`package-lock.json`](../package-lock.json). Install with `npm ci` at the repository root.
- **Embeddable:** [`dj-app`](../dj-app/AGENTS.md) and [`simulator`](../simulator/AGENTS.md) import `projx-node-helper/app`, `/config`, `/protocol`, and (the DJ app) `/spatial`, and the DJ app bundles them into Electron's main process. Keep those modules free of process-level side effects (no `process.env` reads, signal handlers, or `console` output outside `server.ts`), and keep the `exports` map in [`package.json`](package.json) current.
- **Protocol changes:** update [`docs/PROTOCOL.md`](../docs/PROTOCOL.md) §6 first, bump `PROTOCOL_VERSION` for breaking changes, and extend [`test/server.test.ts`](test/server.test.ts).

## Configuration

Environment variables, read by `loadConfig` in [`config.ts`](src/config.ts). All are optional, and invalid values exit with code 1. See [`.env.example`](.env.example).

| Variable | Default | Range | Meaning |
| --- | --- | --- | --- |
| `PROJX_HOST` | `127.0.0.1` | any bind address | Set `0.0.0.0` for LAN or container use. |
| `PROJX_PORT` | `8787` | 0–65535 | HTTP and WebSocket port (0 picks a free port). |
| `PROJX_MAX_SESSIONS` | `1000` | 1–100000 | Concurrent sessions. |
| `PROJX_MAX_PEERS_PER_SESSION` | `256` | 2–1000 | Host plus speakers. A festival party passes 100 (see the simulator's festival scene). |
| `PROJX_DATAGRAMS` | `on` | `on`, `off` | Offer speakers a UDP path for the program and clock probes, on the port of the same number (or a free one). |
| `PROJX_PLANNER` | `on` | `on`, `off` | Plan alignment for sessions that ask for the helper (the default). `off` makes every host its own planner. |

Fixed in `DEFAULT_CONFIG` (not environment-configurable):

- `maxMessageBytes`: 64 KiB.
- `heartbeatIntervalMs`: 30 s. A peer that misses a pong is terminated.
- `maxBufferedBytes`: 1 MiB per speaker, after which audio frames are dropped for that speaker.
- `plannerWorker` (optional): the planner worker's script. `server.ts` and the DJ app set it. Without it plans are solved on the caller's thread, as in most tests and the simulator.
- `plannerOptions` (optional, for embedding programs and tests): overrides of the §9.4 planner defaults, such as `debounceNanos: 0`.

## Linked File Reference

### [`package.json`](package.json)

`projx-node-helper` `0.1.0` (the version is reported by `/health`). `"type": "module"`, engines `node >=24`. `exports`: `./app`, `./config`, `./protocol`, `./spatial`, `./program` (the program's wire formats), and `./planner-worker` (the worker's script), pointing at the `.ts` sources. Consumers run them through Node type stripping (tests) or bundle them with esbuild (dj-app).

- **Scripts:** `start`, `dev` (`--watch`), `test`, `typecheck` (`tsc --noEmit`, TypeScript 7), and `check` (typecheck + test).
- **Dependencies:** `ws`. **Dev dependencies:** `typescript`, `@types/node@24`, `@types/ws`.

### [`tsconfig.json`](tsconfig.json)

Type checking only (`noEmit`). `module`/`moduleResolution` are `nodenext`, with `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `resolveJsonModule` (so `app.ts` can import `package.json`). Strict flags include `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Covers `src` and `test`.

### [`.env.example`](.env.example)

Documents the variables above with their defaults. Copy it to `.env` (ignored) for local use and load it with `node --env-file=.env src/server.ts`.

### [`src/server.ts`](src/server.ts)

Process entry.

- Calls `loadConfig(process.env)`; a `ConfigError` prints a message and exits with code 1.
- Calls `createHelperServer(config).listen()`.
- Logs the bound address.
- `SIGINT`/`SIGTERM` trigger a graceful `close()` and exit with code 0.

### [`src/app.ts`](src/app.ts)

`createHelperServer(config, now = helperNowNanos)` returns `{ httpServer, listen(), close(), sessions(), plannerStatus(code) }`.

- The DJ app injects its own process clock for LAN parties (§5). The standalone helper uses `helperNowNanos`.
- `listen()` rejects bind errors through the WebSocket server, which forwards the HTTP server's bind failure. `close()` also cleans up a helper whose bind failed.

- `sessions()` is an **in-process** snapshot (`SessionSnapshot[]`) for an embedding program; the simulator uses it to place the DJ app's party. It is deliberately never served over HTTP or the WebSocket.
- `plannerStatus(code)` is likewise **in-process** only: the last `acoustic.status` the helper planner sent that session's host (null for a host-planner session, before the first plan, or an unknown code), from `SignalingStats.plannerStatus`. The simulator uses it for the host alignment view.

- **Key subparts:**
  - `SessionRegistry` instance.
  - HTTP handler: `GET /health` returns JSON with `status`, `name`, `version`, `protocolVersion`, `sessions`, `peers`, `droppedAudioFrames`, `datagramPeers` (speakers with an open path), `repairedFrames`, and `uptimeSeconds`. Every other path is a JSON 404.
  - `WebSocketServer` on `WEBSOCKET_PATH = '/ws'` with `maxPayload`.
  - `attachSignaling(...)`.
  - The UDP socket, bound after the HTTP server. A failed bind leaves the offer out and the WebSocket path in place.
  - `close()` terminates clients, then closes the WebSocket server and the HTTP server.
- **Common mistakes:** Adding HTTP routes that expose session codes or peer lists. `/health` MUST stay aggregate-only.

### [`src/signaling.ts`](src/signaling.ts)

`attachSignaling(wss, options)` returns `SignalingStats` (`peerCount`, `droppedFrames`).

- **Key symbols:**
  - Connection handler: assigns a `randomUUID()` peer id, sends `welcome`, and stamps `receivedAt = now()` **before** parsing (this becomes `t1` for clock probes).
  - `handleMessage`: covers `session.create` (the effective planner is `helper` only when asked for and `planner` is on), `session.join`, `session.leave`, `clock.probe` (replies with `t1 = receivedAt`, `t2 = now()` at send time), `relay`, and the `acoustic.*` messages.
  - Planning: one planner per helper-planner session, behind [`planning.ts`](src/planning.ts), kept in step with joins and leaves. A timer runs the solve when it is due. The result sends each changed `acoustic.plan` first, then `sendPlanningStatus` pushes the host snapshot and each changed private `acoustic.state`. `sendSpeakerState` deduplicates per recipient and leave clears that cache.
  - `acousticFromMember`: reports and acks go to the session's planner, or are forwarded to the host with `from` when the host plans (the host itself gets `forbidden`).
  - `alignmentFromHost`: only the host of a host-planner session may send `acoustic.plan` or `acoustic.state`. The helper advertises state forwarding as `session.created.speakerState`, checks the target is a speaker in the session, and sends only the validated fields to that recipient.
  - `relay`: a speaker may address only `"host"` or the host id. The host may address `"all"` or a speaker id; otherwise `unknown_peer`.
  - `program.stream` requires the host and a strictly increasing epoch in either planner mode. It publishes the current configuration to speakers and replays it immediately after `session.joined`.
  - `fanOutAudio`: binary frames from the host only. A frame of the announced program goes by datagram to every speaker with an open path. The others get it over their connection, skipping speakers above `maxBufferedBytes` (counted in `droppedFrames`).
  - `program.delivery`: passes the speaker's choice of bundle size and half to `DatagramRelay`. A repair sent over the connection is bundled too.
  - `program.fallback`: closes the sender's path and sends it the held frames over its connection.
  - `leave`: when the host leaves, remaining members get `session.closed`. Otherwise `session.peers` is re-broadcast.
  - Heartbeat interval: ping/pong liveness; `unref()`'d and cleared on WebSocket server close.
- **Common mistakes:**
  - Taking `t1` after parsing, which adds parse time to the probe error.
  - Sending to sockets that are not `OPEN`; use `send()`.

### [`src/datagrams.ts`](src/datagrams.ts)

The datagram path of [`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds). No sockets: `app.ts` passes datagrams in and a send function.

- `DatagramRelay`: tokens, cookies (an HMAC of token and address, keyed per process), open paths, clock-probe replies, and repairs within each speaker's budget.
- `HeldFrames`: the last 300 frames of the announced epoch. A late or repeated frame from the host is held for repairs and not sent on.
- `deliver`: what a speaker asked for with `program.delivery`, the frames in a datagram and the half it takes (§10.9). Speakers with single frames are served first, and the others' bundles are spread over the slots.
- **Common mistakes:** answering a datagram whose token is unknown, or sending the program to an address that has not returned its cookie. Either lets a stranger aim traffic at someone else.
- **Tests:** [`test/datagrams.test.ts`](test/datagrams.test.ts) runs the [shared wire vectors](../docs/datagram-path-vectors.tsv) and the path end to end: opening, moving, expiry, fallback, repair and its budget, and the planner worker with a crash and replacement. It also runs the [bundle vectors](../docs/program-bundle-vectors.tsv) and checks bundles, halves and their repairs.

### [`src/program.ts`](src/program.ts)

The bytes of a program datagram and of a bundle (§10.8), pure. `bundleFrames` packs consecutive frames, and `programFrames` unpacks either format into the original datagrams, or into none when anything is malformed. Tested in [`test/datagrams.test.ts`](test/datagrams.test.ts).

### [`src/planning.ts`](src/planning.ts) and [`src/planner-worker.ts`](src/planner-worker.ts)

Runs the sessions' `AcousticPlanner`s, on this thread or on a worker with the same commands. A solve blocks its thread for up to seconds, which would hold up the program's frames. When a worker fails, a new one starts with the sessions' members, whose next reports refill it. Speakers keep their plans meanwhile.

### [`src/sessions.ts`](src/sessions.ts)

`SessionRegistry`: in-memory sessions and the peer → session index.

- **Key symbols:**
  - `create` (the host is the first member; records the effective `planner`).
  - Each live session holds its latest validated `programStream` descriptor. `list()` omits it.
  - `join` (the speaker role; enforces `maxPeersPerSession`).
  - `leave` (a host leaving removes everyone and returns `closed: true`).
  - `sessionOf` and `sessionCount`.
  - `list()`: detached `SessionSnapshot` copies (`code`, `hostPeerId`, `planner`, and `members` with the host first).
  - `randomSessionCode` (`crypto.randomInt` over `SESSION_CODE_ALPHABET`). `#uniqueCode` retries collisions up to 16 times, then reports `server_full`.
- **Tests:** [`test/sessions.test.ts`](test/sessions.test.ts).

### [`src/protocol.ts`](src/protocol.ts)

Wire types and validation.

- **Key symbols:**
  - `PROTOCOL_VERSION = 0`, `MAX_NAME_LENGTH = 40`, and the session code alphabet and length.
  - `ClientMessage`, `ServerMessage`, and `ErrorCode` unions.
  - `parseClientMessage(text)`: never throws. It checks JSON, the object shape, `v`, and each type's fields, uppercases and validates session codes, requires `t0` to be a safe integer, defaults `session.create`'s `planner` to `helper`, and validates `acoustic.*` bodies with the `spatial` parsers.
  - `encode(message)` adds `v`. `parseSpeakerPlanningState` validates the `acoustic.state` body. `speakerPlanningState` projects a host status entry to the private state, plan version and optional lighter-program marker.
  - `parseProgramStream` validates the epoch, canonical 64-bit sequence string, the Opus header (one or two channels) and the optional `layout`, and copies only those fields. `session.created.channelLayouts` advertises stereo and surround. The DJ app also uses it at the IPC boundary.
  - `isSessionCode`.
- **Tests:** [`test/protocol.test.ts`](test/protocol.test.ts).

### [`src/config.ts`](src/config.ts)

`HelperConfig`, `DEFAULT_CONFIG`, `ConfigError`, and `loadConfig(env)`, with integer parsing and range checks, and `on`/`off` parsing for `PROJX_PLANNER`.

- **Tests:** [`test/config.test.ts`](test/config.test.ts).

### [`src/spatial/`](src/spatial)

Spatial alignment ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)), exported as `projx-node-helper/spatial` through [`index.ts`](src/spatial/index.ts). Pure; values are nanoseconds.

- [`bands.ts`](src/spatial/bands.ts): `BAND_EDGES_HZ`, `bandIndex`, the gain and spread limits, `bandControlsViolation`, `bandSpreadNanos`, `neutralBandControls`, `PlanRejection`, and `roundHalfAwayFromZero`. Mirrors `BandControls` in both cores.
- [`transition.ts`](src/spatial/transition.ts): `TransitionLimits` and `minimumTransitionNanos`, for the planner's hold times. Devices execute transitions (`DelayTransition` in the cores).
- [`graph.ts`](src/spatial/graph.ts): `solveDifferenceGraph(nodes, rows, { start })`: per connected component, Jacobi-preconditioned conjugate gradient on the weighted Laplacian. Unconstrained nodes whose rows all lead to constrained ones (the planner's microphone points) are eliminated exactly first (a Schur complement: a point's rows become rows between its speakers, `w_i·w_j / W`), so windows are enforced on the speakers alone, and the points are recovered as weighted means. Each pin re-solves from the previous values, and `start` (the previous pass's values) seeds the first; both change the speed, not the result. Fixed nodes anchor a component. Otherwise the first node with a prior keeps it, else the `targetWeight`-weighted mean of (value − `target`) is 0 (a wavefront, §10.3), else the tightest node sits at its lower bound. When no shift fits, violators are judged with the narrowest window satisfied and pinned at their bound one at a time; `pinnedAtMin` reports those pinned at their minimum. Components that still violate are `infeasible`.
- [`messages.ts`](src/spatial/messages.ts): the report, plan, ack, and status types and their parsers (never throw, copy only known fields; a report's optional `hostInaudible` is copied only when true, its optional `bandLevelDb` (six levels from `MIN_BAND_LEVEL_DB` 0 to `MAX_BAND_LEVEL_DB` 160 dB SPL, or nulls) as given, its optional `bandLimited` (`BandLimitedWindow`: a non-empty subset of its bands and a `minNanos` under its window's, §10.7); the status accepts `relay`, a speaker's `bandLimited: true`, optional six safe `bandGainDb` values and a boolean `equalized`, copying the gains into a detached array), the wire limits, and `acceptPlan` (the §9.5 order; below the window a plan fits the band-limited window when every band outside it is muted). `SpeakerCapabilities` includes `bandLimited`. Mirrors `AcousticPlan` in both cores.
- [`levels.ts`](src/spatial/levels.ts): level regulation's pure parts (§9.4 step 10, P2P §58). `regulateLevels(points, caps, variable, { restraint, smoothing, sweeps }, start?)`: per `LevelPoint` (band, energies relative to the target, fixed energy, its dead zone `overDb`/`underDb`, `underWeight` and `weight`) the dead-zone quadratic on the energy-sum level, the spectral term between a speaker's adjacent bands, and the restraint on every cut, solved by Gauss–Seidel coordinate Newton steps in dB (at most 6 dB, projected onto [−24 dB, cap]; converged at 0.01 dB); returns dB per participant and band. `edgeEchoGuard(edges, gainsDb, movable, { marginDb, echoNanos, speedOfSound })`: at each `EdgePoint` (a zone edge's sources with their arrival at the microphone and distance), from the loudest down, a source that may land more than `echoNanos` off a louder one kept there comes `marginDb` under the loudest, the loudest yielding under an immovable one (the host); below −24 dB a band is muted while the speaker keeps another. `quantileOf`.
- [`channels.ts`](src/spatial/channels.ts): the channel field ([`PROTOCOL.md` §11](../docs/PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned), P2P §60). `downmix`, `candidateMixes` and `isChannelMix` give the safe mixes, `channelDelays` the ±20 ms offsets. `placeOf` turns the times from the host's two sides into a place, `fitStageWidth` fits the stage's width to the members' distances, and `placeMembers` settles front or back, and the side far out, from neighbours. `assignChannels` descends on the listeners' cost with a spatial grid, and `channelImage` is the energy-vector measure that the simulator uses too.
- [`planner.ts`](src/spatial/planner.ts): `AcousticPlanner`, the appointment field of P2P §56 (the "waving delay": zero latency at the host, every microphone's energy-weighted "now" elsewhere, speakers timed where their sound goes, intruders equalized per band) and the relay field of P2P §57 (the wavefront up to a plateau, relay zones beyond the host's reach, at most 1.5 s, speakers lowered rather than excluded). Members in join order, `report`, `ack`, `dueAt` (debounce and minimum interval), and `solve`:
  - **Observations** (`#observations`, `#weighted`): every observation of a reporting emitter, per (reporter, band) point node. Relevance is rescaled by the planned band gains and relative to the loudest contributor that still plays at the point; below `minRelevance` 0.25 it is masked. Precise ones (`κσ ≤ ε_t`) weigh `effective² / (σ² + σ₀²) · freshness` (energy); imprecise ones are echo guards (no weight). Holds are fixed nodes.
  - **The host's delay** (`#hostDelay`, §9.4 step 0, §10.7): held in a transition, its plan; with `hostLookahead` (default on) and a window that allows it, the smallest delay that lets `hostLookaheadCoverage` 0.9 of the speakers it can help (those hearing it at their own microphone, not faint, whose need, window minimum − own front, lies within its window) meet its sound, rising at once and coming down only by more than `hostLookaheadDeadbandNanos` 20 ms; the host's node is fixed there for the solve and wavefronts start from it. Its first plan counts as a transition from its window minimum (it already plays).
  - **Band-limited programs** (§9.4 step 7, §10.7): each solve starts from the reports as sent (`reported`); where a speaker would be `late` (single-instant window, pinned and failing, lowered and pinned, or a lone speaker whose wavefront is earlier than its window) and offers `bandLimited`, `limit` switches it once to that window and bands, its gains neutral again on them, and the pass repeats. `status()` marks it `bandLimited`.
  - **Wavefront hints** (`#wavefrontHints`, observations indexed by emitter and the host's by reporter once per pass): from a masked host observation at a speaker's own microphone (σ ≤ `wavefrontMaxSigmaNanos` 10 ms), or an audible one too uncertain for §9 to verify (κσ > ε_t) within `wavefrontAudibleMaxSigmaNanos` 1 ms (the DJ zone, §10.7), averaged with every other microphone hearing it and the host, energy-weighted, capped `wavefrontMaxLeadNanos` (20 ms) ahead of its own front; `faint` when the host's relevance is under `relayFaintRelevance` in most bands where the speaker is heard; a `hostInaudible` member without any host observation gets an infinite (front-less) faint hint.
  - **The relay field** (`relay`, P2P §57): `#plateau` (`relayDelayNanos` 600 ms, raised to the 90th percentile of relayed members' window minimum, at most `relayMaxDelayNanos` 1.5 s; excluded and late members do not vote); `#anchorTargets` (relay zones: union of graph components and of faint speakers that hear each other at `relayZoneRelevance`; each zone on the host's shifted cone, anchored at the plateau or its own front, within its members' windows; other components capped at the ceiling); masked neighbours inside a zone as weak rows (energy weight, no coherence check); `#lone` (a lone speaker's delay and state); `#played` (every playing speaker's delay this pass, and which relay); `#guard` (the relay guard: a relayed speaker's band cut where the host still carries and they certainly miss). `#node` caps every speaker's window at `max(relayMaxDelayNanos, minimum)`.
  - **Silent speakers** (`#silent`): with a host in the session, a component with neither the host nor a hint, and a lone speaker `#lone` gives no delay, will get no plan; they are taken out (neither constrain nor mask) and the solve repeats. A speaker whose window is a single instant (its delivery promises nothing) is `late` before the first pass.
  - **Coherence** (`#coherence`): precise pairs within `ε_t` with their margin; pairs with a guard fail only when they certainly miss. Then, in order: **equalization** (`#equalize`, when `equalize`: the intruder's band cut to be masked at the point, `maskMarginDb` 1 dB under 0.25 of the loudest other player; against the host the speaker is the intruder, between speakers only one `intruderMarginDb` 3 dB quieter; never the host, a held member, a speaker at its own microphone, or one in conflict with another speaker at its own microphone; below −24 dB the band is muted unless it is the last), **late** (pinned at their window minimum and failing, together; also a lowered speaker pinned at its minimum), **lowering** (`#thin`, when `thinByLevel`: the worst speaker of each separate conflict in an incoherent component, those sharing no speaker and no point, `#worstSpeakers`, cut per band until masked at each failing point, own microphone included, its last band at −24 dB; its masked observations then weigh without counting), and **exclusion** only for a component's worst that cannot come down further (one per component per pass; up to `maxExclusions` 8 per component, or `maxExclusionShare` 0.1 of its speakers when more). `applyCuts` is shared: gains only come down, below −24 dB a band is muted while another remains.
  - **States:** lone speakers play on their wavefront (`wavefront`), off it (`relay`), or are `late`, `infeasible`, or `unmeasured`; a component relayed off its wavefront is `relay`, one adrift from the host is `unmeasured`; plans carry the delay and the band gains (`gainDb`: rounded down to 0.1 dB, `null` below −24 dB); deadband, versioning.
  - **Lowering work per pass:** `#worstSpeakers` and `#lowerWorst` share a speaker-to-violation index. `#lowerWorst` builds one observation index per batch and reads current gains in the original speaker order. The 24-pair test compares both plans in every pair against the isolated pair's result.
  - **Lowering benchmark (2026-12-02):** 200 independent pairs, each reporting the host, itself and its partner in all six bands. Median solve time across five interleaved runs fell from 2.77 s to 2.26 s on the development Mac. All 401 plans and the planner status matched the pre-change revision in every run. The seeded plain's 448 plans and status also matched exactly.
  - **Level regulation** (`regulate`, default on; §9.4 step 10, P2P §58), after the states and delays are settled and only where reports carry `bandLevelDb`: `#levelPoints` (every playing speaker's zone edge, its microphone's arrivals referred to a listener `r` away over √(d² + r²), `r` half-way to its nearest playing speaker beyond `levelGroupM` 8 m, 4–`levelZoneMaxM` 40 m; each such microphone under `levelCeilingDb` 96 dB per band with ten times the weight; a silent member's microphone as a listener), `#partyLevel` (`levelTargetDb`, or the `levelTargetQuantile` 0.5 of the speakers' own zone-edge level in bands 2–3 at neutral gains, within [`levelFloorDb` 50, ceiling − tolerance]; `partyLevelDb` reports it), `#regulate` (`regulateLevels` with `levelToleranceDb` 3, `levelCoverageDb` 6, `levelCoverageWeight` 1, `levelSmoothing` 0.1, `levelRestraint` 0.1), the optional `edgeEchoGuard` (`levelEchoGuard` off, `levelEchoMarginDb` 10, `levelEchoNanos` 50 ms), and `#regulated`'s check: coherence with the delays already chosen; where a regulated cut unmasked a failing arrival, the others than the point's loudest under the step-8 caps come down with it, or that loudest goes back up (pinned); the caps stand when nothing converges. Plans publish the regulated gains (`plan` collects the delays first).
  - **The channel field** (`channels`, default on; §11) runs last, for a host that reports a `channelLayout` other than mono. `#channels` places the members with `hostSides`, chooses their mixes from the previous ones, and adds the offsets where the side difference is certain within ε_t. It changes no delay and no band gain. A member with no lean and no offset gets neither field.
  - `status()` includes detached last-plan `bandGainDb` and `equalized` after the first plan. Equalization is recorded with the published plan against its selected program's supported bands: unsupported or band-limited-only mutes do not count. Pending, rejected and silent entries retain last-plan facts; callers check state and acknowledgement.
  - `status()` (`late` does not make a session incoherent; `relay` plays). `DEFAULT_PLANNER_OPTIONS` holds the §9.4 and §10.5 defaults; `equalize: false` plans delays only, `relay: false` follows the wavefront to the end of the window, `thinByLevel: false` excludes instead of lowering, `regulate: false` leaves level regulation out.
- **Common mistakes:**
  - Folding places or listeners over the stage: a listener behind it faces the other way, so its left and right swap.
  - Choosing channels by a rule for the whole party (a side split, alternation): both mirror many listeners or drop a channel (P2P §60.2).
  - Solving with ε in the targets while plans publish zero band delays; the two must match.
  - Dropping an observation because it is too imprecise to verify 1 ms: it still proves a 100 ms echo (keep it as a guard).
  - Judging relevance against a speaker that will not play (late, excluded, waiting): its listeners hear whoever does.
  - Attenuating the host, or a speaker for its own microphone, or two conflicting friends together (they only cut each other down).
  - Anchoring a group that hears neither the host nor its wavefront at 0 ms: it would play ahead of the host's sound (unless its members report `hostInaudible`: then it relays).
  - Relaying each small group on its own: groups a few tens of metres apart echo. Speakers that hear each other at all relay as one zone on one shifted cone.
  - Letting an undelivered speaker (a single-instant window) or a zero-weight row shape a component: the first pins it, the second connects what the solver does not.
  - Timing a lowered speaker only by upstream microphones: pinned at its minimum it must be `late`, not play at 0.
  - Treating the least-squares minimum as aligned: only the coherence check decides.
  - Using `Math.round` on negative nanoseconds; use `roundHalfAwayFromZero`.
  - Regulating levels at the microphones alone: they sit at the loudspeakers, so a target there equalizes ears next to the speakers (a boombox 1.5 m away is 25 dB louder than 30 m away). Regulate at zone edges.
  - Regulating inside the timing loop: lowering a dominant speaker unmasks what it masked and reshapes the components (in the countryside, 101 speakers incoherent). Regulate once timing is settled, and check that nothing became unmasked.
  - §22's step normalized by a speaker's share: a speaker with a 1 % share at an over-target point gets a full step and is cut to −24 dB for nothing. Use the exact share-weighted gradient and curvature.
  - A spectral term without a restraint: inside the dead zone nothing holds a band up, so smoothing drags every band to the most cut one.

### [`src/clock.ts`](src/clock.ts)

`helperNowNanos()`: nanoseconds since process start from `process.hrtime.bigint()`. It is exact as a JSON number (below 2⁵³) for about 104 days of uptime; restart the helper before then.

### [`test/server.test.ts`](test/server.test.ts)

End-to-end suite. It starts a helper on port 0 with a deterministic clock and drives it with Node's built-in `WebSocket` client.

- **Covers:** `/health`, 404, an occupied port and cleanup after a failed bind, create/join/peers (and the `sessions()` snapshot), the in-process `plannerStatus` matching the last `acoustic.status`, unknown session, host-leave close, malformed and wrong-version frames, clock probes, relay permissions, binary fan-out, and alignment planning: the helper planner (plans, status, acks), host-planner forwarding and permissions, and `planner: false`. The planning suite runs its own helper with `debounceNanos` and `minIntervalNanos` at 0.
- The speaker-state tests cover a late transition and recovery on the same accepted plan version, per-speaker privacy, rejection of malformed flags, and forwarding limited to the session host in host-planner mode.
- The program-stream test covers updates, stale epochs, authorization, late-join replay and separation between parties in both planner modes. [`test/protocol.test.ts`](test/protocol.test.ts) checks the [shared announcement vectors](../docs/program-stream-vectors.tsv).

### [`test/channels.test.ts`](test/channels.test.ts)

Mix safety, offsets, places, the fitted stage width, front or back from neighbours, the channel field (a pair, surround, a crowd against a side split, a settled field), the wire fields against the [shared mixes](../docs/channel-mix-vectors.tsv), and the planner: channels move neither delays nor band gains.

### [`test/spatial.test.ts`](test/spatial.test.ts)

Band controls, transition durations, the solver (P2P §49.2 triangle, anchors, windows, microphone points eliminated to the same values as their speaker-to-speaker rows, a start guess not changing the result), message parsing and acceptance (`bandLevelDb` included), status gain bounds/copying and compatibility, equalized cuts and muted bands versus program capabilities, level regulation's pure parts (`regulateLevels`: the dead zone, caps, the floor, a point under target holding a speaker up; `edgeEchoGuard`: an arrival 50 ms off cut 10 dB under the loudest, a friend in step kept, the loudest yielding under the host), and the planner (level regulation: a boombox brought to the party level at its zone edge with timing untouched, a six-band EQ tied by the spectral term, a set party level, the hearing ceiling, hearing-safe gains; P2P §49.1 hillside, the 3 ms correction and hold, deadband, exclusion, the undelayable PA and `late` phones, twelve late phones in one solve beyond the exclusion limit, lone speakers on the wavefront (`wavefront`, `late`, `infeasible`, imprecise, unmasked within 1 ms on the front and beyond it waiting), the DJ zone's look-ahead (the host waits for 90 % of the twelve phones it can help, holds within the deadband, comes down beyond it; without a look-ahead the same phones are late), band-limited programs (a near speaker and a lone one planned on theirs with the other bands muted, one without staying late, the plan accepted), a cluster anchored on the wavefront and timed at both microphones, a lone speaker timed where its sound goes and its 20 ms lead cap, the echo guard with equalization of the garden's boombox (and its exclusion with `equalize: false`), a silent phone's microphone rescaled to whoever plays, two friends thinned with the survivor equalized (and lowered instead, P2P §57.4), two separate pairs lowered as one pair is, the exclusion budget's share of a component, the §49.2 triangle with its worst speaker lowered, a far group that waits instead of anchoring at 0 (and relays when it reports `hostInaudible`), the relay field (the wavefront to the plateau, faint hosts relayed, an audible host followed to 1.5 s with its band cut, the plateau raised by delivery, a far cluster relayed together, a quiet phone leaning towards a louder neighbour in its zone, the relay guard per band), an undelivered speaker that no longer pins its neighbours, masked contributors, lone speakers, weights, acks, scheduling), and the graph's `pinnedAtMin`, narrow-window judging, and target shift. Shares its vectors with the Swift and Kotlin suites. The [simulator](../simulator/AGENTS.md) drives the planner end to end.
- **Helpers:** `connect()` returns a peer whose `next(type)` waits for the next message of that type, skipping others, with a 2 s timeout.

## Commands

Run from the repository root. Requires Node ≥ 24.

```sh
npm ci                                            # all workspaces, from the root lockfile
npm run check -w projx-node-helper                 # typecheck + all tests (verified 2026-12-30: 117 tests)
npm start -w projx-node-helper                     # 127.0.0.1:8787
PROJX_HOST=0.0.0.0 npm start -w projx-node-helper   # serve the LAN
curl http://127.0.0.1:8787/health
```

Cloud deployment (not yet verified): install production dependencies for this workspace with `npm ci --omit=dev -w projx-node-helper`, then run `node node/src/server.ts` behind a TLS-terminating reverse proxy that forwards WebSocket upgrades on `/ws`. Set `PROJX_HOST=0.0.0.0` inside the container. No container image or manifests exist yet.

## Known gaps

- No authentication or session secrets: anyone who knows a session code can join. Add tokens before any public deployment.
- No rate limiting or connection caps per IP address.
- No TLS in-process (use a proxy). No mDNS/Bonjour advertisement for LAN mode.
- The program's datagrams are not encrypted, and every speaker gets its own copy, or its own half when it shares with a neighbour ([`PROTOCOL.md` §10.8](../docs/PROTOCOL.md#108-the-program-over-the-lan--implemented-phones-debug-builds)). A cloud helper needs an encrypted transport. Nothing was measured on real Wi-Fi.
- Embedded LAN sessions use the DJ clock. Cloud timing authority and scheduling plan activation remain open ([`PROTOCOL.md` §5](../docs/PROTOCOL.md#5-connection-modes)).
- The planner's cost grows with members and observations (at most 32 per report). The simulator's countryside (400 members, about 2 400 microphone points) solves in about 4 s over about 300 passes, after three changes made for it: microphone points eliminated before the windows are enforced (the cold solver needed over ten minutes: thousands of cold conjugate-gradient solves of 1 800 unknowns, one per pinned speaker), warm starts, and separate conflicts lowered in parallel. The simulator's plain (502 members within 1 km) takes about 10 s per plan; level regulation adds well under a second (with and without it the countryside plans in about 4 s). There is no per-session CPU budget yet.
- Sessions do not survive a helper restart, and there is no horizontal scaling: one process holds all sessions.
- **Planner cases the simulator's garden found** ([`simulator/AGENTS.md`](../simulator/AGENTS.md#what-it-has-shown-so-far), guests' loudspeakers):
  - Resolved (P2P §56.5): a component with neither the host nor a host observation now waits (`unmeasured`) instead of anchoring at 0 ms, 0.39 s ahead of the PA's sound in the garden.
  - Two external routes a few metres apart (a subwoofer and a top on two phones) are incoherent like two friends' phones, and the per-component exclusions silence both. A group whose output checks show complementary bands could be planned as one speaker.
  - Band gains came only from masking intruders at microphones (P2P §56.4); level regulation (§9.4 step 10) now brings every speaker to the party level at its zone's edge per band, where reports carry `bandLevelDb`. Tone targets other than the program's balance, and the garden sweep's echo-safe margin towards the PA's side (about 15 dB over the PA's level where the speaker stands, at 1 m), are still open.
- **The planner verifies at microphones only.** Echoes where no microphone listens (upstream of the hill's phones, between the countryside's relay zones) are invisible to it; level targets between zones are the planned answer (P2P §57.6). Each solve repeats up to about 64 + 8 × members passes (the relay guard, equalization, silent speakers, late, lowering, exclusion).
- Relevances are relative per band, so the relay decision and the guard work band by band; a far PA's bass rumble against a relayed speaker's mids (rhythm across bands) needs levels above the noise in reports.
