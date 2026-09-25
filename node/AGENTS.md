# AppX Node Helper — Agent Reference

Scope: everything under `node/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **helper** is an optional Node.js server that AppX sessions can use in two deployment modes ([`docs/PROTOCOL.md`](../docs/PROTOCOL.md) §5):

- **Cloud:** reachable over the internet. This is the practical default.
- **LAN:** a laptop or mini-PC on the venue Wi-Fi.

It provides:

- session rendezvous with 6-character codes;
- peer signaling and a control-message relay between the DJ and speakers;
- a clock-probe responder;
- fan-out of the DJ's binary audio frames to speakers.

It speaks helper protocol v0 ([`PROTOCOL.md` §6](../docs/PROTOCOL.md#6-helper-protocol-v0--implemented-in-node)).

**Status:**

- Implemented and tested end to end with WebSocket clients.
- The DJ desktop app ([`dj-app/`](../dj-app)) uses it in two ways: it **embeds** it in LAN mode (via `createHelperServer`), and it connects to it as host in both modes.
- The [simulator](../simulator/AGENTS.md) embeds it too. The DJ app connects to it in remote mode, and simulated phones join as speakers.
- The phone apps do not talk to it yet.
- Not hardened for public exposure: there is no authentication, rate limiting, or TLS (see [Known gaps](#known-gaps)).

The helper is **not** a music source, a user-account system, or a timing authority for direct sessions. It stores nothing on disk.

## Local Rules

- **TypeScript without a build step:**
  - Node ≥ 24 runs `.ts` files directly using type stripping. Only **erasable** TypeScript is allowed: no `enum`, no `namespace`, and no constructor parameter properties. `tsconfig.json` enforces this (`erasableSyntaxOnly`).
  - Relative imports include the `.ts` extension.
  - Type-only imports use `import type` / `type` (`verbatimModuleSyntax`).
- **I/O-free core:**
  - [`protocol.ts`](src/protocol.ts) and [`sessions.ts`](src/sessions.ts) never touch sockets or the process.
  - [`signaling.ts`](src/signaling.ts) does socket I/O only.
  - [`app.ts`](src/app.ts) wires components and has no process-level side effects.
  - [`server.ts`](src/server.ts) is the only file that reads `process.env`, handles signals, or logs startup.
- **Never trust frames:**
  - Every text frame goes through `parseClientMessage`, which never throws.
  - `ws` rejects frames above `maxMessageBytes`.
  - Relay permissions are enforced in `relay()`.
  - Add validation for any new message type in the parser, with tests.
- **Clock:** only `helperNowNanos` (monotonic `process.hrtime`). Never use `Date.now()` for protocol timestamps. `Date` is used only for `/health` uptime.
- **Dependencies:** the only runtime dependency is `ws`. Adding one requires user approval. This package is an npm workspace; the lockfile is the root [`package-lock.json`](../package-lock.json). Install with `npm ci` at the repository root.
- **Embeddable:** [`dj-app`](../dj-app/AGENTS.md) and [`simulator`](../simulator/AGENTS.md) import `appx-node-helper/app`, `/config`, and `/protocol` and bundles them into Electron's main process. Keep those modules free of process-level side effects (no `process.env` reads, signal handlers, or `console` output outside `server.ts`), and keep the `exports` map in [`package.json`](package.json) current.
- **Protocol changes:** update [`docs/PROTOCOL.md`](../docs/PROTOCOL.md) §6 first, bump `PROTOCOL_VERSION` for breaking changes, and extend [`test/server.test.ts`](test/server.test.ts).

## Configuration

Environment variables, read by `loadConfig` in [`config.ts`](src/config.ts). All are optional, and invalid values exit with code 1. See [`.env.example`](.env.example).

| Variable | Default | Range | Meaning |
| --- | --- | --- | --- |
| `APPX_HOST` | `127.0.0.1` | any bind address | Set `0.0.0.0` for LAN or container use. |
| `APPX_PORT` | `8787` | 0–65535 | HTTP and WebSocket port (0 picks a free port). |
| `APPX_MAX_SESSIONS` | `1000` | 1–100000 | Concurrent sessions. |
| `APPX_MAX_PEERS_PER_SESSION` | `64` | 2–1000 | Host plus speakers. |

Fixed in `DEFAULT_CONFIG` (not environment-configurable):

- `maxMessageBytes`: 64 KiB.
- `heartbeatIntervalMs`: 30 s. A peer that misses a pong is terminated.
- `maxBufferedBytes`: 1 MiB per speaker, after which audio frames are dropped for that speaker.

## Linked File Reference

### [`package.json`](package.json)

`appx-node-helper` `0.1.0` (the version is reported by `/health`). `"type": "module"`, engines `node >=24`. `exports`: `./app`, `./config`, and `./protocol`, pointing at the `.ts` sources. Consumers run them through Node type stripping (tests) or bundle them with esbuild (dj-app).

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

`createHelperServer(config, now = helperNowNanos)` returns `{ httpServer, listen(), close(), sessions() }`.

- `sessions()` is an **in-process** snapshot (`SessionSnapshot[]`) for an embedding program; the simulator uses it to place the DJ app's party. It is deliberately never served over HTTP or the WebSocket.

- **Key subparts:**
  - `SessionRegistry` instance.
  - HTTP handler: `GET /health` returns JSON with `status`, `name`, `version`, `protocolVersion`, `sessions`, `peers`, `droppedAudioFrames`, and `uptimeSeconds`. Every other path is a JSON 404.
  - `WebSocketServer` on `WEBSOCKET_PATH = '/ws'` with `maxPayload`.
  - `attachSignaling(...)`.
  - `close()` terminates clients, then closes the WebSocket server and the HTTP server.
- **Common mistakes:** Adding HTTP routes that expose session codes or peer lists. `/health` MUST stay aggregate-only.

### [`src/signaling.ts`](src/signaling.ts)

`attachSignaling(wss, options)` returns `SignalingStats` (`peerCount`, `droppedFrames`).

- **Key symbols:**
  - Connection handler: assigns a `randomUUID()` peer id, sends `welcome`, and stamps `receivedAt = now()` **before** parsing (this becomes `t1` for clock probes).
  - `handleMessage`: covers `session.create`, `session.join`, `session.leave`, `clock.probe` (replies with `t1 = receivedAt`, `t2 = now()` at send time), and `relay`.
  - `relay`: a speaker may address only `"host"` or the host id. The host may address `"all"` or a speaker id; otherwise `unknown_peer`.
  - `fanOutAudio`: binary frames from the host only, skipping speakers above `maxBufferedBytes` (counted in `droppedFrames`).
  - `leave`: when the host leaves, remaining members get `session.closed`. Otherwise `session.peers` is re-broadcast.
  - Heartbeat interval: ping/pong liveness; `unref()`'d and cleared on WebSocket server close.
- **Common mistakes:**
  - Taking `t1` after parsing, which adds parse time to the probe error.
  - Sending to sockets that are not `OPEN`; use `send()`.

### [`src/sessions.ts`](src/sessions.ts)

`SessionRegistry`: in-memory sessions and the peer → session index.

- **Key symbols:**
  - `create` (the host is the first member).
  - `join` (the speaker role; enforces `maxPeersPerSession`).
  - `leave` (a host leaving removes everyone and returns `closed: true`).
  - `sessionOf` and `sessionCount`.
  - `list()`: detached `SessionSnapshot` copies (`code`, `hostPeerId`, and `members` with the host first).
  - `randomSessionCode` (`crypto.randomInt` over `SESSION_CODE_ALPHABET`). `#uniqueCode` retries collisions up to 16 times, then reports `server_full`.
