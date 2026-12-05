package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class CaptureClockTest {
    @Test
    fun localAnchorUsesObservedClockAndAddsUncertainties() {
        val clock = ClockEstimate(offsetNanos = -2_000, uncertaintyNanos = 300)
        val anchor = CaptureClockAnchor.fromLocal(frame = 48, localNanos = 100_000, timestampUncertaintyNanos = 200, clock = clock)
        assertEquals(CaptureClockAnchor(48, 98_000, 500), anchor)
        assertEquals(null, CaptureClockAnchor.fromLocal(0, Long.MIN_VALUE, 0, clock))
        assertEquals(null, CaptureClockAnchor.fromLocal(0, 0, Long.MAX_VALUE, clock))
        assertEquals(null, CaptureClockAnchor.fromLocal(0, 0, 0, null))
    }

    @Test
    fun sharedCaptureClockVectors() {
        for (line in File("../../docs/capture-clock-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val anchors = fields[4].split(';').map { anchor ->
                val (frame, time, uncertainty) = anchor.split(',').map(String::toLong)
                CaptureClockAnchor(frame, time, uncertainty)
            }
            val ratio = CaptureClock.rateRatio(anchors, fields[1].toInt())
            if (fields[2] == "reject") {
                assertEquals(fields[0], null, ratio)
            } else {
                assertEquals(fields[0], fields[2].toDouble(), ratio ?: Double.NaN, fields[3].toDouble())
            }
        }
    }
}
