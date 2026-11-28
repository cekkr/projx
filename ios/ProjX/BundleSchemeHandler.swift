import Foundation
import WebKit

/// Serves the bundled web UI (`www/`, copied from `mobile-ui/www`) at `projx://app/`.
///
/// A custom scheme gives the page a real origin, so ES modules load. `file://` URLs would block them. See
/// `docs/BRIDGE.md` §1.
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "projx"
    static let host = "app"
    static let startURL = URL(string: "\(scheme)://\(host)/index.html")!

    private let root: URL

    init(root: URL) {
        self.root = root.standardizedFileURL
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, url.host == Self.host else {
            urlSchemeTask.didFailWithError(URLError(.unsupportedURL))
            return
        }

        let relativePath = url.path.isEmpty || url.path == "/" ? "index.html" : String(url.path.dropFirst())
        let fileURL = root.appendingPathComponent(relativePath).standardizedFileURL

        // Reject anything that resolves outside the bundled www directory (for example `..` segments).
        guard fileURL.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: fileURL) else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let headers = [
            "Content-Type": Self.mimeType(forExtension: fileURL.pathExtension),
            "Content-Length": String(data.count),
            "Cache-Control": "no-cache",
        ]
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}

    static func mimeType(forExtension pathExtension: String) -> String {
        switch pathExtension.lowercased() {
        case "html": "text/html; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "js", "mjs": "text/javascript; charset=utf-8"
        case "json": "application/json"
        case "svg": "image/svg+xml"
        case "png": "image/png"
        case "jpg", "jpeg": "image/jpeg"
        case "woff2": "font/woff2"
        default: "application/octet-stream"
        }
    }
}
