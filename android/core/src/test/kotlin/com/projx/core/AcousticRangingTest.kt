package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AcousticRangingTest {
    @Test
    fun sharedAcousticRangingVectors() {
        for (row in vectors("acoustic-ranging")) {
            val t1 = row[2].toLong()
            val t2 = row[3].toLong()
            val result = when (row[1]) {
                "two_way" -> AcousticRanging.twoWayPropagationNanos(
                    aHearsANanos = t1, aHearsBNanos = t2, bHearsBNanos = row[4].toLong(), bHearsANanos = row[5].toLong(),
                    selfAMeters = row[6].toDouble(), selfBMeters = row[7].toDouble(), speedOfSound = row[8].toDouble(),
                )
                "one_way" -> AcousticRanging.oneWayPropagationNanos(
                    arrivalLocalNanos = t1, emissionReferenceNanos = t2,
                    clock = row[4].toLongOrNull()?.let { ClockEstimate(it, 100) },
                )
                "self_latency" -> AcousticRanging.selfLatencyNanos(
                    arrivalLocalNanos = t1, commandLocalNanos = t2,
                    selfMeters = row[6].toDouble(), speedOfSound = row[8].toDouble(),
                )
                else -> error("Unknown ranging method: ${row[1]}")
            }
            val expected = if (row[9] == "reject") null else row[9].toLong()
            assertEquals(row[0], expected, result)
        }
    }

    @Test
    fun sharedCalibrationChecks() {
        for (row in vectors("calibration-check")) {
            when (row[1]) {
                "location" -> assertEquals(
                    row[0], row[5].toBooleanStrict(),
                    AcousticRanging.passesLocationGate(row[2].toDouble(), row[3].toDouble(), row[4].toDouble()),
                )
                "route" -> assertEquals(
                    row[0], row[5].toLongOrNull(),
                    AcousticRanging.selectOutputLatencyNanos(row[2].toLongOrNull(), row[3].toLongOrNull()),
                )
                else -> error("Unknown calibration check: ${row[1]}")
            }
        }
    }

    @Test
    fun convertsMeasuredPropagationToDistance() {
        val speed = AcousticModel.speedOfSound(20.0)
        assertEquals(34.32, requireNotNull(AcousticRanging.distanceMeters(100_000_000, speed)), 0.01)
        assertNull(AcousticRanging.distanceMeters(-1, speed))
        assertNull(AcousticRanging.distanceMeters(100, Double.NaN))
        assertNull(AcousticRanging.distanceMeters(Long.MAX_VALUE, Double.MAX_VALUE))
    }

    private fun vectors(name: String) = File("../../docs/$name-vectors.tsv").readLines().drop(1).map { it.split('\t') }
}
