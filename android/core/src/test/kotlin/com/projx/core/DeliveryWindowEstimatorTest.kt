package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveryWindowEstimatorTest {
    @Test
    fun toleratesOneFrameInTwentyMissingOrLate() {
        val estimator = DeliveryWindowEstimator()
        assertFalse(estimator.isReliable(withinNanos = 100))
        for (sequence in 0L until 100L) {
            assertTrue(estimator.finalizeFrame(sequence, if (sequence < 3) null else if (sequence < 5) 101L else 100L))
        }
        assertTrue(estimator.isReliable(withinNanos = 100))
        assertFalse(estimator.isReliable(withinNanos = 99))
        assertTrue(estimator.finalizeFrame(100, null))
        assertFalse(estimator.isReliable(withinNanos = 100))
    }

    @Test
    fun sharedFrameAvailabilityVectors() {
        val zeroOffset = ClockEstimate(offsetNanos = 0, uncertaintyNanos = 0)
        for (line in File("../../docs/frame-availability-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val capture = fields[1].toLong()
            val arrival = fields[2].toLong()
            val clock = fields[3].toLongOrNull()?.let { ClockEstimate(it, 0) }
            val expected = if (fields[4] == "reject") null else fields[4].toLong()
            val estimator = DeliveryWindowEstimator()
            assertTrue(estimator.finalizeFrame(24, 0))
            assertEquals(line, expected != null, estimator.finalizeReceivedFrame(25, capture, arrival, clock))
            assertEquals(line, expected ?: 0L, estimator.estimate().availabilityNanos)
            if (expected == null) {
                assertEquals(line, 1, estimator.estimate().frameCount)
                assertTrue(line, estimator.finalizeReceivedFrame(25, 10, 11, zeroOffset))
                assertEquals(1L, estimator.estimate().availabilityNanos)
            }
        }
    }

    @Test
    fun quantileUsesSortedArrivalsAndTheSpecifiedRank() {
        val estimator = DeliveryWindowEstimator()
        for (sequence in 0L until 1_000) {
            estimator.finalizeFrame(sequence, 999 - sequence)
        }
        val bound = estimator.estimate()
        assertEquals(1_000, bound.frameCount)
        assertEquals(0, bound.missingFrameCount)
        assertEquals(995L, bound.availabilityNanos)
    }

    @Test
    fun exactlyFivePercentLossAllowsABound() {
        val estimator = DeliveryWindowEstimator()
        assertNull(estimator.estimate().availabilityNanos)
        for (sequence in 0L until 20) {
            estimator.finalizeFrame(sequence, if (sequence == 0L) null else 100)
        }
        assertEquals(DeliveryBound(20, 1, 100), estimator.estimate())
        estimator.finalizeFrame(20, null)
        assertEquals(DeliveryBound(21, 2, null), estimator.estimate())
    }

    @Test
    fun evictionAgesOutMissingAndSlowSlots() {
        val estimator = DeliveryWindowEstimator()
        val count = DeliveryWindowEstimator.WINDOW_FRAME_COUNT
        estimator.finalizeFrame(900, null)
        for (index in 1 until count) {
            estimator.finalizeFrame(900L + index, if (index <= 20) 500 else 100)
        }
        assertEquals(DeliveryBound(count, 1, 500), estimator.estimate())
        for (index in count..(count + 20)) {
            estimator.finalizeFrame(900L + index, 100)
        }
        assertEquals(DeliveryBound(count, 0, 100), estimator.estimate())
    }

    @Test
    fun rejectedSlotsLeaveTheWindowAndSequenceUnchanged() {
        val estimator = DeliveryWindowEstimator()
        assertFalse(estimator.finalizeFrame(-1, 5))
        assertTrue(estimator.finalizeFrame(Long.MAX_VALUE - 1, 0))
        assertFalse(estimator.finalizeFrame(Long.MAX_VALUE - 1, null))
        assertFalse(estimator.finalizeFrame(Long.MAX_VALUE, -1))
        assertTrue(estimator.finalizeFrame(Long.MAX_VALUE, 10))
        assertFalse(estimator.finalizeFrame(0, 5))
        assertEquals(DeliveryBound(2, 0, 10), estimator.estimate())

        val fresh = DeliveryWindowEstimator()
        fresh.finalizeFrame(57, 0)
        assertFalse(fresh.finalizeFrame(59, 125))
        assertTrue(fresh.finalizeFrame(58, 100))
        assertEquals(100L, fresh.estimate().availabilityNanos)
    }

    @Test
    fun sharedDeliveryWindowVectors() {
        for (line in File("../../docs/delivery-window-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val samples = List(fields[3].toInt()) { null } +
                List(fields[2].toInt()) { fields[5].toLong() } + List(fields[1].toInt()) { fields[4].toLong() }
            val estimator = DeliveryWindowEstimator()
            samples.forEachIndexed { index, sample -> estimator.finalizeFrame(index.toLong(), sample) }
            val bound = estimator.estimate()
            val minimum = bound.minimumDelayNanos(fields[6].toLong(), fields[7].toLong(), fields[8].toLong())
            val expectedBound = if (fields[9] == "none") null else fields[9].toLong()
            assertEquals(fields[0], expectedBound, bound.availabilityNanos)
            assertEquals(fields[0], fields[10].toLong(), minimum)
        }
    }
}
