package com.projx.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramFrameBufferTest {
    @Test
    fun theForwardWindowPreservesPacketsAtTheRingBoundary() {
        val buffer = requireNotNull(ProgramFrameBuffer.start<String>(10))
        assertEquals(300, ProgramFrameBuffer.CAPACITY)
        assertTrue(buffer.offer(10, "first"))
        assertTrue(buffer.offer(309, "last"))
        assertFalse(buffer.offer(310, "too far"))
        assertEquals("first", buffer.takeNext())

        assertTrue(buffer.offer(310, "next window"))
        assertFalse(buffer.offer(10, "expired"))
        for (sequence in 11L until 309) {
            assertEquals(sequence, buffer.nextSequence)
            assertNull(buffer.takeNext())
        }
        assertEquals("last", buffer.takeNext())
        assertEquals("next window", buffer.takeNext())
        assertEquals(311L, buffer.nextSequence)
    }

    @Test
    fun theSequenceCursorCannotWrap() {
        assertNull(ProgramFrameBuffer.start<String>(-1))
        val buffer = requireNotNull(ProgramFrameBuffer.start<String>(Long.MAX_VALUE - 1))
        assertTrue(buffer.offer(Long.MAX_VALUE, "last"))
        assertNull(buffer.takeNext())
        assertEquals("last", buffer.takeNext())
        assertFalse(buffer.offer(Long.MAX_VALUE, "repeat"))
        assertNull(buffer.nextSequence)
    }

    @Test
    fun sharedProgramPlaybackVectors() {
        val buffer = requireNotNull(ProgramFrameBuffer.start<Long>(100))
        val gaps = PlaybackGapTracker()
        val clock = ClockEstimate(offsetNanos = 1_000_000_000, uncertaintyNanos = 0)
        for (line in File("../../docs/program-playback-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val sequence = fields[1].toLong()
            if (fields[0] == "offer") {
                val accepted = buffer.offer(sequence, fields[2].toLong())
                assertEquals(line, fields[3] == "accepted", accepted)
            } else {
                assertEquals("take", fields[0])
                assertEquals(sequence, buffer.nextSequence)
                val submission = buffer.takeNext()?.let { readyLocal ->
                    PlaybackSchedule.frameSubmitTimeNanos(
                        hostStartNanos = 2_000_000_000 + sequence * DeliveryWindowEstimator.FRAME_DURATION_NANOS,
                        clock = clock, compensationDelayNanos = 20_000_000, outputLatencyNanos = 10_000_000,
                        earliestSubmitNanos = readyLocal,
                    )
                }
                val action = gaps.advance(frameReady = submission != null)
                assertEquals(line, PlaybackGapAction.valueOf(fields[3].uppercase()), action)
            }
        }
    }
}
