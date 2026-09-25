import AppXCore
import SwiftUI
import WebKit

/// Hosts the shared web UI in a `WKWebView` and answers its bridge calls. See `docs/BRIDGE.md`.
struct WebAppView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator {
        Coordinator()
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
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        #if DEBUG
        webView.isInspectable = true
        #endif
        webView.load(URLRequest(url: BundleSchemeHandler.startURL))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        static let handlerName = "appx"

        private let router = BridgeRouter(
            platform: "ios",
            appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
        )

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
            return (router.handle(message.body).envelope, nil)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            navigationAction.request.url?.scheme == BundleSchemeHandler.scheme ? .allow : .cancel
        }
    }
}
