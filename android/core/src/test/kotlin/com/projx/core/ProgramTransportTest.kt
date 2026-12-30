package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramTransportTest {
    private val token = ByteArray(16) { it.toByte() }

    @Test
    fun sharedDatagramPathVectors() {
        for (fields in vectors("datagram-path-vectors.tsv")) {
            val datagram = bytes(fields[1])
            when (fields[0]) {
                "probe" -> assertArrayEquals(
                    datagram, ProgramTransport.encodeProbe(bytes(fields[2]), fields[3].toLong(), fields[4].toULong().toLong()),
                )
                "reply" -> {
                    val reply = ProgramTransport.Reply(fields[2].toLong(), fields[3].toLong(), fields[4].toLong(), fields[5].toULong().toLong())
                    assertEquals(reply, ProgramTransport.parseReply(datagram))
                    assertNull(ProgramTransport.parseReply(datagram.copyOf(datagram.size - 1)))
                    assertNull(ProgramTransport.parseReply(byteArrayOf(0) + datagram.drop(1)))
                }
                else -> assertArrayEquals(
                    datagram,
                    ProgramTransport.encodeRepair(bytes(fields[2]), fields[3].toLong(), fields[4].toLong(), bitmap(fields[5], fields[4].toLong())),
                )
            }
        }
    }

    @Test
    fun sharedRepairTrace() {
        val repair = ProgramRepair()
        for ((row, fields) in vectors("program-repair-vectors.tsv").withIndex()) {
            val at = fields[2].toLong()
            if (fields[0] == "frame") {
                repair.receive(fields[1].toLong(), 0, at)
                continue
            }
            val request = repair.request(at, fields[3].toLong())
            assertEquals("row $row", fields[4].toLongOrNull(), request?.firstSequence)
            if (request != null) assertEquals("row $row", bitmap(fields[5], request.firstSequence), request.missing)
        }
    }

    @Test
    fun probesFourTimesASecondAndConfirmsItsAddress() {
        val transport = ProgramTransport(token)
        val start = 500 * MS
        assertArrayEquals(ProgramTransport.encodeProbe(token, 0, 0), transport.probe(start))
        assertNull(transport.probe(start + 249 * MS))

        // The reply measures the clock and brings the cookie, which goes back at once.
        val sample = transport.receive(reply(0, 7), start + 2 * MS)
        assertEquals(ProgramTransport.Event.Clock(ClockSample(start, 1_000, 1_010, start + 2 * MS)), sample)
        assertFalse(transport.isActive(start + 2 * MS))
        assertNull("a reply counts once", transport.receive(reply(0, 7), start + 3 * MS))
        assertArrayEquals(ProgramTransport.encodeProbe(token, 3 * MS, 7), transport.probe(start + 3 * MS))
        transport.receive(reply(3 * MS, 7), start + 5 * MS)
        assertTrue(transport.isActive(start + 5 * MS))
        assertFalse(transport.isActive(start + 5 * MS + ProgramTransport.PATH_TIMEOUT_NANOS))

        assertNull(transport.probe(start + 252 * MS))
        assertNotNull(transport.probe(start + 1_800 * MS))
        assertNotNull(transport.probe(start + 2_800 * MS))
        // Too late to say anything about the clock, and one never sent.
        assertNull(transport.receive(reply(1_800 * MS, 7), start + 3_800 * MS))
        assertNull(transport.receive(reply(9, 7), start + 2_801 * MS))
        // The network moved this phone to another address.
        transport.receive(reply(2_800 * MS, 9), start + 2_802 * MS)
        assertArrayEquals(ProgramTransport.encodeProbe(token, 2_803 * MS, 9), transport.probe(start + 2_803 * MS))
    }

    @Test
    fun asksForMissingFramesOfTheAnnouncedEpochOnAnOpenPath() {
        val transport = ProgramTransport(token)
        assertNull("nothing is announced", transport.receive(frame(3, 10), 0))
        val stream = ProgramStream.parse(mapOf("epoch" to 3, "firstSequence" to "0", "opusHead" to "4f707573486561640101380180bb0000000000"))
        transport.follow(stream)
        assertArrayEquals(frame(3, 10), (transport.receive(frame(3, 10), 0) as ProgramTransport.Event.Program).datagram)
        assertNull(transport.receive(frame(2, 11), 0))
        assertTrue(transport.receiveProgram(frame(3, 12), 20 * MS))
        assertNull("the path is not open", transport.repairRequest(40 * MS))

        transport.probe(40 * MS)
        transport.receive(reply(0, 7), 41 * MS)
        transport.probe(42 * MS)
        transport.receive(reply(2 * MS, 7), 43 * MS)
        assertArrayEquals(ProgramTransport.encodeRepair(token, 3, 11, 1), transport.repairRequest(44 * MS))
        assertNull(transport.repairRequest(44 * MS))

        // Slot 12 was captured at 120 ms on a reference clock 50 ns ahead.
        val clock = ClockEstimate(offsetNanos = 50, uncertaintyNanos = 0)
        assertEquals(1_120 * MS - 50, transport.repairDeadlines(clock)(12))
        assertEquals(1_090 * MS - 50, transport.repairDeadlines(clock)(9))
        assertNull(transport.repairDeadlines(null)(12))
        assertNull(transport.repairDeadlines(clock)(Long.MAX_VALUE))
        transport.follow(null)
        assertNull(transport.repairRequest(400 * MS))
        assertNull(transport.repairDeadlines(clock)(12))
    }

    @Test
    fun fallsBackWhenAnOpenPathGoesSilent() {
        val transport = ProgramTransport(token)
        transport.follow(ProgramStream.parse(mapOf("epoch" to 3, "firstSequence" to "0", "opusHead" to "4f707573486561640101380180bb0000000000")))
        transport.probe(0)
        transport.receive(reply(0, 7), MS)
        assertNull("the path never opened", transport.fallBack(900 * MS))
        transport.probe(900 * MS)
        transport.receive(reply(900 * MS, 7), 901 * MS)
        for (sequence in listOf(4L, 5L, 7L)) transport.receive(frame(3, sequence), 1_000 * MS)
        // Frames over the control connection are no sign of life.
        transport.receiveProgram(frame(3, 8), 1_400 * MS)
        assertNull(transport.fallBack(1_499 * MS))
        assertEquals(ProgramTransport.Fallback(6), transport.fallBack(1_500 * MS))
        assertFalse(transport.isActive(1_500 * MS))
        assertNull(transport.fallBack(1_500 * MS))
        assertArrayEquals(ProgramTransport.encodeProbe(token, 1_501 * MS, 0), transport.probe(1_501 * MS))
    }

    @Test
    fun validatesTheHelpersOffer() {
        val hex = "000102030405060708090a0b0c0d0e0f"
        val offer = requireNotNull(DatagramOffer.parse(mapOf("port" to 8_787, "token" to hex)))
        assertEquals(8_787, offer.port)
        assertArrayEquals(token, offer.token)
        for (bad in listOf(
            mapOf("port" to 0, "token" to hex), mapOf("port" to 65_536, "token" to hex), mapOf("port" to 1.5, "token" to hex), mapOf("port" to 1),
            mapOf("port" to 1, "token" to hex.dropLast(1)), mapOf("port" to 1, "token" to hex.uppercase()), null,
        )) assertNull(DatagramOffer.parse(bad))
    }

    private fun reply(t0: Long, cookie: Long): ByteArray =
        ByteBuffer.allocate(36).putInt(0x50585101).putLong(t0).putLong(1_000).putLong(1_010).putLong(cookie).array()

    /** Slot [sequence] is captured at 10 ms times its number. */
    private fun frame(epoch: Int, sequence: Long): ByteArray =
        ByteBuffer.allocate(33).putInt(0x50584101).putInt(epoch).putLong(sequence).putLong(sequence * 10 * MS).putLong(sequence * 10 * MS)
            .put(0xf0.toByte()).array()

    private fun bitmap(list: String, first: Long): Long = list.split(',').fold(0L) { bits, slot -> bits or (1L shl (slot.toLong() - first).toInt()) }

    private fun bytes(hex: String): ByteArray = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private fun vectors(name: String): List<List<String>> = File("../../docs/$name").readLines().drop(1).map { it.split('\t') }

    private companion object {
        const val MS = 1_000_000L
    }
}
