package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class PlaybackScheduleTest {
    @Test
    fun sharedPlaybackScheduleVectors() {
        for (line in File("../../docs/playback-schedule-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val clock = fields[2].toLongOrNull()?.let { ClockEstimate(it, 0) }
            val expected = if (fields[6] == "reject") null else fields[6].toLong()
            val actual = PlaybackSchedule.frameSubmitTimeNanos(
                hostStartNanos = fields[1].toLong(), clock = clock, compensationDelayNanos = fields[3].toLong(),
                outputLatencyNanos = fields[4].toLong(), earliestSubmitNanos = fields[5].toLong(),
            )
            assertEquals(fields[0], expected, actual)
        }
    }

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
