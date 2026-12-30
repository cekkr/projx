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
    private val joined = joined(bundles = true)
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
        assertTrue(offer.bundles)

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
        assertArrayEquals(frame(5), play.arrival.frame)
        assertEquals(5, play.arrival.sequence)
        assertEquals(6 * MS, play.arrival.atNanos)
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
    fun asksForAsMuchInADatagramAsThePlanLeavesTimeFor() {
        val link = open(delayMs = 400)
        assertTrue("not yet for long enough", deliveries(link.tick(10 * MS, 190 * MS)).isEmpty())
        assertTrue(deliveries(link.tick(2_009 * MS, 190 * MS)).isEmpty())
        assertEquals(listOf(8 to null), deliveries(link.tick(2_010 * MS, 190 * MS)))
        assertTrue(deliveries(link.tick(2_020 * MS, 200 * MS)).isEmpty())
        // Less time than each size needs: 200, 120 and 80 ms.
        assertEquals(listOf(4 to null), deliveries(link.tick(2_030 * MS, 201 * MS)))
        assertEquals(listOf(2 to null), deliveries(link.tick(2_040 * MS, 281 * MS)))
        assertEquals(listOf(1 to null), deliveries(link.tick(2_050 * MS, 321 * MS)))
        // A moment without enough time starts the wait again.
        assertTrue(deliveries(link.tick(2_060 * MS, 190 * MS)).isEmpty())
        assertTrue(deliveries(link.tick(4_000 * MS, 321 * MS)).isEmpty())
        assertTrue(deliveries(link.tick(4_070 * MS, 190 * MS)).isEmpty())
        assertEquals(listOf(8 to null), deliveries(link.tick(6_070 * MS, 190 * MS)))
        link.receiveControl(state("late"), 6_080 * MS)
        assertEquals("a silent speaker has no plan to spare", listOf(1 to null), deliveries(link.tick(6_080 * MS, 190 * MS)))
    }

    @Test
    fun asksNothingOfAnOlderHelper() {
        val link = open(delayMs = 400, bundles = false)
        assertTrue(deliveries(link.tick(10 * MS, 50 * MS)).isEmpty())
        assertTrue(deliveries(link.tick(3_000 * MS, 50 * MS)).isEmpty())
    }

    @Test
    fun sharesWithANeighbourAndSaysWhichHalfItTakes() {
        val links = mapOf("a" to open(delayMs = 400, rank = 5), "b" to open(delayMs = 400, rank = 9))
        val a = links.getValue("a")
        assertTrue(a.connectNeighbour("b"))
        assertTrue(links.getValue("b").connectNeighbour("a"))
        val asked = mapOf("a" to mutableListOf<Pair<Int, Any?>>(), "b" to mutableListOf())
        val minimums = mutableListOf<Any>()
        var minimum = 200 * MS

        /** Both helpers bring everything, or each only its phone's half. */
        fun run(slots: LongRange, halves: Boolean = false) {
            for (slot in slots) {
                val now = slot * 10 * MS
                for ((name, link) in links) {
                    if (!halves || NeighbourExchange.half(slot) == (if (name == "a") 0L else 1L)) link.receiveDatagram(frame(slot), now)
                }
                for ((name, link) in links) {
                    val effects = link.tick(now, minimum)
                    asked.getValue(name) += deliveries(effects)
                    minimums.addAll(windows(effects))
                    for (probe in datagrams(effects).filter { it.size == 36 }) {
                        link.receiveDatagram(reply(ByteBuffer.wrap(probe).getLong(20), now), now + MS)
                    }
                    for (effect in effects.filterIsInstance<PartyLink.Effect.Neighbour>()) {
                        links.getValue(effect.id).receiveNeighbour(effect.message, name, now)
                    }
                }
            }
        }
        run(4L..39)
        assertEquals(1 to 0L, asked["a"]?.first())
        assertEquals(1 to 1L, asked["b"]?.first())
        run(40L..799, halves = true)
        assertEquals("bundles stay short enough for half a program", 4 to 0L, asked["a"]?.last())
        val delivery = (a.snapshot(false)["details"] as Map<*, *>)["delivery"] as Map<*, *>
        assertEquals("both", delivery["route"])
        assertEquals(47.0, delivery["bluetoothPercent"] as Double, 4.0)

        // Frames that take the second trip come later. The planner hears of it only when the plan cannot hold.
        minimums.clear()
        minimum = 340 * MS
        run(800L..1_099, halves = true)
        assertTrue(minimums.all { it == 200 * MS })
        assertEquals(4 to 0L, asked["a"]?.last())
        minimum = 360 * MS
        run(1_100L..1_109)
        assertEquals("too little time to go on", 1 to null, asked["a"]?.last())
        minimum = 410 * MS
        run(1_110L..1_399)
        assertEquals(410 * MS, minimums.last())
    }

    @Test
    fun aNeighbourBridgesASilentNetwork() {
        val link = open(delayMs = 400, rank = 1)
        val neighbour = open(delayMs = 400, rank = 2)
        link.connectNeighbour("n")
        neighbour.connectNeighbour("p")
        val played = mutableSetOf<Long>()
        for (slot in 4L..149) {
            val now = slot * 10 * MS
            val effects = (if (slot < 50) link.receiveDatagram(frame(slot), now) else emptyList()).toMutableList()
            neighbour.receiveDatagram(frame(slot), now)
            for (effect in neighbour.tick(now, 300 * MS).filterIsInstance<PartyLink.Effect.Neighbour>()) {
                effects += link.receiveNeighbour(effect.message, "n", now)
            }
            played += effects.filterIsInstance<PartyLink.Effect.Play>().map { it.arrival.sequence }
            for (effect in link.tick(now, 300 * MS).filterIsInstance<PartyLink.Effect.Neighbour>()) {
                neighbour.receiveNeighbour(effect.message, "p", now)
            }
        }
        assertTrue(played.containsAll((4L..147).toList()))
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

    private fun link(stageNanos: Long? = null, rank: Long = 0) =
        PartyLink(checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true)), stageNanos, rank)

    private fun joined(bundles: Boolean) = mapOf(
        "v" to 0, "type" to "session.joined", "sessionCode" to "ABC234", "peerId" to "speaker", "hostPeerId" to "host",
        "datagrams" to mapOf("port" to 8_787, "token" to "000102030405060708090a0b0c0d0e0f", "bundles" to bundles),
    )

    /** Joined at time zero with a clock, an open path, a stream and a plan to play. */
    private fun open(delayMs: Long, rank: Long = 0, bundles: Boolean = true): PartyLink {
        val link = link(rank = rank)
        link.receiveControl(welcome, 0)
        link.receiveControl(joined(bundles), 0)
        link.receiveControl(announcement, 0)
        for (t0 in listOf(0L, 2 * MS)) {
            link.tick(t0, null)
            link.receiveDatagram(reply(t0), t0 + MS)
        }
        link.tick(4 * MS, 0)
        val plan = mapOf(
            "v" to 0, "type" to "acoustic.plan", "version" to 1, "delayNanos" to delayMs * MS,
            "bandGainDb" to List(6) { 0 }, "bandDelayNanos" to List(6) { 0 },
        )
        assertEquals(true, messages(link.receiveControl(plan, 5 * MS)).first()["accepted"])
        link.receiveControl(state("aligned"), 5 * MS)
        checkNotNull(link.session.playablePlan)
        return link
    }

    /** The `program.delivery` messages, as frames in a datagram and the half. */
    private fun deliveries(effects: List<PartyLink.Effect>): List<Pair<Int, Any?>> =
        messages(effects).filter { it["type"] == "program.delivery" }.map { it["framesPerDatagram"] as Int to it["half"] }

    private fun state(name: String) = mapOf("v" to 0, "type" to "acoustic.state", "state" to name, "planVersion" to 1)

    private fun messages(effects: List<PartyLink.Effect>) = effects.filterIsInstance<PartyLink.Effect.Control>().map { it.message }

    private fun datagrams(effects: List<PartyLink.Effect>) = effects.filterIsInstance<PartyLink.Effect.Datagram>().map { it.bytes }

    private fun windows(effects: List<PartyLink.Effect>) = messages(effects).mapNotNull { (it["delayWindow"] as? Map<*, *>)?.get("minNanos") }

    private fun reply(t0: Long, reference: Long = 1_000_000): ByteArray =
        ByteBuffer.allocate(36).putInt(0x50585101).putLong(t0).putLong(reference).putLong(reference + 10).putLong(7).array()

    /** Slot [sequence] of epoch 3 is captured at 10 ms times its number. */
    private fun frame(sequence: Long): ByteArray =
        ByteBuffer.allocate(33).putInt(0x50584101).putInt(3).putLong(sequence).putLong(sequence * 10 * MS).putLong(sequence * 10 * MS)
            .put(0xf0.toByte()).array()

    private companion object {
        const val MS = 1_000_000L
    }
}
