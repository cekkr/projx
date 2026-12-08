package com.projx.core

class ProgramOpusDecode internal constructor(val decoded: ProgramPcmFrame?, val concealment: ProgramPcmFrame?)

/** Packet duration, loss signaling and startup trimming for one platform decoder instance. */
class ProgramOpusDecoderState(private val stream: ProgramStream) {
    private var lastSequence: Long? = null
    private var lossPayload: ByteArray? = null
    private var remainingPreSkip = stream.preSkip

    /** The codec returns a raw slot and specifies any prefix it already discarded. */
    fun decode(slot: ProgramDecodeSlot, decodeRaw: (ByteArray) -> ProgramPcmFrame?): ProgramOpusDecode? {
        val last = lastSequence
        val packet = slot.packet
        if (slot.sequence < stream.firstSequence || (last != null && slot.sequence <= last) ||
            (packet != null && packet.epoch != stream.epoch)
        ) return null
        lastSequence = slot.sequence

        val nextLossPayload = packet?.let { makeLossPayload(it.payload) }
        val payload = if (packet != null && nextLossPayload != null) packet.payload else lossPayload ?: return null
        val raw = decodeRaw(payload) ?: return null

        val skip = minOf(remainingPreSkip, ProgramPcmFrame.FRAMES_PER_SLOT)
        remainingPreSkip -= skip
        val trim = maxOf(skip, raw.leadingTrimFrames)
        val frame = if (trim == raw.leadingTrimFrames) raw else {
            ProgramPcmFrame.create(raw.samples.copyOfRange(trim - raw.leadingTrimFrames, raw.samples.size), trim)
        }
        if (nextLossPayload != null) {
            lossPayload = nextLossPayload
            return ProgramOpusDecode(frame, null)
        }
        return ProgramOpusDecode(null, frame)
    }

    companion object {
        /** RFC 6716 §3. Use zero-length frames with the last packet's configuration and duration. */
        internal fun makeLossPayload(payload: ByteArray): ByteArray? {
            if (payload.size > ProgramDatagram.MAX_PAYLOAD_BYTES) return null
            val toc = payload.firstOrNull()?.toInt()?.and(0xff) ?: return null
            if (toc and 4 != 0) return null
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
            val header = toc and 0xf8
            return when (frameCount) {
                1 -> byteArrayOf(header.toByte())
                2 -> byteArrayOf((header or 1).toByte())
                else -> byteArrayOf((header or 3).toByte(), frameCount.toByte())
            }
        }
    }
}
