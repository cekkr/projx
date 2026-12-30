import Foundation

/// The speaker's control messages on one helper connection (PROTOCOL §2, §6, §9 and §10).
/// The transport serializes calls, decodes complete text frames and supplies monotonic timestamps.
public struct SpeakerSession: Sendable {
    public enum Phase: Sendable {
        case awaitingWelcome, joining, joined, closed
    }

    private static let protocolVersion: Int64 = 0
    private static let sessionCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    public static let probeTimeoutNanos: Int64 = 2_000_000_000
    public static let measurementMaxAgeNanos: Int64 = 3 * probeTimeoutNanos

    public let sessionCode: String
    private let usesLanReference: Bool
    public private(set) var phase: Phase = .awaitingWelcome
    public private(set) var peerId: String?
    public private(set) var hostPeerId: String?
    public private(set) var joinErrorCode: String?
    public private(set) var acceptedPlan: SpeakerPlan?
    public private(set) var plannerState: SpeakerPlanningState?
    public private(set) var programStream: ProgramStream?
    /// The helper's datagram path, when it has one (§10.8).
    public private(set) var datagramOffer: DatagramOffer?
    /// Speakers in the party, this one included.
    public private(set) var speakerCount = 0
    /// What the DJ called this party's host, at most 40 characters.
    public private(set) var hostName: String?
    private var capabilities: SpeakerCapabilities?

    /// The accepted plan can be used only while the latest planner snapshot permits it.
    public var playablePlan: SpeakerPlan? {
        guard let plannerState else { return acceptedPlan }
        return plannerState.state.isPlaying && plannerState.planVersion == acceptedPlan?.version ? acceptedPlan : nil
    }

    private var estimator = ClockDriftEstimator()
    private var probeOrigin: Int64?
    private var lastProbeSent: Int64?
    private var pendingProbe: (wireTimestamp: Int64, sent: Int64)?
    private var lastMeasurement: Int64?

    /// Set `usesLanReference` only for an endpoint known to be the DJ's embedded helper.
    public init?(sessionCode: String, usesLanReference: Bool) {
        let code = sessionCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard code.utf8.count == 6, code.allSatisfy(Self.sessionCodeAlphabet.contains) else { return nil }
        self.sessionCode = code
        self.usesLanReference = usesLanReference
    }

    /// Handles a decoded helper frame and returns a follow-up message when one is required.
    @discardableResult
    public mutating func receive(_ message: Any?, atNanos received: Int64) -> [String: Any]? {
        guard phase != .closed, let fields = message as? [String: Any],
              let type = fields["type"] as? String, let version = SpeakerPlan.integer(fields["v"])
        else { return nil }

        if type == "welcome", phase == .awaitingWelcome {
            guard let protocolVersion = SpeakerPlan.integer(fields["protocolVersion"]) else { return nil }
            guard version == Self.protocolVersion, protocolVersion == Self.protocolVersion else {
                joinErrorCode = "unsupported_version"
                disconnect()
                return nil
            }
            guard let id = Self.readPeerId(fields["peerId"]) else { return nil }
            peerId = id
            phase = .joining
            return ["v": Self.protocolVersion, "type": "session.join", "sessionCode": sessionCode]
        }

        guard version == Self.protocolVersion else { return nil }
        switch type {
        case "session.joined":
            if phase == .joining, fields["sessionCode"] as? String == sessionCode,
               let id = Self.readPeerId(fields["peerId"]), id == peerId,
               let host = Self.readPeerId(fields["hostPeerId"]), host != id {
                hostPeerId = host
                datagramOffer = DatagramOffer.parse(fields["datagrams"])
                phase = .joined
            }
        case "session.peers":
            if phase == .joined, let peers = fields["peers"] as? [[String: Any]] {
                speakerCount = peers.count { $0["role"] as? String == DeviceRole.speaker.rawValue }
                hostName = (peers.first { $0["peerId"] as? String == hostPeerId }?["name"] as? String).map { String($0.prefix(40)) }
            }
        case "session.closed":
            if phase == .joined, fields["sessionCode"] as? String == sessionCode,
               fields["reason"] as? String == "host_left" {
                disconnect()
            }
        case "error":
            if phase != .joined, let code = fields["code"] as? String, !code.isEmpty, code.utf16.count <= 64 {
                joinErrorCode = code
                disconnect()
            }
        case "clock.reply":
            receiveProbe(fields, atNanos: received)
        case "acoustic.plan":
            return receivePlan(fields)
        case "acoustic.state":
            if phase == .joined, let state = SpeakerPlanningState.parse(fields),
               state.planVersion >= max(plannerState?.planVersion ?? 0, acceptedPlan?.version ?? 0) {
                plannerState = state
            }
        case "program.stream":
            if phase == .joined, let stream = ProgramStream.parse(fields), stream.epoch > (programStream?.epoch ?? 0) {
                programStream = stream
            }
        default:
            break
        }
        return nil
    }

