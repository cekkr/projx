package com.projx.core

/** A pending decode operation. A missing slot has a sequence and no packet. */
class ProgramDecodeSlot internal constructor(val sequence: Long, val packet: ProgramDatagram?)

class ProgramPlaybackDecision internal constructor(
    val action: PlaybackGapAction,
    /** Only present when the decoded program frame can be submitted on time. */
    val submitTimeNanos: Long?,
)

/** Transport-neutral receiver for one announced epoch. Drive it from a serialized control or decode path. */
class ProgramReceiver private constructor(
    val stream: ProgramStream,
    private val playback: ProgramDatagramBuffer,
    private var receipts: ProgramFrameBuffer<DeliveryReceipt>,
) {
    private class DeliveryMeasurement(val arrivalLocalNanos: Long, val availabilityNanos: Long)
    private class DeliveryReceipt(val firstArrivalLocalNanos: Long, val measurement: DeliveryMeasurement?)

    private var estimator = DeliveryWindowEstimator()
    private var gaps = PlaybackGapTracker()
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

    /** The window minimum to report (§10.2), with the announced codec delay counted as decoding time. */
    fun minimumDelayNanos(outputLatencyNanos: Long, decodeNanos: Long, paOutputLatencyNanos: Long): Long {
        if (decodeNanos < 0 || decodeNanos > Long.MAX_VALUE - stream.codecDelayNanos) return DeliveryWindowEstimator.MAX_DELAY_NANOS
        return deliveryBound().minimumDelayNanos(
            outputLatencyNanos = outputLatencyNanos, decodeNanos = decodeNanos + stream.codecDelayNanos,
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

    /** Pass the realized delay only when the control session permits playback. */
    fun finishDecode(
        slot: ProgramDecodeSlot, decoded: Boolean, clock: ClockEstimate?, playableDelayNanos: Long?,
        outputLatencyNanos: Long, earliestSubmitNanos: Long,
    ): ProgramPlaybackDecision? {
        if (pendingDecode !== slot) return null
        pendingDecode = null
        if (clock == null || playableDelayNanos == null || playableDelayNanos < 0 || outputLatencyNanos < 0) {
            gaps = PlaybackGapTracker()
            return ProgramPlaybackDecision(PlaybackGapAction.SILENCE, null)
        }
        val packet = slot.packet
        // The decoded frame starts the codec delay before its slot's PA presentation instant.
        val start = packet?.presentationReferenceNanos?.takeIf { it >= Long.MIN_VALUE + stream.codecDelayNanos }
            ?.minus(stream.codecDelayNanos)
        val deadline = if (decoded && start != null) PlaybackSchedule.frameSubmitTimeNanos(
            hostStartNanos = start, clock = clock, compensationDelayNanos = playableDelayNanos,
            outputLatencyNanos = outputLatencyNanos, earliestSubmitNanos = earliestSubmitNanos,
        ) else null
        return ProgramPlaybackDecision(gaps.advance(frameReady = deadline != null), deadline)
    }

    companion object {
        fun start(stream: ProgramStream, firstSequence: Long): ProgramReceiver? {
            val playback = stream.makeBuffer(startingAt = firstSequence) ?: return null
            val receipts = ProgramFrameBuffer.start<DeliveryReceipt>(firstSequence) ?: return null
            return ProgramReceiver(stream, playback, receipts)
        }
    }
}
