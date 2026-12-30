package com.projx.core

/** Availability measured over finalized frames, before output and decoder latency. */
data class DeliveryBound internal constructor(
    val frameCount: Int,
    val missingFrameCount: Int,
    val availabilityNanos: Long?,
) {
    /** Minimum delay to advertise. A value equal to the 3 s maximum leaves no playable window. */
    fun minimumDelayNanos(outputLatencyNanos: Long, decodeNanos: Long, paOutputLatencyNanos: Long): Long {
        val maximum = DeliveryWindowEstimator.MAX_DELAY_NANOS
        if (availabilityNanos == null || outputLatencyNanos < 0 || decodeNanos < 0 || paOutputLatencyNanos < 0) {
            return maximum
        }

        // Apply the PA's latency credit first. The remaining terms can only increase the minimum.
        var delay = availabilityNanos - paOutputLatencyNanos
        for (latency in longArrayOf(DeliveryWindowEstimator.MARGIN_NANOS, outputLatencyNanos, decodeNanos)) {
            if (delay >= maximum - latency) return maximum
            delay += latency
        }
        return maxOf(0L, delay)
    }
}

/** A rolling 30 s measurement for a stream of 10 ms frames. Use from the receiver's control path. */
class DeliveryWindowEstimator {
    private val frames = LongArray(WINDOW_FRAME_COUNT) { -1 }
    private var lastSequence: Long? = null
    private var nextIndex = 0
    private var frameCount = 0
    private var missingFrameCount = 0

    /**
     * Finalizes the next expected sequence slot. Supply null for a confirmed missing frame.
     * Invalid samples, duplicate slots and gaps leave the window unchanged.
     */
    fun finalizeFrame(sequence: Long, availabilityNanos: Long?): Boolean {
        if (sequence < 0 || (availabilityNanos != null && availabilityNanos < 0)) return false
        val previous = lastSequence
        if (previous != null && (previous == Long.MAX_VALUE || sequence != previous + 1)) return false

        if (frameCount < WINDOW_FRAME_COUNT) {
            frameCount++
        } else if (frames[nextIndex] < 0) {
            missingFrameCount--
        }
        frames[nextIndex] = availabilityNanos ?: -1
        if (availabilityNanos == null) missingFrameCount++
        nextIndex = (nextIndex + 1) % WINDOW_FRAME_COUNT
        lastSequence = sequence
        return true
    }

    /**
     * Finalizes a received slot using the first arrival and the clock estimate valid at receipt.
     * Invalid timing leaves the slot open for a valid observation or explicit loss.
     */
    fun finalizeReceivedFrame(
        sequence: Long,
        captureReferenceNanos: Long,
        arrivalLocalNanos: Long,
        clock: ClockEstimate?,
    ): Boolean {
        val availability = availabilityNanos(captureReferenceNanos, arrivalLocalNanos, clock) ?: return false
        return finalizeFrame(sequence, availability)
    }

    /** Whether at most 5 % of the window's frames were missing or came later than this. */
    fun isReliable(withinNanos: Long): Boolean =
        frameCount > 0 && (0 until frameCount).count { frames[it] !in 0..withinNanos } * 20 <= frameCount

    /** Queries the current window. Call when preparing reports, outside the audio callback. */
    fun estimate(): DeliveryBound {
        val availabilityNanos = if (frameCount > 0 && missingFrameCount * 20 <= frameCount) {
            val arrived = frameCount - missingFrameCount
            val rank = minOf(arrived - 1, arrived * 995 / 1_000)
            frames.copyOf(frameCount).apply { sort() }[missingFrameCount + rank]
        } else null
        return DeliveryBound(frameCount, missingFrameCount, availabilityNanos)
    }

    companion object {
        const val FRAME_DURATION_NANOS = 10_000_000L
        val WINDOW_FRAME_COUNT = (30_000_000_000L / FRAME_DURATION_NANOS).toInt()
        const val MARGIN_NANOS = 20_000_000L
        const val MAX_DELAY_NANOS = 3_000_000_000L

        internal fun availabilityNanos(captureReferenceNanos: Long, arrivalLocalNanos: Long, clock: ClockEstimate?): Long? {
            if (clock == null) return null
            return differenceOfSums(arrivalLocalNanos, clock.offsetNanos, captureReferenceNanos)?.takeIf { it >= 0 }
        }
    }
}
