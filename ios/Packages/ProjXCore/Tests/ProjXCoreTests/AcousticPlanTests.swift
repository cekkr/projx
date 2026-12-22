import Foundation
import Testing
@testable import ProjXCore

/// Mirrors `AcousticPlanTest.kt`; the acceptance order matches `node/test/spatial.test.ts`.
struct AcousticPlanTests {
    private let ms: Int64 = 1_000_000
    private let capabilities = SpeakerCapabilities(
        minDelayNanos: 0,
        maxDelayNanos: 100_000_000,
        supportedBands: [false, true, true, true, true, true]
    )

    private func message(_ overrides: [String: Any] = [:]) -> [String: Any] {
        var message: [String: Any] = [
            "v": 0,
            "type": "acoustic.plan",
            "version": 2,
            "delayNanos": 10_000_000,
            "bandGainDb": [NSNull(), 0, 0, -3.5, 0, 0],
            "bandDelayNanos": [0, 0, 0, 0, 0, 0],
        ]
        message.merge(overrides) { _, new in new }
        return message
    }

    @Test func parsesAWellFormedPlan() throws {
        let plan = try #require(SpeakerPlan.parse(message()))
        #expect(plan.version == 2)
        #expect(plan.delayNanos == 10 * ms)
        #expect(plan.bands == BandControls(gainsDb: [nil, 0, 0, -3.5, 0, 0], delaysNanos: [0, 0, 0, 0, 0, 0]))
    }

    @Test func rejectsMalformedPlans() {
        let malformed: [[String: Any]] = [
            ["version": 0],
            ["version": true],
            ["delayNanos": 0.5],
            ["delayNanos": 61_000_000_000],
            ["delayNanos": NSNumber(value: true)],
            ["bandGainDb": [0, 0, 0, 0, 0, "0"]],
            ["bandGainDb": [0, 0, 0, 0, 0]],
            ["bandDelayNanos": [0, 0, 0, 0, 0, 1.5]],
        ]
        for overrides in malformed {
            #expect(SpeakerPlan.parse(message(overrides)) == nil, "\(overrides)")
        }
        #expect(SpeakerPlan.parse(nil) == nil)
        #expect(SpeakerPlan.parse(["version": 2]) == nil)
    }

    @Test func acceptanceChecksVersionWindowThenBandControls() throws {
        let plan = try #require(SpeakerPlan.parse(message()))
        #expect(PlanAcceptance.evaluate(plan, currentVersion: 1, capabilities: capabilities) == nil)
        #expect(PlanAcceptance.evaluate(plan, currentVersion: 2, capabilities: capabilities) == .staleVersion)
        let cases: [([String: Any], PlanRejection)] = [
            (["delayNanos": 101_000_000], .outOfWindow),
            (["bandGainDb": [0, 0, 0, 0, 0, 0]], .unsupportedBand),
            (["bandGainDb": [NSNull(), 1, 0, 0, 0, 0]], .unsafeGain),
            (["bandDelayNanos": [0, 1, 0, 0, 0, 0]], .bandDelay),
        ]
        for (overrides, rejection) in cases {
            let variant = try #require(SpeakerPlan.parse(message(overrides)))
            #expect(PlanAcceptance.evaluate(variant, currentVersion: 1, capabilities: capabilities) == rejection)
        }
    }

    @Test func anEarlierPlanFitsTheBandLimitedProgramWhenItMutesTheRest() throws {
        // The same case as `node/test/spatial.test.ts` (§10.7).
        let mids = [false, true, true, true, false, false]
        let limited = SpeakerCapabilities(
            minDelayNanos: 400 * ms,
            maxDelayNanos: 3_000 * ms,
            supportedBands: [false, true, true, true, true, true],
            bandLimited: BandLimitedWindow(bands: mids, minDelayNanos: 40 * ms)
        )
        let early = try #require(SpeakerPlan.parse(message(["delayNanos": 50_000_000, "bandGainDb": [NSNull(), 0, -3, 0, NSNull(), NSNull()]])))
        #expect(PlanAcceptance.evaluate(early, currentVersion: 1, capabilities: limited) == nil)
        let unmuted = try #require(SpeakerPlan.parse(message(["delayNanos": 50_000_000, "bandGainDb": [NSNull(), 0, -3, 0, 0, NSNull()]])))
        #expect(PlanAcceptance.evaluate(unmuted, currentVersion: 1, capabilities: limited) == .outOfWindow)
        let tooEarly = try #require(SpeakerPlan.parse(message(["delayNanos": 39_000_000, "bandGainDb": [NSNull(), 0, -3, 0, NSNull(), NSNull()]])))
        #expect(PlanAcceptance.evaluate(tooEarly, currentVersion: 1, capabilities: limited) == .outOfWindow)
        let full = SpeakerCapabilities(minDelayNanos: 400 * ms, maxDelayNanos: 3_000 * ms, supportedBands: [false, true, true, true, true, true])
        #expect(PlanAcceptance.evaluate(early, currentVersion: 1, capabilities: full) == .outOfWindow)
    }

