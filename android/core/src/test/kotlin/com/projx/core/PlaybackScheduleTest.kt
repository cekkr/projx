package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Test

class PlaybackScheduleTest {
    @Test
    fun submitTimeAppliesOffsetDelayAndLatency() {
        val submit = PlaybackSchedule.localSubmitTimeNanos(
            hostStartNanos = 10_000_000,
            clock = ClockEstimate(offsetNanos = 1_000_000, uncertaintyNanos = 0),
            compensationDelayNanos = 250_000,
            outputLatencyNanos = 50_000,
        )
        assertEquals(9_200_000L, submit)
    }
}
