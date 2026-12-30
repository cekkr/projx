import Foundation

/// The output a slot is rendered for, read from its writer when the slot is decoded.
public struct ProgramOutputState: Sendable {
    public let clock: OutputClock
    /// The first frame the hardware can still take, whatever is queued for it.
    public let earliestWritableFrame: Int64
    /// From the hardware timestamp's output point to sound.
    public let acousticLatencyNanos: Int64

    public init(clock: OutputClock, earliestWritableFrame: Int64, acousticLatencyNanos: Int64) {
        self.clock = clock
        self.earliestWritableFrame = earliestWritableFrame
        self.acousticLatencyNanos = acousticLatencyNanos
    }

    /// From writing the first writable frame now to its sound: the output part of the window minimum (§10.2).
    public func latencyNanos(atLocalNanos localNanos: Int64) -> Int64? {
        guard let playing = clock.framePosition(atOrAfterLocalNanos: localNanos), acousticLatencyNanos >= 0 else { return nil }
        let frames = max(0, earliestWritableFrame - playing)
        guard frames <= Int64(ProgramPcmQueue.maxFrames) else { return nil }
        return frames * 1_000_000_000 / Int64(ProgramPcmFrame.sampleRate) + acousticLatencyNanos
    }
}

/// One speaker's playback of one stream epoch (`docs/PROTOCOL.md` §4.1): it receives datagrams, says which slot
/// to decode when, and turns the decoded slots into one continuous signal under the current plan. The worker owns
/// the decoder, the output writer and the clocks, and serializes every call.
public struct ProgramPlayer: Sendable {
    /// Slots are decoded this many output frames ahead of the hardware, so a new plan takes effect soon.
    static let decodeAheadFrames: Int64 = 2_400
    /// A missing packet is waited for until this many frames are left.
    static let repairAheadFrames: Int64 = 960
    /// Presentation instants beyond 73 years are not a clock's, and could overflow with a delay added.
    private static let maxInstantMagnitude: UInt64 = 1 << 61
    /// Slots to judge before a delivery measurement says anything.
    private static let judgedSlots = 100
    private static let slotNanos = DeliveryWindowEstimator.frameDurationNanos

    private struct Instant: Sendable {
        let sequence: Int64
        let nanos: Int64
    }

    public private(set) var receiver: ProgramReceiver
    public private(set) var plan: SpeakerPlan?
    private var mixer: ChannelMixer
    private var equalizer = BandEqualizer(.neutral(supportedBands: Array(repeating: true, count: FrequencyBands.count)))
    private var renderer = ProgramRenderer()
    /// The plan's delay on the PA's presentation timeline.
    private var delay: DelayTrajectory?
    /// PA presentation instants: of the last slot finished, and of the newest datagram.
    private var lastPresentation: Instant?
    private var newestPresentation: Instant?
    /// The last slot's appointment on the reference clock: its presentation plus the delay it was given.
    private var lastAppointment: Instant?
    private var contentRate = 1.0
    private var deliveryHasSettled = false

    private init(receiver: ProgramReceiver) {
        self.receiver = receiver
        mixer = ChannelMixer(layout: receiver.stream.layout)
    }

    public static func start(stream: ProgramStream, firstSequence: Int64) -> Self? {
        ProgramReceiver.start(stream: stream, firstSequence: firstSequence, renderLatencyNanos: BandEqualizer.latencyNanos)
            .map(Self.init)
    }

    /// Whether audio runs on the output timeline.
    public var isPlaying: Bool { renderer.isRunning }

    /// Content the renderer is ahead of its appointments, in frames.
    public var timingErrorFrames: Double { renderer.errorFrames }

    /// Follows the session's playable plan. While audio runs, delay, mix and band gains move to a new plan
    /// without a jump. Without a plan nothing plays: retire the writer and call `resetOutput`.
    public mutating func follow(_ next: SpeakerPlan?) {
        guard next != plan else { return }
        plan = next
        guard let next else { return }
        if renderer.isRunning, delay != nil, let now = lastPresentation {
            delay?.retarget(toDelayNanos: next.delayNanos, atNanos: now.nanos - receiver.leadNanos)
        } else {
            delay = DelayTrajectory(delayNanos: next.delayNanos, atNanos: 0)
        }
        mixer.retarget(next.channelMix)
        equalizer.retarget(next.bands)
    }