    @Test func decideAcknowledgesEveryReadableVersion() {
        let accepted = PlanAcceptance.decide(message(), currentVersion: 1, capabilities: capabilities)
        #expect(accepted.accepted?.version == 2)
        #expect(accepted.ack == PlanAck(version: 2, rejection: nil))

        let stale = PlanAcceptance.decide(message(), currentVersion: 5, capabilities: capabilities)
        #expect(stale.accepted == nil)
        #expect(stale.ack == PlanAck(version: 2, rejection: .staleVersion))

        let malformed = PlanAcceptance.decide(message(["bandGainDb": "loud"]), currentVersion: 1, capabilities: capabilities)
        #expect(malformed.accepted == nil)
        #expect(malformed.ack == PlanAck(version: 2, rejection: .badPlan))

        let unreadable = PlanAcceptance.decide(["type": "acoustic.plan"], currentVersion: 1, capabilities: capabilities)
        #expect(unreadable.accepted == nil)
        #expect(unreadable.ack == nil)
    }

    @Test func ackMessagesMatchTheWireFormat() {
        let accepted = PlanAck(version: 3, rejection: nil).message
        #expect(accepted["type"] as? String == "acoustic.ack")
        #expect(accepted["version"] as? Int64 == 3)
        #expect(accepted["accepted"] as? Bool == true)
        #expect(accepted["reason"] == nil)

        let rejected = PlanAck(version: 3, rejection: .outOfWindow).message
        #expect(rejected["accepted"] as? Bool == false)
        #expect(rejected["reason"] as? String == "out_of_window")
    }

    @Test func reportMessageMatchesTheWireFormat() throws {
        let report = AcousticReport(
            capabilities: SpeakerCapabilities(
                minDelayNanos: 0,
                maxDelayNanos: 1_000_000_000,
                supportedBands: [false, true, true, true, true, true]
            ),
            observations: [
                ArrivalObservation(peerId: "p1", band: 2, propagationNanos: 29_714_566, sigmaNanos: 40_000, ageNanos: 1_000, relevance: 0.5),
            ]
        )
        // The same report as `node/test/protocol.test.ts`, which the helper accepts.
        let json = try JSONSerialization.data(withJSONObject: report.message, options: [.sortedKeys])
        let expected = #"{"bands":[false,true,true,true,true,true],"delayWindow":{"maxNanos":1000000000,"minNanos":0},"#
            + #""maxBandSpreadNanos":0,"observations":[{"ageNanos":1000,"band":2,"peerId":"p1","propagationNanos":29714566,"#
            + #""relevance":0.5,"sigmaNanos":40000}],"type":"acoustic.report"}"#
        #expect(String(decoding: json, as: UTF8.self) == expected)
    }

    @Test func reportCarriesHostInaudibleOnlyWhenTrue() throws {
        let capabilities = SpeakerCapabilities(minDelayNanos: 0, maxDelayNanos: 1_000_000_000, supportedBands: [false, true, true, true, true, true])
        let inaudible = AcousticReport(capabilities: capabilities, observations: [], hostInaudible: true)
        #expect(inaudible.message["hostInaudible"] as? Bool == true)
        #expect(AcousticReport(capabilities: capabilities, observations: []).message["hostInaudible"] == nil)
    }

    @Test func reportCarriesBandLevelsOnlyWhenGiven() throws {
        let capabilities = SpeakerCapabilities(minDelayNanos: 0, maxDelayNanos: 1_000_000_000, supportedBands: [false, true, true, true, true, true])
        let levels: [Double?] = [nil, 71.5, 80, 82.25, 79, 0]
        let report = AcousticReport(capabilities: capabilities, observations: [], bandLevelDb: levels)
        // The same levels as `node/test/spatial.test.ts`, which the helper accepts.
        let json = try JSONSerialization.data(withJSONObject: ["bandLevelDb": report.message["bandLevelDb"]!], options: [.sortedKeys])
        #expect(String(decoding: json, as: UTF8.self) == #"{"bandLevelDb":[null,71.5,80,82.25,79,0]}"#)
        #expect(AcousticReport(capabilities: capabilities, observations: []).message["bandLevelDb"] == nil)
    }

    @Test func reportCarriesTheHostSidesOnlyWhenMeasured() throws {
        let capabilities = SpeakerCapabilities(minDelayNanos: 0, maxDelayNanos: 1, supportedBands: Array(repeating: true, count: 6))
        #expect(AcousticReport(capabilities: capabilities, observations: []).message["hostSides"] == nil)
        let sides = HostSides(leftNanos: 291_000_000, rightNanos: 294_000_000, sigmaNanos: 40_000)
        let message = AcousticReport(capabilities: capabilities, observations: [], hostSides: sides).message
        #expect(message["hostSides"] as? [String: Int64] == ["leftNanos": 291_000_000, "rightNanos": 294_000_000, "sigmaNanos": 40_000])
    }

    @Test func reportCarriesTheBandLimitedProgramOnlyWhenOffered() throws {
        let capabilities = SpeakerCapabilities(
            minDelayNanos: 400 * ms,
            maxDelayNanos: 2_000 * ms,
            supportedBands: [true, true, true, true, true, true],
            bandLimited: BandLimitedWindow(bands: [false, true, true, true, false, false], minDelayNanos: 40 * ms)
        )
        let report = AcousticReport(capabilities: capabilities, observations: [])
        // The same option as `node/test/spatial.test.ts`, which the helper accepts.
        let json = try JSONSerialization.data(withJSONObject: ["bandLimited": report.message["bandLimited"]!], options: [.sortedKeys])
        #expect(String(decoding: json, as: UTF8.self) == #"{"bandLimited":{"bands":[false,true,true,true,false,false],"minNanos":40000000}}"#)
        let plain = SpeakerCapabilities(minDelayNanos: 0, maxDelayNanos: 1_000_000_000, supportedBands: [true, true, true, true, true, true])
        #expect(AcousticReport(capabilities: plain, observations: []).message["bandLimited"] == nil)
    }
}
