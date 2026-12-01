import Foundation

/// A pending decode operation. A missing slot has a sequence and no packet.
public final class ProgramDecodeSlot: Sendable {
    public let sequence: Int64
    public let packet: ProgramDatagram?

    fileprivate init(sequence: Int64, packet: ProgramDatagram?) {
        self.sequence = sequence
        self.packet = packet
    }
}

public struct ProgramPlaybackDecision: Sendable, Equatable {
    public let action: PlaybackGapAction
    /// Only present when the decoded program frame can be submitted on time.
    public let submitTimeNanos: Int64?
}

/// Transport-neutral receiver for one announced epoch. Drive it from a serialized control or decode path.
public struct ProgramReceiver: Sendable {
    private enum DeliveryReceipt: Sendable {
        case unmeasured
        case measured(Int64)
    }

    public let stream: ProgramStream
    private var playback: ProgramDatagramBuffer
    private var receipts: ProgramFrameBuffer<DeliveryReceipt>
    private var estimator = DeliveryWindowEstimator()
    private var gaps = PlaybackGapTracker()
    private var pendingDecode: ProgramDecodeSlot?

    public var nextDeliverySequence: Int64? { receipts.nextSequence }

    private init(stream: ProgramStream, playback: ProgramDatagramBuffer, receipts: ProgramFrameBuffer<DeliveryReceipt>) {
        self.stream = stream
        self.playback = playback
        self.receipts = receipts
    }

    public static func start(stream: ProgramStream, firstSequence: Int64) -> Self? {
        guard let playback = stream.makeBuffer(startingAt: firstSequence),
              let receipts = ProgramFrameBuffer<DeliveryReceipt>.start(firstSequence: firstSequence)
        else { return nil }
        return Self(stream: stream, playback: playback, receipts: receipts)
    }

    /// Admits a datagram to either window. Only a measurable copy can replace an unmeasured receipt.
    @discardableResult
    public mutating func offer(_ datagram: Data, arrivalLocalNanos: Int64, clockAtReceipt: ClockEstimate?) -> Bool {
        guard let packet = ProgramDatagram.parse(datagram), packet.epoch == stream.epoch else { return false }
        let buffered = playback.offer(packet)
        let availability = DeliveryWindowEstimator.availabilityNanos(
            captureReferenceNanos: packet.captureReferenceNanos, arrivalLocalNanos: arrivalLocalNanos, clock: clockAtReceipt
        )
        let recorded = receipts.offer(sequence: packet.sequence, packet: availability.map(DeliveryReceipt.measured) ?? .unmeasured) {
            if case .unmeasured = $0 { return availability != nil }
            return false
        }
        return buffered || recorded
    }

    /// Finalizes the expected slot after repair. Repeated, out-of-order and unmeasured slots stay unchanged.
    @discardableResult
    public mutating func finalizeDeliverySlot(sequence: Int64) -> Bool {
        guard sequence == receipts.nextSequence else { return false }
        let availability: Int64?
        switch receipts.peekNext() {
        case .unmeasured: return false
        case .measured(let nanos): availability = nanos
        case nil: availability = nil
        }
        guard estimator.finalizeFrame(sequence: sequence, availabilityNanos: availability) else { return false }
        _ = receipts.takeNext()
        return true
    }

    /// Discards receipt timing after a clock reset or when retiring an unmeasurable slot.
    @discardableResult
    public mutating func restartDelivery(startingAt sequence: Int64) -> Bool {
        guard let nextDeliverySequence, sequence >= nextDeliverySequence,
              let buffer = ProgramFrameBuffer<DeliveryReceipt>.start(firstSequence: sequence)
        else { return false }
        receipts = buffer
        estimator = DeliveryWindowEstimator()
        return true
    }

    public func deliveryBound() -> DeliveryBound { estimator.estimate() }

    public mutating func beginDecode() -> ProgramDecodeSlot? {
        guard pendingDecode == nil, let sequence = playback.nextSequence else { return nil }
        let slot = ProgramDecodeSlot(sequence: sequence, packet: playback.takeNext())
        pendingDecode = slot
        return slot
    }

    /// Pass the realized delay only when the control session permits playback.
    public mutating func finishDecode(
        _ slot: ProgramDecodeSlot, decoded: Bool, clock: ClockEstimate?, playableDelayNanos: Int64?,
        outputLatencyNanos: Int64, earliestSubmitNanos: Int64
    ) -> ProgramPlaybackDecision? {
        guard pendingDecode === slot else { return nil }
        pendingDecode = nil
        guard let clock, let delay = playableDelayNanos, delay >= 0, outputLatencyNanos >= 0 else {
            gaps = PlaybackGapTracker()
            return ProgramPlaybackDecision(action: .silence, submitTimeNanos: nil)
        }
        let deadline = decoded ? slot.packet.flatMap {
            PlaybackSchedule.frameSubmitTimeNanos(
                hostStartNanos: $0.presentationReferenceNanos, clock: clock, compensationDelayNanos: delay,
                outputLatencyNanos: outputLatencyNanos, earliestSubmitNanos: earliestSubmitNanos
            )
        } : nil
        return ProgramPlaybackDecision(action: gaps.advance(frameReady: deadline != nil), submitTimeNanos: deadline)
    }
}
