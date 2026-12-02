package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramRelayBufferTest {
    @Test
    fun sharedProgramRelayTrace() {
        var buffer: ProgramRelayBuffer? = null
        for (line in File("../../docs/program-relay-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val (operation, sequence, epoch, time, input) = fields
            val expected = fields[5]
            if (operation == "start") {
                buffer = ProgramRelayBuffer.start(stream(epoch.toLong()), sequence.toLong())
                assertEquals(line, expected == "accept", buffer != null)
                continue
            }
            val active = requireNotNull(buffer)
            when (operation) {
                "offer" -> assertEquals(line, expected == "accept", active.offer(
                    datagram(epoch.toLong(), sequence.toLong(), input.toByteOrNull()), arrivalLocalNanos = time.toLong(),
                ))
                "inventory" -> assertEquals(line, expected.split(',').filter { it != "-" }.map(String::toLong),
                    active.availableSequences())
                "repair" -> {
                    val packet = active.repairDatagram(sequence.toLong(), time.toLong(), input.toLong())
                    val expectedPacket = expected.toByteOrNull()?.let { datagram(epoch.toLong(), sequence.toLong(), it) }
                    assertArrayEquals(line, expectedPacket, packet)
                }
                "advance" -> assertEquals(line, expected == "accept", active.advanceWindow(startingAt = sequence.toLong()))
                else -> error("Unknown relay operation: $line")
            }
        }
    }

    @Test
    fun forwardsOriginalBytesThroughTwoRelaysToReceiver() {
        val stream = stream(epoch = 7)
        val first = requireNotNull(ProgramRelayBuffer.start(stream, firstSequence = 100))
        val second = requireNotNull(ProgramRelayBuffer.start(stream, firstSequence = 100))
        val receiver = requireNotNull(ProgramReceiver.start(stream, firstSequence = 100))
        val expected = datagram(7, 100, payload = 0x11)
        val incoming = expected.copyOf()
        assertTrue(first.offer(incoming, arrivalLocalNanos = 10_000_000))
        incoming[incoming.lastIndex] = 0xff.toByte()
        val firstCopy = requireNotNull(first.repairDatagram(100, 70_000_000, 75_000_000))
        assertArrayEquals(expected, firstCopy)
        assertTrue(second.offer(firstCopy, arrivalLocalNanos = 80_000_000))
        assertNull(second.repairDatagram(100, 139_999_999, 145_000_000))
        val secondCopy = requireNotNull(second.repairDatagram(100, 140_000_000, 145_000_000))
        assertTrue(receiver.offer(secondCopy, 150_000_000, ClockEstimate(offsetNanos = 0, uncertaintyNanos = 0)))
        secondCopy[secondCopy.lastIndex] = 0xff.toByte()
        assertArrayEquals(expected, second.repairDatagram(100, 141_000_000, 145_000_000))
        val packet = requireNotNull(receiver.beginDecode()?.packet)
        assertArrayEquals(byteArrayOf(0x11), packet.payload)
        assertEquals(1_000_000L, packet.captureReferenceNanos)
        assertEquals(2_000_000L, packet.presentationReferenceNanos)
    }

    private fun stream(epoch: Long): ProgramStream = requireNotNull(ProgramStream.parse(mapOf(
        "epoch" to epoch, "firstSequence" to "90", "opusHead" to "4f707573486561640101380180bb0000000000",
    )))

    private fun datagram(epoch: Long, sequence: Long, payload: Byte?): ByteArray {
        val bytes = ByteBuffer.allocate(if (payload == null) 32 else 33)
            .putInt(0x50584101).putInt(epoch.toInt()).putLong(sequence).putLong(1_000_000).putLong(2_000_000)
        if (payload != null) bytes.put(payload)
        return bytes.array()
    }
}
