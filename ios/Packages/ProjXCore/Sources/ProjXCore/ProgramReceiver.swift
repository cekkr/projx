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
    private struct DeliveryMeasurement: Sendable {
        let arrivalLocalNanos: Int64
        let availabilityNanos: Int64
    }

    private struct DeliveryReceipt: Sendable {
        let firstArrivalLocalNanos: Int64
        let measurement: DeliveryMeasurement?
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
        let previous = receipts.packet(at: packet.sequence)
        if previous?.measurement != nil { return buffered }
        let availability = DeliveryWindowEstimator.availabilityNanos(
            captureReferenceNanos: packet.captureReferenceNanos, arrivalLocalNanos: arrivalLocalNanos, clock: clockAtReceipt
        )
        let receipt = DeliveryReceipt(
            firstArrivalLocalNanos: previous?.firstArrivalLocalNanos ?? arrivalLocalNanos,
            measurement: availability.map { DeliveryMeasurement(arrivalLocalNanos: arrivalLocalNanos, availabilityNanos: $0) }
        )
        let recorded = receipts.offer(sequence: packet.sequence, packet: receipt, replacingIf: { _ in availability != nil })
        return buffered || recorded
    }

    /// Finalizes the expected slot after repair. Repeated, out-of-order and unmeasured slots stay unchanged.
    @discardableResult
    public mutating func finalizeDeliverySlot(sequence: Int64) -> Bool {
        finalizeDeliverySlot(sequence: sequence, receivedByLocalNanos: .max)
    }

    /// Closes up to one receipt window of due slots in sequence order. Supply deadlines
    /// on the receipt clock, and offer queued receipts through now before calling.
    @discardableResult
    public mutating func finalizeDueDeliverySlots(
        nowLocalNanos: Int64, repairDeadlineLocalNanos: (Int64) -> Int64?
    ) -> Int {
        var finalized = 0
        while finalized < ProgramFrameBuffer<DeliveryReceipt>.capacity,
              let sequence = receipts.nextSequence,
              let deadline = repairDeadlineLocalNanos(sequence), deadline <= nowLocalNanos,
              finalizeDeliverySlot(sequence: sequence, receivedByLocalNanos: deadline) {
            finalized += 1
        }
        return finalized
    }

    private mutating func finalizeDeliverySlot(sequence: Int64, receivedByLocalNanos deadline: Int64) -> Bool {
        guard sequence == receipts.nextSequence else { return false }
        var availability: Int64?
        if let receipt = receipts.peekNext(), receipt.firstArrivalLocalNanos <= deadline {
            guard let measurement = receipt.measurement, measurement.arrivalLocalNanos <= deadline else { return false }
            availability = measurement.availabilityNanos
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

    /// The window minimum to report (§10.2), with the announced codec delay counted as decoding time.
    public func minimumDelayNanos(outputLatencyNanos: Int64, decodeNanos: Int64, paOutputLatencyNanos: Int64) -> Int64 {
        guard decodeNanos >= 0 else { return DeliveryWindowEstimator.maxDelayNanos }
        let (decode, overflow) = decodeNanos.addingReportingOverflow(stream.codecDelayNanos)
        return overflow ? DeliveryWindowEstimator.maxDelayNanos : deliveryBound().minimumDelayNanos(
            outputLatencyNanos: outputLatencyNanos, decodeNanos: decode, paOutputLatencyNanos: paOutputLatencyNanos
        )
    }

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
        // The decoded frame starts the codec delay before its slot's PA presentation instant.
        let deadline = decoded ? slot.packet.flatMap { packet -> Int64? in
            let (start, overflow) = packet.presentationReferenceNanos.subtractingReportingOverflow(stream.codecDelayNanos)
            guard !overflow else { return nil }
            return PlaybackSchedule.frameSubmitTimeNanos(
                hostStartNanos: start, clock: clock, compensationDelayNanos: delay,
                outputLatencyNanos: outputLatencyNanos, earliestSubmitNanos: earliestSubmitNanos
            )
        } : nil
        return ProgramPlaybackDecision(action: gaps.advance(frameReady: deadline != nil), submitTimeNanos: deadline)
    }
}
