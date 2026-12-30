import Foundation

/// Where the helper takes this speaker's datagrams, and the secret that names the speaker there (`session.joined`).
public struct DatagramOffer: Sendable, Equatable {
    public static let tokenBytes = 16

    public let port: UInt16
    public let token: Data
    /// Whether the helper takes `program.delivery`.
    public let bundles: Bool

    static func parse(_ value: Any?) -> Self? {
        guard let fields = value as? [String: Any], let port = SpeakerPlan.integer(fields["port"]).flatMap(UInt16.init(exactly:)), port > 0,
              let hex = fields["token"] as? String, hex.wholeMatch(of: /[0-9a-f]{32}/) != nil else { return nil }
        let digits = hex.utf8.map { $0 <= 0x39 ? $0 - 0x30 : $0 - 0x61 + 10 }
        return Self(port: port, token: Data(stride(from: 0, to: digits.count, by: 2).map { digits[$0] << 4 | digits[$0 + 1] }), bundles: fields["bundles"] as? Bool == true)
    }
}

/// A program frame, and when it was here. A frame that waited at the helper for its bundle to fill is dated as if it
/// had been sent at once, because the speaker can have that at any time (§10.8).
public struct ProgramArrival: Sendable, Equatable {
    public let frame: Data
    public let sequence: Int64
    public let atNanos: Int64
}

/// The speaker's end of the program's datagram path (`docs/PROTOCOL.md` §10.8): probes that keep the path open and
/// measure the clock, program frames, and requests for missing ones. The caller owns the socket and the clock,
/// polls `probe` and `repairRequest` every few milliseconds, and sends what they return.
public struct ProgramTransport: Sendable {
    public enum Event: Sendable, Equatable {
        case clock(ClockSample)
        case program([ProgramArrival])
    }

    /// `from` is the first slot still wanted, once any was received.
    public struct Fallback: Sendable, Equatable {
        public let from: Int64?
    }

    private static let probeFormat: UInt32 = 0x5058_5001
    private static let replyFormat: UInt32 = 0x5058_5101
    private static let repairFormat: UInt32 = 0x5058_4E01
    static let probeBytes = 36
    static let repairBytes = 40
    /// The helper stops sending datagrams this long after the last valid probe.
    public static let pathTimeoutNanos: Int64 = 5_000_000_000
    /// The clock needs the fastest of many trips, and an open path a sign of life.
    static let probeNanos: Int64 = 250_000_000
    /// Two probes go unanswered and no frame comes for this long: the path is gone.
    static let silenceNanos: Int64 = 500_000_000
    private static let minStallNanos: Int64 = 100_000_000
    private static let stallMarginNanos: Int64 = 40_000_000
    private static let maxPendingProbes = 8

    private struct Probe: Sendable {
        let wireTimestamp: Int64
        let sent: Int64
        let cookie: UInt64
    }

    private let token: Data
    private var cookie: UInt64 = 0
    private var origin: Int64?
    private var lastProbe: Int64?
    private var pending: [Probe] = []
    private var lastConfirmed: Int64?
    private var lastHeard: Int64 = 0
    private var lastFromHelper: Int64?
    private var roundTripNanos: Int64 = 0
    private var epoch: UInt32?
    private var repair = ProgramRepair()

    public init(token: Data) {
        precondition(token.count == DatagramOffer.tokenBytes)
        self.token = token
    }

    /// Tracks the epoch announced on the control connection. Frames of any other are ignored.
    public mutating func follow(_ stream: ProgramStream?) {
        guard stream?.epoch != epoch else { return }
        epoch = stream?.epoch
        repair = ProgramRepair()
    }

    /// Whether the helper sends the program here. Otherwise it comes over the control connection.
    public func isActive(atNanos now: Int64) -> Bool {
        lastConfirmed.map { now - $0 < Self.pathTimeoutNanos } ?? false
    }

    /// The probe to send now, if one is due.
    public mutating func probe(atNanos now: Int64) -> Data? {
        let start = origin ?? now
        guard lastProbe.map({ now > $0 && now - $0 >= Self.probeNanos }) ?? (pending.last.map { now > $0.sent } ?? true) else { return nil }
        let probe = Probe(wireTimestamp: now - start, sent: now, cookie: cookie)
        origin = start
        lastProbe = now
        pending.append(probe)
        if pending.count > Self.maxPendingProbes { pending.removeFirst() }
        return Self.encodeProbe(token: token, t0: probe.wireTimestamp, cookie: cookie)
    }

    /// Takes a datagram from the helper. Anything else is ignored.
    public mutating func receive(_ datagram: Data, atNanos now: Int64) -> Event? {
        if let reply = Self.parseReply(datagram) { return receiveReply(reply, atNanos: now) }
        let arrivals = receiveProgram(datagram, atNanos: now)
        guard !arrivals.isEmpty else { return nil }
        lastHeard = now
        return .program(arrivals)
    }