- **Tests:** [`test/sessions.test.ts`](test/sessions.test.ts).

### [`src/protocol.ts`](src/protocol.ts)

Wire types and validation.

- **Key symbols:**
  - `PROTOCOL_VERSION = 0`, `MAX_NAME_LENGTH = 40`, and the session code alphabet and length.
  - `ClientMessage`, `ServerMessage`, and `ErrorCode` unions.
  - `parseClientMessage(text)`: never throws. It checks JSON, the object shape, `v`, and each type's fields, uppercases and validates session codes, and requires `t0` to be a safe integer.
  - `encode(message)`: adds `v`.
  - `isSessionCode`.
- **Tests:** [`test/protocol.test.ts`](test/protocol.test.ts).

### [`src/config.ts`](src/config.ts)

`HelperConfig`, `DEFAULT_CONFIG`, `ConfigError`, and `loadConfig(env)`, with integer parsing and range checks.

- **Tests:** [`test/config.test.ts`](test/config.test.ts).

### [`src/clock.ts`](src/clock.ts)

`helperNowNanos()`: nanoseconds since process start from `process.hrtime.bigint()`. It is exact as a JSON number (below 2⁵³) for about 104 days of uptime; restart the helper before then.

### [`test/server.test.ts`](test/server.test.ts)

End-to-end suite. It starts a helper on port 0 with a deterministic clock and drives it with Node's built-in `WebSocket` client.

- **Covers:** `/health`, 404, create/join/peers (and the `sessions()` snapshot), unknown session, host-leave close, malformed and wrong-version frames, clock probes, relay permissions, and binary fan-out.
- **Helpers:** `connect()` returns a peer whose `next(type)` waits for the next message of that type, skipping others, with a 2 s timeout.

## Commands

Run from the repository root. Requires Node ≥ 24.

```sh
npm ci                                            # all workspaces, from the root lockfile
npm run check -w appx-node-helper                 # typecheck + all tests (verified 2026-09-25)
npm start -w appx-node-helper                     # 127.0.0.1:8787
APPX_HOST=0.0.0.0 npm start -w appx-node-helper   # serve the LAN
curl http://127.0.0.1:8787/health
```

Cloud deployment (not yet verified): install production dependencies for this workspace with `npm ci --omit=dev -w appx-node-helper`, then run `node node/src/server.ts` behind a TLS-terminating reverse proxy that forwards WebSocket upgrades on `/ws`. Set `APPX_HOST=0.0.0.0` inside the container. No container image or manifests exist yet.

## Known gaps

- No authentication or session secrets: anyone who knows a session code can join. Add tokens before any public deployment.
- No rate limiting or connection caps per IP address.
- No TLS in-process (use a proxy). No mDNS/Bonjour advertisement for LAN mode.
- Audio frames are opaque. No codec, sequencing, or presentation timestamps are defined yet (planned in `PROTOCOL.md`).
- Clock authority for helper sessions is an open decision ([`PROTOCOL.md` §5](../docs/PROTOCOL.md#5-connection-modes)).
- Sessions do not survive a helper restart, and there is no horizontal scaling: one process holds all sessions.