    /// Admits a datagram for playback, delivery measurement, or both.
    @discardableResult
    public mutating func offer(_ datagram: Data, arrivalLocalNanos: Int64, clockAtReceipt: ClockEstimate?) -> Bool {
        guard let packet = ProgramDatagram.parse(datagram), packet.epoch == receiver.stream.epoch,
              packet.presentationReferenceNanos.magnitude <= Self.maxInstantMagnitude else { return false }
        if packet.sequence >= newestPresentation?.sequence ?? 0 {
            newestPresentation = Instant(sequence: packet.sequence, nanos: packet.presentationReferenceNanos)
        }
        // A silent speaker decodes nothing. It keeps the newest slots, ready for a plan.
        if !renderer.isRunning, let next = receiver.nextPlayback?.sequence {
            let oldest = packet.sequence - Int64(ProgramFrameBuffer<ProgramDatagram>.capacity) + 1
            if oldest > next { receiver.skipPlayback(to: oldest) }
        }
        return receiver.offer(packet, arrivalLocalNanos: arrivalLocalNanos, clockAtReceipt: clockAtReceipt)
    }

    /// Closes delivery slots whose repair deadline passed (§10.2).
    @discardableResult
    public mutating func finalizeDueDeliverySlots(nowLocalNanos: Int64, repairDeadlineLocalNanos: (Int64) -> Int64?) -> Int {
        let finalized = receiver.finalizeDueDeliverySlots(nowLocalNanos: nowLocalNanos, repairDeadlineLocalNanos: repairDeadlineLocalNanos)
        if !deliveryHasSettled, receiver.deliveryBound().frameCount >= Self.judgedSlots {
            deliveryHasSettled = true
            receiver.forgetDelivery()
        }
        return finalized
    }

    /// How the last 30 s arrived (§10.2), once a second of slots has been judged. The first second is left out:
    /// it measures the app starting up, and would count against the speaker for as long as the window lasts.
    public var measuredDelivery: DeliveryBound? {
        guard deliveryHasSettled else { return nil }
        let bound = receiver.deliveryBound()
        return bound.frameCount >= Self.judgedSlots ? bound : nil
    }

    /// The window minimum to report (§10.2). `outputLatencyNanos` runs from the first writable frame to sound.
    /// A short disturbance does not cost the plan: its delay stands while 95 % of the frames still make it.
    public func minimumDelayNanos(outputLatencyNanos: Int64, decodeNanos: Int64, paOutputLatencyNanos: Int64) -> Int64 {
        guard decodeNanos >= 0, decodeNanos <= DeliveryWindowEstimator.maxDelayNanos else { return DeliveryWindowEstimator.maxDelayNanos }
        let decode = decodeNanos + ProgramRenderer.reachNanos
        let minimum = receiver.minimumDelayNanos(
            outputLatencyNanos: outputLatencyNanos, decodeNanos: decode, paOutputLatencyNanos: paOutputLatencyNanos
        )
        guard let plan, plan.delayNanos < minimum, receiver.deliversReliably(
            atDelayNanos: plan.delayNanos, outputLatencyNanos: outputLatencyNanos, decodeNanos: decode, paOutputLatencyNanos: paOutputLatencyNanos
        ) else { return minimum }
        return plan.delayNanos
    }

    /// The next slot once it is due: its packet has arrived, or it is too late to wait for one. Decode it and pass
    /// it to `finish` before asking again. A speaker that is not playing skips slots it can no longer play in time.
    public mutating func nextSlot(clock: ClockEstimate, output: ProgramOutputState, localNowNanos: Int64) -> ProgramDecodeSlot? {
        guard plan != nil, output.acousticLatencyNanos >= 0, output.clock.isCurrent(atLocalNanos: localNowNanos) else { return nil }
        while let next = receiver.nextPlayback {
            guard let presentation = next.packet?.presentationReferenceNanos ?? expectedPresentation(of: next.sequence),
                  let due = localInstant(presentation: presentation, clock: clock, output: output) else { return nil }
            let frame = output.clock.framePosition(atOrAfterLocalNanos: due)
            let late = due < localNowNanos || frame.map { $0 < output.earliestWritableFrame + Int64(ProgramRenderer.reachFrames) } ?? false
            if late, !renderer.isRunning, next.sequence < .max {
                receiver.skipPlayback(to: next.sequence + 1)
                continue
            }
            let ahead = next.packet == nil ? Self.repairAheadFrames : Self.decodeAheadFrames
            guard late || frame.map({ $0 - output.earliestWritableFrame <= ahead }) ?? false else { return nil }
            return receiver.beginDecode()
        }
        return nil
    }

