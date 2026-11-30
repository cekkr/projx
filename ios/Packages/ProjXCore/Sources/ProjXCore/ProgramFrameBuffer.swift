/// Bounded, first-copy packet ordering for one 10 ms program stream epoch.
/// The receiver owns the decode schedule and consumes a slot when its decode decision is due.
public struct ProgramFrameBuffer<Packet: Sendable>: Sendable {
    public static var capacity: Int {
        Int(DeliveryWindowEstimator.maxDelayNanos / DeliveryWindowEstimator.frameDurationNanos)
    }

    private var slots: [Packet?]
    public private(set) var nextSequence: Int64?

    private init(firstSequence: Int64) {
        slots = [Packet?](repeating: nil, count: Self.capacity)
        nextSequence = firstSequence
    }

    public static func start(firstSequence: Int64) -> Self? {
        firstSequence >= 0 ? Self(firstSequence: firstSequence) : nil
    }

    /// Keeps the first copy of a slot within the current window.
    @discardableResult
    public mutating func offer(sequence: Int64, packet: Packet) -> Bool {
        guard let nextSequence, sequence >= nextSequence, sequence - nextSequence < Int64(Self.capacity) else {
            return false
        }
        let index = Int(sequence % Int64(Self.capacity))
        guard slots[index] == nil else { return false }
        slots[index] = packet
        return true
    }

    /// Consumes a slot even if its packet is missing. The cursor ends after the last signed sequence.
    public mutating func takeNext() -> Packet? {
        guard let sequence = nextSequence else { return nil }
        let index = Int(sequence % Int64(Self.capacity))
        let packet = slots[index]
        slots[index] = nil
        nextSequence = sequence == .max ? nil : sequence + 1
        return packet
    }
}
