# appx
Distributed Destroying of Sound

![](https://github.com/cekkr/appx/blob/main/docs/graph/hill-wavefront.gif?raw=true)

AppX turns a DJ's computer and the guests' phones into one distributed sound system: the DJ app creates the party and transmits the music, and every phone joins as a speaker, with synchronized timing, automatic acoustic calibration, and level alignment.

- [`dj-app/`](dj-app) — DJ desktop app (Electron): party control, multi-input capture, analysis
- [`dsp/`](dsp) — signal-processing kernels (AssemblyScript → WebAssembly), shared by all apps
- [`node/`](node) — helper server for sessions, peer signaling and audio relay (embedded LAN or cloud)
- [`mobile-ui/`](mobile-ui) — shared HTML/CSS/JS interface shown by both phone apps
- [`ios/`](ios) — iOS speaker app (Swift, WKWebView) and the `AppXCore` Swift package
- [`android/`](android) — Android speaker app (Kotlin, WebView) and the `:core` module
- [`simulator/`](simulator) — development tool: a simulated hill venue with speakers, echoes and noise, phones running the real mobile UI, and an embedded helper for testing the DJ app
- [`docs/`](docs) — synchronization protocol, calibration and web↔native bridge contracts

Status: early scaffold; music transmission, phone playback and automatic calibration are not implemented yet. Contributors and AI agents: start with [`AGENTS.md`](AGENTS.md).
