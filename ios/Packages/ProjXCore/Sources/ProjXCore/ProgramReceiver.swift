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

public struct ProgramOutputDecision: Sendable, Equatable {
    public let action: PlaybackGapAction
    /// Hardware position of the untrimmed decoded slot, when it can be written on time.
    public let outputFramePosition: Int64?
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

    private struct DecodeDecision {
        let action: PlaybackGapAction
        var position: Int64? = nil
        var gapPosition: Int64? = nil
        var clearQueuedAudio = false
    }

    public let stream: ProgramStream
    /// How long before its slot's PA presentation instant a decoded frame is due: the codec delay, the channel
    /// mixer's hold, and the latency of what the engine renders it through (§9.7).
    let leadNanos: Int64
    private var playback: ProgramDatagramBuffer
    private var receipts: ProgramFrameBuffer<DeliveryReceipt>
    private var estimator = DeliveryWindowEstimator()
    private var gaps = PlaybackGapTracker()
    private var pcmOutput = ProgramPcmOutput()
    private var pendingDecode: ProgramDecodeSlot?

    public var nextDeliverySequence: Int64? { receipts.nextSequence }

    private init(
        stream: ProgramStream, leadNanos: Int64, playback: ProgramDatagramBuffer, receipts: ProgramFrameBuffer<DeliveryReceipt>
    ) {
        self.stream = stream
        self.leadNanos = leadNanos
        self.playback = playback
        self.receipts = receipts
    }

    /// `renderLatencyNanos` is the engine's own latency between a decoded frame and its output frame.
    public static func start(stream: ProgramStream, firstSequence: Int64, renderLatencyNanos: Int64 = 0) -> Self? {
        guard (0...DeliveryWindowEstimator.maxDelayNanos).contains(renderLatencyNanos),
              let playback = stream.makeBuffer(startingAt: firstSequence),
              let receipts = ProgramFrameBuffer<DeliveryReceipt>.start(firstSequence: firstSequence)
        else { return nil }
        return Self(stream: stream, leadNanos: stream.decodeLeadNanos + renderLatencyNanos, playback: playback, receipts: receipts)
    }

    /// Admits a datagram to either window. Only a measurable copy can replace an unmeasured receipt.
    @discardableResult
    public mutating func offer(_ datagram: Data, arrivalLocalNanos: Int64, clockAtReceipt: ClockEstimate?) -> Bool {
        guard let packet = ProgramDatagram.parse(datagram) else { return false }
        return offer(packet, arrivalLocalNanos: arrivalLocalNanos, clockAtReceipt: clockAtReceipt)
    }

