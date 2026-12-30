package com.projx.core

/** The output a slot is rendered for, read from its writer when the slot is decoded. */
class ProgramOutputState(
    val clock: OutputClock,
    /** The first frame the hardware can still take, whatever is queued for it. */
    val earliestWritableFrame: Long,
    /** From the hardware timestamp's output point to sound. */
    val acousticLatencyNanos: Long,
) {
    /** From writing the first writable frame now to its sound: the output part of the window minimum (§10.2). */
    fun latencyNanos(atLocalNanos: Long): Long? {
        val playing = clock.framePosition(atLocalNanos) ?: return null
        val frames = maxOf(0, earliestWritableFrame - playing)
        if (acousticLatencyNanos < 0 || frames > ProgramPcmQueue.MAX_FRAMES) return null
        return frames * 1_000_000_000 / ProgramPcmFrame.SAMPLE_RATE + acousticLatencyNanos
    }
}

/**
 * One speaker's playback of one stream epoch (`docs/PROTOCOL.md` §4.1): it receives datagrams, says which slot
 * to decode when, and turns the decoded slots into one continuous signal under the current plan. The worker owns
 * the decoder, the output writer and the clocks, and serializes every call.
 */
class ProgramPlayer private constructor(val receiver: ProgramReceiver) {
    private class Instant(val sequence: Long, val nanos: Long)

    var plan: SpeakerPlan? = null
        private set
    private val mixer = ChannelMixer(receiver.stream.layout)
    private val equalizer = BandEqualizer(BandControls.neutral(List(FrequencyBands.COUNT) { true }))
    private var renderer = ProgramRenderer()

    /** The plan's delay on the PA's presentation timeline. */
    private var delay: DelayTrajectory? = null

    /** PA presentation instants: of the last slot finished, and of the newest datagram. */
    private var lastPresentation: Instant? = null
    private var newestPresentation: Instant? = null

    /** The last slot's appointment on the reference clock: its presentation plus the delay it was given. */
    private var lastAppointment: Instant? = null
    private var contentRate = 1.0
    private var deliveryHasSettled = false

    /** Whether audio runs on the output timeline. */
    val isPlaying: Boolean get() = renderer.isRunning

    /** Content the renderer is ahead of its appointments, in frames. */
    val timingErrorFrames: Double get() = renderer.errorFrames

    /**
     * Follows the session's playable plan. While audio runs, delay, mix and band gains move to a new plan
     * without a jump. Without a plan nothing plays: retire the writer and call [resetOutput].
     */
    fun follow(next: SpeakerPlan?) {
        if (next == plan) return
        plan = next
        if (next == null) return
        val trajectory = delay
        val now = lastPresentation
        if (renderer.isRunning && trajectory != null && now != null) {
            trajectory.retarget(toDelayNanos = next.delayNanos, atNanos = now.nanos - receiver.leadNanos)
        } else {
            delay = DelayTrajectory(delayNanos = next.delayNanos, atNanos = 0)
        }
        mixer.retarget(next.channelMix)
        equalizer.retarget(next.bands)
    }

    /** Admits a datagram for playback, delivery measurement, or both. */
    fun offer(datagram: ByteArray, arrivalLocalNanos: Long, clockAtReceipt: ClockEstimate?): Boolean {
        val packet = ProgramDatagram.parse(datagram) ?: return false
        if (packet.epoch != receiver.stream.epoch || packet.presentationReferenceNanos !in INSTANTS) return false
        if (packet.sequence >= (newestPresentation?.sequence ?: 0)) {
            newestPresentation = Instant(packet.sequence, packet.presentationReferenceNanos)
        }
        // A silent speaker decodes nothing. It keeps the newest slots, ready for a plan.
        val next = receiver.nextPlaybackSequence
        if (!renderer.isRunning && next != null) {
            val oldest = packet.sequence - ProgramFrameBuffer.CAPACITY + 1
            if (oldest > next) receiver.skipPlayback(to = oldest)
        }
        return receiver.offer(packet, arrivalLocalNanos, clockAtReceipt)
    }

