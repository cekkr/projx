package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ClockDriftEstimatorTest {
    @Test
    fun sharedDriftVectors() {
        val estimators = mutableMapOf<String, ClockDriftEstimator>()
        for (line in File("../../docs/clock-drift-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val values = fields.drop(2).mapNotNull(String::toLongOrNull)
            val estimator = estimators.getOrPut(fields[0], ::ClockDriftEstimator)
            if (fields[1] == "sample") {
                assertTrue(estimator.add(ClockSample(values[0], values[1], values[2], values[3])))
            } else {
                assertEquals(line, ClockEstimate(values[1], values[2]), estimator.estimate(values[0]))
            }
        }
    }

    @Test
    fun rejectsImpossibleSamplesAndInstants() {
        val estimator = ClockDriftEstimator()
        assertFalse(estimator.add(ClockSample(clientSend = 100, hostReceive = 0, hostSend = 0, clientReceive = 50)))
        assertNull(estimator.estimate(0))
        assertNull(estimator.minRoundTripNanos)
        for (sent in listOf(0L, 6_000_000_000L)) assertTrue(estimator.add(ClockSample(sent, sent + 1_100, sent + 1_150, sent + 250)))
        assertEquals(ClockEstimate(offsetNanos = 1_000, uncertaintyNanos = 100), estimator.estimate(7_000_000_000))
        assertNull(estimator.estimate(Long.MIN_VALUE))
    }
}
