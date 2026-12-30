package com.projx.core

/**
 * One announced epoch's recent datagrams, held in memory for Bluetooth repair (§10.4).
 * The transport serializes access and advances the window as repair slots close.
 */
class ProgramRelayBuffer private constructor(
    val stream: ProgramStream,
    private val frames: ProgramFrameBuffer<Receipt>,
) {
    private class Receipt(val datagram: ByteArray, val arrivalLocalNanos: Long)

    fun offer(datagram: ByteArray, arrivalLocalNanos: Long): Boolean {
        val frame = ProgramDatagram.parse(datagram) ?: return false
        if (frame.epoch != stream.epoch) return false
        return frames.offer(frame.sequence, Receipt(datagram.copyOf(), arrivalLocalNanos))
    }

    fun advanceWindow(startingAt: Long): Boolean = frames.advance(to = startingAt)

    /** The held sequences in the current window. All belong to `stream.epoch`. */
    fun availableSequences(): List<Long> {
        val first = frames.nextSequence ?: return emptyList()
        val maxOffset = minOf((ProgramFrameBuffer.CAPACITY - 1).toLong(), Long.MAX_VALUE - first)
        return (0L..maxOffset).mapNotNull { offset ->
            val sequence = first + offset
            sequence.takeIf { frames.packet(at = it) != null }
        }
    }

    fun haveMap(): ProgramHaveMap? = frames.nextSequence?.let { first ->
        ProgramHaveMap.create(stream.epoch, first, availableSequences())
    }

    /** Called only for a neighbour that still needs this sequence. [afterNanos] counts from the frame's receipt. */
    fun repairDatagram(
        sequence: Long, nowLocalNanos: Long, sendBeforeLocalNanos: Long, afterNanos: Long = REPAIR_AFTER_NANOS,
    ): ByteArray? {
        if (nowLocalNanos >= sendBeforeLocalNanos) return null
        val receipt = frames.packet(at = sequence) ?: return null
        if (receipt.arrivalLocalNanos > Long.MAX_VALUE - afterNanos) return null
        return if (nowLocalNanos >= receipt.arrivalLocalNanos + afterNanos) receipt.datagram.copyOf() else null
    }

    companion object {
        const val REPAIR_AFTER_NANOS = 60_000_000L

        fun start(stream: ProgramStream, firstSequence: Long): ProgramRelayBuffer? {
            if (firstSequence < stream.firstSequence) return null
            val frames = ProgramFrameBuffer.start<Receipt>(firstSequence) ?: return null
            return ProgramRelayBuffer(stream, frames)
        }
    }
}
