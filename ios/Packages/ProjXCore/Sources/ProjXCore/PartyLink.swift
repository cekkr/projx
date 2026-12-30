import Foundation

/// One speaker's live connection to a party (`docs/PROTOCOL.md` §10.8): it joins the control session, the datagram
/// path and the delivery report into one decision-maker. The shell owns the sockets, the playback worker and the
/// clock. It passes in what arrives, calls `tick` every few milliseconds, and carries out the effects in order.
public struct PartyLink: Sendable {
    public enum Effect {
        /// Send as a JSON text frame on the control connection.
        case control([String: Any])
        /// Open a UDP socket to the helper's address at this port.
        case openDatagrams(DatagramOffer)
        case datagram(Data)
        /// Give the frame to the worker of its stream. The first one of a stream starts its worker at `sequence`.
        case play(Data, sequence: Int64, stream: ProgramStream, clock: ClockEstimate)
    }

    /// A minimum this far over or under the reported one is worth a new plan. The 20 ms of §10.2 cover the first.
    static let laterNanos: Int64 = 10_000_000, earlierNanos: Int64 = 50_000_000
    static let reportIntervalNanos: Int64 = 2_000_000_000
    static let reportRefreshNanos: Int64 = 30_000_000_000

    public private(set) var session: SpeakerSession
    /// Propagation time from the PA, given only by a development launch (`docs/BRIDGE.md` §6). Without calibration
    /// (§7) nothing else places this speaker, and the planner keeps it waiting.
    private let stageNanos: Int64?
    private var transport: ProgramTransport?
    private var lastControlProbe: Int64?
    private var reported: (minimum: Int64, atNanos: Int64)?
    private var measuredMinimum: Int64?

    public init(session: SpeakerSession, stageNanos: Int64? = nil) {
        precondition((0...AcousticLimits.maxPropagationNanos).contains(stageNanos ?? 0), "propagation range")
        self.session = session
        self.stageNanos = stageNanos
    }

    public func clock(atNanos now: Int64) -> ClockEstimate? { session.clockEstimate(atNanos: now) }

    /// Handles a decoded text frame.
    public mutating func receiveControl(_ message: Any?, atNanos now: Int64) -> [Effect] {
        let joinedBefore = session.phase == .joined
        var effects = session.receive(message, atNanos: now).map { [Effect.control($0)] } ?? []
        if session.phase == .joined, !joinedBefore, let offer = session.datagramOffer {
            transport = ProgramTransport(token: offer.token)
            effects.append(.openDatagrams(offer))
        }
        transport?.follow(session.programStream)
        return effects
    }

    /// Handles a binary frame, which carries the program while no datagram path is open.
    public mutating func receiveFrame(_ frame: Data, atNanos now: Int64) -> [Effect] {
        _ = transport?.receiveProgram(frame, atNanos: now)
        return play(frame, atNanos: now)
    }

    public mutating func receiveDatagram(_ datagram: Data, atNanos now: Int64) -> [Effect] {
        switch transport?.receive(datagram, atNanos: now) {
        case .clock(let sample):
            session.addClockSample(sample)
            return []
        case .program(let frame):
            return play(frame, atNanos: now)
        case nil:
            return []
        }
    }

    /// Probes, repairs and reports that are due. `minimumDelayNanos` is the worker's window minimum, once it has one.
    public mutating func tick(atNanos now: Int64, minimumDelayNanos: Int64?) -> [Effect] {
        guard session.phase == .joined else { return [] }
        var effects: [Effect] = []
        if let probe = transport?.probe(atNanos: now) { effects.append(.datagram(probe)) }
        if let fallback = transport?.fallBack(atNanos: now) {
            effects.append(.control(session.programFallback(from: fallback.from)))
        }
        while let request = transport?.repairRequest(atNanos: now) { effects.append(.datagram(request)) }
        if transport?.isActive(atNanos: now) != true, lastControlProbe.map({ now - $0 >= ProgramTransport.probeNanos }) ?? true,
           let probe = session.clockProbe(atNanos: now) {
            lastControlProbe = now
            effects.append(.control(probe))
        }
        measuredMinimum = minimumDelayNanos
        if let minimumDelayNanos, let message = report(minimumDelayNanos, atNanos: now) { effects.append(.control(message)) }
        return effects
    }

