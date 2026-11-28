package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.log10

class SpeakerAlignmentTest {
    @Test
    fun farthestSpeakerIsUnchangedAndNearerSpeakerIsDelayedAndAttenuated() {
        val result = SpeakerAlignment.compensate(
            listOf(
                SpeakerPlacement(id = "far", distanceMeters = 20.0),
                SpeakerPlacement(id = "near", distanceMeters = 10.0),
            ),
        )
        val far = result.single { it.id == "far" }
        val near = result.single { it.id == "near" }

        assertEquals(0L, far.delayNanos)
        assertEquals(0.0, far.gainDb, 0.0)

        val expectedDelay = AcousticModel.propagationDelaySeconds(10.0) * 1_000_000_000
        assertEquals(expectedDelay, near.delayNanos.toDouble(), 0.5)
        assertEquals(20 * log10(0.5), near.gainDb, 1e-9)
        assertEquals(0.5, near.linearGain, 1e-9)
    }

    @Test
    fun gainIsClampedForSpeakersAtTheReferencePoint() {
        val result = SpeakerAlignment.compensate(
            listOf(
                SpeakerPlacement(id = "far", distanceMeters = 100.0),
                SpeakerPlacement(id = "here", distanceMeters = 0.0),
            ),
        )
        val here = result.single { it.id == "here" }

        assertEquals(SpeakerAlignment.MINIMUM_GAIN_DB, here.gainDb, 0.0)
        val expectedDelay = AcousticModel.propagationDelaySeconds(100.0) * 1_000_000_000
        assertEquals(expectedDelay, here.delayNanos.toDouble(), 0.5)
    }

    @Test
    fun emptyInputProducesNoCompensation() {
        assertTrue(SpeakerAlignment.compensate(emptyList()).isEmpty())
    }

    @Test
    fun outputPreservesInputOrder() {
        val ids = SpeakerAlignment.compensate(
            listOf(
                SpeakerPlacement(id = "b", distanceMeters = 3.0),
                SpeakerPlacement(id = "a", distanceMeters = 7.0),
            ),
        ).map { it.id }
        assertEquals(listOf("b", "a"), ids)
    }

    @Test(expected = IllegalArgumentException::class)
    fun negativeDistanceIsRejected() {
        SpeakerAlignment.compensate(listOf(SpeakerPlacement(id = "bad", distanceMeters = -1.0)))
    }
}
