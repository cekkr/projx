package com.projx.core

import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PartyLinkTest {
    private val token = ByteArray(16) { it.toByte() }
    private val welcome = mapOf("v" to 0, "type" to "welcome", "protocolVersion" to 0, "peerId" to "speaker")
    private val joined = mapOf(
        "v" to 0, "type" to "session.joined", "sessionCode" to "ABC234", "peerId" to "speaker", "hostPeerId" to "host",
        "datagrams" to mapOf("port" to 8_787, "token" to "000102030405060708090a0b0c0d0e0f"),
    )
    private val announcement = mapOf(
        "v" to 0, "type" to "program.stream", "epoch" to 3, "firstSequence" to "4", "opusHead" to "4f707573486561640101380180bb0000000000",
    )

    @Test
    fun joinsOpensThePathAndPlaysItsFramesWithAClock() {
        val link = link()
        assertTrue(link.tick(0, null).isEmpty())
        assertEquals(listOf("session.join"), messages(link.receiveControl(welcome, 0)).map { it["type"] })
        assertEquals("joining", link.snapshot(false)["sync"])
        val offer = (link.receiveControl(joined, 0).first() as PartyLink.Effect.OpenDatagrams).offer
        assertEquals(8_787, offer.port)
        assertArrayEquals(token, offer.token)

        link.receiveControl(announcement, 0)
        assertTrue("no clock yet", link.receiveFrame(frame(4), 0).isEmpty())
        // The path is not open: probe over both connections.
        val first = link.tick(0, null)
        assertArrayEquals(ProgramTransport.encodeProbe(token, 0, 0), datagrams(first).single())
        assertEquals(listOf("clock.probe"), messages(first).map { it["type"] })
        link.receiveDatagram(reply(0), 2 * MS)
        link.tick(3 * MS, null)
        link.receiveDatagram(reply(3 * MS), 5 * MS)

        val play = link.receiveDatagram(frame(5), 6 * MS).single() as PartyLink.Effect.Play
        assertArrayEquals(frame(5), play.frame)
        assertEquals(5, play.sequence)
        assertEquals(3, play.stream.epoch)
        // Frame 6 is missing, and the open path replaces control probes.
        assertEquals(1, link.receiveDatagram(frame(7), 26 * MS).size)
        val later = link.tick(400 * MS, null)
        assertTrue(messages(later).isEmpty())
        assertTrue(datagrams(later).any { it.contentEquals(ProgramTransport.encodeRepair(token, 3, 6, 1)) })
        assertEquals(1_070 * MS, link.repairDeadlines(ClockEstimate(offsetNanos = 0, uncertaintyNanos = 0))(7))

        // The path dies: ask for the program over the control connection, and probe it once the last one expired.
        val fallback = messages(link.tick(600 * MS, null))
        assertEquals(listOf("program.fallback"), fallback.map { it["type"] })
        assertEquals(listOf("clock.probe"), messages(link.tick(2_000 * MS, null)).map { it["type"] })
        assertEquals("6", fallback.first()["from"])
    }

    @Test
    fun reportsItsWindowAndFollowsThePlanner() {
        val link = link(stageNanos = 35 * MS)
        link.receiveControl(welcome, 0)
        link.receiveControl(joined, 0)
        val peers = listOf(
            mapOf("peerId" to "host", "role" to "host", "name" to "Garden"), mapOf("peerId" to "speaker", "role" to "speaker", "name" to ""),
        )
        link.receiveControl(mapOf("v" to 0, "type" to "session.peers", "peers" to peers), 0)
        link.tick(0, null)
        assertTrue("nothing measured", windows(link.tick(MS, null)).isEmpty())

        val report = messages(link.tick(2 * MS, 120 * MS)).first()
        assertEquals("acoustic.report", report["type"])
        val observations = (report["observations"] as List<*>).map { it as Map<*, *> }
        assertEquals(listOf("host", "speaker"), observations.map { it["peerId"] })
        assertEquals(listOf(35 * MS, 0L), observations.map { it["propagationNanos"] })
        assertEquals(listOf(120 * MS), windows(listOf(PartyLink.Effect.Control(report))))

        // Small changes wait for the refresh, a later minimum only for the interval.
        assertTrue(windows(link.tick(5_000 * MS, 100 * MS)).isEmpty())
        assertTrue(windows(link.tick(1_000 * MS, 140 * MS)).isEmpty())
        assertTrue(windows(link.tick(5_050 * MS, 130 * MS)).isEmpty())
        assertEquals(listOf(141 * MS), windows(link.tick(5_100 * MS, 141 * MS)))
        assertEquals(listOf(90 * MS), windows(link.tick(8_000 * MS, 90 * MS)))
        assertTrue(windows(link.tick(37_000 * MS, 90 * MS)).isEmpty())
        assertEquals(listOf(90 * MS), windows(link.tick(38_000 * MS, 90 * MS)))

        assertEquals("calibrating", link.snapshot(false)["sync"])
        val plan = mapOf(
            "v" to 0, "type" to "acoustic.plan", "version" to 1, "delayNanos" to 135 * MS,
            "bandGainDb" to listOf(-3, -3, -3, -3, -3, null), "bandDelayNanos" to List(6) { 0 },
        )
        assertEquals(true, messages(link.receiveControl(plan, 38_001 * MS)).first()["accepted"])
        link.receiveControl(state("wavefront"), 38_001 * MS)
        assertEquals("calibrating", link.snapshot(false)["sync"])
        val joined = link.snapshot(true)
        assertEquals("in_sync", joined["sync"])
        assertEquals("Garden", joined["name"])
        assertEquals(1, joined["speakerCount"])
        val playback = (joined["details"] as Map<*, *>)["playback"]
        assertEquals(mapOf("afterStageMs" to 135.0, "timing" to "wavefront", "softerDb" to 3.0), playback)
        link.receiveControl(announcement, 38_001 * MS)
        val details = link.snapshot(true, DeliveryBound(200, 1, 42_500_000))["details"] as Map<*, *>
        assertEquals(mapOf("codec" to "Opus", "latencyMs" to 42.5, "lossPercent" to 0.5), details["delivery"])

        link.receiveControl(state("late"), 38_002 * MS)
        assertEquals("covered", link.snapshot(true)["sync"])
        link.receiveControl(state("excluded"), 38_003 * MS)
        assertEquals("standby", link.snapshot(true)["sync"])
        assertEquals(listOf(3_000 * MS), windows(link.tick(41_000 * MS, 3_000 * MS)))
        assertEquals("no_signal", link.snapshot(true)["sync"])
    }

    @Test
    fun takesDevelopmentHelpersOnPrivateAddressesOnly() {
        assertEquals(HelperLink("192.168.1.20", 8_787, "ABC234", 35_500_000), HelperLink.parse("ws://192.168.1.20:8787/ws", " abc234", "35.5"))
        for (host in listOf("127.0.0.1", "10.0.2.2", "172.16.0.1", "172.31.255.255")) {
            assertEquals(host, HelperLink.parse("ws://$host:1/ws", null, null)?.host)
        }
        for (url in listOf(
            "ws://8.8.8.8:8787/ws", "ws://172.32.0.1:8787/ws", "ws://192.169.0.1:8787/ws", "ws://10.0.0.256:1/ws", "ws://10.0.0:8787/ws",
            "ws://10.0.0.1:0/ws", "ws://10.0.0.1:65536/ws", "wss://10.0.0.1:8787/ws", "ws://10.0.0.1:8787/", "ws://localhost:8787/ws",
        )) {
            assertNull(url, HelperLink.parse(url, null, null))
        }
        for ((code, stage) in listOf("ABC104" to "1", "ABC234" to "-1", "ABC234" to "3001", "ABC234" to "nan", "ABC234" to "near")) {
            assertNull("$code $stage", HelperLink.parse("ws://10.0.0.1:8787/ws", code, stage))
        }
        assertNull(HelperLink.parse(null, null, null))
    }

    private fun link(stageNanos: Long? = null) = PartyLink(checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true)), stageNanos)

    private fun state(name: String) = mapOf("v" to 0, "type" to "acoustic.state", "state" to name, "planVersion" to 1)

    private fun messages(effects: List<PartyLink.Effect>) = effects.filterIsInstance<PartyLink.Effect.Control>().map { it.message }

    private fun datagrams(effects: List<PartyLink.Effect>) = effects.filterIsInstance<PartyLink.Effect.Datagram>().map { it.bytes }

    private fun windows(effects: List<PartyLink.Effect>) = messages(effects).mapNotNull { (it["delayWindow"] as? Map<*, *>)?.get("minNanos") }

    private fun reply(t0: Long): ByteArray =
        ByteBuffer.allocate(36).putInt(0x50585101).putLong(t0).putLong(1_000_000).putLong(1_000_010).putLong(7).array()

    /** Slot [sequence] of epoch 3 is captured at 10 ms times its number. */
    private fun frame(sequence: Long): ByteArray =
        ByteBuffer.allocate(33).putInt(0x50584101).putInt(3).putLong(sequence).putLong(sequence * 10 * MS).putLong(sequence * 10 * MS)
            .put(0xf0.toByte()).array()

    private companion object {
        const val MS = 1_000_000L
    }
}