    /// Records the capabilities advertised in the report the transport is about to send.
    public mutating func report(_ report: AcousticReport) -> [String: Any]? {
        guard phase == .joined else { return nil }
        capabilities = report.capabilities
        var message = report.message
        message["v"] = Self.protocolVersion
        return message
    }

    /// Discards local state immediately. Send the returned message before closing the connection.
    /// Asks for the program over this connection, because its datagrams stopped arriving (§10.8).
    func programFallback(from sequence: Int64?) -> [String: Any] {
        var message: [String: Any] = ["v": Self.protocolVersion, "type": "program.fallback"]
        if let sequence { message["from"] = String(sequence) }
        return message
    }

    func programDelivery(framesPerDatagram: Int, half: Int64?) -> [String: Any] {
        var message: [String: Any] = ["v": Self.protocolVersion, "type": "program.delivery", "framesPerDatagram": framesPerDatagram]
        if let half { message["half"] = half }
        return message
    }

    public mutating func leave() -> [String: Any]? {
        let joined = phase == .joined
        disconnect()
        return joined ? ["v": Self.protocolVersion, "type": "session.leave"] : nil
    }

    public mutating func disconnect() {
        phase = .closed
        peerId = nil
        hostPeerId = nil
        acceptedPlan = nil
        plannerState = nil
        programStream = nil
        datagramOffer = nil
        speakerCount = 0
        hostName = nil
        capabilities = nil
        resetClock()
    }

    /// Discards timing after wake while keeping the wire origin and retired probe timestamps.
    public mutating func resetClock() {
        estimator = ClockDriftEstimator()
        pendingProbe = nil
        lastMeasurement = nil
    }

    /// Call at send time. A pending exchange can be replaced once its deadline has passed.
    public mutating func clockProbe(atNanos sent: Int64) -> [String: Any]? {
        guard phase == .joined, lastProbeSent.map({ sent > $0 }) ?? true else { return nil }
        if let pendingProbe, Self.isRecent(pendingProbe.sent, at: sent, limit: Self.probeTimeoutNanos) {
            return nil
        }
        let origin = probeOrigin ?? sent
        let (wireTimestamp, overflow) = sent.subtractingReportingOverflow(origin)
        guard !overflow, wireTimestamp <= AcousticLimits.maxExactInteger else { return nil }
        probeOrigin = origin
        lastProbeSent = sent
        pendingProbe = (wireTimestamp, sent)
        return ["v": Self.protocolVersion, "type": "clock.probe", "t0": wireTimestamp]
    }

    public func clockEstimate(atNanos now: Int64) -> ClockEstimate? {
        usesLanReference && hasFreshMeasurement(at: now) ? estimator.estimate(atNanos: now) : nil
    }

    public func helperRoundTripNanos(atNanos now: Int64) -> Int64? {
        hasFreshMeasurement(at: now) ? estimator.minRoundTripNanos : nil
    }

    private mutating func receiveProbe(_ fields: [String: Any], atNanos received: Int64) {
        guard let pending = pendingProbe,
              SpeakerPlan.integer(fields["t0"]) == pending.wireTimestamp,
              Self.isRecent(pending.sent, at: received, limit: Self.probeTimeoutNanos),
              let t1 = SpeakerPlan.integer(fields["t1"]), let t2 = SpeakerPlan.integer(fields["t2"])
        else { return }
        let sample = ClockSample(clientSend: pending.sent, hostReceive: t1, hostSend: t2, clientReceive: received)
        if addClockSample(sample) { pendingProbe = nil }
    }

    /// Takes an exchange with the same helper over its datagram path (§10.8).
    @discardableResult
    public mutating func addClockSample(_ sample: ClockSample) -> Bool {
        guard phase == .joined else { return false }
        if !hasFreshMeasurement(at: sample.clientReceive) { estimator = ClockDriftEstimator() }
        guard estimator.add(sample) else { return false }
        lastMeasurement = sample.clientReceive
        return true
    }

    private mutating func receivePlan(_ fields: [String: Any]) -> [String: Any]? {
        guard phase == .joined, let capabilities else { return nil }
        let decision = PlanAcceptance.decide(fields, currentVersion: acceptedPlan?.version ?? 0, capabilities: capabilities)
        if let accepted = decision.accepted { acceptedPlan = accepted }
        guard var message = decision.ack?.message else { return nil }
        message["v"] = Self.protocolVersion
        return message
    }

    private func hasFreshMeasurement(at now: Int64) -> Bool {
        lastMeasurement.map { Self.isRecent($0, at: now, limit: Self.measurementMaxAgeNanos) } ?? false
    }

    private static func isRecent(_ timestamp: Int64, at now: Int64, limit: Int64) -> Bool {
        let (age, overflow) = now.subtractingReportingOverflow(timestamp)
        return !overflow && age >= 0 && age < limit
    }

    private static func readPeerId(_ value: Any?) -> String? {
        guard let id = value as? String, !id.isEmpty, id.utf16.count <= AcousticLimits.maxPeerIdLength else { return nil }
        return id
    }
}
