package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

/** Vectors shared with `DelayTransitionTests.swift` and `node/test/spatial.test.ts`. */
class DelayTransitionTest {
    private val ms = 1_000_000L

    /** P2P §49.1: speaker B's delay at the hillside microphone. */
    private val delayB = 28_851_143L

    @Test
    fun minimumDurationRespectsRateAndAccelerationLimits() {
        // P2P §49.3: 12 ms at 0.1% takes 22.5 s, in either direction.
        assertEquals(22_500_000_000L, DelayTransition.minimumDurationNanos(12 * ms))
        assertEquals(22_500_000_000L, DelayTransition.minimumDurationNanos(-12 * ms))
        // Small changes are limited by acceleration.
        assertEquals(5_885_661_913L, DelayTransition.minimumDurationNanos(3 * ms))
        assertEquals(107_456_994L, DelayTransition.minimumDurationNanos(1_000))
        assertEquals(0L, DelayTransition.minimumDurationNanos(0))
    }

    @Test
    fun reducingTheDelaySpeedsUpThenReturnsToNominal() {
        val start = 1_000L
        val transition = DelayTransition(start, 22_500_000_000, delayB, delayB - 12 * ms)
        assertEquals(delayB, transition.delayNanos(start))
        // P(1/4) = 0.103515625 exactly: −1 242 187.5 ns rounds half away from zero.
        assertEquals(27_608_955L, transition.delayNanos(start + 5_625_000_000))
        assertEquals(delayB - 6 * ms, transition.delayNanos(start + 11_250_000_000))
        assertEquals(delayB - 12 * ms, transition.delayNanos(transition.endNanos))

        assertEquals(1.0, transition.contentRate(start), 0.0)
        assertEquals(1.001, transition.contentRate(start + 11_250_000_000), 1e-12)
        assertEquals(1.0, transition.contentRate(transition.endNanos), 0.0)
        assertEquals(1.7303690086875863, ResamplingRatio.pitchShiftCents(1.001), 1e-9)
    }

    @Test
    fun increasingTheDelaySlowsDownAndIntegratesToTheChange() {
        val transition = DelayTransition(0, 22_500_000_000, 0, 12 * ms)
        assertEquals(0.999, transition.contentRate(11_250_000_000), 1e-12)

        // Content played over the ramp falls short of the elapsed time by exactly the added delay.
        val steps = 100_000
        val step = transition.durationNanos / steps
        var content = 0.0
        for (index in 0 until steps) {
            content += transition.contentRate(index * step + step / 2) * step
        }
        assertEquals((transition.durationNanos - 12 * ms).toDouble(), content, 1_000.0)
    }

    @Test
    fun aTargetArrivingMidRampStartsWhenTheRampEnds() {
        val trajectory = DelayTrajectory(delayNanos = 0, atNanos = 0)
        assertEquals(0L, trajectory.delayNanos(5))
        trajectory.retarget(12 * ms, atNanos = 0)
        val firstEnd = trajectory.current.endNanos
        trajectory.retarget(0, atNanos = firstEnd / 2)
        val queued = trajectory.queued!!
        assertEquals(firstEnd, queued.startNanos)
        assertEquals(12 * ms, queued.fromDelayNanos)
        assertEquals(0L, trajectory.targetDelayNanos)

        // No jump anywhere: at most 0.1% of each 45 ms step, plus rounding.
        var previous = trajectory.delayNanos(0)
        val step = 45_000_000L
        var time = step
        while (time <= queued.endNanos + step) {
            val delay = trajectory.delayNanos(time)
            assertTrue("jump at $time", abs(delay - previous) <= step / 1_000 + 1)
            previous = delay
            time += step
        }
        assertEquals(12 * ms, trajectory.delayNanos(firstEnd))
        assertEquals(0L, trajectory.delayNanos(queued.endNanos))
    }

    @Test
    fun retargetingToTheCurrentTargetKeepsTheRamp() {
        val trajectory = DelayTrajectory(delayNanos = 0, atNanos = 0)
        trajectory.retarget(3 * ms, atNanos = 0)
        val ramp = trajectory.current
        trajectory.retarget(5 * ms, atNanos = 1)
        trajectory.retarget(3 * ms, atNanos = 2)
        assertEquals(ramp, trajectory.current)
        assertNull(trajectory.queued)
    }

    @Test
    fun resamplingCombinesDriftAndContentRate() {
        assertEquals(1 / 1.0001, ResamplingRatio.sourceFramesPerOutputFrame(48_000.0, 48_000.0, 1.0, 1e-4), 1e-15)
        assertEquals(0.91875 * 1.001, ResamplingRatio.sourceFramesPerOutputFrame(44_100.0, 48_000.0, 1.001, 0.0), 1e-15)
        assertEquals(1e-4, ResamplingRatio.dacDrift(48_004_800, 48_000.0, 1_000_000_000_000), 1e-12)
    }

    @Test(expected = IllegalArgumentException::class)
    fun durationMustNotBeNegative() {
        DelayTransition(0, -1, 0, 0)
    }
}