    /// Gives up on an open path that went silent. The caller then asks for the program over the control connection,
    /// from `from` on. Probes start again without the cookie, so the path reopens only once it works both ways.
    public mutating func fallBack(atNanos now: Int64) -> Fallback? {
        guard isActive(atNanos: now), now - lastHeard >= Self.silenceNanos else { return nil }
        lastConfirmed = nil
        cookie = 0
        return Fallback(from: repair.firstWanted)
    }

    /// Whether the helper has been quiet, on both connections, for as long as two lost datagrams would explain.
    func isStalled(atNanos now: Int64, datagramNanos: Int64) -> Bool {
        lastFromHelper.map { now - $0 > max(Self.minStallNanos, 2 * datagramNanos + Self.stallMarginNanos) } ?? false
    }

    /// Takes the program frames of a datagram or bundle that came from the helper, over either connection. Those of
    /// another epoch than the announced one are left out.
    public mutating func receiveProgram(_ datagram: Data, atNanos now: Int64) -> [ProgramArrival] {
        let packets = ProgramBundle.unpack(datagram).compactMap { data in ProgramDatagram.parse(data).map { (data, $0) } }
        guard let last = packets.last?.1.sequence, packets[0].1.epoch == epoch else { return [] }
        lastFromHelper = now
        return packets.map { data, packet in
            // A repaired frame did not wait.
            let waited = repair.isMissing(packet.sequence) ? 0 : (last - packet.sequence) * DeliveryWindowEstimator.frameDurationNanos
            repair.receive(sequence: packet.sequence, captureReferenceNanos: packet.captureReferenceNanos, atNanos: now)
            return ProgramArrival(frame: data, sequence: packet.sequence, atNanos: now - waited)
        }
    }

    /// Takes a frame a neighbour brought (§10.9).
    mutating func receiveFromNeighbour(_ packet: ProgramDatagram, atNanos now: Int64) {
        guard packet.epoch == epoch else { return }
        repair.receive(sequence: packet.sequence, captureReferenceNanos: packet.captureReferenceNanos, atNanos: now)
    }

    var lateNeighbourSlots: Int { repair.lateNeighbourSlots }

    /// The next request for missing frames, while the path is open. Call again until it returns nil.
    public mutating func repairRequest(atNanos now: Int64, fromNeighbour: (Int64) -> Bool = { _ in false }) -> Data? {
        guard isActive(atNanos: now), let epoch,
              let request = repair.request(atNanos: now, roundTripNanos: roundTripNanos, fromNeighbour: fromNeighbour) else { return nil }
        return Self.encodeRepair(token: token, epoch: epoch, firstSequence: request.firstSequence, missing: request.missing)
    }

    /// When a slot's delivery is judged, on the local clock (§10.2).
    public func repairDeadlineNanos(sequence: Int64, clock: ClockEstimate?) -> Int64? {
        repair.deadlineNanos(sequence: sequence, clock: clock)
    }

    private mutating func receiveReply(_ reply: Reply, atNanos now: Int64) -> Event? {
        guard let index = pending.firstIndex(where: { $0.wireTimestamp == reply.t0 }) else { return nil }
        let probe = pending.remove(at: index)
        guard now >= probe.sent, now - probe.sent < SpeakerSession.probeTimeoutNanos else { return nil }
        let sample = ClockSample(clientSend: probe.sent, hostReceive: reply.t1, hostSend: reply.t2, clientReceive: now)
        guard sample.isValid else { return nil }
        if reply.cookie == probe.cookie {
            lastConfirmed = now
        } else if reply.cookie != cookie {
            // The helper sees a new address. It sends there once the cookie comes back.
            cookie = reply.cookie
            lastProbe = nil
        }
        roundTripNanos = sample.roundTripNanos
        lastHeard = now
        lastFromHelper = now
        return .clock(sample)
    }

    // MARK: - Wire formats

    struct Reply: Equatable {
        let t0: Int64
        let t1: Int64
        let t2: Int64
        let cookie: UInt64
    }

    static func encodeProbe(token: Data, t0: Int64, cookie: UInt64) -> Data {
        var bytes = Data()
        append(probeFormat, to: &bytes)
        bytes.append(token)
        append(t0, to: &bytes)
        append(cookie, to: &bytes)
        return bytes
    }

    static func encodeRepair(token: Data, epoch: UInt32, firstSequence: Int64, missing: UInt64) -> Data {
        var bytes = Data()
        append(repairFormat, to: &bytes)
        bytes.append(token)
        append(epoch, to: &bytes)
        append(firstSequence, to: &bytes)
        append(missing, to: &bytes)
        return bytes
    }

    static func parseReply(_ datagram: Data) -> Reply? {
        guard datagram.count == probeBytes else { return nil }
        return datagram.withUnsafeBytes { bytes in
            guard UInt32(bigEndian: bytes.loadUnaligned(as: UInt32.self)) == replyFormat else { return nil }
            func instant(_ offset: Int) -> Int64 { Int64(bigEndian: bytes.loadUnaligned(fromByteOffset: offset, as: Int64.self)) }
            return Reply(t0: instant(4), t1: instant(12), t2: instant(20), cookie: UInt64(bitPattern: instant(28)))
        }
    }

    private static func append(_ value: some FixedWidthInteger, to bytes: inout Data) {
        withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) }
    }
}