    /** Closes delivery slots whose repair deadline passed (§10.2). */
    fun finalizeDueDeliverySlots(nowLocalNanos: Long, repairDeadlineLocalNanos: (Long) -> Long?): Int {
        val finalized = receiver.finalizeDueDeliverySlots(nowLocalNanos, repairDeadlineLocalNanos)
        if (!deliveryHasSettled && receiver.deliveryBound().frameCount >= JUDGED_SLOTS) {
            deliveryHasSettled = true
            receiver.forgetDelivery()
        }
        return finalized
    }

    /**
     * How the last 30 s arrived (§10.2), once a second of slots has been judged. The first second is left out:
     * it measures the app starting up, and would count against the speaker for as long as the window lasts.
     */
    val measuredDelivery: DeliveryBound?
        get() = if (deliveryHasSettled) receiver.deliveryBound().takeIf { it.frameCount >= JUDGED_SLOTS } else null

    /**
     * The window minimum to report (§10.2). [outputLatencyNanos] runs from the first writable frame to sound.
     * A short disturbance does not cost the plan: its delay stands while 95 % of the frames still make it.
     */
    fun minimumDelayNanos(outputLatencyNanos: Long, decodeNanos: Long, paOutputLatencyNanos: Long): Long {
        if (decodeNanos !in 0..DeliveryWindowEstimator.MAX_DELAY_NANOS) return DeliveryWindowEstimator.MAX_DELAY_NANOS
        val decode = decodeNanos + ProgramRenderer.REACH_NANOS
        val minimum = receiver.minimumDelayNanos(outputLatencyNanos, decode, paOutputLatencyNanos)
        val planned = plan?.delayNanos ?: return minimum
        val holds = planned < minimum && receiver.deliversReliably(planned, outputLatencyNanos, decode, paOutputLatencyNanos)
        return if (holds) planned else minimum
    }

    /**
     * The next slot once it is due: its packet has arrived, or it is too late to wait for one. Decode it and pass
     * it to [finish] before asking again. A speaker that is not playing skips slots it can no longer play in time.
     */
    fun nextSlot(clock: ClockEstimate, output: ProgramOutputState, localNowNanos: Long): ProgramDecodeSlot? {
        if (plan == null || output.acousticLatencyNanos < 0 || !output.clock.isCurrent(localNowNanos)) return null
        while (true) {
            val sequence = receiver.nextPlaybackSequence ?: return null
            val packet = receiver.nextPlaybackPacket
            val presentation = packet?.presentationReferenceNanos ?: expectedPresentation(sequence) ?: return null
            val due = localInstant(presentation, clock, output) ?: return null
            val frame = output.clock.framePosition(due)
            val late = due < localNowNanos ||
                (frame != null && frame < output.earliestWritableFrame + ProgramRenderer.REACH_FRAMES)
            if (late && !renderer.isRunning && sequence < Long.MAX_VALUE) {
                receiver.skipPlayback(to = sequence + 1)
                continue
            }
            val ahead = if (packet == null) REPAIR_AHEAD_FRAMES else DECODE_AHEAD_FRAMES
            if (!late && (frame == null || frame - output.earliestWritableFrame > ahead)) return null
            return receiver.beginDecode()
        }
    }

    /** Renders a slot from its decoder's result. Null for a slot this player did not hand out last. */
    fun finish(
        slot: ProgramDecodeSlot, decode: ProgramOpusDecode?, clock: ClockEstimate?, output: ProgramOutputState?, localNowNanos: Long,
    ): ProgramPcmDecision? {
        val presentation = slot.packet?.presentationReferenceNanos ?: expectedPresentation(slot.sequence)
        val delayNanos = presentation?.let(::plannedDelay)
        val decoded = decode?.decoded
        val mixed = mixer.mix(slot.sequence, decoded ?: decode?.concealment)
        val decision = receiver.finishDecodeForPcmOutput(
            slot, decoded = mixed.takeIf { decoded != null }, concealment = mixed.takeIf { decoded == null },
            gapPresentationReferenceNanos = presentation, clock = clock, playableDelayNanos = delayNanos.takeIf { plan != null },
            acousticLatencyNanos = output?.acousticLatencyNanos ?: 0, localNowNanos = localNowNanos, outputClock = output?.clock,
            earliestWritableFrame = (output?.earliestWritableFrame ?: 0) + ProgramRenderer.REACH_FRAMES,
            outputSampleRate = ProgramPcmFrame.SAMPLE_RATE,
        ) ?: return null
        if (decision.clearQueuedAudio || output == null) {
            resetOutput()
            return ProgramPcmDecision(null, clearQueuedAudio = true)
        }
        if (presentation != null && delayNanos != null) keepAppointment(slot.sequence, presentation, delayNanos)

        // A slot without audio is silence on the same timeline, so filter and cursor run on.
        val samples = decision.write?.samples ?: ShortArray(0)
        val missing = ProgramPcmFrame.FRAMES_PER_SLOT - samples.size
        val content = FloatArray(ProgramPcmFrame.FRAMES_PER_SLOT) { if (it < missing) 0f else samples[it - missing].toFloat() }
        val write = renderer.render(
            equalizer.process(content), startFrame = decision.write?.let { it.startFrame - missing },
            contentRate = contentRate * output.clock.frameDuration, earliestWritableFrame = output.earliestWritableFrame,
        )
        return ProgramPcmDecision(write, clearQueuedAudio = false)
    }