    /// Renders a slot from its decoder's result. Nil for a slot this player did not hand out last.
    public mutating func finish(
        _ slot: ProgramDecodeSlot, _ decode: ProgramOpusDecode?, clock: ClockEstimate?, output: ProgramOutputState?, localNowNanos: Int64
    ) -> ProgramPcmDecision? {
        let presentation = slot.packet?.presentationReferenceNanos ?? expectedPresentation(of: slot.sequence)
        let delayNanos = presentation.flatMap(plannedDelay)
        let mixed = mixer.mix(sequence: slot.sequence, frame: decode?.decoded ?? decode?.concealment)
        guard let decision = receiver.finishDecodeForPcmOutput(
            slot, decoded: decode?.decoded == nil ? nil : mixed, concealment: decode?.decoded == nil ? mixed : nil,
            gapPresentationReferenceNanos: presentation, clock: clock, playableDelayNanos: plan == nil ? nil : delayNanos,
            acousticLatencyNanos: output?.acousticLatencyNanos ?? 0, localNowNanos: localNowNanos, outputClock: output?.clock,
            earliestWritableFrame: (output?.earliestWritableFrame ?? 0) + Int64(ProgramRenderer.reachFrames),
            outputSampleRate: ProgramPcmFrame.sampleRate
        ) else { return nil }
        guard !decision.clearQueuedAudio, let output else {
            resetOutput()
            return ProgramPcmDecision(write: nil, clearQueuedAudio: true)
        }
        if let presentation, let delayNanos { keepAppointment(of: slot.sequence, presentation: presentation, delayNanos: delayNanos) }

        // A slot without audio is silence on the same timeline, so filter and cursor run on.
        let samples = decision.write?.samples ?? []
        let missing = ProgramPcmFrame.framesPerSlot - samples.count
        let content = [Float](repeating: 0, count: missing) + samples.map(Float.init)
        let write = renderer.render(
            equalizer.process(content), startFrame: decision.write.map { $0.startFrame - Int64(missing) },
            contentRate: contentRate * output.clock.frameDuration, earliestWritableFrame: output.earliestWritableFrame
        )
        return ProgramPcmDecision(write: write, clearQueuedAudio: false)
    }

    /// Starts from silence on a new writer's timeline. Buffered packets and delivery measurements stay.
    public mutating func resetOutput() {
        receiver.resetPlayback()
        _ = mixer.mix(sequence: 0, frame: nil)
        equalizer.reset()
        renderer = ProgramRenderer()
        delay = plan.map { DelayTrajectory(delayNanos: $0.delayNanos, atNanos: 0) }
        lastAppointment = nil
        contentRate = 1
    }

    /// Slots are 10 ms apart on the PA's timeline, give or take its own look-ahead ramp.
    private func expectedPresentation(of sequence: Int64) -> Int64? {
        guard let known = lastPresentation ?? newestPresentation else { return nil }
        let (offset, overflow) = (sequence - known.sequence).multipliedReportingOverflow(by: Self.slotNanos)
        guard !overflow, offset.magnitude <= Self.maxInstantMagnitude else { return nil }
        let instant = known.nanos + offset
        return instant.magnitude <= Self.maxInstantMagnitude ? instant : nil
    }

    private func localInstant(presentation: Int64, clock: ClockEstimate, output: ProgramOutputState) -> Int64? {
        plannedDelay(presentation: presentation).flatMap {
            differenceOfSums(presentation - receiver.leadNanos, $0, minus: clock.offsetNanos, output.acousticLatencyNanos)
        }
    }

    /// The delay where a slot's output starts: the PA presents that part of the program the lead before the slot.
    private func plannedDelay(presentation: Int64) -> Int64? {
        delay?.delayNanos(atNanos: presentation - receiver.leadNanos)
    }

    /// The rate the appointments ask for, free of clock noise: content per time between the last two.
    private mutating func keepAppointment(of sequence: Int64, presentation: Int64, delayNanos: Int64) {
        lastPresentation = Instant(sequence: sequence, nanos: presentation)
        let appointment = Instant(sequence: sequence, nanos: presentation + delayNanos)
        if let last = lastAppointment, sequence > last.sequence, appointment.nanos > last.nanos {
            let content = Double(sequence - last.sequence) * Double(Self.slotNanos)
            contentRate = max(0.99, min(1.01, content / Double(appointment.nanos - last.nanos)))
        }
        lastAppointment = appointment
    }
}
