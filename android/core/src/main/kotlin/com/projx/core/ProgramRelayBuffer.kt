package com.projx.core

/**
 * One announced epoch's recent datagrams, held in memory for Bluetooth repair (§10.4).
 * The transport serializes access and advances the window as repair slots close.
 */
class ProgramRelayBuffer private constructor(
    val stream: ProgramStream,
    private val frames: ProgramFrameBuffer<Receipt>,
) {
    private class Receipt(val datagram: ByteArray, val repairReadyLocalNanos: Long?)

    fun offer(datagram: ByteArray, arrivalLocalNanos: Long): Boolean {
        val frame = ProgramDatagram.parse(datagram) ?: return false
        if (frame.epoch != stream.epoch) return false
        val ready = if (arrivalLocalNanos <= Long.MAX_VALUE - REPAIR_AFTER_NANOS) {
            arrivalLocalNanos + REPAIR_AFTER_NANOS
        } else null
        return frames.offer(frame.sequence, Receipt(datagram.copyOf(), ready))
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

    /** Called only for a neighbour that still needs this sequence. */
    fun repairDatagram(sequence: Long, nowLocalNanos: Long, sendBeforeLocalNanos: Long): ByteArray? {
        if (nowLocalNanos >= sendBeforeLocalNanos) return null
        val receipt = frames.packet(at = sequence) ?: return null
        val ready = receipt.repairReadyLocalNanos ?: return null
        return if (nowLocalNanos >= ready) receipt.datagram.copyOf() else null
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
