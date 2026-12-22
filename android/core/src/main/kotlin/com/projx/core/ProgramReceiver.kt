package com.projx.core

/** A pending decode operation. A missing slot has a sequence and no packet. */
class ProgramDecodeSlot internal constructor(val sequence: Long, val packet: ProgramDatagram?)

class ProgramPlaybackDecision internal constructor(
    val action: PlaybackGapAction,
    /** Only present when the decoded program frame can be submitted on time. */
    val submitTimeNanos: Long?,
)

class ProgramOutputDecision internal constructor(
    val action: PlaybackGapAction,
    /** Hardware position of the untrimmed decoded slot, when it can be written on time. */
    val outputFramePosition: Long?,
)

/** Transport-neutral receiver for one announced epoch. Drive it from a serialized control or decode path. */
class ProgramReceiver private constructor(
    val stream: ProgramStream,
    private val playback: ProgramDatagramBuffer,
    private var receipts: ProgramFrameBuffer<DeliveryReceipt>,
) {
    private class DeliveryMeasurement(val arrivalLocalNanos: Long, val availabilityNanos: Long)
    private class DeliveryReceipt(val firstArrivalLocalNanos: Long, val measurement: DeliveryMeasurement?)
    private class DecodeDecision(
        val action: PlaybackGapAction,
        val position: Long? = null,
        val gapPosition: Long? = null,
        val clearQueuedAudio: Boolean = false,
    )

    private var estimator = DeliveryWindowEstimator()
    private var gaps = PlaybackGapTracker()
    private var pcmOutput = ProgramPcmOutput()
    private var pendingDecode: ProgramDecodeSlot? = null

    val nextDeliverySequence get() = receipts.nextSequence

    /** Admits a datagram to either window. Only a measurable copy can replace an unmeasured receipt. */
    fun offer(datagram: ByteArray, arrivalLocalNanos: Long, clockAtReceipt: ClockEstimate?): Boolean {
        val packet = ProgramDatagram.parse(datagram) ?: return false
        if (packet.epoch != stream.epoch) return false
        val buffered = playback.offer(packet)
        val previous = receipts.packet(at = packet.sequence)
        if (previous?.measurement != null) return buffered
        val availability = DeliveryWindowEstimator.availabilityNanos(packet.captureReferenceNanos, arrivalLocalNanos, clockAtReceipt)
        val receipt = DeliveryReceipt(
            firstArrivalLocalNanos = previous?.firstArrivalLocalNanos ?: arrivalLocalNanos,
            measurement = availability?.let { DeliveryMeasurement(arrivalLocalNanos, it) },
        )
        val recorded = receipts.offer(packet.sequence, receipt) { availability != null }
        return buffered || recorded
    }

    /** Finalizes the expected slot after repair. Repeated, out-of-order and unmeasured slots stay unchanged. */
    fun finalizeDeliverySlot(sequence: Long): Boolean = finalizeDeliverySlot(sequence, receivedByLocalNanos = Long.MAX_VALUE)

    /**
     * Closes up to one receipt window of due slots in sequence order. Supply deadlines
     * on the receipt clock, and offer queued receipts through now before calling.
     */
    fun finalizeDueDeliverySlots(nowLocalNanos: Long, repairDeadlineLocalNanos: (Long) -> Long?): Int {
        var finalized = 0
        while (finalized < ProgramFrameBuffer.CAPACITY) {
            val sequence = receipts.nextSequence ?: break
            val deadline = repairDeadlineLocalNanos(sequence) ?: break
            if (deadline > nowLocalNanos || !finalizeDeliverySlot(sequence, receivedByLocalNanos = deadline)) break
            finalized++
        }
        return finalized
    }

    private fun finalizeDeliverySlot(sequence: Long, receivedByLocalNanos: Long): Boolean {
        if (sequence != receipts.nextSequence) return false
        val receipt = receipts.peekNext()
        val availability = if (receipt != null && receipt.firstArrivalLocalNanos <= receivedByLocalNanos) {
            val measurement = receipt.measurement ?: return false
            if (measurement.arrivalLocalNanos > receivedByLocalNanos) return false
            measurement.availabilityNanos
        } else {
            null
        }
        if (!estimator.finalizeFrame(sequence, availability)) return false
        receipts.takeNext()
        return true
    }

    /** Discards receipt timing after a clock reset or when retiring an unmeasurable slot. */
    fun restartDelivery(startingAt: Long): Boolean {
        val next = nextDeliverySequence ?: return false
        if (startingAt < next) return false
        val buffer = ProgramFrameBuffer.start<DeliveryReceipt>(startingAt) ?: return false
        receipts = buffer
        estimator = DeliveryWindowEstimator()
        return true
    }

    fun deliveryBound(): DeliveryBound = estimator.estimate()

    /** The window minimum to report (§10.2), with the codec delay and the channel mixer's hold counted as decoding time. */
    fun minimumDelayNanos(outputLatencyNanos: Long, decodeNanos: Long, paOutputLatencyNanos: Long): Long {
        if (decodeNanos < 0 || decodeNanos > Long.MAX_VALUE - stream.decodeLeadNanos) return DeliveryWindowEstimator.MAX_DELAY_NANOS
        return deliveryBound().minimumDelayNanos(
            outputLatencyNanos = outputLatencyNanos, decodeNanos = decodeNanos + stream.decodeLeadNanos,
            paOutputLatencyNanos = paOutputLatencyNanos,
        )
    }

    fun beginDecode(): ProgramDecodeSlot? {
        if (pendingDecode != null) return null
        val sequence = playback.nextSequence ?: return null
        val slot = ProgramDecodeSlot(sequence, playback.takeNext())
        pendingDecode = slot
        return slot
    }

    /** Start silent after an output reset. A slot already passed to the decoder remains consumed. */
    fun resetPlayback() {
        pendingDecode = null
        gaps = PlaybackGapTracker()
        pcmOutput = ProgramPcmOutput()
    }

    /** Pass the realized delay only when the control session permits playback. */
    fun finishDecode(
        slot: ProgramDecodeSlot, decoded: Boolean, clock: ClockEstimate?, playableDelayNanos: Long?,
        outputLatencyNanos: Long, earliestSubmitNanos: Long,
    ): ProgramPlaybackDecision? {
        val decision = completeDecode(slot, decoded, clock, playableDelayNanos, outputLatencyNanos >= 0) { start, estimate, delay ->
            PlaybackSchedule.frameSubmitTimeNanos(
                hostStartNanos = start, clock = estimate, compensationDelayNanos = delay,
                outputLatencyNanos = outputLatencyNanos, earliestSubmitNanos = earliestSubmitNanos,
            )
        } ?: return null
        return ProgramPlaybackDecision(decision.action, decision.position)
    }

    /** Finish a decode for a frame-addressed output, using the current route's writable position. */
    fun finishDecodeForOutput(
        slot: ProgramDecodeSlot, decoded: Boolean, clock: ClockEstimate?, playableDelayNanos: Long?,
        acousticLatencyNanos: Long, localNowNanos: Long, outputClock: OutputClock?, earliestWritableFrame: Long,
    ): ProgramOutputDecision? {
        val decision = completeDecodeForOutput(
            slot, decoded, null, clock, playableDelayNanos, acousticLatencyNanos, localNowNanos, outputClock, earliestWritableFrame,
        ) ?: return null
        return ProgramOutputDecision(decision.action, decision.position)
    }

    /**
     * Prepares a write on the output timeline from mono PCM ([ChannelMixer]'s output). A missing packet needs a
     * verified slot appointment for concealment.
     */
    fun finishDecodeForPcmOutput(
        slot: ProgramDecodeSlot, decoded: ProgramPcmFrame?, concealment: ProgramPcmFrame? = null,
        gapPresentationReferenceNanos: Long? = null, clock: ClockEstimate?, playableDelayNanos: Long?,
        acousticLatencyNanos: Long, localNowNanos: Long, outputClock: OutputClock?, earliestWritableFrame: Long,
        outputSampleRate: Int,
    ): ProgramPcmDecision? {
        val decision = completeDecodeForOutput(
            slot, decoded != null, gapPresentationReferenceNanos, clock, playableDelayNanos, acousticLatencyNanos,
            localNowNanos, outputClock.takeIf { outputSampleRate == ProgramPcmFrame.SAMPLE_RATE }, earliestWritableFrame,
        ) ?: return null
        return pcmOutput.prepare(
            decision.action, if (decision.position == null) concealment else decoded,
            decision.position ?: decision.gapPosition, decision.clearQueuedAudio,
        )
    }

    private fun completeDecodeForOutput(
        slot: ProgramDecodeSlot, decoded: Boolean, gapPresentationReferenceNanos: Long?,
        clock: ClockEstimate?, playableDelayNanos: Long?, acousticLatencyNanos: Long, localNowNanos: Long,
        outputClock: OutputClock?, earliestWritableFrame: Long,
    ): DecodeDecision? {
        val outputAvailable = acousticLatencyNanos >= 0 && earliestWritableFrame >= 0 && outputClock?.isCurrent(localNowNanos) == true
        return completeDecode(slot, decoded, clock, playableDelayNanos, outputAvailable, gapPresentationReferenceNanos) { start, estimate, delay ->
            PlaybackSchedule.frameOutputPosition(
                hostStartNanos = start, clock = estimate, compensationDelayNanos = delay,
                acousticLatencyNanos = acousticLatencyNanos, localNowNanos = localNowNanos,
                outputClock = outputClock, earliestWritableFrame = earliestWritableFrame,
            )
        }
    }

    private fun completeDecode(
        slot: ProgramDecodeSlot, decoded: Boolean, clock: ClockEstimate?, playableDelayNanos: Long?,
        outputAvailable: Boolean, gapPresentationReferenceNanos: Long? = null,
        schedule: (Long, ClockEstimate, Long) -> Long?,
    ): DecodeDecision? {
        if (pendingDecode !== slot) return null
        pendingDecode = null
        if (clock == null || playableDelayNanos == null || playableDelayNanos < 0 || !outputAvailable) {
            gaps = PlaybackGapTracker()
            return DecodeDecision(PlaybackGapAction.SILENCE, clearQueuedAudio = true)
        }
        // The frame starts the codec delay, and the channel mixer's hold, before its slot's PA presentation instant.
        val lead = stream.decodeLeadNanos
        fun project(presentation: Long): Long? {
            if (presentation < Long.MIN_VALUE + lead) return null
            return schedule(presentation - lead, clock, playableDelayNanos)
        }

        val position = if (decoded) slot.packet?.presentationReferenceNanos?.let(::project) else null
        val action = gaps.advance(frameReady = position != null)
        val gapPosition = if (action == PlaybackGapAction.CONCEAL || action == PlaybackGapAction.FADE_OUT) {
            (slot.packet?.presentationReferenceNanos ?: gapPresentationReferenceNanos)?.let(::project)
        } else null
        return DecodeDecision(action, position, gapPosition)
    }

    companion object {
        fun start(stream: ProgramStream, firstSequence: Long): ProgramReceiver? {
            val playback = stream.makeBuffer(startingAt = firstSequence) ?: return null
            val receipts = ProgramFrameBuffer.start<DeliveryReceipt>(firstSequence) ?: return null
            return ProgramReceiver(stream, playback, receipts)
        }
    }
}
