import Foundation

/// A debug build's link to the venue simulator (`docs/BRIDGE.md` §5): the app drives one simulated phone,
/// so the planned `party.*` methods answer from the simulator instead of `unknown_method`. Development
/// only: the shells create one only in debug builds, from launch settings, and only for the simulator on
/// this machine. Pure: the shell does the HTTP request.
public struct SimulatorLink: Equatable, Sendable {
    /// Methods the link answers; every other method stays with `BridgeRouter`.
    public static let forwardedMethods: Set<String> = ["party.nearby", "party.join", "party.leave", "simulator.listen"]
    /// A four-second, 48 kHz mono PCM16 clip with a 44-byte WAV header.
    public static let auditionSampleRate = 48_000
    public static let auditionFrameCount = 4 * auditionSampleRate
    public static let auditionWaveBytes = 44 + auditionFrameCount * 2
    public static let auditionBase64Length = ((auditionWaveBytes + 2) / 3) * 4
    private static let auditionHeader = Data([
        0x52, 0x49, 0x46, 0x46, 0x24, 0xdc, 0x05, 0x00,             // RIFF, 384036 bytes after the size
        0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,             // WAVE, fmt
        0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,             // 16-byte format, PCM, mono
        0x80, 0xbb, 0x00, 0x00, 0x00, 0x77, 0x01, 0x00,             // 48000 samples/s, 96000 bytes/s
        0x02, 0x00, 0x10, 0x00,                                     // 2 bytes/frame, 16 bits/sample
        0x64, 0x61, 0x74, 0x61, 0x00, 0xdc, 0x05, 0x00,             // data, 384000 bytes
    ])
    /// The development machine as seen from the iOS Simulator (itself) and the Android emulator.
    public static let allowedHosts: Set<String> = ["127.0.0.1", "localhost", "10.0.2.2"]
    public static let maxDeviceIdLength = 32

    /// Where to send a forwarded request: `<base>/api/bridge?device=<id>`.
    public let endpoint: String

    /// Validates the launch settings; `nil` unless both are present and acceptable.
    public static func parse(url: String?, device: String?) -> SimulatorLink? {
        guard let url, let device,
              let components = URLComponents(string: url),
              components.scheme == "http",
              let host = components.host, allowedHosts.contains(host),
              let port = components.port, (1...65_535).contains(port),
              components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              isDeviceId(device)
        else { return nil }
        return SimulatorLink(endpoint: "http://\(host):\(port)/api/bridge?device=\(device)")
    }

    public static func forwards(_ method: String) -> Bool {
        forwardedMethods.contains(method)
    }

    /// Validates the bounded simulator recording and returns its little-endian PCM as native samples.
    public static func auditionPCM(_ encoded: String?) -> [Int16]? {
        guard let encoded, encoded.utf8.count == auditionBase64Length,
              let wave = Data(base64Encoded: encoded), wave.count == auditionWaveBytes,
              wave.starts(with: auditionHeader) else { return nil }
        return wave.withUnsafeBytes { bytes in
            (0..<auditionFrameCount).map { frame in
                Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: auditionHeader.count + 2 * frame, as: Int16.self))
            }
        }
    }

    /// The simulator's reply as a bridge response; anything but a well-formed envelope is `invalid_response`.
    public static func response(fromReply reply: Any?) -> BridgeResponse {
        guard let envelope = reply as? [String: Any], let ok = envelope["ok"] as? Bool else {
            return .failure(code: "invalid_response", message: "The simulator's reply is not a bridge envelope")
        }
        if ok, let result = envelope["result"] as? [String: Any] {
            return .success(result)
        }
        if !ok, let error = envelope["error"] as? [String: Any],
           let code = error["code"] as? String, isErrorCode(code),
           let message = error["message"] as? String {
            return .failure(code: code, message: message)
        }
        return .failure(code: "invalid_response", message: "The simulator's reply is not a bridge envelope")
    }

    /// Why a forwarded call could not reach the simulator.
    public static func unreachable(_ reason: String) -> BridgeResponse {
        .failure(code: "simulator_unreachable", message: "Venue simulator unreachable: \(reason)")
    }

    private static func isDeviceId(_ value: String) -> Bool {
        !value.isEmpty && value.count <= maxDeviceIdLength
            && value.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }

    private static func isErrorCode(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 64 && value.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || $0 == "_" }
    }
}
