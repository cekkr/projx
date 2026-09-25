# AppX Mobile UI — Agent Reference

Scope: everything under `mobile-ui/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

This is the **single user interface** of AppX. It is plain HTML, CSS, and JavaScript ES modules, with no framework and no build step. Both native apps bundle [`www/`](www) and display it in a WebView:

- iOS serves it at `appx://app/`; see [`ios/AGENTS.md`](../ios/AGENTS.md).
- Android serves it at `https://appassets.androidplatform.net/assets/www/`; see [`android/AGENTS.md`](../android/AGENTS.md).

Native capabilities are reached only through the bridge defined in [`docs/BRIDGE.md`](../docs/BRIDGE.md).

Phones are **speakers**; the party host is the DJ desktop app ([`dj-app/`](../dj-app)). The current `#/host` and `#/speaker` screens take manual distances and are **diagnostics only**. The user-facing setup flow must use automatic calibration ([`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned)). Whether phones keep a DJ role is an open question in the root handbook.

## Local Rules

- **Formatting only.** Views MUST NOT compute timing, acoustics, or alignment. Every value comes from a bridge call, and a new calculation becomes a new bridge method (contract doc, both `BridgeRouter`s, tests).
- **Only `www/` ships.** Everything under `www/` is bundled into both apps; nothing else in this folder is. Do not put tests, notes, or large unused assets in `www/`.
- **No remote resources.** No CDN scripts, web fonts, analytics, or remote images. The Content Security Policy in [`index.html`](www/index.html) (`default-src 'self'`) enforces this, and both WebViews block navigation off the bundled origin.
- **No `innerHTML` with dynamic data.** Build DOM with `h()` from [`dom.js`](www/js/dom.js), which inserts text as text nodes.
- **Relative URLs only.** The page is served from different origins and path prefixes on each platform.
- **Mobile first:** a 375 px width must work without horizontal scrolling. Colors are CSS custom properties with a `prefers-color-scheme: dark` override. The native shells handle safe-area insets.
- **Pure modules are testable.** Keep logic that can run without a DOM (`bridge.js`, `format.js`) free of `document` access, so it runs under `node --test`.

## Linked File Reference

### [`package.json`](package.json)

Development-only manifest for npm workspace `appx-mobile-ui` (`"type": "module"`, Node ≥ 24, no dependencies). It is not shipped. `npm run check` is the same as `npm test`.

- `npm test`: `node --test "test/**/*.test.js"`.
- `npm run serve`: static server on `127.0.0.1:8080` for browser previews. It is the same server as the root [`.claude/launch.json`](../.claude/launch.json) `mobile-ui` entry.

### [`www/index.html`](www/index.html)

The single page. It holds the CSP meta tag, `color-scheme`, the stylesheet, the module entry `js/main.js`, and the `<main id="app">` mount point.

- **Common mistakes:** Adding inline `<script>` or `style=""` attributes. The CSP blocks them.

### [`www/css/app.css`](www/css/app.css)

All styles.

- **Tokens:** `--bg`, `--surface`, `--text`, `--muted`, `--accent`, `--accent-text`, `--border`, `--danger`, `--radius`, `--gap`, with a dark-mode override.
- **Components:** `.card`, `.row`/`.value`, `.back`, `.muted`/`.error`, buttons (`.secondary`), tables, and `.speaker-row` (a grid of name, distance, remove).

### [`www/js/main.js`](www/js/main.js)

Entry module. It creates the bridge once (`createBridge()`) and runs a hash router. `routes` maps `''` → `renderRoles`, `host` → `renderHost`, and `speaker` → `renderSpeaker`; unknown hashes fall back to roles. Each view is called as `render(root, { bridge })` after the root is cleared. Register new screens here.

### [`www/js/bridge.js`](www/js/bridge.js)

Bridge client ([`docs/BRIDGE.md`](../docs/BRIDGE.md) §1–§2).

- **Key symbols:**
  - `createBridge(env, { timeoutMs })` detects the environment:
    - iOS: `webkit.messageHandlers.appx`. `postMessage` returns the envelope.
    - Android: `AppXNative`. Requests carry an incrementing `id`, and replies are matched on `onmessage`, with a 10 s timeout.
    - Browser: every call rejects with `bridge_unavailable`.
  - `unwrapResponse` returns `result` or throws `BridgeError(code, message)`.
  - `BridgeError` and `BRIDGE_VERSION`.
- **Tests:** [`test/bridge.test.js`](test/bridge.test.js).
- **Common mistakes:**
  - Calling `AppXNative.postMessage` with an object; Android accepts strings only.
  - Assuming replies arrive in order; they are matched by `id`.

### [`www/js/dom.js`](www/js/dom.js)

- `h(tag, props, ...children)`: element builder. `on*` props become listeners, `class` sets `className`, `true`/`false` are boolean attributes, and children become text nodes or elements.
- `backLink()`: the "‹ Roles" link.

### [`www/js/format.js`](www/js/format.js)

Display helpers only:

- `formatNumber(value, digits, locale)`: cached `Intl.NumberFormat` with fixed fraction digits.
- `nanosToMillis`.
- `describeError`: user-facing text, including the browser-preview message.
- **Tests:** [`test/format.test.js`](test/format.test.js).

### [`www/js/views/roles.js`](www/js/views/roles.js)

`renderRoles`: the two role cards (links to `#/host` and `#/speaker`) and a footer filled from `app.info`, or from the error text.

### [`www/js/views/speaker.js`](www/js/views/speaker.js)

`renderSpeaker`: distance (0–100 m, step 0.5) and temperature (−10 to 40 °C) sliders. On every `input` event it calls `acoustics.preview` and shows the speed of sound and delay. `latestRequest` discards stale replies.

### [`www/js/views/host.js`](www/js/views/host.js)

`renderHost`: an editable speaker list (`MAX_SPEAKERS = 16` in the UI; the bridge allows 64), a temperature slider, and a results table from `alignment.compute` showing delay in ms and gain in dB. It uses `latestRequest` for stale replies.

- **Common mistakes:** Sending distances that are not numbers, such as an empty input (which becomes `0`) or text. The native router rejects invalid values with `invalid_params`, and the view shows the message.

### [`test/bridge.test.js`](test/bridge.test.js), [`test/format.test.js`](test/format.test.js)

`node:test` suites. They drive `bridge.js` with fake `webkit` and `AppXNative` environments (success, failure, out-of-order replies, malformed replies, timeout), and check formatting and error text.

## Commands

Run from the repository root. Requires Node ≥ 24.

```sh
npm test -w appx-mobile-ui        # verified 2026-09-25
npm run serve -w appx-mobile-ui   # then open http://127.0.0.1:8080 (browser-preview mode, no native bridge)
```

To see the UI with real native data, build and run either app. For debugging:

- iOS: Safari Web Inspector.
- Android: `chrome://inspect`.

## Pitfalls

### Forgetting the native side of a new bridge method

- **Symptom:** A view works in tests with a fake bridge, but the app shows `Unknown method`.
- **Rule:** Every bridge method needs `docs/BRIDGE.md`, both `BridgeRouter`s, and both router tests in the same change.
- **Status:** Regression risk.
