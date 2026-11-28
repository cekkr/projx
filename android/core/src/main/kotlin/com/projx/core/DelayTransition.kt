package com.projx.core

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.log2
import kotlin.math.max
import kotlin.math.roundToLong
import kotlin.math.sqrt

/** How fast a speaker may realign its common delay. See `docs/PROTOCOL.md` §9.6. */
data class TransitionLimits(
    /** Largest |r − 1| while realigning (dimensionless). */
    val maxRateDeviation: Double,
    /** Largest |dr/dt|, per second. */
    val maxRateAccelerationPerSecond: Double,
) {
    init {
        require(maxRateDeviation > 0 && maxRateDeviation < 1) { "rate deviation must be in (0, 1)" }
        require(maxRateAccelerationPerSecond > 0) { "rate acceleration must be positive" }
    }

    companion object {
        /** Design values to validate, not perceptual thresholds. */
        val DEFAULT = TransitionLimits(maxRateDeviation = 0.001, maxRateAccelerationPerSecond = 0.0005)
    }
}

/**
 * One rest-to-rest quintic change of the common delay: `d(t) = d₀ + (d₁ − d₀)·P(v)`,
 * `P(v) = 10v³ − 15v⁴ + 6v⁵`. The delay, its rate, and its acceleration are continuous at both ends.
 * Instants and delays are nanoseconds on one monotonic timeline. See `docs/PROTOCOL.md` §9.6.
 */
data class DelayTransition(
    val startNanos: Long,
    val durationNanos: Long,
    val fromDelayNanos: Long,
    val toDelayNanos: Long,
) {
    init {
        require(durationNanos >= 0) { "duration must not be negative" }
    }

    val endNanos: Long
        get() = startNanos + durationNanos

    fun delayNanos(atNanos: Long): Long {
        if (durationNanos == 0L || atNanos >= endNanos) return toDelayNanos
        if (atNanos <= startNanos) return fromDelayNanos
        val v = (atNanos - startNanos).toDouble() / durationNanos.toDouble()
        val p = v * v * v * (10 + v * (-15 + 6 * v))
        return fromDelayNanos + roundHalfAwayFromZero((toDelayNanos - fromDelayNanos).toDouble() * p)
    }

    /** Content played per unit of emission time, `1 − ḋ`: above 1 while the delay shrinks. */
    fun contentRate(atNanos: Long): Double {
        if (durationNanos == 0L || atNanos <= startNanos || atNanos >= endNanos) return 1.0
        val v = (atNanos - startNanos).toDouble() / durationNanos.toDouble()
        val slope = 30 * v * v * (1 - v) * (1 - v)
        return 1 - ((toDelayNanos - fromDelayNanos).toDouble() / durationNanos.toDouble()) * slope
    }

    companion object {
        /** Shortest ramp for a delay change of [deltaNanos] within [limits], rounded up to a nanosecond. */
        fun minimumDurationNanos(deltaNanos: Long, limits: TransitionLimits = TransitionLimits.DEFAULT): Long {
            if (deltaNanos == 0L) return 0
            val magnitude = abs(deltaNanos).toDouble()
            val byRate = (15 * magnitude) / (8 * limits.maxRateDeviation)
            val byAcceleration =
                sqrt((10 * sqrt(3.0) * (magnitude / 1e9)) / (3 * limits.maxRateAccelerationPerSecond)) * 1e9
            return ceil(max(byRate, byAcceleration)).toLong()
        }
    }
}

/**
 * The common delay a speaker executes: the current transition plus at most one queued target. A target
 * that arrives mid-ramp starts when the ramp ends, so the content cursor never jumps. See
 * `docs/PROTOCOL.md` §9.6. Not thread-safe; confine each instance to one thread.
 *
 * Starts steady at [delayNanos]: a device that is not playing yet starts directly at its target.
 */
class DelayTrajectory(delayNanos: Long, atNanos: Long) {
    var current: DelayTransition = DelayTransition(atNanos, 0, delayNanos, delayNanos)
        private set
    var queued: DelayTransition? = null
        private set

    /** Where the delay settles once every planned transition has run. */
    val targetDelayNanos: Long
        get() = (queued ?: current).toDelayNanos

    fun retarget(toDelayNanos: Long, atNanos: Long, limits: TransitionLimits = TransitionLimits.DEFAULT) {
        queued?.let { next ->
            if (atNanos >= next.startNanos) {
                current = next
                queued = null
            }
        }
        val from = current.toDelayNanos
        val inRamp = atNanos < current.endNanos
        if (toDelayNanos == from) {
            if (!inRamp) current = DelayTransition(atNanos, 0, from, from)
            queued = null
            return
        }
        val next = DelayTransition(
            startNanos = if (inRamp) current.endNanos else atNanos,
            durationNanos = DelayTransition.minimumDurationNanos(toDelayNanos - from, limits),
            fromDelayNanos = from,
            toDelayNanos = toDelayNanos,
        )
        if (inRamp) {
            queued = next
        } else {
            current = next
            queued = null
        }
    }

    fun delayNanos(atNanos: Long): Long = segment(atNanos).delayNanos(atNanos)

    fun contentRate(atNanos: Long): Double = segment(atNanos).contentRate(atNanos)

    private fun segment(atNanos: Long): DelayTransition {
        val next = queued
        return if (next != null && atNanos >= next.startNanos) next else current
    }
}

/** Output resampling that combines DAC drift with a delay transition. See `docs/PROTOCOL.md` §9.6. */
object ResamplingRatio {
    /** Source frames read per output frame: `(f_src / f_out) · r / (1 + ρ)`. */
    fun sourceFramesPerOutputFrame(
        sourceSampleRate: Double,
        outputSampleRate: Double,
        contentRate: Double,
        dacDrift: Double,
    ): Double = (sourceSampleRate / outputSampleRate) * contentRate / (1 + dacDrift)

    /** DAC drift ρ: frames actually played over [elapsedNanos], relative to the nominal sample rate. */
    fun dacDrift(outputFrames: Long, nominalSampleRate: Double, elapsedNanos: Long): Double {
        require(nominalSampleRate > 0 && elapsedNanos > 0) { "rate and elapsed time must be positive" }
        return outputFrames.toDouble() * 1e9 / (nominalSampleRate * elapsedNanos.toDouble()) - 1
    }

    /** Pitch change of plain resampling at [contentRate], in cents. */
    fun pitchShiftCents(contentRate: Double): Double = 1200 * log2(contentRate)
}

/** The §9 rounding rule: half away from zero, like Swift's `rounded()` (`roundToLong` rounds half up). */
internal fun roundHalfAwayFromZero(value: Double): Long =
    if (value < 0) -(-value).roundToLong() else value.roundToLong()
