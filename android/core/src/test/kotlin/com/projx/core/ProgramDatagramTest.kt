package com.projx.core

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramDatagramTest {
    @Test
    fun sharedProgramDatagramVectors() {
        for (fields in vectors()) {
            val result = ProgramDatagram.parse(bytes(fields[1]))
            if (fields[2] == "reject") {
                assertNull(fields[0], result)
                continue
            }
            val frame = requireNotNull(result)
            assertEquals(fields[0], fields[2].toLong(), frame.epoch)
            assertEquals(fields[0], fields[3].toLong(), frame.sequence)
            assertEquals(fields[0], fields[4].toLong(), frame.captureReferenceNanos)
            assertEquals(fields[0], fields[5].toLong(), frame.presentationReferenceNanos)
            assertArrayEquals(fields[0], bytes(fields[6]), frame.payload)
        }
    }

    @Test
    fun respectsDatagramBoundariesAndOwnsPayloadBytes() {
        val ordinary = ordinaryDatagram()
        val largest = ordinary.copyOf(1_024)
        largest.fill(0xff.toByte(), ordinary.size)
        val parsed = requireNotNull(ProgramDatagram.parse(largest))
        assertEquals(992, parsed.payload.size)
        assertNull(ProgramDatagram.parse(largest.copyOf(1_025)))

        val frame = requireNotNull(ProgramDatagram.parse(ordinary))
        ordinary[ordinary.lastIndex] = 0xff.toByte()
        assertArrayEquals(byteArrayOf(0xfb.toByte(), 1, 0), frame.payload)
    }

    @Test
    fun buffersFirstCopyFromAnnouncedEpochAndKeepsClockPositionsDistinct() {
        val ordinary = ordinaryDatagram()
        val resetFrame = ordinary.copyOf().apply {
            this[7] = 8
            this[lastIndex] = 0xff.toByte()
        }
        val duplicate = ordinary.copyOf().apply { this[lastIndex] = 0x55 }
        assertNull(ProgramDatagramBuffer.start(0, 99))
        assertNull(ProgramDatagramBuffer.start(0x1_0000_0000, 99))
        assertNull(ProgramDatagramBuffer.start(7, -1))
        val buffer = requireNotNull(ProgramDatagramBuffer.start(7, 99))
        assertFalse(buffer.offer(ordinary.copyOf(20)))
        assertFalse(buffer.offer(resetFrame))
        assertTrue(buffer.offer(ordinary))
        assertFalse(buffer.offer(duplicate))
        assertEquals(99L, buffer.nextSequence)
        assertNull(buffer.takeNext())
        val frame = requireNotNull(buffer.takeNext())
        assertEquals(100L, frame.sequence)
        assertArrayEquals(byteArrayOf(0xfb.toByte(), 1, 0), frame.payload)
        assertFalse(buffer.offer(ordinary))

        val clock = ClockEstimate(offsetNanos = 1_000_000_000, uncertaintyNanos = 0)
        val estimator = DeliveryWindowEstimator()
        assertTrue(estimator.finalizeReceivedFrame(
            sequence = frame.sequence, captureReferenceNanos = frame.captureReferenceNanos,
            arrivalLocalNanos = 2_070_000_001, clock = clock,
        ))
        assertEquals(70_000_000L, estimator.estimate().availabilityNanos)
        val deadline = PlaybackSchedule.frameSubmitTimeNanos(
            hostStartNanos = frame.presentationReferenceNanos, clock = clock, compensationDelayNanos = 20_000_000,
            outputLatencyNanos = 10_000_000, earliestSubmitNanos = 2_110_000_001,
        )
        assertEquals(2_110_000_001L, deadline)

        val resetStream = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 8, "firstSequence" to "99", "opusHead" to "4f707573486561640101380180bb0000000000",
        )))
        val reset = requireNotNull(resetStream.makeBuffer(startingAt = 100))
        assertFalse(reset.offer(ordinary))
        assertTrue(reset.offer(resetFrame))
        val current = requireNotNull(reset.takeNext())
        assertEquals(8L, current.epoch)
        assertArrayEquals(byteArrayOf(0xfb.toByte(), 1, 0xff.toByte()), current.payload)
    }

    @Test
    fun sharedProgramStreamVectors() {
        for (fields in vectors("program-stream-vectors.tsv")) {
            val (name, epoch, firstSequence, opusHead, expected) = fields
            val message = mutableMapOf<String, Any>("epoch" to epoch.toDouble(), "firstSequence" to firstSequence, "opusHead" to opusHead)
            if (fields[6] != "-") message["layout"] = fields[6]
            if (fields[7] != "-") message["paLatencyNanos"] = fields[7].toDoubleOrNull() ?: fields[7]
            val stream = ProgramStream.parse(message)
            if (expected == "reject") {
                assertNull(name, stream)
            } else {
                val accepted = requireNotNull(stream) { name }
                assertEquals(name, epoch.toLong(), accepted.epoch)
                assertEquals(name, firstSequence.toLong(), accepted.firstSequence)
                assertEquals(name, opusHead, accepted.opusHead)
                assertEquals(name, fields[5], accepted.layout.wireName)
                assertEquals(name, fields[7].toLongOrNull() ?: 0L, accepted.paLatencyNanos)
            }
        }
    }

    @Test
    fun sharedCodecDelayVectors() {
        for ((name, opusHead, preSkip, codecDelayNanos) in vectors("codec-delay-vectors.tsv")) {
            val stream = requireNotNull(ProgramStream.parse(mapOf("epoch" to 1, "firstSequence" to "0", "opusHead" to opusHead))) { name }
            assertEquals(name, preSkip.toInt(), stream.preSkip)
            assertEquals(name, codecDelayNanos.toLong(), stream.codecDelayNanos)
        }
    }

    private fun vectors(name: String = "program-datagram-vectors.tsv"): List<List<String>> =
        File("../../docs/$name").readLines().drop(1).map { it.split('\t') }

    private fun ordinaryDatagram(): ByteArray = bytes(vectors().first { it[0] == "ordinary-frame" }[1])

    private fun bytes(hex: String): ByteArray = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}