    /// When a slot's delivery is judged, on the local clock (§10.2).
    public func repairDeadlineNanos(sequence: Int64, clock: ClockEstimate?) -> Int64? {
        transport?.repairDeadlineNanos(sequence: sequence, clock: clock)
    }

    /// The `joined` part of `party.nearby` (`docs/BRIDGE.md` §4).
    public func snapshot(isPlaying: Bool, delivery: DeliveryBound? = nil) -> [String: Any] {
        var set: [String: Any] = [
            "sessionCode": session.sessionCode, "name": session.hostName ?? "projX party", "speakerCount": session.speakerCount,
            "distanceMeters": NSNull(), "reachable": true, "sync": sync(isPlaying: isPlaying),
        ]
        var details: [String: Any] = [:]
        if isPlaying, let plan = session.playablePlan, let state = session.plannerState {
            var playback: [String: Any] = [
                "afterStageMs": Double(max(0, plan.delayNanos)) / 1e6, "timing": state.state == .aligned ? "stage" : state.state.rawValue,
                "softerDb": 0 - (plan.bands.gainsDb.compactMap { $0 }.max() ?? 0),
            ]
            if state.bandLimited { playback["bandLimited"] = true }
            details["playback"] = playback
        }
        if session.programStream != nil {
            var received: [String: Any] = ["codec": "Opus"]
            if let delivery {
                received["lossPercent"] = 100 * Double(delivery.missingFrameCount) / Double(max(1, delivery.frameCount))
                received["latencyMs"] = delivery.availabilityNanos.map { Double($0) / 1e6 }
            }
            details["delivery"] = received
        }
        if !details.isEmpty { set["details"] = details }
        return set
    }

    private func sync(isPlaying: Bool) -> String {
        guard session.phase == .joined else { return "joining" }
        if let measuredMinimum, measuredMinimum >= DeliveryWindowEstimator.maxDelayNanos { return "no_signal" }
        switch session.plannerState?.state {
        case .late: return "covered"
        case .excluded, .incoherent, .infeasible: return "standby"
        default: return isPlaying && session.playablePlan != nil ? "in_sync" : "calibrating"
        }
    }

    /// Frames without a clock can be neither played nor measured, so they are not kept.
    private func play(_ frame: Data, atNanos now: Int64) -> [Effect] {
        guard let stream = session.programStream, let packet = ProgramDatagram.parse(frame), packet.epoch == stream.epoch,
              packet.sequence >= stream.firstSequence, let clock = clock(atNanos: now) else { return [] }
        return [.play(frame, sequence: packet.sequence, stream: stream, clock: clock)]
    }

    private mutating func report(_ measured: Int64, atNanos now: Int64) -> [String: Any]? {
        let latest = DeliveryWindowEstimator.maxDelayNanos
        if let reported {
            let elapsed = now - reported.atNanos
            let change = min(measured, latest) - reported.minimum
            let moved = change > Self.laterNanos || change < -Self.earlierNanos || (change > 0 && measured >= latest)
            guard elapsed >= (moved ? Self.reportIntervalNanos : Self.reportRefreshNanos) else { return nil }
        }
        guard let host = session.hostPeerId, let own = session.peerId else { return nil }
        let minimum = max(0, min(latest, measured))
        reported = (minimum, now)
        let observations = stageNanos.map { stage in
            [(host, stage), (own, 0)].map { peer, propagation in
                ArrivalObservation(peerId: peer, band: 3, propagationNanos: propagation, sigmaNanos: 50_000, ageNanos: 0, relevance: 1)
            }
        }
        return session.report(AcousticReport(
            capabilities: SpeakerCapabilities(
                minDelayNanos: minimum, maxDelayNanos: latest, supportedBands: Array(repeating: true, count: FrequencyBands.count)
            ),
            observations: observations ?? []
        ))
    }
}
