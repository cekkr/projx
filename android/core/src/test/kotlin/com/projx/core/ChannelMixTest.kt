package com.projx.core

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** `docs/PROTOCOL.md` §11, with the vectors `ChannelMixTests.swift` shares. */
class ChannelMixTest {
    @Test
    fun layoutsMatchTheWire() {
        val layouts = ProgramLayout.entries
        assertEquals(listOf("mono", "stereo", "surround"), layouts.map { it.wireName })
        assertEquals(listOf(1, 2, 6), layouts.map { it.channelCount })
        assertEquals(listOf(1, 1, 3), layouts.map { it.streamCount })
        assertTrue(layouts.all { it.streamCount * it.channelsPerStream == it.channelCount })
        assertTrue(layouts.all { it.downmix.isSafe && it.downmix.gains.size == it.channelCount })
        assertEquals(listOf(0L, 20_000_000L, 20_000_000L), layouts.map { it.mixerLeadNanos })
    }

    @Test
    fun sharedSurroundPayloadVectors() {
        for (fields in vectors("surround-payload-vectors.tsv")) {
            val packets = ProgramLayout.SURROUND.packets(bytes(fields[0]))
            val expected = if (fields[1] == "-") null else fields.subList(1, 4).map { bytes(it).toList() }
            assertEquals(fields[0], expected, packets?.map { it.toList() })
        }
        assertEquals(1, ProgramLayout.STEREO.packets(bytes("f401"))?.size)
        assertNull(ProgramLayout.MONO.packets(byteArrayOf()))
    }

    @Test
    fun sharedChannelMixVectors() {
        val capabilities = SpeakerCapabilities(0, 1_000_000_000, List(6) { true })
        for ((name, gains, delays, expected) in vectors("channel-mix-vectors.tsv")) {
            val message = mutableMapOf<String, Any?>(
                "version" to 1, "delayNanos" to 0, "bandGainDb" to List(6) { 0 }, "bandDelayNanos" to List(6) { 0 },
            )
            for ((field, list) in listOf("channelGain" to gains, "channelDelayNanos" to delays)) {
                if (list != "-") message[field] = list.split(',').map { it.toDoubleOrNull() ?: it }
            }
            val decision = PlanAcceptance.decide(message, currentVersion = 0, capabilities)
            assertEquals(name, expected, decision.ack?.rejection?.wireName ?: "accept")
            assertEquals(name, expected == "accept", decision.accepted?.channelMix != null)
        }
    }

    @Test
    fun sharedMixerTrace() {
        var mixer = ChannelMixer(ProgramLayout.MONO)
        for ((step, kind, first, second, expected, checksum) in vectors("channel-mixer-vectors.tsv")) {
            when (kind) {
                "start" -> mixer = ChannelMixer(ProgramLayout.entries.first { it.wireName == first })
                "mix" -> mixer.retarget(ChannelMix(first.split(',').map { it.toDouble() }, second.split(',').map { it.toLong() }))
                "gap" -> assertNull(step, mixer.mix(0, null))
                else -> {
                    val trim = first.substringAfter(':', "0").toInt()
                    var sum = 0
                    var samples = shortArrayOf()
                    for (sequence in first.substringBefore(':').toLong()..second.toLong()) {
                        samples = requireNotNull(mixer.mix(sequence, input(sequence, mixer.layout.channelCount, trim))).samples
                        for (sample in samples) sum = sum * 31 + sample
                    }
                    assertEquals(step, expected, listOf(0, 1, 119, 240, 479).joinToString(",") { samples[it].toString() })
                    assertEquals(step, checksum.toLong(), sum.toLong() and 0xffff_ffffL)
                }
            }
        }
    }

    @Test
    fun aMonoProgramPassesUntouchedWhateverThePlan() {
        val mixer = ChannelMixer(ProgramLayout.MONO)
        mixer.retarget(ChannelMix(listOf(1.0, 0.0), listOf(0, 0)))
        val pcm = requireNotNull(ProgramPcmFrame.create(ShortArray(380) { (it + 100).toShort() }, leadingTrimFrames = 100))
        val mixed = requireNotNull(mixer.mix(3, pcm))
        assertArrayEquals(pcm.samples, mixed.samples)
        assertEquals(100, mixed.leadingTrimFrames)
    }

    @Test
    fun noMixIsLouderThanTheProgram() {
        // Full-scale correlated channels are the loudest input. A plan for another layout gives the downmix.
        for ((layout, mixes) in listOf(
            ProgramLayout.STEREO to listOf(listOf(1.0, 0.0), listOf(0.0, 1.0), listOf(0.5, 0.5)),
            ProgramLayout.SURROUND to
                listOf(listOf(0.854, 0.0, 0.0, 0.146, 0.0, 0.0), listOf(0.0, 0.0, 0.0, 0.146, 0.427, 0.427), listOf(1.0, 0.0)),
        )) {
            val mixer = ChannelMixer(layout)
            val loud = requireNotNull(
                ProgramPcmFrame.create(ShortArray(480 * layout.channelCount) { Short.MIN_VALUE }, channels = layout.channelCount),
            )
            var sequence = 0L
            for (gains in mixes) {
                mixer.retarget(ChannelMix(gains, gains.map { 0L }))
                repeat(120) {
                    val quietest = requireNotNull(mixer.mix(sequence, loud)).samples.max()
                    if (sequence > 5) assertTrue("$layout $sequence $quietest", quietest < -32_000)
                    sequence += 1
                }
            }
        }
    }

    private operator fun <T> List<T>.component6(): T = this[5]

    private fun input(sequence: Long, channels: Int, trim: Int) = ProgramPcmFrame.create(
        ShortArray((480 - trim) * channels) {
            val frame = sequence * 480 + trim + it / channels
            val channel = it % channels
            ((frame * (7 + 6 * channel) + 1_000 * channel) % 20_001 - 10_000).toInt().toShort()
        },
        trim, channels,
    )

    private fun vectors(name: String) = File("../../docs/$name").readLines().drop(1).map { it.split('\t') }

    private fun bytes(hex: String): ByteArray = if (hex == "-") byteArrayOf()
        else hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}
