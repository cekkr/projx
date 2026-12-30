/// Which slots of one epoch are missing, and when to ask the helper for them again (`docs/PROTOCOL.md` §10.8).
public struct ProgramRepair: Sendable {
    /// A slot is asked for during the second after its capture. Delivery is judged then (§10.2).
    public static let horizonSlots: Int64 = 100
    public static let horizonNanos = horizonSlots * DeliveryWindowEstimator.frameDurationNanos
    /// Slots in one request.
    static let requestSlots: Int64 = 64
    /// Packets overtake each other by less than this.
    static let reorderNanos: Int64 = 5_000_000
    /// A slot a neighbour brings has this much longer (§10.9).
    static let neighbourNanos: Int64 = 100_000_000
    static let minRetryNanos: Int64 = 20_000_000
    static let maxRequests = 4

    private struct Gap: Sendable {
        let noticed: Int64
        var asked: Int64?
        var requests = 0
    }

    private var missing: [Int64: Gap] = [:]
    /// How often a neighbour did not bring a slot in time and the helper was asked for it.
    private(set) var lateNeighbourSlots = 0
    public private(set) var newest: (sequence: Int64, captureReferenceNanos: Int64)?

    public init() {}

    public mutating func receive(sequence: Int64, captureReferenceNanos: Int64, atNanos now: Int64) {
        guard let last = newest?.sequence, sequence <= last else {
            if let last = newest?.sequence {
                for slot in max(last + 1, sequence - Self.horizonSlots + 1)..<sequence { missing[slot] = Gap(noticed: now) }
            }
            newest = (sequence, captureReferenceNanos)
            missing = missing.filter { sequence - $0.key < Self.horizonSlots }
            return
        }
        missing[sequence] = nil
    }

    /// The first slot worth sending again, or the next one to come.
    var firstWanted: Int64? { missing.keys.min() ?? newest.flatMap { $0.sequence == .max ? nil : $0.sequence + 1 } }

    func isMissing(_ sequence: Int64) -> Bool { missing[sequence] != nil }

    /// The next request due, as its first slot and a bitmap from it. Ask again until it returns nil. `fromNeighbour`
    /// tells which slots a neighbour is bringing.
    public mutating func request(
        atNanos now: Int64, roundTripNanos: Int64, fromNeighbour: (Int64) -> Bool = { _ in false }
    ) -> (firstSequence: Int64, missing: UInt64)? {
        let retry = max(Self.minRetryNanos, roundTripNanos + roundTripNanos / 2)
        let due = missing.filter { slot, gap in
            guard let asked = gap.asked else { return now - gap.noticed >= (fromNeighbour(slot) ? Self.neighbourNanos : Self.reorderNanos) }
            return gap.requests < Self.maxRequests && now - asked >= retry
        }.keys
        guard let first = due.min() else { return nil }
        var bitmap: UInt64 = 0
        for slot in due where slot - first < Self.requestSlots {
            bitmap |= 1 << UInt64(slot - first)
            if missing[slot]?.asked == nil, fromNeighbour(slot) { lateNeighbourSlots += 1 }
            missing[slot]?.asked = now
            missing[slot]?.requests += 1
        }
        return (first, bitmap)
    }

    /// When a slot's delivery is judged: the horizon after its capture, slots being 10 ms apart.
    public func deadlineNanos(sequence: Int64, clock: ClockEstimate?) -> Int64? {
        guard let clock, let newest else { return nil }
        let (slots, overflow) = (sequence - newest.sequence).multipliedReportingOverflow(by: DeliveryWindowEstimator.frameDurationNanos)
        let (after, afterOverflow) = slots.addingReportingOverflow(Self.horizonNanos)
        guard !overflow, !afterOverflow else { return nil }
        return differenceOfSums(newest.captureReferenceNanos, after, minus: clock.offsetNanos)
    }
}
