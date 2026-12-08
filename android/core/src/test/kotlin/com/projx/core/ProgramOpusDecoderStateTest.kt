package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramOpusDecoderStateTest {
    @Test
    fun lossPacketsPreserveTenMillisecondMonoFraming() {
        for (line in File("../../docs/program-opus-vectors.tsv").readLines().drop(1)) {
            val (payload, lossPayload) = line.split('\t')
            val actual = ProgramOpusDecoderState.makeLossPayload(bytes(payload))
            if (lossPayload == "-") assertNull(line, actual)
            else assertArrayEquals(line, bytes(lossPayload), actual)
        }
    }

    @Test
    fun preSkipSpansSlotsAndCountsNativeTrimOnce() {
        val stream = stream("5802")
        val receiver = requireNotNull(ProgramReceiver.start(stream, firstSequence = 101))
        val decoder = ProgramOpusDecoderState(stream)
        val beforeAudio = slot(receiver, 101, null)
        val first = slot(receiver, 102, bytes("f011"))
        val loss = slot(receiver, 103, null)
        val third = slot(receiver, 104, bytes("e92243"))
        val stereo = slot(receiver, 105, bytes("f411"))
        val rawFirst = requireNotNull(ProgramPcmFrame.create(ShortArray(360) { (it + 120).toShort() }, leadingTrimFrames = 120))
        val raw = requireNotNull(ProgramPcmFrame.create(ShortArray(480) { it.toShort() }))
        val inputs = mutableListOf<List<Byte>>()

        assertNull(decoder.decode(beforeAudio) { inputs.add(it.toList()); raw })
        assertTrue(inputs.isEmpty())
        val startup = requireNotNull(decoder.decode(first) { inputs.add(it.toList()); rawFirst }?.decoded)
        assertEquals(480, startup.leadingTrimFrames)
        assertTrue(startup.samples.isEmpty())
        val concealed = requireNotNull(decoder.decode(loss) { inputs.add(it.toList()); raw })
        assertNull(concealed.decoded)
        assertEquals(120, concealed.concealment!!.leadingTrimFrames)
        assertEquals(120, concealed.concealment.samples.first().toInt())
        val resumed = requireNotNull(decoder.decode(third) { inputs.add(it.toList()); raw }?.decoded)
        assertArrayEquals(raw.samples, resumed.samples)
        val replaced = requireNotNull(decoder.decode(stereo) { inputs.add(it.toList()); raw })
        assertNull(replaced.decoded)
        assertArrayEquals(raw.samples, replaced.concealment?.samples)
        assertNull(decoder.decode(stereo) { inputs.add(it.toList()); raw })
        assertEquals(listOf("f011", "f0", "e92243", "e9").map { bytes(it).toList() }, inputs)
    }

    @Test
    fun nativePrefixDoesNotDoubleTrimFirstAudibleSlot() {
        val stream = stream("3801")
        val receiver = requireNotNull(ProgramReceiver.start(stream, firstSequence = 100))
        val first = slot(receiver, 100, bytes("f0"))
        val full = requireNotNull(ProgramPcmFrame.create(ShortArray(480) { it.toShort() }))
        val partial = requireNotNull(ProgramPcmFrame.create(ShortArray(360) { (it + 120).toShort() }, leadingTrimFrames = 120))
        for (raw in listOf(full, partial)) {
            val decoder = ProgramOpusDecoderState(stream)
            val result = requireNotNull(decoder.decode(first) { raw }?.decoded)
            assertEquals(312, result.leadingTrimFrames)
            assertArrayEquals(ShortArray(168) { (it + 312).toShort() }, result.samples)
        }
    }

    private fun stream(preSkipHex: String): ProgramStream = requireNotNull(ProgramStream.parse(mapOf(
        "epoch" to 7, "firstSequence" to "100", "opusHead" to "4f707573486561640101${preSkipHex}80bb0000000000",
    )))

    private fun slot(receiver: ProgramReceiver, sequence: Long, payload: ByteArray?): ProgramDecodeSlot {
        if (payload != null) {
            val wire = ByteBuffer.allocate(32 + payload.size).putInt(0x50584101).putInt(7).putLong(sequence)
                .putLong(0).putLong(0).put(payload).array()
            assertTrue(receiver.offer(wire, 0, null))
        }
        val slot = requireNotNull(receiver.beginDecode())
        receiver.finishDecode(slot, decoded = false, clock = null, playableDelayNanos = null, outputLatencyNanos = 0,
            earliestSubmitNanos = 0)
        return slot
    }

    private fun bytes(hex: String): ByteArray = if (hex == "-") byteArrayOf()
        else hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}
