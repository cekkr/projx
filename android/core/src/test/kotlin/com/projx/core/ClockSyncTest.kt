package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class ClockSyncTest {
    /** Host clock 1000 ns ahead, 100 ns each way on the network, 50 ns host processing. */
    private val symmetricSample = ClockSample(clientSend = 0, hostReceive = 1_100, hostSend = 1_150, clientReceive = 250)

    @Test
    fun sharedClockVectors() {
        val vectors = File("../../docs/clock-sync-vectors.tsv").readLines().drop(1)
        for (line in vectors) {
            val fields = line.split('\t')
            val times = fields.subList(1, 5).map(String::toLong)
            val sample = ClockSample(times[0], times[1], times[2], times[3])
            val estimator = ClockSyncEstimator()
            val accepted = estimator.add(sample)
            if (fields[5] == "reject") {
                assertFalse(fields[0], accepted)
                assertNull(estimator.estimate)
            } else {
                val offset = fields[5].toLong()
                val roundTrip = fields[6].toLong()
                assertEquals(fields[0], true, accepted)
                assertEquals(roundTrip, estimator.bestSample?.roundTripNanos)
                assertEquals(ClockEstimate(offset, roundTrip / 2), estimator.estimate)
            }
        }
    }

    @Test
    fun offsetAndRoundTripForSymmetricPath() {
        assertEquals(1_000L, symmetricSample.offsetNanos)
        assertEquals(200L, symmetricSample.roundTripNanos)
    }

    @Test
    fun estimatorPrefersSmallestRoundTrip() {
        val estimator = ClockSyncEstimator()
        val slow = ClockSample(clientSend = 0, hostReceive = 1_500, hostSend = 1_550, clientReceive = 1_050)
        estimator.add(slow)
        estimator.add(symmetricSample)

        assertEquals(symmetricSample, estimator.bestSample)
        assertEquals(ClockEstimate(offsetNanos = 1_000, uncertaintyNanos = 100), estimator.estimate)
    }

    @Test
    fun estimatorRejectsImpossibleSamples() {
        val estimator = ClockSyncEstimator()
        val receivedBeforeSent = ClockSample(clientSend = 100, hostReceive = 0, hostSend = 0, clientReceive = 50)
        val hostRepliedBeforeReceiving = ClockSample(clientSend = 0, hostReceive = 10, hostSend = 5, clientReceive = 20)
        val hostSlowerThanRoundTrip = ClockSample(clientSend = 0, hostReceive = 0, hostSend = 100, clientReceive = 50)

        assertFalse(estimator.add(receivedBeforeSent))
        assertFalse(estimator.add(hostRepliedBeforeReceiving))
        assertFalse(estimator.add(hostSlowerThanRoundTrip))
        assertNull(estimator.estimate)
    }

    @Test
    fun estimatorKeepsOnlyMostRecentWindow() {
        val estimator = ClockSyncEstimator(windowSize = 2)
        val best = ClockSample(clientSend = 0, hostReceive = 0, hostSend = 0, clientReceive = 10)
        estimator.add(best)
        estimator.add(symmetricSample)
        estimator.add(symmetricSample)

        assertEquals(listOf(symmetricSample, symmetricSample), estimator.samples)
        assertEquals(symmetricSample, estimator.bestSample)
    }

    @Test
    fun conversionsRoundTrip() {
        val estimate = ClockEstimate(offsetNanos = 1_000, uncertaintyNanos = 0)
        assertEquals(4_000L, estimate.hostToLocal(5_000))
        assertEquals(5_000L, estimate.localToHost(estimate.hostToLocal(5_000)))
    }

    @Test
    fun estimatorKeepsTheEarliestTie() {
        val estimator = ClockSyncEstimator(windowSize = 2)
        val tied = ClockSample(clientSend = 0, hostReceive = 1_101, hostSend = 1_151, clientReceive = 250)
        estimator.add(symmetricSample)
        estimator.add(tied)
        assertEquals(symmetricSample, estimator.bestSample)
        estimator.add(tied)
        assertEquals(tied, estimator.bestSample)
    }

    @Test(expected = IllegalArgumentException::class)
    fun windowSizeMustBePositive() {
        ClockSyncEstimator(windowSize = 0)
    }
}
