import Foundation
import Testing
@testable import ProjXCore

struct SpeakerSessionTests {
    private let welcome: [String: Any] = ["type": "welcome", "v": 0, "protocolVersion": 0, "peerId": "speaker"]
    private let joined: [String: Any] = [
        "type": "session.joined", "v": 0, "sessionCode": "ABC234", "peerId": "speaker", "hostPeerId": "host",
    ]
    private let localOrigin: Int64 = 9_007_199_254_740_993
    private let fullBand = Array(repeating: true, count: FrequencyBands.count)

    @Test func validatesJoinAndClearsStateOnLeave() throws {
        #expect(SpeakerSession(sessionCode: "ABC104", usesLanReference: true) == nil)
        var session = try #require(SpeakerSession(sessionCode: "  abc234\n", usesLanReference: true))
        session.receive(joined, atNanos: 0)
        #expect(session.phase == .awaitingWelcome)
        let invalidWelcome = session.receive(changing(welcome, "v", to: false), atNanos: 0)
        #expect(invalidWelcome == nil)
        let join = session.receive(welcome, atNanos: 0)
        #expect(join?["type"] as? String == "session.join")
        #expect(join?["v"] as? Int64 == 0)
        #expect(join?["sessionCode"] as? String == "ABC234")
        let duplicate = session.receive(welcome, atNanos: 0)
        #expect(duplicate == nil)
        session.receive(changing(joined, "sessionCode", to: "ABC235"), atNanos: 0)
        session.receive(changing(joined, "peerId", to: "someone-else"), atNanos: 0)
        session.receive(changing(joined, "hostPeerId", to: "speaker"), atNanos: 0)
        #expect(session.phase == .joining)
        let earlyProbe = session.clockProbe(atNanos: 0)
        #expect(earlyProbe == nil)
        session.receive(joined, atNanos: 0)
        #expect(session.peerId == "speaker")
        #expect(session.hostPeerId == "host")
        #expect(session.phase == .joined)

        let leave = session.leave()
        #expect(leave?["type"] as? String == "session.leave")
        #expect(leave?["v"] as? Int64 == 0)
        #expect(session.phase == .closed)
        #expect(session.peerId == nil)
        #expect(session.hostPeerId == nil)
        session.receive(joined, atNanos: 1)
        #expect(session.phase == .closed)
    }