    mutating func offer(_ packet: ProgramDatagram, arrivalLocalNanos: Int64, clockAtReceipt: ClockEstimate?) -> Bool {
        guard packet.epoch == stream.epoch else { return false }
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

    /// Empties the window. Frames already received still count once their slots are judged.
    mutating func forgetDelivery() { estimator = DeliveryWindowEstimator() }

    public func deliveryBound() -> DeliveryBound { estimator.estimate() }

    /// Whether at most 5 % of the last frames would miss their appointments at this delay (§10.2).
    func deliversReliably(atDelayNanos delay: Int64, outputLatencyNanos: Int64, decodeNanos: Int64, paOutputLatencyNanos: Int64) -> Bool {
        let seconds = 0...DeliveryWindowEstimator.maxDelayNanos
        guard [delay, outputLatencyNanos, decodeNanos, paOutputLatencyNanos].allSatisfy(seconds.contains) else { return false }
        return estimator.isReliable(withinNanos: delay + paOutputLatencyNanos - outputLatencyNanos - decodeNanos - leadNanos)
    }

    /// The window minimum to report (§10.2), with the frames' lead counted as decoding time.
    public func minimumDelayNanos(outputLatencyNanos: Int64, decodeNanos: Int64, paOutputLatencyNanos: Int64) -> Int64 {
        guard decodeNanos >= 0 else { return DeliveryWindowEstimator.maxDelayNanos }
        let (decode, overflow) = decodeNanos.addingReportingOverflow(leadNanos)
        return overflow ? DeliveryWindowEstimator.maxDelayNanos : deliveryBound().minimumDelayNanos(
            outputLatencyNanos: outputLatencyNanos, decodeNanos: decode, paOutputLatencyNanos: paOutputLatencyNanos
        )
    }

    /// The next slot to decode, and its packet once one arrived.
    var nextPlayback: (sequence: Int64, packet: ProgramDatagram?)? {
        guard pendingDecode == nil else { return nil }
        return playback.nextSequence.map { ($0, playback.peekNext()) }
    }

    /// Retires slots that will not be decoded. What follows starts from silence.
    mutating func skipPlayback(to sequence: Int64) {
        if playback.advance(to: sequence) { resetPlayback() }
    }

    public mutating func beginDecode() -> ProgramDecodeSlot? {
        guard pendingDecode == nil, let sequence = playback.nextSequence else { return nil }
        let slot = ProgramDecodeSlot(sequence: sequence, packet: playback.takeNext())
        pendingDecode = slot
        return slot
    }

    /// Start silent after an output reset. A slot already passed to the decoder remains consumed.
    public mutating func resetPlayback() {
        pendingDecode = nil
        gaps = PlaybackGapTracker()
        pcmOutput = ProgramPcmOutput()
    }

    /// Pass the realized delay only when the control session permits playback.
    public mutating func finishDecode(
        _ slot: ProgramDecodeSlot, decoded: Bool, clock: ClockEstimate?, playableDelayNanos: Int64?,
        outputLatencyNanos: Int64, earliestSubmitNanos: Int64
    ) -> ProgramPlaybackDecision? {
        guard let decision = completeDecode(
            slot, decoded: decoded, clock: clock, playableDelayNanos: playableDelayNanos,
            outputAvailable: outputLatencyNanos >= 0,
            schedule: { start, clock, delay in
                PlaybackSchedule.frameSubmitTimeNanos(
                    hostStartNanos: start, clock: clock, compensationDelayNanos: delay,
                    outputLatencyNanos: outputLatencyNanos, earliestSubmitNanos: earliestSubmitNanos
                )
            }
        ) else { return nil }
        return ProgramPlaybackDecision(action: decision.action, submitTimeNanos: decision.position)
    }

    /// Finish a decode for a frame-addressed output, using the current route's writable position.
    public mutating func finishDecodeForOutput(
        _ slot: ProgramDecodeSlot, decoded: Bool, clock: ClockEstimate?, playableDelayNanos: Int64?,
        acousticLatencyNanos: Int64, localNowNanos: Int64, outputClock: OutputClock?, earliestWritableFrame: Int64
    ) -> ProgramOutputDecision? {
        guard let decision = completeDecodeForOutput(
            slot, decoded: decoded, gapPresentationReferenceNanos: nil, clock: clock, playableDelayNanos: playableDelayNanos,
            acousticLatencyNanos: acousticLatencyNanos, localNowNanos: localNowNanos,
            outputClock: outputClock, earliestWritableFrame: earliestWritableFrame
        ) else { return nil }
        return ProgramOutputDecision(action: decision.action, outputFramePosition: decision.position)
    }

    /// Prepares a write on the output timeline from mono PCM (`ChannelMixer`'s output). A missing packet needs a verified slot appointment for concealment.
    public mutating func finishDecodeForPcmOutput(
        _ slot: ProgramDecodeSlot, decoded: ProgramPcmFrame?, concealment: ProgramPcmFrame? = nil,
        gapPresentationReferenceNanos: Int64? = nil, clock: ClockEstimate?, playableDelayNanos: Int64?,
        acousticLatencyNanos: Int64, localNowNanos: Int64, outputClock: OutputClock?, earliestWritableFrame: Int64,
        outputSampleRate: Int
    ) -> ProgramPcmDecision? {
        guard let decision = completeDecodeForOutput(
            slot, decoded: decoded != nil, gapPresentationReferenceNanos: gapPresentationReferenceNanos,
            clock: clock, playableDelayNanos: playableDelayNanos, acousticLatencyNanos: acousticLatencyNanos,
            localNowNanos: localNowNanos, outputClock: outputSampleRate == ProgramPcmFrame.sampleRate ? outputClock : nil,
            earliestWritableFrame: earliestWritableFrame
        ) else { return nil }
        return pcmOutput.prepare(
            action: decision.action, frame: decision.position == nil ? concealment : decoded,
            position: decision.position ?? decision.gapPosition, clearQueuedAudio: decision.clearQueuedAudio
        )
    }

    private mutating func completeDecodeForOutput(
        _ slot: ProgramDecodeSlot, decoded: Bool, gapPresentationReferenceNanos: Int64?,
        clock: ClockEstimate?, playableDelayNanos: Int64?, acousticLatencyNanos: Int64, localNowNanos: Int64,
        outputClock: OutputClock?, earliestWritableFrame: Int64
    ) -> DecodeDecision? {
        let outputAvailable = acousticLatencyNanos >= 0 && earliestWritableFrame >= 0
            && outputClock?.isCurrent(atLocalNanos: localNowNanos) == true
        return completeDecode(
            slot, decoded: decoded, clock: clock, playableDelayNanos: playableDelayNanos,
            outputAvailable: outputAvailable, gapPresentationReferenceNanos: gapPresentationReferenceNanos,
            schedule: { start, clock, delay in
                PlaybackSchedule.frameOutputPosition(
                    hostStartNanos: start, clock: clock, compensationDelayNanos: delay,
                    acousticLatencyNanos: acousticLatencyNanos, localNowNanos: localNowNanos,
                    outputClock: outputClock, earliestWritableFrame: earliestWritableFrame
                )
            }
        )
    }

    private mutating func completeDecode(
        _ slot: ProgramDecodeSlot, decoded: Bool, clock: ClockEstimate?, playableDelayNanos: Int64?, outputAvailable: Bool,
        gapPresentationReferenceNanos: Int64? = nil, schedule: (Int64, ClockEstimate, Int64) -> Int64?
    ) -> DecodeDecision? {
        guard pendingDecode === slot else { return nil }
        pendingDecode = nil
        guard let clock, let delay = playableDelayNanos, delay >= 0, outputAvailable else {
            gaps = PlaybackGapTracker()
            return DecodeDecision(action: .silence, clearQueuedAudio: true)
        }
        let position = decoded ? slot.packet.flatMap { project($0.presentationReferenceNanos) } : nil
        let action = gaps.advance(frameReady: position != nil)
        let gapPosition = action == .conceal || action == .fadeOut
            ? (slot.packet?.presentationReferenceNanos ?? gapPresentationReferenceNanos).flatMap(project) : nil
        return DecodeDecision(action: action, position: position, gapPosition: gapPosition)

        func project(_ presentation: Int64) -> Int64? {
            let (start, overflow) = presentation.subtractingReportingOverflow(leadNanos)
            return overflow ? nil : schedule(start, clock, delay)
        }
    }
}
