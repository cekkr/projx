package com.projx.core

import java.nio.ByteBuffer

/** One raw Opus frame and its two reference-clock positions (PROTOCOL §10.4). */
class ProgramDatagram private constructor(
    val epoch: Long,
    val sequence: Long,
    val captureReferenceNanos: Long,
    val presentationReferenceNanos: Long,
    val payload: ByteArray,
) {
    companion object {
        private const val FORMAT = 0x50584101
        private const val HEADER_BYTES = 32
        private const val MAX_DATAGRAM_BYTES = 1_024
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
        return frame.epoch == epoch && frames.offer(frame.sequence, frame)
    }

    fun takeNext(): ProgramDatagram? = frames.takeNext()

    companion object {
        fun start(epoch: Long, firstSequence: Long): ProgramDatagramBuffer? {
            if (epoch !in 1..ProgramDatagram.MAX_EPOCH) return null
            val frames = ProgramFrameBuffer.start<ProgramDatagram>(firstSequence) ?: return null
            return ProgramDatagramBuffer(epoch, frames)
        }
    }
}
