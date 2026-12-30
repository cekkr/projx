package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Speakers joined by links that take 20 ms, each fed by its own helper. */
private class Neighbourhood(ranks: Map<String, Long>, links: List<Pair<String, String>>) {
    private class Transit(val at: Long, val from: String, val to: String, val message: ByteArray)

    val speakers = ranks.mapValues { NeighbourExchange(it.value) }.toSortedMap()
    var canShare = ranks.keys.toSet()
    var cutOff = emptySet<String>()

    /** Bytes a link takes in one tick. */
    var room = Int.MAX_VALUE

    /** Speakers whose links carry nothing for now. */
    var silent = emptySet<String>()

    /** Program frames each speaker got from its neighbours, with their times in ms, and how many messages brought them. */
    val brought = ranks.mapValues { mutableListOf<Pair<Long, Long>>() }
    var programMessages = 0
    private val transit = mutableListOf<Transit>()
    private var nowMs = 0L

    init {
        val stream = ProgramStream.parse(mapOf("epoch" to 7, "firstSequence" to "0", "opusHead" to "4f707573486561640101380180bb0000000000"))
        speakers.values.forEach { it.follow(checkNotNull(stream)) }
        for ((a, b) in links) {
            speakers.getValue(a).connect(b)
            speakers.getValue(b).connect(a)
        }
    }

    /** Runs in steps of 5 ms. [feed] says which slots a speaker's own network brings. */
    fun run(untilMs: Long, feed: (String, Long) -> Boolean) {
        while (nowMs < untilMs) {
            val now = nowMs * MS
            for (item in transit.filter { it.at <= nowMs }) {
                val speaker = speakers.getValue(item.to)
                for (frame in speaker.receive(item.message, item.from, now)) {
                    val sequence = checkNotNull(ProgramDatagram.parse(frame)).sequence
                    speaker.hold(frame, sequence, now)
                    brought.getValue(item.to) += sequence to nowMs
                }
            }
            transit.removeAll { it.at <= nowMs }
            for ((name, speaker) in speakers) {
                if (nowMs % 10 == 0L && feed(name, nowMs / 10)) speaker.hold(frame(nowMs / 10), nowMs / 10, now)
                for (due in speaker.tick(now, name in canShare, name in cutOff) { room }) {
                    if (name in silent || due.id in silent) continue
                    if (ProgramBundle.unpack(due.message).isNotEmpty()) programMessages++
                    transit += Transit(nowMs + 20, name, due.id, due.message)
                }
            }
            nowMs += 5
        }
    }

    private fun frame(sequence: Long): ByteArray =
        ByteBuffer.allocate(152).putInt(0x50584101).putInt(7).putLong(sequence).putLong(sequence * 10 * MS).putLong(sequence * 10 * MS).array()

    private companion object {
        const val MS = 1_000_000L
    }
}

class NeighbourExchangeTest {
    @Test
    fun sharedStandingVectors() {
        for (line in File("../../docs/neighbour-standing-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val message = fields[0].chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val status = NeighbourExchange.parse(message)
            assertEquals(line, fields[1].toLongOrNull(), status?.epoch)
            if (status == null) continue
            assertEquals(line, listOf(fields[2], fields[3]), listOf(status.rank.toString(), status.standing.ordinal.toString()))
            assertArrayEquals(line, message, NeighbourExchange.encode(status))
        }
    }

    @Test
    fun twoSpeakersTakeHalfEachAndSwap() {
        val party = Neighbourhood(mapOf("a" to 5L, "b" to 9L), listOf("a" to "b"))
        val (a, b) = party.speakers.values.toList()
        party.run(300) { _, _ -> true }
        assertEquals(0L, a.half)
        assertEquals(1L, b.half)
        party.brought.values.forEach { it.clear() }
        party.run(2_300) { name, sequence -> NeighbourExchange.half(sequence) == if (name == "a") 0L else 1L }
        for ((name, half) in listOf("a" to 1L, "b" to 0L)) {
            // The half taken over began before this did, and the last frames are on their way.
            val got = party.brought.getValue(name).filter { it.first in 32L..223 }
            assertEquals(name, (32L..223).filter { NeighbourExchange.half(it) == half }, got.map { it.first }.sorted())
            assertTrue("sent as soon as it is here", got.all { it.second - 10 * it.first == 20L })
        }

        // One can no longer afford it. Both know within a message, and neither starts again at once.
        party.canShare = setOf("a")
        party.run(2_400) { _, _ -> true }
        assertTrue(party.speakers.values.none { it.isSharing })
        party.canShare = setOf("a", "b")
        party.run(12_200) { _, _ -> true }
        assertTrue(party.speakers.values.none { it.isSharing })
        party.run(12_600) { _, _ -> true }
        assertTrue(party.speakers.values.all { it.isSharing })

        // A partner that falls silent is gone.
        party.silent = setOf("b")
        party.run(13_000) { _, _ -> true }
        assertEquals(null, a.half)
    }

    @Test
    fun aChainPairsUpWithoutLeavingAnyoneHanging() {
        // b and c are the closest in rank, so a stays alone.
        val party = Neighbourhood(mapOf("a" to 0b1000L, "b" to 0b0010L, "c" to 0b0011L), listOf("a" to "b", "b" to "c"))
        val (a, b, c) = party.speakers.values.toList()
        party.run(500) { _, _ -> true }
        assertEquals(listOf(null, 0L, 1L), listOf(a.half, b.half, c.half))
        // c leaves, and b turns to a once it has rested.
        b.disconnect("c")
        c.disconnect("b")
        party.run(11_000) { _, _ -> true }
        assertEquals(listOf(1L, 0L), listOf(a.half, b.half))
    }

    @Test
    fun oneNeighbourCarriesASpeakerWithoutNetwork() {
        val party = Neighbourhood(mapOf("a" to 1L, "b" to 2L, "c" to 3L), listOf("a" to "b", "a" to "c"))
        party.canShare = emptySet()
        party.run(500) { _, _ -> true }
        assertTrue("nobody misses anything", party.brought.values.all { it.isEmpty() })
        party.cutOff = setOf("a")
        party.run(1_500) { name, _ -> name != "a" }
        val got = party.brought.getValue("a")
        val sequences = got.map { it.first }.toSet()
        assertTrue(sequences.containsAll((50L..144).toList()))
        assertTrue("c holds back", got.size < 1.1 * sequences.size)
        assertTrue(got.filter { it.first > 60 }.all { it.second - 10 * it.first <= 25 })
    }

    @Test
    fun bringsALateFrameAndRespectsTheLinksRoom() {
        val party = Neighbourhood(mapOf("a" to 1L, "b" to 2L), listOf("a" to "b"))
        val got = party.brought.getValue("a")
        party.canShare = emptySet()
        party.run(1_000) { name, sequence -> name == "b" || sequence != 20L }
        assertEquals(listOf(20L), got.map { it.first })
        assertTrue(got[0].second - 200 >= 180)

        // A link that takes two frames a tick, then none, and catches up in bundles once it can.
        party.cutOff = setOf("a")
        party.room = 0
        party.run(1_400) { name, _ -> name == "b" }
        assertEquals(1, got.size)
        party.room = 320
        party.programMessages = 0
        party.run(1_700) { name, _ -> name == "b" }
        assertTrue(got.map { it.first }.toSet().containsAll((100L..164).toList()))
        assertTrue(party.programMessages < 60)
    }
}
