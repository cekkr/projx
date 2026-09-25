import Foundation

/// Result of one web UI bridge call. See `docs/BRIDGE.md` §2.
public enum BridgeResponse {
    case success([String: Any])
    case failure(code: String, message: String)

    /// The JSON-ready response envelope.
    public var envelope: [String: Any] {
        switch self {
        case .success(let result):
            ["ok": true, "result": result]
        case .failure(let code, let message):
            ["ok": false, "error": ["code": code, "message": message]]
        }
    }
}

/// Dispatches web UI bridge requests to the core. See `docs/BRIDGE.md` §3.
///
/// Requests are untrusted: every parameter is validated here, so no request can reach a `precondition` in
/// `AcousticModel` or `SpeakerAlignment`.
public struct BridgeRouter: Sendable {
    public static let bridgeVersion = 1
    public static let maxDistanceMeters = 1_000.0
    public static let minTemperatureCelsius = -50.0
    public static let maxTemperatureCelsius = 60.0
    public static let maxSpeakers = 64

    private let platform: String
    private let appVersion: String

    public init(platform: String, appVersion: String) {
        self.platform = platform
        self.appVersion = appVersion
    }

    /// Handles a decoded request envelope (`{ method, params }`; extra keys are ignored).
    public func handle(_ request: Any?) -> BridgeResponse {
        guard let envelope = request as? [String: Any] else { return badRequest("request must be an object") }
        guard let method = envelope["method"] as? String else { return badRequest("method must be a string") }
        let params: [String: Any]
        switch envelope["params"] {
        case nil, is NSNull:
            params = [:]
        case let value as [String: Any]:
            params = value
        default:
            return badRequest("params must be an object")
        }

        do {
            switch method {
            case "app.info":
                return appInfo()
            case "acoustics.preview":
                return try acousticsPreview(params)
            case "alignment.compute":
                return try alignmentCompute(params)
            default:
                return .failure(code: "unknown_method", message: "Unknown method: \(method)")
            }
        } catch let error as InvalidParams {
            return .failure(code: "invalid_params", message: error.message)
        } catch {
            return .failure(code: "invalid_params", message: String(describing: error))
        }
    }

    private func appInfo() -> BridgeResponse {
        .success(["platform": platform, "appVersion": appVersion, "bridgeVersion": Self.bridgeVersion])
    }

    private func acousticsPreview(_ params: [String: Any]) throws -> BridgeResponse {
        let distance = try Self.distance(params["distanceMeters"], name: "distanceMeters")
        let temperature = try Self.temperature(params["temperatureCelsius"])
        return .success([
            "speedOfSoundMetersPerSecond": AcousticModel.speedOfSound(temperatureCelsius: temperature),
            "propagationDelayMilliseconds": AcousticModel.propagationDelaySeconds(
                distanceMeters: distance,
                temperatureCelsius: temperature
            ) * 1_000,
        ])
    }

    private func alignmentCompute(_ params: [String: Any]) throws -> BridgeResponse {
        guard let speakers = params["speakers"] as? [Any] else { throw InvalidParams("speakers must be an array") }
        guard (1...Self.maxSpeakers).contains(speakers.count) else {
            throw InvalidParams("speakers must contain 1 to \(Self.maxSpeakers) items")
        }
        let placements = try speakers.enumerated().map { index, item in
            guard let speaker = item as? [String: Any] else { throw InvalidParams("speakers[\(index)] must be an object") }
            guard let id = speaker["id"] as? String, !id.isEmpty else {
                throw InvalidParams("speakers[\(index)].id must be a non-empty string")
            }
            return SpeakerPlacement(
                id: id,
                distanceMeters: try Self.distance(speaker["distanceMeters"], name: "speakers[\(index)].distanceMeters")
            )
        }
        let temperature = try Self.temperature(params["temperatureCelsius"])
        let compensations: [[String: Any]] = SpeakerAlignment.compensate(placements, temperatureCelsius: temperature).map {
            ["id": $0.id, "delayNanos": $0.delayNanos, "gainDb": $0.gainDb, "linearGain": $0.linearGain]
        }
        return .success(["speakers": compensations])
    }

    private static func distance(_ value: Any?, name: String) throws -> Double {
        guard let number = number(value) else { throw InvalidParams("\(name) must be a number") }
        guard (0...maxDistanceMeters).contains(number) else {
            throw InvalidParams("\(name) must be between 0 and \(maxDistanceMeters)")
        }
        return number
    }

    private static func temperature(_ value: Any?) throws -> Double {
        if value == nil || value is NSNull { return AcousticModel.referenceTemperatureCelsius }
        guard let number = number(value) else { throw InvalidParams("temperatureCelsius must be a number") }
        guard (minTemperatureCelsius...maxTemperatureCelsius).contains(number) else {
            throw InvalidParams("temperatureCelsius must be between \(minTemperatureCelsius) and \(maxTemperatureCelsius)")
        }
        return number
    }

    /// A finite JSON number. Booleans (which WebKit delivers as `NSNumber`) are not numbers.
    private static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }

    private func badRequest(_ message: String) -> BridgeResponse {
        .failure(code: "bad_request", message: message)
    }
}

private struct InvalidParams: Error {
    let message: String

    init(_ message: String) {
        self.message = message
    }
}
