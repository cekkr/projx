import Foundation
import Testing
@testable import ProjXCore

struct BridgeRouterTests {
    private let router = BridgeRouter(platform: "ios", appVersion: "0.1.0")

    private func success(_ request: Any?) throws -> [String: Any] {
        guard case .success(let result) = router.handle(request) else {
            Issue.record("expected success for \(String(describing: request))")
            throw CancellationError()
        }
        return result
    }

    private func failureCode(_ request: Any?) -> String? {
        guard case .failure(let code, _) = router.handle(request) else { return nil }
        return code
    }

    private func preview(_ params: [String: Any]) -> [String: Any] {
        ["method": "acoustics.preview", "params": params]
    }

    private func align(_ speakers: Any?) -> [String: Any] {
        ["method": "alignment.compute", "params": ["speakers": speakers as Any]]
    }

    @Test func appInfoReportsPlatformVersionAndBridgeVersion() throws {
        let result = try success(["method": "app.info"])
        #expect(result["platform"] as? String == "ios")
        #expect(result["appVersion"] as? String == "0.1.0")
        #expect(result["bridgeVersion"] as? Int == 1)
    }

    @Test func acousticsPreviewMatchesAcousticModel() throws {
        let result = try success(preview(["distanceMeters": 34.3, "temperatureCelsius": 10]))
        let speed = try #require(result["speedOfSoundMetersPerSecond"] as? Double)
        let delay = try #require(result["propagationDelayMilliseconds"] as? Double)
        #expect(abs(speed - AcousticModel.speedOfSound(temperatureCelsius: 10)) < 1e-12)
        #expect(abs(delay - AcousticModel.propagationDelaySeconds(distanceMeters: 34.3, temperatureCelsius: 10) * 1_000) < 1e-12)
    }

    @Test func acousticsPreviewDefaultsTemperature() throws {
        let result = try success(preview(["distanceMeters": 1]))
        let speed = try #require(result["speedOfSoundMetersPerSecond"] as? Double)
        #expect(abs(speed - AcousticModel.speedOfSound(temperatureCelsius: 20)) < 1e-12)
    }

    @Test func acousticsPreviewRejectsInvalidDistance() {
        let distances: [Any] = [NSNull(), -1, 1_000.5, "10", Double.nan]
        for distance in distances {
            #expect(failureCode(preview(["distanceMeters": distance])) == "invalid_params", "distance \(distance)")
        }
        #expect(failureCode(preview([:])) == "invalid_params")
    }

    @Test func acousticsPreviewRejectsOutOfRangeTemperature() {
        let temperatures: [Any] = [-50.5, 60.5, "20"]
        for temperature in temperatures {
            #expect(
                failureCode(preview(["distanceMeters": 1, "temperatureCelsius": temperature])) == "invalid_params",
                "temperature \(temperature)"
            )
        }
    }

    @Test func booleansAreNotNumbers() {
        #expect(failureCode(preview(["distanceMeters": true])) == "invalid_params")
        #expect(failureCode(preview(["distanceMeters": NSNumber(value: true)])) == "invalid_params")
    }

    @Test func alignmentComputeReturnsCompensationInInputOrder() throws {
        let result = try success(align([
            ["id": "near", "distanceMeters": 10],
            ["id": "far", "distanceMeters": 20],
        ]))
        let expected = SpeakerAlignment.compensate([
            SpeakerPlacement(id: "near", distanceMeters: 10),
            SpeakerPlacement(id: "far", distanceMeters: 20),
        ])
        let speakers = try #require(result["speakers"] as? [[String: Any]])
        #expect(speakers.count == expected.count)
        for (compensation, speaker) in zip(expected, speakers) {
            #expect(speaker["id"] as? String == compensation.id)
            #expect(speaker["delayNanos"] as? Int64 == compensation.delayNanos)
            #expect(speaker["gainDb"] as? Double == compensation.gainDb)
            #expect(speaker["linearGain"] as? Double == compensation.linearGain)
        }
    }

    @Test func alignmentComputeRejectsInvalidSpeakers() {
        let tooMany: [Any] = (0...BridgeRouter.maxSpeakers).map { ["id": "s\($0)", "distanceMeters": 1] }
        let invalid: [Any] = [
            NSNull(),
            "speakers",
            [Any](),
            tooMany,
            ["s1"],
            [["id": "", "distanceMeters": 1]],
            [["distanceMeters": 1]],
            [["id": "s1", "distanceMeters": -1]],
        ]
        for speakers in invalid {
            #expect(failureCode(align(speakers)) == "invalid_params", "speakers \(speakers)")
        }
    }

    @Test func unknownMethodIsReported() {
        #expect(failureCode(["method": "nope"]) == "unknown_method")
    }

    @Test func malformedRequestsAreBadRequests() {
        let requests: [Any?] = [nil, "app.info", ["method": 1], ["method": "app.info", "params": [1]]]
        for request in requests {
            #expect(failureCode(request) == "bad_request", "request \(String(describing: request))")
        }
    }

    @Test func envelopesMatchTheBridgeContract() {
        let success = BridgeResponse.success(["a": 1]).envelope
        #expect(success["ok"] as? Bool == true)
        #expect((success["result"] as? [String: Any])?["a"] as? Int == 1)

        let failure = BridgeResponse.failure(code: "x", message: "y").envelope
        #expect(failure["ok"] as? Bool == false)
        let error = failure["error"] as? [String: Any]
        #expect(error?["code"] as? String == "x")
        #expect(error?["message"] as? String == "y")
    }
}
