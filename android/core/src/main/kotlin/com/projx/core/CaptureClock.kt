package com.projx.core

/** A microphone frame position and timestamp mapped onto the program reference clock. */
data class CaptureClockAnchor(val frame: Long, val referenceNanos: Long, val uncertaintyNanos: Long) {
    companion object {
        /** Maps a hardware timestamp with the clock estimate available when the capture was observed. */
        fun fromLocal(frame: Long, localNanos: Long, timestampUncertaintyNanos: Long, clock: ClockEstimate?): CaptureClockAnchor? {
            if (clock == null || frame < 0 || timestampUncertaintyNanos < 0 || clock.uncertaintyNanos < 0) return null
            val referenceNanos = differenceOfSums(localNanos, clock.offsetNanos, 0) ?: return null
            val uncertainty = differenceOfSums(timestampUncertaintyNanos, clock.uncertaintyNanos, 0) ?: return null
            return CaptureClockAnchor(frame, referenceNanos, uncertainty)
        }
    }
}

/** Fits the microphone rate for passive program correlation. See `docs/PROTOCOL.md` §7. */
object CaptureClock {
    private const val MIN_BASELINE_NANOS = 2_000_000_000L
    private const val MAX_BASELINE_NANOS = 8_000_000_000L
    private const val MAX_UNCERTAINTY_NANOS = 1_000_000L
    private const val MAX_RATE_OFFSET = 1_000e-6
    private const val MAX_ESTIMATE_ERROR = 50e-6

    /** Returns microphone samples per nominal sample for one uninterrupted capture. */
    fun rateRatio(anchors: List<CaptureClockAnchor>, sampleRate: Int): Double? {
        if (sampleRate <= 0 || anchors.size < 3) return null
        val first = anchors.first()
        val last = anchors.last()
        val span = differenceOfSums(last.referenceNanos, 0, first.referenceNanos) ?: return null
        if (span !in MIN_BASELINE_NANOS..MAX_BASELINE_NANOS) return null

        var minimum = 1 - MAX_RATE_OFFSET
        var maximum = 1 + MAX_RATE_OFFSET
        for ((index, current) in anchors.withIndex()) {
            if (current.frame < 0 || current.referenceNanos > last.referenceNanos || current.uncertaintyNanos !in 0..MAX_UNCERTAINTY_NANOS) return null
            if (index > 0) {
                val previous = anchors[index - 1]
                if (current.frame <= previous.frame || current.referenceNanos <= previous.referenceNanos) return null
            }
            for (earlier in 0 until index) {
                val start = anchors[earlier]
                val elapsed = current.referenceNanos - start.referenceNanos
                val slack = current.uncertaintyNanos + start.uncertaintyNanos
                val nominalNanos = (current.frame - start.frame).toDouble() / sampleRate * 1e9
                minimum = maxOf(minimum, nominalNanos / (elapsed + slack))
                if (elapsed > slack) maximum = minOf(maximum, nominalNanos / (elapsed - slack))
            }
        }
        if (minimum > maximum || maximum - minimum > 2 * MAX_ESTIMATE_ERROR) return null
        return (minimum + maximum) / 2
    }
}
