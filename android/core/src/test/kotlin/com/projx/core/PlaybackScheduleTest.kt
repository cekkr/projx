package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class PlaybackScheduleTest {
    @Test
    fun sharedOutputClockVectors() {
        for (line in File("../../docs/output-clock-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            fun number(index: Int) = fields[index].toLong()
            val outputClock = OutputClock.create(
                earlier = OutputClockAnchor(number(1), number(2)),
                latest = OutputClockAnchor(number(3), number(4)),
                maxExtrapolationNanos = number(5),
            )
            val clock = fields[7].toLongOrNull()?.let { ClockEstimate(it, 0) }
            val actual = PlaybackSchedule.frameOutputPosition(
                hostStartNanos = number(6), clock = clock, compensationDelayNanos = number(8),
                acousticLatencyNanos = number(9), localNowNanos = number(10), outputClock = outputClock,
                earliestWritableFrame = number(11),
            )
            val expected = if (fields[12] == "reject") null else number(12)
            assertEquals(fields[0], expected, actual)
        }
    }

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
