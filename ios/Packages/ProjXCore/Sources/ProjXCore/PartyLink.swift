import Foundation

/// One speaker's live connection to a party (`docs/PROTOCOL.md` §10.8): it joins the control session, the datagram
/// path, nearby speakers (§10.9) and the delivery report into one decision-maker. The shell owns the sockets, the
/// Bluetooth links, the playback worker and the clock. It passes in what arrives, calls `tick` every few milliseconds, and carries out the effects in order.
public struct PartyLink: Sendable {
    public enum Effect {
        /// Send as a JSON text frame on the control connection.
        case control([String: Any])
        /// Open a UDP socket to the helper's address at this port.
        case openDatagrams(DatagramOffer)
        case datagram(Data)
        /// Send to a neighbour, whole and in order.
        case neighbour(id: String, message: Data)
        /// Give the frame to the worker of its stream. The first one of a stream starts its worker at its sequence.
        case play(ProgramArrival, stream: ProgramStream, clock: ClockEstimate)
    }

    /// A minimum this far over or under the reported one is worth a new plan. The 20 ms of §10.2 cover the first.
    static let laterNanos: Int64 = 10_000_000, earlierNanos: Int64 = 50_000_000
    static let reportIntervalNanos: Int64 = 2_000_000_000
    static let reportRefreshNanos: Int64 = 30_000_000_000

    /// The time to spare, between the window minimum and the planned delay, that lets a bundle fill, get lost and
    /// come again.
    static func slackNanos(framesPerDatagram frames: Int) -> Int64 { frames == 1 ? 0 : 40_000_000 + 20_000_000 * Int64(frames) }
    static let growAfterNanos: Int64 = 2_000_000_000
    /// To begin sharing with a neighbour, and to go on: frames then take a second trip.
    static let sharingSlackNanos: Int64 = 150_000_000, sharedSlackNanos: Int64 = 50_000_000
    static let maxSharedFrames = 4
    /// A neighbour that is late with 40 % of its half costs more than it saves.
    static let lateSlots = 40, lateWindowNanos: Int64 = 2_000_000_000
    /// How long frames that took the second trip stay in the delivery window, and a little more.
    private static let windowNanos: Int64 = 31_000_000_000

    public private(set) var session: SpeakerSession
    /// Propagation time from the PA, given only by a development launch (`docs/BRIDGE.md` §6). Without calibration
    /// (§7) nothing else places this speaker, and the planner keeps it waiting.
    private let stageNanos: Int64?
    private var transport: ProgramTransport?
    private var lastControlProbe: Int64?
    private var reported: (minimum: Int64, atNanos: Int64)?
    private var measuredMinimum: Int64?
    private var exchange: NeighbourExchange
    private var takesBundles = false
    /// How the helper sends the program now, as last asked for.
    private var delivery: (framesPerDatagram: Int, half: Int64?) = (1, nil)
    private var couldGrowSince: Int64?
    /// The minimum before sharing. Frames arrive later while a neighbour brings half, but only by choice.
    private var ownMinimum: (nanos: Int64, untilNanos: Int64)?
    private var late: (slots: Int, sinceNanos: Int64) = (0, 0)
    /// First copies of recent frames.
    private var copies: (fromHelper: Int, fromNeighbours: Int) = (0, 0)

    /// `rank` is random for each connection (§10.9).
    public init(session: SpeakerSession, stageNanos: Int64? = nil, rank: UInt32 = .random(in: 0 ... .max)) {
        precondition((0...AcousticLimits.maxPropagationNanos).contains(stageNanos ?? 0), "propagation range")
        self.session = session
        self.stageNanos = stageNanos
        exchange = NeighbourExchange(rank: rank)
    }

    public func clock(atNanos now: Int64) -> ClockEstimate? { session.clockEstimate(atNanos: now) }