    @Test func incompatibleAndFailedJoinsAreTerminal() throws {
        var session = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: true))
        session.receive(changing(welcome, "protocolVersion", to: 1), atNanos: 0)
        #expect(session.phase == .closed)
        #expect(session.joinErrorCode == "unsupported_version")
        var missing = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: true))
        missing.receive(welcome, atNanos: 0)
        missing.receive(["v": 0, "type": "error", "code": "session_not_found"], atNanos: 1)
        #expect(missing.phase == .closed)
        #expect(missing.joinErrorCode == "session_not_found")
        let leave = missing.leave()
        #expect(leave == nil)
    }

    @Test func probesPreserveAbsoluteClockAndRejectInvalidReplies() throws {
        var session = try joinedSession()
        let first = session.clockProbe(atNanos: localOrigin)
        #expect(first?["type"] as? String == "clock.probe")
        #expect(first?["v"] as? Int64 == 0)
        #expect(first?["t0"] as? Int64 == 0)
        let overlapping = session.clockProbe(atNanos: localOrigin + 50)
        #expect(overlapping == nil)

        let reply = clockReply(t0: 0, t1: 1_100, t2: 1_150)
        for invalid in [
            changing(reply, "v", to: 1), changing(reply, "t0", to: 1),
            changing(reply, "t1", to: false), changing(reply, "t1", to: 1.5),
            changing(reply, "t1", to: Int64.min), changing(reply, "t1", to: 9_007_199_254_740_992 as Int64),
            changing(reply, "t2", to: 1_351),
        ] {
            session.receive(invalid, atNanos: localOrigin + 250)
            #expect(session.clockEstimate(atNanos: localOrigin + 250) == nil)
        }
        session.receive(reply, atNanos: localOrigin - 1)
        #expect(session.clockEstimate(atNanos: localOrigin + 250) == nil)
        session.receive(reply, atNanos: localOrigin + 250)
        let estimate = try #require(session.clockEstimate(atNanos: localOrigin + 250))
        #expect(estimate == ClockEstimate(offsetNanos: 1_000 - localOrigin, uncertaintyNanos: 100))
        #expect(estimate.hostToLocal(1_250) == localOrigin + 250)
        session.receive(clockReply(t0: 0, t1: 2_100, t2: 2_200), atNanos: localOrigin + 251)
        #expect(session.clockEstimate(atNanos: localOrigin + 251) == estimate)
        let duplicate = session.clockProbe(atNanos: localOrigin)
        #expect(duplicate == nil)

        let next = session.clockProbe(atNanos: localOrigin + 1_000)
        #expect(next?["t0"] as? Int64 == 1_000)
        session.receive(clockReply(t0: 1_000, t1: 2_500, t2: 2_550), atNanos: localOrigin + 2_050)
        #expect(session.helperRoundTripNanos(atNanos: localOrigin + 2_050) == 200)
        #expect(session.clockEstimate(atNanos: localOrigin + 2_050) == estimate)
    }

    @Test func expiresRepliesAndMeasurementsAndResetsAfterWake() throws {
        var session = try joinedSession()
        let timeout = SpeakerSession.probeTimeoutNanos
        let maxAge = SpeakerSession.measurementMaxAgeNanos
        _ = session.clockProbe(atNanos: 0)
        session.receive(clockReply(t0: 0, t1: 1_100, t2: 1_150), atNanos: timeout)
        #expect(session.helperRoundTripNanos(atNanos: timeout) == nil)
        let retry = session.clockProbe(atNanos: timeout)
        #expect(retry?["t0"] as? Int64 == timeout)
        session.receive(clockReply(t0: timeout, t1: timeout + 1_100, t2: timeout + 1_150), atNanos: timeout + 250)
        let staleAt = timeout + 250 + maxAge
        #expect(session.helperRoundTripNanos(atNanos: staleAt - 1) == 200)
        #expect(session.helperRoundTripNanos(atNanos: staleAt) == nil)
        _ = session.clockProbe(atNanos: staleAt)
        session.receive(clockReply(t0: staleAt, t1: staleAt + 1_500, t2: staleAt + 1_550), atNanos: staleAt + 1_050)
        #expect(session.helperRoundTripNanos(atNanos: staleAt + 1_050) == 1_000)

        let sent = staleAt + 2_000
        _ = session.clockProbe(atNanos: sent)
        session.resetClock()
        session.receive(clockReply(t0: sent, t1: sent + 1_100, t2: sent + 1_150), atNanos: sent + 250)
        #expect(session.clockEstimate(atNanos: sent + 250) == nil)
        let duplicate = session.clockProbe(atNanos: sent)
        #expect(duplicate == nil)
        let next = session.clockProbe(atNanos: sent + 251)
        #expect(next?["t0"] as? Int64 == sent + 251)
    }

    @Test func remoteHelperProvidesRttWithoutReferenceClock() throws {
        var session = try joinedSession(usesLanReference: false)
        _ = session.clockProbe(atNanos: 0)
        session.receive(clockReply(t0: 0, t1: 1_100, t2: 1_150), atNanos: 250)
        #expect(session.helperRoundTripNanos(atNanos: 250) == 200)
        #expect(session.clockEstimate(atNanos: 250) == nil)
        session.disconnect()
        #expect(session.helperRoundTripNanos(atNanos: 250) == nil)
    }

    @Test func reportsAndAcknowledgesPlansAgainstCurrentCapabilities() throws {
        var session = try joinedSession()
        let plan: [String: Any] = [
            "type": "acoustic.plan", "v": 0, "version": 1, "delayNanos": 100,
            "bandGainDb": Array(repeating: 0, count: FrequencyBands.count),
            "bandDelayNanos": Array(repeating: 0, count: FrequencyBands.count),
        ]
        let unsolicited = session.receive(plan, atNanos: 0)
        #expect(unsolicited == nil)
        let report = session.report(acousticReport(minDelayNanos: 50))
        #expect(report?["type"] as? String == "acoustic.report")
        #expect(report?["v"] as? Int64 == 0)
        let unreadable = session.receive(changing(plan, "version", to: true), atNanos: 0)
        #expect(unreadable == nil)
        let malformed = session.receive(changing(plan, "delayNanos", to: Int64.min), atNanos: 0)
        #expect(malformed?["reason"] as? String == "bad_plan")
        let unsafe = session.receive(changing(plan, "bandGainDb", to: [1, 0, 0, 0, 0, 0]), atNanos: 0)
        #expect(unsafe?["reason"] as? String == "unsafe_gain")
        #expect(session.acceptedPlan == nil)
        let accepted = session.receive(plan, atNanos: 0)
        #expect(accepted?["type"] as? String == "acoustic.ack")
        #expect(accepted?["v"] as? Int64 == 0)
        #expect(accepted?["version"] as? Int64 == 1)
        #expect(accepted?["accepted"] as? Bool == true)
        #expect(session.acceptedPlan?.delayNanos == 100)
        #expect(session.playablePlan == session.acceptedPlan)
        let stale = session.receive(plan, atNanos: 0)
        #expect(stale?["reason"] as? String == "stale_version")
        _ = session.report(acousticReport(minDelayNanos: 150))
        let outside = session.receive(changing(plan, "version", to: 2), atNanos: 0)
        #expect(outside?["reason"] as? String == "out_of_window")
        #expect(session.acceptedPlan?.version == 1)

        let ended = ["v": 0, "type": "session.closed", "reason": "host_left", "sessionCode": "ABC234"] as [String: Any]
        session.receive(changing(ended, "sessionCode", to: "ABC235"), atNanos: 0)
        #expect(session.phase == .joined)
        session.receive(ended, atNanos: 0)
        #expect(session.phase == .closed)
        #expect(session.acceptedPlan == nil)
        var reconnect = try joinedSession()
        _ = reconnect.report(acousticReport(minDelayNanos: 50))
        let fresh = reconnect.receive(plan, atNanos: 0)
        #expect(fresh?["accepted"] as? Bool == true)
    }

    @Test func plannerStateGatesAnAcceptedPlanAndCanResumeTheSameVersion() throws {
        var session = try joinedSession()
        _ = session.report(acousticReport(minDelayNanos: 50))
        let plan: [String: Any] = [
            "type": "acoustic.plan", "v": 0, "version": 1, "delayNanos": 100,
            "bandGainDb": Array(repeating: 0, count: FrequencyBands.count),
            "bandDelayNanos": Array(repeating: 0, count: FrequencyBands.count),
        ]
        session.receive(planningState("waiting", 0), atNanos: 0)
        session.receive(plan, atNanos: 0)
        #expect(session.acceptedPlan?.version == 1)
        #expect(session.playablePlan == nil)
        session.receive(planningState("aligned", 1), atNanos: 0)
        #expect(session.playablePlan?.version == 1)
        session.receive(planningState("late", 1), atNanos: 0)
        #expect(session.plannerState?.state == .late)
        #expect(session.acceptedPlan?.version == 1)
        #expect(session.playablePlan == nil)
        session.receive(planningState("aligned", 0), atNanos: 0)
        #expect(session.playablePlan == nil)
        session.receive(planningState("wavefront", 1), atNanos: 0)
        #expect(session.playablePlan?.version == 1)
        session.receive(planningState("relay", 2), atNanos: 0)
        #expect(session.playablePlan == nil)
        session.disconnect()
        #expect(session.plannerState == nil)
        #expect(session.playablePlan == nil)
    }

    @Test func plannerStateRejectsMalformedOrOutOfSessionMessages() throws {
        let state = changing(planningState("wavefront", 1), "bandLimited", to: true)
        var session = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: true))
        session.receive(state, atNanos: 0)
        #expect(session.plannerState == nil)
        session.receive(welcome, atNanos: 0)
        session.receive(joined, atNanos: 0)
        for invalid in [
            changing(state, "v", to: 1), changing(state, "state", to: "unknown"),
            changing(state, "planVersion", to: -1), changing(state, "planVersion", to: true),
            changing(state, "bandLimited", to: 1), changing(state, "bandLimited", to: false),
            changing(state, "state", to: "late"),
        ] {
            session.receive(invalid, atNanos: 0)
            #expect(session.plannerState == nil)
        }
        session.receive(state, atNanos: 0)
        #expect(session.plannerState == SpeakerPlanningState(state: .wavefront, planVersion: 1, bandLimited: true))
        #expect(session.playablePlan == nil)
    }

    @Test func acceptsOnlyNewProgramEpochsWhileJoined() throws {
        let stream: [String: Any] = [
            "v": 0, "type": "program.stream", "epoch": 7, "firstSequence": "99",
            "opusHead": "4f707573486561640101380180bb0000000000",
        ]
        var session = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: true))
        session.receive(welcome, atNanos: 0)
        session.receive(stream, atNanos: 0)
        #expect(session.programStream == nil)
        session.receive(joined, atNanos: 0)
        session.receive(changing(stream, "epoch", to: true), atNanos: 0)
        session.receive(changing(stream, "firstSequence", to: 99), atNanos: 0)
        #expect(session.programStream == nil)
        session.receive(stream, atNanos: 0)
        let initial = try #require(session.programStream)
        #expect(initial.epoch == 7)
        #expect(initial.makeBuffer(startingAt: 98) == nil)
        #expect(initial.makeBuffer(startingAt: 800)?.nextSequence == 800)
        session.receive(changing(stream, "firstSequence", to: "1"), atNanos: 0)
        session.receive(changing(stream, "epoch", to: 6), atNanos: 0)
        #expect(session.programStream == initial)

        session.receive(changing(stream, "epoch", to: 8), atNanos: 0)
        #expect(session.programStream?.makeBuffer(startingAt: 99)?.epoch == 8)
        session.resetClock()
        #expect(session.programStream?.epoch == 8)
        session.receive(["v": 0, "type": "session.closed", "sessionCode": "ABC234", "reason": "host_left"], atNanos: 0)
        #expect(session.programStream == nil)
    }

    @Test func takesTheDatagramPathItsClockAndTheSpeakerCount() throws {
        var session = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: true))
        let sample = ClockSample(clientSend: 0, hostReceive: 1_100, hostSend: 1_150, clientReceive: 250)
        session.receive(welcome, atNanos: 0)
        let early = session.addClockSample(sample)
        #expect(!early)
        session.receive(changing(joined, "datagrams", to: ["port": 9_000, "token": String(repeating: "0a", count: 16)]), atNanos: 0)
        #expect(session.datagramOffer == DatagramOffer(port: 9_000, token: Data(repeating: 10, count: 16), bundles: false))
        let peers = [["peerId": "host", "role": "host"], ["peerId": "speaker", "role": "speaker"], ["peerId": "b", "role": "speaker"]]
        session.receive(["type": "session.peers", "v": 0, "sessionCode": "ABC234", "peers": peers], atNanos: 0)
        #expect(session.speakerCount == 2)
        let accepted = session.addClockSample(sample)
        #expect(accepted)
        #expect(session.clockEstimate(atNanos: 300) == ClockEstimate(offsetNanos: 1_000, uncertaintyNanos: 100))
        #expect(session.helperRoundTripNanos(atNanos: 300) == 200)
        session.disconnect()
        #expect(session.datagramOffer == nil)
        #expect(session.speakerCount == 0)
        let late = session.addClockSample(sample)
        #expect(!late)
        #expect(try joinedSession().datagramOffer == nil)
    }

    private func planningState(_ state: String, _ version: Int64) -> [String: Any] {
        ["type": "acoustic.state", "v": 0, "state": state, "planVersion": version]
    }

    private func joinedSession(usesLanReference: Bool = true) throws -> SpeakerSession {
        var session = try #require(SpeakerSession(sessionCode: "ABC234", usesLanReference: usesLanReference))
        session.receive(welcome, atNanos: 0)
        session.receive(joined, atNanos: 0)
        try #require(session.phase == .joined)
        return session
    }

    private func clockReply(t0: Int64, t1: Int64, t2: Int64) -> [String: Any] {
        ["type": "clock.reply", "v": 0, "t0": t0, "t1": t1, "t2": t2]
    }

    private func acousticReport(minDelayNanos: Int64) -> AcousticReport {
        AcousticReport(
            capabilities: SpeakerCapabilities(minDelayNanos: minDelayNanos, maxDelayNanos: 1_000, supportedBands: fullBand),
            observations: []
        )
    }

    private func changing(_ message: [String: Any], _ key: String, to value: Any) -> [String: Any] {
        var copy = message
        copy[key] = value
        return copy
    }
}
