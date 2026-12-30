package com.projx.core

import kotlin.math.abs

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

    /** Seconds one frame lasts, in frames at the nominal rate. */
    internal val frameDuration: Double
        get() = timeDelta.toDouble() * ProgramPcmFrame.SAMPLE_RATE / 1e9 / frameDelta

    internal fun isCurrent(atLocalNanos: Long): Boolean = elapsedNanos(atLocalNanos) != null

    private fun elapsedNanos(localNanos: Long): Long? =
        differenceOfSums(localNanos, 0, latest.localNanos)?.takeIf { it in 0..maxExtrapolationNanos }
}

/**
 * Turns one route's hardware timestamps into the current [OutputClock] (`docs/PROTOCOL.md` §4). Use a new
 * tracker with each writer.
 */
class OutputClockTracker {
    private val anchors = ArrayDeque<OutputClockAnchor>()
    private var latest: OutputClockAnchor? = null

    /**
     * Records a timestamp. False when the counter or its time went backwards: the route changed, and the writer must
     * be replaced. A counter that stands still says nothing about the rate, even where the system revises its time.
     */
    fun observe(anchor: OutputClockAnchor): Boolean {
        latest?.let { latest ->
            if (anchor.framePosition == latest.framePosition || anchor.localNanos == latest.localNanos) return true
            if (anchor.framePosition < latest.framePosition || anchor.localNanos < latest.localNanos) return false
        }
        latest = anchor
        val last = anchors.lastOrNull()
        if (last == null || anchor.localNanos - last.localNanos >= SPACING_NANOS) anchors.addLast(anchor)
        while (anchors.size > 1 && anchor.localNanos - anchors[1].localNanos >= MAX_BASELINE_NANOS) anchors.removeFirst()
        while (anchors.isNotEmpty() && anchor.localNanos - anchors[0].localNanos >= MIN_BASELINE_NANOS && !isPlausible(anchors[0], anchor)) {
            anchors.removeFirst()
        }
        if (anchors.isEmpty()) anchors.addLast(anchor)
        return true
    }

    private fun isPlausible(earlier: OutputClockAnchor, later: OutputClockAnchor): Boolean {
        val seconds = (later.localNanos - earlier.localNanos) / 1e9
        val rate = (later.framePosition - earlier.framePosition) / seconds
        return abs(rate / ProgramPcmFrame.SAMPLE_RATE - 1) <= MAX_RATE_DEVIATION
    }

    val clock: OutputClock?
        get() {
            val first = anchors.firstOrNull() ?: return null
            val latest = latest ?: return null
            if (latest.localNanos - first.localNanos < MIN_BASELINE_NANOS) return null
            return OutputClock.create(earlier = first, latest = latest, maxExtrapolationNanos = MAX_EXTRAPOLATION_NANOS)
        }

    internal companion object {
        /** The rate is measured over the last 8 s, from the first 100 ms on. */
        const val MAX_BASELINE_NANOS = 8_000_000_000L
        const val MIN_BASELINE_NANOS = 100_000_000L
        const val MAX_EXTRAPOLATION_NANOS = 2_000_000_000L

        /** No converter runs this far from its nominal rate. A timestamp that says so is wrong, as a route's first ones can be. */
        const val MAX_RATE_DEVIATION = 0.005
        private const val SPACING_NANOS = 250_000_000L
    }
}