    /// Handles a decoded text frame.
    public mutating func receiveControl(_ message: Any?, atNanos now: Int64) -> [Effect] {
        let joinedBefore = session.phase == .joined
        var effects = session.receive(message, atNanos: now).map { [Effect.control($0)] } ?? []
        if session.phase == .joined, !joinedBefore, let offer = session.datagramOffer {
            transport = ProgramTransport(token: offer.token)
            takesBundles = offer.bundles
            effects.append(.openDatagrams(offer))
        }
        transport?.follow(session.programStream)
        exchange.follow(session.programStream)
        return effects
    }

    /// Handles a binary frame, which carries the program while no datagram path is open.
    public mutating func receiveFrame(_ frame: Data, atNanos now: Int64) -> [Effect] {
        if let arrivals = transport?.receiveProgram(frame, atNanos: now) { return play(arrivals, atNanos: now) }
        guard let sequence = ProgramDatagram.parse(frame)?.sequence else { return [] }
        return play([ProgramArrival(frame: frame, sequence: sequence, atNanos: now)], atNanos: now)
    }

    public mutating func receiveDatagram(_ datagram: Data, atNanos now: Int64) -> [Effect] {
        switch transport?.receive(datagram, atNanos: now) {
        case .clock(let sample):
            session.addClockSample(sample)
            return []
        case .program(let arrivals):
            return play(arrivals, atNanos: now)
        case nil:
            return []
        }
    }

    /// A Bluetooth link to a speaker of the same party opened. False when there are enough.
    @discardableResult
    public mutating func connectNeighbour(_ id: String) -> Bool { exchange.connect(id) }

    public mutating func disconnectNeighbour(_ id: String) { exchange.disconnect(id) }

    public mutating func receiveNeighbour(_ message: Data, from id: String, atNanos now: Int64) -> [Effect] {
        let arrivals = exchange.receive(message, from: id, atNanos: now).compactMap { frame in
            ProgramDatagram.parse(frame).map { packet in
                transport?.receiveFromNeighbour(packet, atNanos: now)
                return ProgramArrival(frame: frame, sequence: packet.sequence, atNanos: now)
            }
        }
        return play(arrivals, fromNeighbour: true, atNanos: now)
    }

    /// Probes, repairs, neighbours' messages and reports that are due. `minimumDelayNanos` is the worker's window
    /// minimum, once it has one. `neighbourRoom` is how many bytes the link to a neighbour takes now.
    public mutating func tick(
        atNanos now: Int64, minimumDelayNanos: Int64?, neighbourRoom: (String) -> Int = { _ in .max }
    ) -> [Effect] {
        guard session.phase == .joined else { return [] }
        var effects: [Effect] = []
        if let probe = transport?.probe(atNanos: now) { effects.append(.datagram(probe)) }
        if let fallback = transport?.fallBack(atNanos: now) {
            effects.append(.control(session.programFallback(from: fallback.from)))
        }
        effects += share(atNanos: now, minimumDelayNanos: minimumDelayNanos, neighbourRoom: neighbourRoom)
        let half = delivery.half
        while let request = transport?.repairRequest(atNanos: now, fromNeighbour: { half != nil && NeighbourExchange.half(of: $0) != half }) {
            effects.append(.datagram(request))
        }
        if transport?.isActive(atNanos: now) != true, lastControlProbe.map({ now - $0 >= ProgramTransport.probeNanos }) ?? true,
           let probe = session.clockProbe(atNanos: now) {
            lastControlProbe = now
            effects.append(.control(probe))
        }
        measuredMinimum = minimumDelayNanos
        if let minimumDelayNanos, let message = report(reportable(minimumDelayNanos, atNanos: now), atNanos: now) {
            effects.append(.control(message))
        }
        return effects
    }

