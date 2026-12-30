import Foundation

/// A debug build's direct link to a DJ app's LAN helper (`docs/BRIDGE.md` §6), from launch settings. Until parties are
/// discovered (§8) and speakers calibrated (§7), it names the helper and where this speaker stands. Development only.
public struct HelperLink: Equatable, Sendable {
    /// At 3 s the PA is a kilometre away, the end of the delay budget (`docs/PROTOCOL.md` §10.1).
    public static let maxStageMs = 3_000.0

    public let host: String
    public let port: UInt16
    /// The party to join at once.
    public let sessionCode: String?
    /// How long the PA's sound takes to reach this speaker, in place of a calibration.
    public let stageNanos: Int64?

    public init(host: String, port: UInt16, sessionCode: String?, stageNanos: Int64?) {
        self.host = host
        self.port = port
        self.sessionCode = sessionCode
        self.stageNanos = stageNanos
    }

    /// Accepts `ws://<this machine or a private IPv4 address>:<port>/ws`; `nil` when any setting is unacceptable.
    public static func parse(url: String?, sessionCode: String?, stageMs: String?) -> HelperLink? {
        guard let url, let match = url.wholeMatch(of: /ws:\/\/([0-9.]{7,15}):([0-9]{1,5})\/ws/),
              isLocal(String(match.1)), let port = UInt16(match.2), port > 0 else { return nil }
        var code: String?
        if let sessionCode {
            guard let session = SpeakerSession(sessionCode: sessionCode, usesLanReference: true) else { return nil }
            code = session.sessionCode
        }
        var stage: Int64?
        if let stageMs {
            guard let value = Double(stageMs), value >= 0, value <= maxStageMs else { return nil }
            stage = Int64((value * 1e6).rounded())
        }
        return HelperLink(host: String(match.1), port: port, sessionCode: code, stageNanos: stage)
    }

    private static func isLocal(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false).map { part in
            part.count <= 3 ? UInt8(part) : nil
        }
        guard parts.count == 4, let a = parts[0], let b = parts[1], parts[2] != nil, parts[3] != nil else { return false }
        return a == 127 || a == 10 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168)
    }
}
