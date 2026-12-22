package com.projx.core

class ProgramOpusDecode internal constructor(val decoded: ProgramPcmFrame?, val concealment: ProgramPcmFrame?)

/**
 * Packet duration, loss signaling and startup trimming for one set of platform decoders: one instance per
 * Opus packet of a slot ([ProgramLayout.streamCount]).
 */
class ProgramOpusDecoderState(private val stream: ProgramStream) {
    private var lastSequence: Long? = null
    private var lossPayloads: List<ByteArray>? = null
    private var remainingPreSkip = stream.preSkip

    /**
     * Decodes a slot into interleaved PCM in the layout's channel order. The callback takes the decoder's index
     * and its packet, returns a raw slot and specifies any prefix the codec already discarded.
     */
    fun decode(slot: ProgramDecodeSlot, decodeRaw: (Int, ByteArray) -> ProgramPcmFrame?): ProgramOpusDecode? {
        val last = lastSequence
        val packet = slot.packet
        if (slot.sequence < stream.firstSequence || (last != null && slot.sequence <= last) ||
            (packet != null && packet.epoch != stream.epoch)
        ) return null
        lastSequence = slot.sequence

        val channels = stream.layout.channelsPerStream
        val packets = packet?.let { stream.layout.packets(it.payload) }
        // A slot is program audio only when every one of its packets is usable.
        val nextLossPayloads = packets?.mapNotNull { makeLossPayload(it, channels) }?.takeIf { it.size == packets.size }
        val payloads = (if (nextLossPayloads != null) packets else lossPayloads) ?: return null
        val raw = payloads.mapIndexed { index, payload ->
            decodeRaw(index, payload)?.takeIf { it.channels == channels } ?: return null
        }

        val skip = minOf(remainingPreSkip, ProgramPcmFrame.FRAMES_PER_SLOT)
        remainingPreSkip -= skip
        val frame = interleave(raw, trim = maxOf(skip, raw.maxOf { it.leadingTrimFrames }))
        if (nextLossPayloads != null) {
            lossPayloads = nextLossPayloads
            return ProgramOpusDecode(frame, null)
        }
        return ProgramOpusDecode(null, frame)
    }

    private fun interleave(streams: List<ProgramPcmFrame>, trim: Int): ProgramPcmFrame? {
        if (streams.size == 1 && streams[0].leadingTrimFrames == trim) return streams[0]
        val channels = streams.sumOf { it.channels }
        val samples = ShortArray((ProgramPcmFrame.FRAMES_PER_SLOT - trim) * channels)
        var at = 0
        for (frame in trim until ProgramPcmFrame.FRAMES_PER_SLOT) {
            for (stream in streams) {
                val start = (frame - stream.leadingTrimFrames) * stream.channels
                stream.samples.copyInto(samples, at, start, start + stream.channels)
                at += stream.channels
            }
        }
        return ProgramPcmFrame.create(samples, trim, channels)
    }

    companion object {
        /** RFC 6716 §3. Use zero-length frames with the last packet's configuration, stereo flag and duration. */
        internal fun makeLossPayload(payload: ByteArray, channels: Int = 1): ByteArray? {
            if (payload.size > ProgramDatagram.MAX_PAYLOAD_BYTES) return null
            val toc = payload.firstOrNull()?.toInt()?.and(0xff) ?: return null
            // A mono program admits only mono packets. A stereo encoder may code a slot in mono.
            if (channels == 1 && toc and 4 != 0) return null
            val config = toc shr 3
            val framesPerOpusFrame = when (config) {
                in 0..11 -> if (config and 3 == 3) 2_880 else 480 shl (config and 3)
                in 12..15 -> 480 shl (config and 1)
                else -> 120 shl (config and 3)
            }
            val frameCount = when (toc and 3) {
                0 -> 1
                1 -> if (payload.size % 2 == 1) 2 else return null
                2 -> if (payload.size >= 2) 2 else return null
                else -> payload.getOrNull(1)?.toInt()?.and(63) ?: return null
            }
            if (framesPerOpusFrame * frameCount != ProgramPcmFrame.FRAMES_PER_SLOT) return null
            val header = toc and 0xfc
            return when (frameCount) {
                1 -> byteArrayOf(header.toByte())
                2 -> byteArrayOf((header or 1).toByte())
                else -> byteArrayOf((header or 3).toByte(), frameCount.toByte())
            }
        }
    }
}
