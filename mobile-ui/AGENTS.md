# projX Mobile UI — Agent Reference

Scope: everything under `mobile-ui/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

This is the **single user interface** of projX. It is plain HTML, CSS, and JavaScript ES modules, with no framework. A checked-in graph-js browser bundle is rebuilt only when its dependency changes; native builds still copy `www/` directly. Both native apps bundle [`www/`](www) and display it in a WebView:

- iOS serves it at `projx://app/`; see [`ios/AGENTS.md`](../ios/AGENTS.md).
- Android serves it at `https://appassets.androidplatform.net/assets/www/`; see [`android/AGENTS.md`](../android/AGENTS.md).

Native capabilities are reached only through the bridge defined in [`docs/BRIDGE.md`](../docs/BRIDGE.md).

Phones are **players** (speakers) by default; the party host is the DJ desktop app ([`dj-app/`](../dj-app)).

- **Player screen (`#/`):** a schematic graph centered on "You", top-right settings, and a large Connect to party / Leave party button. It finds DJ sets nearby and joins the nearest one in reach automatically, or lets the user pick one. A set's reach grows with its speakers ([`PROTOCOL.md` §8](../docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)). A party code is the fallback when location is off.
- **Settings (`#/settings`):** auto-join, and the phone **DJ mode**, which is shown as "Coming later" and kept out of the main flow.
- There are **no manual distance, delay, or temperature inputs**. Placement comes from location, the helper, and inaudible acoustic tests ([`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned)).
- **Status:** the discovery bridge methods are Planned ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)). Inside the apps the player screen shows "Coming soon", except in debug builds launched with the venue simulator link ([`BRIDGE.md` §5](../docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only)), where it runs its real path against the simulator (verified on the iOS Simulator and the Android emulator), or with the live helper link ([§6](../docs/BRIDGE.md#6-development-a-live-helper-debug-builds-only)), where it shows a real party. In a desktop browser it runs on simulated parties.

## Local Rules

- **Formatting only.** Views MUST NOT compute timing, acoustics, or alignment. Every value comes from a bridge call, and a new calculation becomes a new bridge method (contract doc, both `BridgeRouter`s, tests).
- **Only `www/` ships.** Everything under `www/` is bundled into both apps; nothing else in this folder is. Do not put tests, notes, or large unused assets in `www/`.
- **No remote resources.** No CDN scripts, web fonts, analytics, or remote images. The Content Security Policy in [`index.html`](www/index.html) (`default-src 'self'`) enforces this, and both WebViews block navigation off the bundled origin.
- **No `innerHTML` with dynamic data.** Build DOM with `h()` from [`dom.js`](www/js/dom.js), which inserts text as text nodes.
- **Relative URLs only.** The page is served from different origins and path prefixes on each platform.
- **Mobile first:** a 375 px width must work without horizontal scrolling. Colors are CSS custom properties with a `prefers-color-scheme: dark` override. The native shells handle safe-area insets.
- **Pure modules are testable.** Keep logic that can run without a DOM (`bridge.js`, `format.js`, `party.js`, `preview-party.js`) free of `document` access, so it runs under `node --test`.
- **Simulated data only in the browser.** `preview-party.js` is used only when `bridge.platform === 'browser'`, and the screen labels it "Browser preview". Never use it as a fallback inside the apps. The [simulator](../simulator/AGENTS.md) is different: it injects an `ProjXNative` bridge, so the UI runs its real app path against simulated native answers.
- **No persistence.** Preferences (auto-join) and left parties live in memory for the current launch only, following the root privacy rule. Use no `localStorage`.
- **Stable controls while polling.** Screens that poll redraw only when the displayed content changes, and reuse long-lived buttons (such as Leave), so a tap is never lost to a redraw.

## Linked File Reference

### [`package.json`](package.json)

Development-only manifest for npm workspace `projx-mobile-ui` `0.1.0` (`"type": "module"`, Node ≥ 24, `@guinetik/graph-js` pinned at 0.0.5 and esbuild as a development dependency). It is not shipped. `npm run check` verifies the bundled graph code is reproducible, then runs tests.

- `exports`: `./network-graph` (shared graph model/SVG view and TypeScript declarations, used by the DJ app), `./party` (the discovery logic, reused by the simulator's auto players) and `./www/*` (so the [simulator](../simulator/AGENTS.md) can serve `www/` with a simulated bridge).

- `npm test`: `node --test "test/**/*.test.js"`.
- `npm run serve`: static server on `127.0.0.1:8080` for browser previews. It is the same server as the root [`.claude/launch.json`](../.claude/launch.json) `mobile-ui` entry.

### [`www/index.html`](www/index.html)

The single page. It holds the CSP meta tag, `color-scheme`, the stylesheet, the module entry `js/main.js`, and the `<main id="app">` mount point. The mount point is not a live region; only the player's status text is.

- **Common mistakes:** Adding inline `<script>` or `style=""` attributes. The CSP blocks them.

### [`www/css/app.css`](www/css/app.css)

All styles.

- **Tokens:** `--bg`, `--surface`, `--text`, `--muted`, `--accent`, `--accent-text`, `--border`, `--danger`, `--live` (in sync, playing), `--warn` (connecting, calibrating), `--radius`, `--gap`, with a dark-mode override.
- **Components:** `.card`, `.row`/`.value`, `.back` (a 44 px touch target), `.muted`/`.error`, buttons (`.secondary`, 44 px minimum height), `.badge`.
- **Shells:** `--bg` is also painted by both native shells behind the web view (iOS safe areas and bounce, Android system bars); change it there too.
- **Player:** `.top` header with the `.icon-link` settings button, `.hero` (styled by `data-phase`) with the `.party-map` graph and connect/leave actions (`.connect-party[data-confirm]` while Leave waits for its second tap), `.sync` (`data-sync`; `covered` and `standby` muted, not warnings), `.hint`, `.guidance`, the folded `.sound-check` card (a `<details>` whose summary carries `.summary-title` and `.summary-detail`) with its `.details` list (label beside value, values wrap at 375 px), the `.sets` list of `.set` rows (`data-reachable`), and the `.code` fallback form with its error line.
- **Settings:** `.switch-row`.

### [`www/js/main.js`](www/js/main.js)

Entry module. It creates the bridge and the party source once, holds the in-memory `player` state (`{ autoJoin: true, declined: Set }`), and runs a hash router.

- `routes` maps `''` → `renderPlayer` and `settings` → `renderSettings`; unknown hashes fall back to the player.
- Each view is called as `render(root, { bridge, party, player })` after the root is cleared. It may return a cleanup function, which runs before the next route renders (the player uses it to stop polling).
- Register new screens here.

### [`www/js/bridge.js`](www/js/bridge.js)

Bridge client ([`docs/BRIDGE.md`](../docs/BRIDGE.md) §1–§2).

- **Key symbols:**
  - `createBridge(env, { timeoutMs })` detects the environment:
    - iOS: `webkit.messageHandlers.projx`. `postMessage` returns the envelope.
    - Android: `ProjXNative`. Requests carry an incrementing `id`, and replies are matched on `onmessage`, with a 10 s timeout.
    - Browser: every call rejects with `bridge_unavailable`.
  - `unwrapResponse` returns `result` or throws `BridgeError(code, message)`.
  - `BridgeError` and `BRIDGE_VERSION`.
- **Tests:** [`test/bridge.test.js`](test/bridge.test.js).
- **Common mistakes:**
  - Calling `ProjXNative.postMessage` with an object; Android accepts strings only.
  - Assuming replies arrive in order; they are matched by `id`.

### [`www/js/dom.js`](www/js/dom.js)

- `h(tag, props, ...children)`: element builder. `on*` props become listeners, `class` sets `className`, `true`/`false` are boolean attributes, and children become text nodes or elements.
- `backLink()`: the "‹ Back" link to the player screen.

### [`www/js/format.js`](www/js/format.js)

Display helpers only:

- `formatNumber(value, digits, locale)`: cached `Intl.NumberFormat` with fixed fraction digits.
- `formatDistance(meters, locale)`: whole metres below 1 km, then kilometres with one decimal.
- `nanosToMillis`.
- `describeError`: user-facing text, including the browser-preview message, an unknown party code (`session_not_found`, whose helper message "no session ABC123" is for developers) and an unanswered call (`timeout`, `simulator_unreachable`).
- `formatPlatform`: `app.info`'s platform as people write it (`ios` → iOS, `android` → Android).
- `formatDelay` (ms below a second, then seconds with two decimals), `detailRows(details)` (the Sound check's `{ label, value }` rows: Plays (with "lighter stream" on a band-limited plan, PROTOCOL §10.7), Music from, Stream, Dropouts, Room; only present facts, a zero loss left out, numbers and units joined by no-break spaces), and `softerHint(details)` (from 3 dB down).
- **Tests:** [`test/format.test.js`](test/format.test.js).

### [`www/js/party.js`](www/js/party.js)

Discovery logic for the player screen, with no DOM access.

- **Key symbols:**
  - `createPartySource(bridge)`: returns `{ preview, snapshot, nearby(), join(sessionCode), leave() }`. In the apps it calls `party.nearby`, `party.join`, and `party.leave` ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)); in a browser it wraps the preview source. `snapshot` is the last normalized response, in launch-only memory, so returning from Settings draws the known state immediately. Older or overlapping operation replies cannot overwrite it. A successful join replaces the cached joined entry with the known party in `joining` (without previous peer details); leave clears it. Failed operations retain known state; `unknown_method` clears the cache. Nothing is persisted.
  - `normalizeSnapshot(value)`: keeps only well-formed fields of a native snapshot. Sync states are `joining`, `calibrating`, `in_sync`, `covered` (late for the PA's wavefront, PROTOCOL §10.2), `standby` (silenced by the planner), and `no_signal` (delivery promises nothing); anything else reads as `joining`. An optional joined `details` passes through `normalizeDetails`: known fields only, each range-checked (out of range → null), codec text at most 16 characters, `playback.bandLimited` kept only when true. Optional joined `peerMap` passes through `normalizePeerMap`: nearby identities and sync only, with farther/unlocated counts; geometry and discovery-time peer identities are discarded. Location unavailable hides individual peers.
  - `describePlayer(snapshot, { autoJoin, declined })`: returns `{ phase, autoJoinCode }`. The phase is `joined`, `location_off`, `locating`, `nearby`, `out_of_reach`, or `none`. `autoJoinCode` is the first set in reach that was not declined. It does no distance math: order and `reachable` come from native.
  - `POLL_INTERVAL_MS = 2000`: UI refresh only.
  - `normalizePartyCode(text)`: a typed or pasted code in upper case without spaces, dashes or other separators, or null unless `PARTY_CODE_LENGTH` (6) characters remain. Native still validates the helper's alphabet (BRIDGE §4 `party.join`).
- **Tests:** [`test/party.test.js`](test/party.test.js).

### [`www/js/preview-party.js`](www/js/preview-party.js)

`createPreviewParty({ now })`: simulated parties for desktop-browser previews. It locates for 1.5 s, lists three canned sets (two in reach, one too far), and moves a joined set from `joining` through `calibrating` to `in_sync`. After joining it includes two nearby peers and an anonymous farther count, and once in sync a canned Sound check (`details`). All values are canned, not computed.

### [`www/js/views/player.js`](www/js/views/player.js), [`www/js/views/player.d.ts`](www/js/views/player.d.ts)

`renderPlayer`: the home screen. It returns a cleanup function; the declaration lets the Electron smoke test exercise this exact shared view.

- **Parts:** a status header and schematic party map, a stable Connect to party / Leave party action, a nearby selection list, and the "Have a party code?" form. Settings uses the sketch’s top-right ellipsis.
- The discovery map shows at most four returned parties, including the selected one; the list retains all. The selected party has up to two anonymous speaker markers and a remainder count. After joining, optional privacy-filtered `peerMap` shows up to six nearby peers with sync status, plus aggregated remaining nearby, farther and unlocated peers. Missing details fall back to an anonymous count. Leaving clears identities immediately. Dashed edges mean in reach; other edges show party membership, never measured P2P links. All positions are schematic. The planned bridge contract is in BRIDGE §4; native discovery remains unavailable.
- Selecting a node or list item only selects; Connect performs the join. Existing auto-join still follows §8. Out-of-reach selections cannot connect. Empty discovery offers the code fallback.
- Map captions are plain words ("Parties near you · not to scale", "Phones near you · others counted · not to scale"); positions are never measured location.
- Graph selection supports touch and keyboard, uses text nodes for untrusted names, and preserves focus across updates. Join/leave operations invalidate outstanding polls, disable duplicate actions, and ignore replies after route cleanup.
- Returning from Settings renders `party.snapshot` before polling. Opening the party-code fallback focuses its input and scrolls the form into view; late disclosure events after cleanup are ignored.
- **Behavior:**
  - Polls `party.nearby`, and auto-joins `autoJoinCode`.
  - A failed join adds that set to `declined`, so it is not retried automatically.
  - Leave takes a second tap within 4 s ("Tap again to leave"), so a pocket tap never drops the phone out. It declines every set on screen, so only a new party can auto-join.
  - While joined the party-code form is hidden. The form accepts codes with spaces or dashes (`normalizePartyCode`) and says so when the length is wrong, without calling native.
  - `unknown_method` switches the screen to "Coming soon" and stops polling.
  - Each sync state has a line of guidance for the person holding the phone (`SYNC_GUIDANCE`): keep projX open; keep the phone still, its speaker and microphone uncovered, while tuning in; in sync, that projX never plays louder than their volume (hearing safety); covered or standing by, stay connected; on a weak connection, move nearer other phones or better signal. Only the hero's text is an `aria-live` region.
  - Sync labels: "Connecting…", "Tuning in to the room…", "In sync", for `covered` "Near the stage — the PA covers you here" and for `standby` "Standing by — a speaker next to you plays for your group" (both muted, not warnings), and for `no_signal` "Weak connection — the music can't reach this phone in time". An in-sync phone its plan plays 3 dB or more under the user's level gets a hint ("Playing 6 dB softer: speakers near you carry the sound").
  - **Sound check:** a folded card under the hero while joined, its summary showing the "Plays" row while folded (hidden once open, where the row itself shows; hidden too when there is none, as for a covered phone), with the facts native reports in `details` (BRIDGE §4): when it plays after the stage and how, where the music comes from, the codec, bitrate and delivery bound, dropouts and frames lost, the room's noise and how many speakers its microphone heard. The rows redraw only when their values change. Failed discovery polls keep the cached party name, show **Checking party connection**, and hide the Sound check until a fresh snapshot arrives.
  - **Hear the simulated venue** appears only for `details.simulatorAudio: true` on a native debug link (BRIDGE §5). It calls the native audition and can cancel loading or stop playback. Stop also runs on leave, changes to the joined party, connection loss, and view cleanup.
  - A `generation` counter drops stale replies.
  - The hero and the list redraw only when their content changes.

### [`www/js/network-graph.js`](www/js/network-graph.js), [`www/js/network-graph.d.ts`](www/js/network-graph.d.ts)

Shared graph-js adapter: `layoutNetwork` constructs a `Graph`, deduplicates adjacency, excludes invalid edges, and places nodes on stable schematic concentric rings around the center, expanding the SVG for large sessions without dropping members. A crowded inner ring (more than four nearby peers) widens by 6 units a node, up to 100, with the outer ring 60 beyond it, so a dance floor's labels fit (`rings` gives the guide rings' radii; a sparse map keeps 64 and 116 on a 360 canvas). Labels try below, above and beside the dot, shifted sideways, and away from the centre. Labels wrap to at most two lines, keep the full accessible name, and choose stable positions that minimize overlap with other labels, dots and edges. A surface-colored outline keeps crossing edges out of the text. `createNetworkGraph` draws accessible SVG, preserves focus, and skips unchanged renders. Positions are UI geometry, never measured location. No workers or animation loops are started.

### [`www/js/party-map.js`](www/js/party-map.js)

Pure `mobileNetwork` and `selectedParty` presentation models for discovery and joined states. Tones: `in_sync` live, `covered` neutral, others busy. Uses discovered counts before joining and the optional privacy-filtered joined peer map afterward. Never derives physical positions; farther and unknown peers have no individual nodes.

### [`www/css/network-graph.css`](www/css/network-graph.css)

Shared graph styles, using the host app’s theme tokens. Copied into the DJ build too.

### [`scripts/build-graph.mjs`](scripts/build-graph.mjs)

`npm run build:graph -w projx-mobile-ui` regenerates the checked-in vendor asset using the root lockfile. `--check` compares it without writing. esbuild targets ES2022 and disables upstream Node `require` branches and optional `localStorage`; the logger uses memory. Do not enable persistent logging or load remote scripts.

### [`www/js/vendor/graph.js`](www/js/vendor/graph.js), [`graph-LICENSE.txt`](www/js/vendor/graph-LICENSE.txt), [`logger-LICENSE.txt`](www/js/vendor/logger-LICENSE.txt)

Generated local bundle exporting graph-js’s `Graph`, plus upstream MIT and Apache-2.0 licenses. Deliberately checked in so Xcode, Gradle, and the simulator can consume `www/` offline without an npm build. Regenerate rather than hand-edit; commit dependency, lockfile and bundle together.

### [`test/network-graph.test.js`](test/network-graph.test.js)

Tests discovery versus joined edges, anonymous previews, privacy filtering, location denial, leave cleanup, empty states, selection, bounded mobile diagrams, complete 200-peer layouts, invalid edges and graph-js adjacency. Label tests cover the joined six-peer map, a crowded dance floor (the inner ring widens, no label overlaps, a sparse map keeps its rings), two-line booth names, non-overlap, bounds, stable placement and Unicode truncation. Real DOM keyboard/focus/escaping checks also run in the DJ Electron smoke test, along with immediate cached snapshot rendering, party-code reveal, duplicate-join prevention, route cleanup and the unsupported-native state.

### [`www/js/views/settings.js`](www/js/views/settings.js)

`renderSettings`: the "Join automatically" switch (turning it on clears `declined`), a note on volume (the user's volume is the loudest the phone plays; projX only turns it down), the privacy note (location finds parties, the microphone listens to the party's music, both on the phone only), the DJ mode entry marked "Coming later", and the `app.info` footer (version and platform).

### [`test/bridge.test.js`](test/bridge.test.js), [`test/format.test.js`](test/format.test.js), [`test/party.test.js`](test/party.test.js)

`node:test` suites:

- They drive `bridge.js` with fake `webkit` and `ProjXNative` environments (success, failure, out-of-order replies, malformed replies, timeout).
- They check formatting and error text (including unanswered calls and platform names), and the Sound check's rows and hint.
- They cover party-code clean-up, player phases, auto-join choice (nearest in reach, declined, off), snapshot normalization (the silent sync states, and `details` with out-of-range and unknown fields), source selection, the preview flow, launch-only caching, out-of-order polls, replies across leave, failed operations and cache invalidation.

## Commands

Run from the repository root. Requires Node ≥ 24.

```sh
npm run build:graph -w projx-mobile-ui # only after changing graph-js/esbuild; check in the vendor bundle
npm run check -w projx-mobile-ui   # bundle parity + tests
npm run serve -w projx-mobile-ui   # then open http://127.0.0.1:8080 (browser preview: simulated parties, no native bridge)
npm start -w projx-simulator       # then open http://127.0.0.1:8790/phone/?device=p1 (a simulated native bridge on a simulated hill)
```

To see the UI with real native data, build and run either app. For debugging:

- iOS: Safari Web Inspector.
- Android: `chrome://inspect`.

## Pitfalls

### Forgetting the native side of a new bridge method

- **Symptom:** A view works in tests with a fake bridge, but the app shows `Unknown method`.
- **Rule:** Every bridge method needs `docs/BRIDGE.md`, both `BridgeRouter`s, and both router tests in the same change.
- **Status:** Regression risk.

### Manual setup creeping back

- **Symptom:** A screen asks for a distance, delay, temperature, or volume.
- **Rule:** Placement and timing come from location, the helper, and acoustic calibration. The phone UI shows results only. The diagnostic bridge methods have no screen.
- **Status:** Regression risk.

## Found using the apps (2026-09-26)

The iOS and Android apps were driven by hand against the simulator's hill and garden (debug simulator link). Fixed then: the raw helper error for an unknown code, the back link's touch target, and both shells' edges (see their handbooks).

Fixed on 2026-09-27: returning from Settings no longer flashes discovery for a joined phone; launch-only snapshots preserve the known state. Graph labels wrap and choose positions away from other labels and edges (including the booth name and farther count). Opening the code fallback focuses and reveals its form. Verified with 41 mobile tests, the shared-view Electron smoke test, and a 375 px browser review with a 131-speaker joined snapshot and six nearby peers; native shells were not rerun for this change.

Added on 2026-10-03: the Sound check and the silent states `standby` and `no_signal` (Next steps 1–3, display side), checked at 375 px in the browser pane on the festival's phones (`f95` relaying, `f37` standing by, `f1` covered) and inside both shells through the simulator link: the iOS app (Debug, iPhone 17, iOS 27 Simulator) on `f95` and the Android app (Debug, Pixel 10 Pro emulator) on `f37`.

Fixed on 2026-10-03 while taking the README's screenshots ([`docs/screenshots`](../docs/screenshots)): on Android a dance floor's map (six nearby peers, "+4 nearby", farther and unlocated counts) drew labels over each other and over dots; a crowded inner ring now widens (`network-graph.js`), with a test of that map. Android's page also stayed light in dark mode (a shell theme issue, see [`android/AGENTS.md`](../android/AGENTS.md)).

Changed on 2026-12-04 for real use rather than demonstration: guidance per sync state, a two-tap Leave, a folded Sound check, no code form while joined, code-input clean-up and validation, plain map captions, a status-only live region, and Settings' volume and privacy notes. The privacy note no longer calls calibration inaudible: it says the microphone listens to the party's music (PROTOCOL §7 times from program audio; dedicated signals stay offline). Checked at 375 px in the browser pane against the preview party (discovery, joining, two-tap leave, a rejected and a valid code, no horizontal overflow) and in the DJ app's Electron smoke test; the native shells were not rerun.

Changed on 2026-12-04 while retaking the README screenshots in both shells: a folded Sound check with no Plays row (a covered phone) no longer leaves an empty line, and an open one no longer repeats the Plays row in its summary. Checked in the iOS app (Debug, iPhone 17 Simulator) on `f95` and the Android app (Debug, Pixel 10 Pro emulator) on `f5` and `f40`.

Still open:
- **Silent phones say why only where native knows the planner's state.** In the simulator's own booth party they do (`standby`, `covered`, `no_signal`); a debug build on the live helper link does too. Release builds join no party yet.

## Next steps

Ordered by what the simulator's festival ([`simulator/RESULTS.md`](../simulator/RESULTS.md)) showed users would meet first. Each needs its contract (BRIDGE §4, PROTOCOL §10) changed first, and the native and simulator sides in the same change.

1. **Say why a phone is silent, for every reason, and what its speaker does.** `covered`, `standby`, `no_signal`, and the softer-playing hint exist now (display side, simulator-backed); what remains is below. With the relay field (P2P §57) groups of friends are lowered rather than thinned, so most such phones play, quieter; a few are still excluded, and undelivered phones are `late` (they read "covered" although the PA may not reach them). Add sync states for them ("A friend's phone plays for your group", "Weak connection: turn on Bluetooth to join the mesh"), and a hint for a lowered phone ("Playing softly: a phone next to you carries the sound"). The garden adds guests' loudspeakers: a phone whose external speaker the planner excluded, or whose speaker points back at the PA (the output check's axis, once it is reliable for unknown speakers), should say so ("Your speaker faces the stage: it echoes here"). A hint about aim is display of a measured fact; asking the owner to turn a speaker down is a manual step and an open decision (root Known Gaps 9).
2. **Done on the display side (2026-10-03):** the Sound check's "Plays 1.30 s after the stage · relaying". **Was: Show how late a phone plays, as a fact, not a setting.** Near the stage phones play when the PA's sound passes them; beyond its reach they relay about 0.6 s after the stage, at most 1.5 s (P2P §57). A formatted field from native (for example "Plays 1.4 s after the stage") explains the lag between screens and sound. It is display only, never an input.
3. **Display side done (2026-10-03):** route, codec, bitrate, delivery bound, dropouts and loss in the Sound check, from the simulator's delivery model; native needs §10 transmission. **Was: Delivery health, privacy-safe.** Once §10 transmission exists: whether the phone takes the program from the cell or from nearby phones, and a short freeze indicator. Counts only; no neighbour identities.
4. **Permission moments.** Bluetooth (the mesh), the microphone (calibration), and location (discovery), each asked when its feature starts, with a screen that states the purpose before the system prompt (root privacy principle).
5. **A setting to share over Bluetooth**, on by default, with its consequence stated (the phone relays the program to nearby phones).
6. **Large parties at 375 px.** Recheck the joined map and the nearby list with the festival's 131 speakers on a small screen; so far only the shells were checked with it, at iPhone 17 and Pixel 10 Pro sizes.
