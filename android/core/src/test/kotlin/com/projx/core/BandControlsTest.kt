package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Vectors shared with `BandControlsTests.swift` and `node/test/spatial.test.ts`. */
class BandControlsTest {
    private val ms = 1_000_000L
    private val allBands = listOf(true, true, true, true, true, true)

    private fun controls(delaysMs: List<Long>, gains: List<Double?> = listOf(0.0, 0.0, 0.0, 0.0, 0.0, 0.0)) =
        BandControls(gains, delaysMs.map { it * ms })

    @Test
    fun bandEdges() {
        val cases = listOf(
            39.9 to null, 40.0 to 0, 119.9 to 0, 120.0 to 1, 799.9 to 2, 800.0 to 3, 4_999.0 to 4, 5_000.0 to 5,
            16_000.0 to 5, 16_000.1 to null, Double.NaN to null,
        )
        for ((frequency, band) in cases) {
            assertEquals("$frequency Hz", band, FrequencyBands.bandIndex(frequency))
        }
    }

    @Test
    fun bandDelaySpreadAppliesToEveryPairOfActiveBands() {
        assertNull(controls(listOf(0, 1, 3, 0, 0, 0)).violation(allBands, 3 * ms))
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, 2, 4, 0, 0, 0)).violation(allBands, 3 * ms))
        assertEquals(4 * ms, controls(listOf(0, 2, 4, 0, 0, 0)).spreadNanos(allBands))
        // The device limit never exceeds the 3 ms trial cap.
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, 0, 4, 0, 0, 0)).violation(allBands, 10 * ms))
        // Without declared support, every band shares the common delay.
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, 1, 0, 0, 0, 0)).violation(allBands, 0))
    }

    @Test
    fun bandDelaysAreNonNegativeStartAtZeroAndCountChainResiduals() {
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(1, 2, 1, 1, 1, 1)).violation(allBands, 3 * ms))
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, -1, 0, 0, 0, 0)).violation(allBands, 3 * ms))
        val lastMuted = listOf(0.0, 0.0, 0.0, 0.0, 0.0, null)
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, 0, 0, 0, 0, 2), lastMuted).violation(allBands, 3 * ms))
        assertNull(controls(listOf(0, 0, 0, 0, 0, 0), lastMuted).violation(allBands, 0))

        val residuals = listOf(0, 2 * ms, 0, 0, 0, 0)
        assertEquals(PlanRejection.BAND_DELAY, controls(listOf(0, 0, 0, 0, 0, 0)).violation(allBands, ms, residuals))
        // Corrections that compensate the residual leave no spread.
        assertNull(controls(listOf(2, 0, 2, 2, 2, 2)).violation(allBands, ms, residuals))
        assertEquals(0L, controls(listOf(2, 0, 2, 2, 2, 2)).spreadNanos(allBands, residuals))
    }

    @Test
    fun gainsAreNeverPositiveNeverBelowMinus24AndNullOnUnsupportedBands() {
        val supported = listOf(false, true, true, true, true, true)
        assertNull(controls(listOf(0, 0, 0, 0, 0, 0), listOf(null, 0.0, -24.0, -3.0, 0.0, 0.0)).violation(supported, 0))
        assertEquals(PlanRejection.UNSUPPORTED_BAND, controls(listOf(0, 0, 0, 0, 0, 0)).violation(supported, 0))
        for (gain in listOf(0.1, -24.5, Double.NaN)) {
            val unsafe = controls(listOf(0, 0, 0, 0, 0, 0), listOf(null, 0.0, gain, 0.0, 0.0, 0.0))
            assertEquals("gain $gain", PlanRejection.UNSAFE_GAIN, unsafe.violation(supported, 0))
        }
        assertEquals(
            BandControls(listOf(null, 0.0, 0.0, 0.0, 0.0, 0.0), listOf(0, 0, 0, 0, 0, 0)),
            BandControls.neutral(supported),
        )
    }

    @Test(expected = IllegalArgumentException::class)
    fun controlsNeedOneValuePerBand() {
        BandControls(listOf(0.0), listOf(0))
    }
}