    /// Settles how the helper sends the program: as much in a datagram as the plan leaves time for, and half of it
    /// while a neighbour brings the rest.
    private mutating func share(atNanos now: Int64, minimumDelayNanos: Int64?, neighbourRoom: (String) -> Int) -> [Effect] {
        let isActive = transport?.isActive(atNanos: now) == true
        let gapSlots = Int64(delivery.framesPerDatagram) + (delivery.half == nil ? 0 : NeighbourExchange.halfSlots)
        let isCutOff = transport?.isStalled(atNanos: now, datagramNanos: gapSlots * DeliveryWindowEstimator.frameDurationNanos) == true
        let slack = session.playablePlan.flatMap { plan in minimumDelayNanos.map { plan.delayNanos - $0 } }

        let wasSharing = exchange.isSharing
        if wasSharing, now - late.sinceNanos >= Self.lateWindowNanos {
            let slots = transport?.lateNeighbourSlots ?? 0
            if slots - late.slots > Self.lateSlots { exchange.rest(atNanos: now) }
            late = (slots, now)
        }
        let canShare = takesBundles && isActive && slack.map { $0 >= (wasSharing ? Self.sharedSlackNanos : Self.sharingSlackNanos) } ?? false
        var effects = exchange.tick(atNanos: now, canShare: canShare, isCutOff: isCutOff, room: neighbourRoom)
            .map { Effect.neighbour(id: $0.id, message: $0.message) }
        if exchange.isSharing {
            if !wasSharing { late = (transport?.lateNeighbourSlots ?? 0, now) }
            let nanos = wasSharing ? ownMinimum?.nanos : minimumDelayNanos
            ownMinimum = nanos.map { ($0, now + Self.windowNanos) }
        }

        var frames = [8, 4, 2].first { (slack ?? 0) >= Self.slackNanos(framesPerDatagram: $0) } ?? 1
        // While sharing, the slack measures the neighbour's trip, not the helper's.
        if exchange.isSharing { frames = min(max(frames, delivery.framesPerDatagram), Self.maxSharedFrames) }
        if frames <= delivery.framesPerDatagram {
            couldGrowSince = nil
        } else if now - (couldGrowSince ?? now) < Self.growAfterNanos {
            couldGrowSince = couldGrowSince ?? now
            frames = delivery.framesPerDatagram
        }
        guard takesBundles, frames != delivery.framesPerDatagram || exchange.half != delivery.half else { return effects }
        delivery = (frames, exchange.half)
        effects.append(.control(session.programDelivery(framesPerDatagram: frames, half: delivery.half)))
        return effects
    }

    /// What a neighbour's trip adds is this speaker's choice, so the planner hears of it only if the plan cannot hold.
    private func reportable(_ measured: Int64, atNanos now: Int64) -> Int64 {
        guard let ownMinimum, now < ownMinimum.untilNanos, let plan = session.playablePlan, measured <= plan.delayNanos else { return measured }
        return min(measured, ownMinimum.nanos)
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
            let share = 100 * Double(copies.fromNeighbours) / Double(max(1, copies.fromHelper + copies.fromNeighbours))
            if share > 10 {
                received["route"] = share >= 90 ? "bluetooth" : "both"
                received["bluetoothPercent"] = share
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
    private mutating func play(_ arrivals: [ProgramArrival], fromNeighbour: Bool = false, atNanos now: Int64) -> [Effect] {
        guard let stream = session.programStream, let clock = clock(atNanos: now) else { return [] }
        return arrivals.compactMap { arrival in
            guard arrival.sequence >= stream.firstSequence, ProgramDatagram.parse(arrival.frame)?.epoch == stream.epoch else { return nil }
            if exchange.hold(arrival.frame, sequence: arrival.sequence, atNanos: now) { count(fromNeighbour: fromNeighbour) }
            return .play(arrival, stream: stream, clock: clock)
        }
    }

    private mutating func count(fromNeighbour: Bool) {
        if fromNeighbour { copies.fromNeighbours += 1 } else { copies.fromHelper += 1 }
        // Halving forgets the past within half a minute.
        if copies.fromHelper + copies.fromNeighbours >= 2_000 { copies = (copies.fromHelper / 2, copies.fromNeighbours / 2) }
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
