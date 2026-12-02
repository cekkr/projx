import AVFAudio
import OSLog
import ProjXCore
import SwiftUI
import WebKit

/// Hosts the shared web UI in a `WKWebView` and answers its bridge calls. See `docs/BRIDGE.md`.
struct WebAppView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator {
        Coordinator(simulator: Self.simulatorLink())
    }

    /// Debug builds only: launch arguments `-ProjXSimulatorURL http://127.0.0.1:8790 -ProjXSimulatorDevice f40`
    /// make the app drive simulated phone f40 in the venue simulator (`docs/BRIDGE.md` §5).
    private static func simulatorLink() -> SimulatorLink? {
        #if DEBUG
        let defaults = UserDefaults.standard
        return SimulatorLink.parse(url: defaults.string(forKey: "ProjXSimulatorURL"), device: defaults.string(forKey: "ProjXSimulatorDevice"))
        #else
        return nil
        #endif
    }

    func makeUIView(context: Context) -> WKWebView {
        guard let root = Bundle.main.url(forResource: "www", withExtension: nil) else {
            fatalError("Bundle is missing www/: check the mobile-ui folder reference in the Xcode project")
        }

        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(BundleSchemeHandler(root: root), forURLScheme: BundleSchemeHandler.scheme)
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: Coordinator.handlerName
        )

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        // The page's own background (`--bg` in mobile-ui/www/css/app.css) behind it, under the safe areas,
        // and when a scroll bounces, so no white band shows around the light or dark page.
        webView.isOpaque = false
        webView.backgroundColor = Self.pageBackground
        webView.scrollView.backgroundColor = Self.pageBackground
        webView.underPageBackgroundColor = Self.pageBackground
        #if DEBUG
        webView.isInspectable = true
        #endif
        webView.load(URLRequest(url: BundleSchemeHandler.startURL))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.stopSimulatorAudio()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Coordinator.handlerName)
    }

    /// `--bg` of the shared web UI, light and dark.
    static let pageBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0x0f / 255, green: 0x0e / 255, blue: 0x14 / 255, alpha: 1)
            : UIColor(red: 0xf6 / 255, green: 0xf5 / 255, blue: 0xfb / 255, alpha: 1)
    }

    final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        static let handlerName = "projx"

        private let router = BridgeRouter(
            platform: "ios",
            appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
        )
        private let simulator: SimulatorLink?
        private let log = Logger(subsystem: "com.projx.app", category: "simulator")
        private var audition: AVAudioPlayer?
        private var auditionRequest = 0

        init(simulator: SimulatorLink?) {
            self.simulator = simulator
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            // Only the bundled page, in its main frame, may use the bridge.
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.protocol == BundleSchemeHandler.scheme,
                  message.frameInfo.securityOrigin.host == BundleSchemeHandler.host
            else {
                return (nil, "Bridge is only available to the bundled app page")
            }
            if let simulator, let request = message.body as? [String: Any], let method = request["method"] as? String {
                if method == "simulator.stopListening" {
                    stopSimulatorAudio()
                    return (BridgeResponse.success([:]).envelope, nil)
                }
                if method == "simulator.listen" {
                    return (await listen(to: simulator).envelope, nil)
                }
                if method == "party.leave" || method == "party.join" {
                    stopSimulatorAudio()
                }
                if SimulatorLink.forwards(method) {
                    return (await forward(method: method, params: request["params"], to: simulator).envelope, nil)
                }
            }
            return (router.handle(message.body).envelope, nil)
        }

        func stopSimulatorAudio() {
            auditionRequest += 1
            audition?.stop()
            audition = nil
        }

        private func listen(to simulator: SimulatorLink) async -> BridgeResponse {
            stopSimulatorAudio()
            let request = auditionRequest
            let response = await forward(method: "simulator.listen", params: nil, to: simulator)
            guard request == auditionRequest else {
                return .failure(code: "simulator_audio_cancelled", message: "Venue audio was stopped.")
            }
            guard case .success(let result) = response else { return response }
            guard let encoded = result["waveBase64"] as? String,
                  encoded.utf8.count == SimulatorLink.auditionBase64Length,
                  let wave = Data(base64Encoded: encoded), wave.count == SimulatorLink.auditionWaveBytes,
                  let player = try? AVAudioPlayer(data: wave), player.duration == 4, player.numberOfChannels == 1,
                  player.play()
            else {
                return .failure(code: "invalid_response", message: "Could not play the venue recording.")
            }
            audition = player
            log.info("Started simulator venue audio (4000 ms)")
            return .success([:])
        }

        /// Asks the venue simulator (debug builds only) and checks its reply.
        private func forward(method: String, params: Any?, to simulator: SimulatorLink) async -> BridgeResponse {
            guard let url = URL(string: simulator.endpoint),
                  let body = try? JSONSerialization.data(withJSONObject: ["method": method, "params": params as? [String: Any] ?? [:]])
            else { return SimulatorLink.unreachable("bad request") }
            var request = URLRequest(url: url, timeoutInterval: 5)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = body
            do {
                let (data, _) = try await URLSession.shared.data(for: request)
                return SimulatorLink.response(fromReply: try? JSONSerialization.jsonObject(with: data))
            } catch {
                return SimulatorLink.unreachable(error.localizedDescription)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            navigationAction.request.url?.scheme == BundleSchemeHandler.scheme ? .allow : .cancel
        }
    }
}
