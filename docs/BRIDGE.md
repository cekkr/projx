# AppX Web UI ↔ Native Bridge

**Status:** Bridge version 1. Implemented on iOS and Android, and exercised by the shared web UI in [`mobile-ui/`](../mobile-ui).

Both apps are thin native shells. They show the same HTML/CSS/JS user interface from [`mobile-ui/www`](../mobile-ui/www) inside a WebView, and they expose native capabilities through this bridge. The bridge exists so the UI is written once while timing, audio, networking, and platform permissions stay native.

Change this document first, then [`mobile-ui/www/js/bridge.js`](../mobile-ui/www/js/bridge.js), both `BridgeRouter` implementations, and their tests, in the same change.

## 1. Rules

- **The UI never computes timing or acoustics.** The JavaScript UI MUST NOT reimplement anything in [`PROTOCOL.md`](PROTOCOL.md); it asks the native core through the bridge. This keeps the Swift and Kotlin cores the only two implementations.
- **Native validates everything.** Bridge input is untrusted. `BridgeRouter` validates parameters and returns `invalid_params` instead of calling a core function that would trap or throw.
- **Only bundled content gets the bridge.** The WebView loads only the bundled `www/` directory from a fixed origin. Navigation to any other origin is cancelled, and the bridge is registered only for that origin and the main frame.

| Platform | Page origin | JS entry point | Native owner |
| --- | --- | --- | --- |
| iOS | `appx://app/` (custom `WKURLSchemeHandler` serving the bundle's `www/`) | `window.webkit.messageHandlers.appx.postMessage(request)` returns a Promise of the response envelope | `WebAppView.swift` and `BundleSchemeHandler.swift` in `ios/AppX/` |
| Android | `https://appassets.androidplatform.net/assets/www/` (`WebViewAssetLoader`) | `window.AppXNative.postMessage(json)`; replies arrive on `AppXNative.onmessage` | `WebAppHost.kt` in `android/app/` |
| Desktop browser (development) | any | none; calls reject with `bridge_unavailable` | `bridge.js` |

## 2. Envelopes

A request is `{ "method": string, "params": object }`. On Android it also carries a numeric `"id"`, serialized as a JSON string because `AppXNative.postMessage` accepts only strings.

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

`acoustics.preview` and `alignment.compute` take manually entered distances. They exist to exercise the native math from the UI and MUST NOT become the user-facing setup flow; placement comes from automatic calibration ([`PROTOCOL.md` §7](PROTOCOL.md#7-automatic-calibration--planned)).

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