    /** Starts from silence on a new writer's timeline. Buffered packets and delivery measurements stay. */
    fun resetOutput() {
        receiver.resetPlayback()
        mixer.mix(0, null)
        equalizer.reset()
        renderer = ProgramRenderer()
        delay = plan?.let { DelayTrajectory(delayNanos = it.delayNanos, atNanos = 0) }
        lastAppointment = null
        contentRate = 1.0
    }

    /** Slots are 10 ms apart on the PA's timeline, give or take its own look-ahead ramp. */
    private fun expectedPresentation(sequence: Long): Long? {
        val known = lastPresentation ?: newestPresentation ?: return null
        val slots = sequence - known.sequence
        if (slots !in -MAX_SLOT_DISTANCE..MAX_SLOT_DISTANCE) return null
        return (known.nanos + slots * DeliveryWindowEstimator.FRAME_DURATION_NANOS).takeIf { it in INSTANTS }
    }

    private fun localInstant(presentation: Long, clock: ClockEstimate, output: ProgramOutputState): Long? =
        plannedDelay(presentation)?.let {
            differenceOfSums(presentation - receiver.leadNanos, it, clock.offsetNanos, output.acousticLatencyNanos)
        }

    /** The delay where a slot's output starts: the PA presents that part of the program the lead before the slot. */
    private fun plannedDelay(presentation: Long): Long? = delay?.delayNanos(presentation - receiver.leadNanos)

    /** The rate the appointments ask for, free of clock noise: content per time between the last two. */
    private fun keepAppointment(sequence: Long, presentation: Long, delayNanos: Long) {
        lastPresentation = Instant(sequence, presentation)
        val appointment = Instant(sequence, presentation + delayNanos)
        val last = lastAppointment
        if (last != null && sequence > last.sequence && appointment.nanos > last.nanos) {
            val content = (sequence - last.sequence).toDouble() * DeliveryWindowEstimator.FRAME_DURATION_NANOS.toDouble()
            contentRate = (content / (appointment.nanos - last.nanos).toDouble()).coerceIn(0.99, 1.01)
        }
        lastAppointment = appointment
    }

    companion object {
        /** Slots are decoded this many output frames ahead of the hardware, so a new plan takes effect soon. */
        internal const val DECODE_AHEAD_FRAMES = 2_400L

        /** A missing packet is waited for until this many frames are left. */
        internal const val REPAIR_AHEAD_FRAMES = 960L

        /** Slots to judge before a delivery measurement says anything. */
        private const val JUDGED_SLOTS = 100

        /** Presentation instants beyond 73 years are not a clock's, and could overflow with a delay added. */
        private const val MAX_INSTANT = 1L shl 61
        private val INSTANTS = -MAX_INSTANT..MAX_INSTANT
        private const val MAX_SLOT_DISTANCE = MAX_INSTANT / DeliveryWindowEstimator.FRAME_DURATION_NANOS

        fun start(stream: ProgramStream, firstSequence: Long): ProgramPlayer? =
            ProgramReceiver.start(stream, firstSequence, renderLatencyNanos = BandEqualizer.LATENCY_NANOS)?.let(::ProgramPlayer)
    }
}
