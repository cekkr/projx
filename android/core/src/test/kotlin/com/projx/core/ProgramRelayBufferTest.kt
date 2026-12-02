package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

    @Test
    fun sharedProgramMeshTrace() {
        val mesh = requireNotNull(ProgramMesh.start(stream(epoch = 7), firstSequence = 100))
        for (line in File("../../docs/program-mesh-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val (operation, linkId, sequence, epochOrDeadline, time) = fields
            val expected = fields[6]
            val accepted = when (operation) {
                "connect" -> mesh.connect(linkId)
                "disconnect" -> {
                    mesh.disconnect(linkId)
                    continue
                }
                "offer" -> mesh.offer(datagram(epochOrDeadline.toLong(), sequence.toLong(), payload = 17),
                    arrivalLocalNanos = time.toLong() * 1_000_000)
                "map" -> {
                    val held = fields[5].split(',').filter { it != "-" }.map(String::toLong)
                    val map = ProgramHaveMap.create(epochOrDeadline.toLong(), sequence.toLong(), held)
                    mesh.receiveHaveMap(map.encode(), from = linkId, receivedLocalNanos = time.toLong() * 1_000_000)
                }
                "advance" -> mesh.advanceWindow(startingAt = sequence.toLong())
                "send" -> {
                    var calls = 0
                    val sent = mesh.sendRepair(sequence.toLong(), to = linkId, nowLocalNanos = time.toLong() * 1_000_000,
                        sendBeforeLocalNanos = epochOrDeadline.toLong() * 1_000_000) { packet ->
                        calls++
                        assertArrayEquals(line, datagram(7, sequence.toLong(), payload = 17), packet)
                        expected != "declined"
                    }
                    assertEquals(line, expected == "sent", sent)
                    assertEquals(line, if (expected == "blocked") 0 else 1, calls)
                    continue
                }
                else -> error("Unknown mesh operation: $line")
            }
            assertEquals(line, expected == "accept", accepted)
        }
    }

    @Test
    fun exchangesInventoryAndRepairsOnlyTheMissingProgramFrame() {
        val stream = stream(epoch = 7)
        val sender = requireNotNull(ProgramMesh.start(stream, firstSequence = 100))
        val peer = requireNotNull(ProgramMesh.start(stream, firstSequence = 100))
        val receiver = requireNotNull(ProgramReceiver.start(stream, firstSequence = 100))
        assertTrue(sender.connect("peer"))
        val first = datagram(7, 100, payload = 17)
        val missing = datagram(7, 101, payload = 34)
        assertTrue(sender.offer(first, arrivalLocalNanos = 10_000_000))
        assertTrue(sender.offer(missing, arrivalLocalNanos = 20_000_000))
        assertTrue(peer.offer(first, arrivalLocalNanos = 40_000_000))
        val clock = ClockEstimate(offsetNanos = 0, uncertaintyNanos = 0)
        assertTrue(receiver.offer(first, arrivalLocalNanos = 40_000_000, clockAtReceipt = clock))
        val haveMap = requireNotNull(peer.haveMap())
        assertTrue(sender.receiveHaveMap(haveMap, from = "peer", receivedLocalNanos = 60_000_000))
        assertFalse(sender.sendRepair(100, to = "peer", nowLocalNanos = 80_000_000, sendBeforeLocalNanos = 100_000_000) {
            error("Peer already holds this frame")
        })
        var queued: ByteArray? = null
        assertTrue(sender.sendRepair(101, to = "peer", nowLocalNanos = 80_000_000, sendBeforeLocalNanos = 100_000_000) {
            queued = it
            true
        })
        val packet = requireNotNull(queued)
        assertArrayEquals(missing, packet)
        assertTrue(peer.offer(packet, arrivalLocalNanos = 90_000_000))
        assertTrue(receiver.offer(packet, arrivalLocalNanos = 90_000_000, clockAtReceipt = clock))
        val firstSlot = requireNotNull(receiver.beginDecode())
        receiver.finishDecode(firstSlot, decoded = false, clock = null, playableDelayNanos = null,
            outputLatencyNanos = 0, earliestSubmitNanos = 90_000_000)
        assertArrayEquals(byteArrayOf(34), receiver.beginDecode()?.packet?.payload)
        assertEquals(2, receiver.finalizeDueDeliverySlots(100_000_000) { if (it <= 101) 100_000_000 else null })
        val bound = receiver.deliveryBound()
        assertEquals(0, bound.missingFrameCount)
        assertEquals(89_000_000L, bound.availabilityNanos)
        assertEquals(124_000_000L, bound.minimumDelayNanos(
            outputLatencyNanos = 10_000_000, decodeNanos = 5_000_000, paOutputLatencyNanos = 0,
        ))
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
