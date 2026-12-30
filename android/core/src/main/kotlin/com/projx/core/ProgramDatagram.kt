package com.projx.core

import java.nio.ByteBuffer

/** Reliable decoder configuration for one program epoch (PROTOCOL §10.4). */
class ProgramStream private constructor(
    val epoch: Long,
    val firstSequence: Long,
    val opusHead: String,
    val layout: ProgramLayout,
    /** From capture to the PA's sound without its look-ahead (§10.8), counted in the window minimum (§10.2). */
    val paLatencyNanos: Long,
) {
    /** The header's pre-skip in 48 kHz samples: the encoder's algorithmic delay (PROTOCOL §10.4). */
    val preSkip: Int
        get() = opusHead.substring(20, 22).toInt(16) or (opusHead.substring(22, 24).toInt(16) shl 8)

    /**
     * Decoded audio of slot `s` starts this long before the slot's PA presentation instant.
     * Pre-skip at 48 kHz in nanoseconds, rounded half away from zero.
     */
    val codecDelayNanos: Long
        get() = (preSkip * 1_000_000_000L + 24_000) / 48_000

    /** Codec delay plus the channel mixer's hold: how early a slot's output leaves the decode path (§11.4). */
    internal val decodeLeadNanos: Long
        get() = codecDelayNanos + layout.mixerLeadNanos

    /** Late joiners may start at a later slot of the same epoch. */
    fun makeBuffer(startingAt: Long): ProgramDatagramBuffer? =
        if (startingAt >= firstSequence) ProgramDatagramBuffer.start(epoch, startingAt) else null

    companion object {
        private val OPUS_HEAD = Regex("4f7075734865616401(01|02)[0-9a-f]{12}000000")

        internal fun parse(fields: Map<*, *>): ProgramStream? {
            val epoch = SpeakerPlan.jsonInteger(fields["epoch"]) ?: return null
            if (epoch !in 1..ProgramDatagram.MAX_EPOCH) return null
            val wireSequence = fields["firstSequence"] as? String ?: return null
            if (wireSequence.length > 19) return null
            val firstSequence = wireSequence.toLongOrNull() ?: return null
            if (firstSequence < 0 || firstSequence.toString() != wireSequence) return null
            val opusHead = fields["opusHead"] as? String ?: return null
            if (opusHead.length != 38 || !OPUS_HEAD.matches(opusHead)) return null
            var paLatency = 0L
            if (fields.containsKey("paLatencyNanos")) {
                paLatency = SpeakerPlan.jsonInteger(fields["paLatencyNanos"])?.takeIf { it in 0..1_000_000_000L } ?: return null
            }
            val coded = if (opusHead.startsWith("02", 18)) ProgramLayout.STEREO else ProgramLayout.MONO
            if (!fields.containsKey("layout")) return ProgramStream(epoch, firstSequence, opusHead, coded, paLatency)
            // Three stereo packets per slot share one header (§11.1).
            if (fields["layout"] != ProgramLayout.SURROUND.wireName || coded != ProgramLayout.STEREO) return null
            return ProgramStream(epoch, firstSequence, opusHead, ProgramLayout.SURROUND, paLatency)
        }
    }
}

/** One slot's raw Opus payload (§11.1) and its two reference-clock positions (PROTOCOL §10.4). */
class ProgramDatagram private constructor(
    val epoch: Long,
    val sequence: Long,
    val captureReferenceNanos: Long,
    val presentationReferenceNanos: Long,
    val payload: ByteArray,
) {
    companion object {
        internal const val FORMAT = 0x50584101
        private const val HEADER_BYTES = 32
        private const val MAX_DATAGRAM_BYTES = 1_024
        const val MAX_PAYLOAD_BYTES = MAX_DATAGRAM_BYTES - HEADER_BYTES
        internal const val MAX_EPOCH = 0xffff_ffffL

        fun parse(datagram: ByteArray): ProgramDatagram? {
            if (datagram.size <= HEADER_BYTES || datagram.size > MAX_DATAGRAM_BYTES) return null
            val bytes = ByteBuffer.wrap(datagram)
            if (bytes.int != FORMAT) return null
            val epoch = bytes.int.toLong() and MAX_EPOCH
            val sequence = bytes.long
            val capture = bytes.long
            val presentation = bytes.long
            if (epoch == 0L || sequence < 0L || presentation < capture) return null
            return ProgramDatagram(epoch, sequence, capture, presentation, datagram.copyOfRange(HEADER_BYTES, datagram.size))
        }
    }
}

/** Receives datagrams for an epoch chosen on the control connection. */
class ProgramDatagramBuffer private constructor(
    val epoch: Long,
    private val frames: ProgramFrameBuffer<ProgramDatagram>,
) {
    val nextSequence get() = frames.nextSequence

    fun offer(datagram: ByteArray): Boolean {
        val frame = ProgramDatagram.parse(datagram) ?: return false
        return offer(frame)
    }

    internal fun offer(frame: ProgramDatagram): Boolean = frame.epoch == epoch && frames.offer(frame.sequence, frame)

    fun takeNext(): ProgramDatagram? = frames.takeNext()

    internal fun peekNext(): ProgramDatagram? = frames.peekNext()

    internal fun advance(to: Long): Boolean = frames.advance(to)

    companion object {
        fun start(epoch: Long, firstSequence: Long): ProgramDatagramBuffer? {
            if (epoch !in 1..ProgramDatagram.MAX_EPOCH) return null
            val frames = ProgramFrameBuffer.start<ProgramDatagram>(firstSequence) ?: return null
            return ProgramDatagramBuffer(epoch, frames)
        }
    }
}
