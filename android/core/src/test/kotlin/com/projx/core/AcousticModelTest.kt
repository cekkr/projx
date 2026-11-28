package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Test

class AcousticModelTest {
    @Test
    fun speedOfSoundAtReferenceTemperatures() {
        assertEquals(331.3, AcousticModel.speedOfSound(0.0), 1e-9)
        assertEquals(343.2, AcousticModel.speedOfSound(20.0), 0.1)
    }

    @Test
    fun propagationDelayScalesWithDistance() {
        val speed = AcousticModel.speedOfSound(20.0)
        assertEquals(1.0, AcousticModel.propagationDelaySeconds(speed), 1e-12)
        assertEquals(0.0, AcousticModel.propagationDelaySeconds(0.0), 0.0)
    }

    @Test(expected = IllegalArgumentException::class)
    fun temperatureMustBeAboveAbsoluteZero() {
        AcousticModel.speedOfSound(-273.15)
    }

    @Test(expected = IllegalArgumentException::class)
    fun distanceMustBeNonNegative() {
        AcousticModel.propagationDelaySeconds(-1.0)
    }
}
