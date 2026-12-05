package com.projx.core

/** A frame position and monotonic presentation timestamp from one output stream. */
data class OutputClockAnchor(val framePosition: Long, val localNanos: Long)

/** A short-lived frame projection from two hardware timestamps on an uninterrupted output route. */
class OutputClock private constructor(
    val latest: OutputClockAnchor,
    private val frameDelta: Long,
    private val timeDelta: Long,
    private val maxExtrapolationNanos: Long,
) {
    companion object {
        fun create(earlier: OutputClockAnchor, latest: OutputClockAnchor, maxExtrapolationNanos: Long): OutputClock? {
            val timeDelta = differenceOfSums(latest.localNanos, 0, earlier.localNanos) ?: return null
            if (earlier.framePosition < 0 || latest.framePosition <= earlier.framePosition || timeDelta <= 0 || maxExtrapolationNanos < 0) return null
            return OutputClock(latest, latest.framePosition - earlier.framePosition, timeDelta, maxExtrapolationNanos)
        }
    }

    /** Round up to the first hardware frame whose timestamp is at or after the target. */
    fun framePosition(atOrAfterLocalNanos: Long): Long? {
        val elapsed = elapsedNanos(atOrAfterLocalNanos) ?: return null
        if (elapsed > Long.MAX_VALUE / frameDelta) return null
        val numerator = elapsed * frameDelta
        val frames = numerator / timeDelta + if (numerator % timeDelta == 0L) 0 else 1
        return if (frames <= Long.MAX_VALUE - latest.framePosition) latest.framePosition + frames else null
    }

    internal fun isCurrent(atLocalNanos: Long): Boolean = elapsedNanos(atLocalNanos) != null

    private fun elapsedNanos(localNanos: Long): Long? =
        differenceOfSums(localNanos, 0, latest.localNanos)?.takeIf { it in 0..maxExtrapolationNanos }
}
