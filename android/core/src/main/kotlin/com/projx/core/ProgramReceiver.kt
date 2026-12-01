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
    private sealed interface DeliveryReceipt {
        data object Unmeasured : DeliveryReceipt
        data class Measured(val nanos: Long) : DeliveryReceipt
    }

    private var estimator = DeliveryWindowEstimator()
    private var gaps = PlaybackGapTracker()
    private var pendingDecode: ProgramDecodeSlot? = null

    val nextDeliverySequence get() = receipts.nextSequence

    /** Admits a datagram to either window. Only a measurable copy can replace an unmeasured receipt. */
    fun offer(datagram: ByteArray, arrivalLocalNanos: Long, clockAtReceipt: ClockEstimate?): Boolean {
        val packet = ProgramDatagram.parse(datagram) ?: return false
        if (packet.epoch != stream.epoch) return false
        val buffered = playback.offer(packet)
        val availability = DeliveryWindowEstimator.availabilityNanos(packet.captureReferenceNanos, arrivalLocalNanos, clockAtReceipt)
        val receipt = availability?.let { DeliveryReceipt.Measured(it) } ?: DeliveryReceipt.Unmeasured
        val recorded = receipts.offer(packet.sequence, receipt) { it == DeliveryReceipt.Unmeasured && availability != null }
        return buffered || recorded
    }

    /** Finalizes the expected slot after repair. Repeated, out-of-order and unmeasured slots stay unchanged. */
    fun finalizeDeliverySlot(sequence: Long): Boolean {
        if (sequence != receipts.nextSequence) return false
        val availability = when (val receipt = receipts.peekNext()) {
            DeliveryReceipt.Unmeasured -> return false
            is DeliveryReceipt.Measured -> receipt.nanos
            null -> null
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
        val deadline = if (decoded && packet != null) PlaybackSchedule.frameSubmitTimeNanos(
            hostStartNanos = packet.presentationReferenceNanos, clock = clock, compensationDelayNanos = playableDelayNanos,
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
