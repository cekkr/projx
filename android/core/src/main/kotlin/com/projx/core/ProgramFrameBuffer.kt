package com.projx.core

/**
 * Bounded, first-copy packet ordering for one 10 ms program stream epoch.
 * The receiver serializes access and consumes a slot when its decode decision is due.
 */
class ProgramFrameBuffer<Packet : Any> private constructor(firstSequence: Long) {
    private val slots = MutableList<Packet?>(CAPACITY) { null }
    var nextSequence: Long? = firstSequence
        private set

    /** Keeps the first copy of a slot within the current window. */
    fun offer(sequence: Long, packet: Packet): Boolean = offer(sequence, packet) { false }

    /** Delivery measurement can upgrade a received slot once its timing becomes usable. */
    internal fun offer(sequence: Long, packet: Packet, replacingIf: (Packet) -> Boolean): Boolean {
        val next = nextSequence ?: return false
        if (sequence < next || sequence - next >= CAPACITY) return false
        val index = (sequence % CAPACITY).toInt()
        val previous = slots[index]
        if (previous != null && !replacingIf(previous)) return false
        slots[index] = packet
        return true
    }

    internal fun peekNext(): Packet? = nextSequence?.let { slots[(it % CAPACITY).toInt()] }

    /** Consumes a slot even if its packet is missing. The cursor ends after the last signed sequence. */
    fun takeNext(): Packet? {
        val sequence = nextSequence ?: return null
        val index = (sequence % CAPACITY).toInt()
        val packet = slots[index]
        slots[index] = null
        nextSequence = if (sequence == Long.MAX_VALUE) null else sequence + 1
        return packet
    }

    companion object {
        val CAPACITY = (DeliveryWindowEstimator.MAX_DELAY_NANOS / DeliveryWindowEstimator.FRAME_DURATION_NANOS).toInt()

        fun <Packet : Any> start(firstSequence: Long): ProgramFrameBuffer<Packet>? =
            if (firstSequence >= 0) ProgramFrameBuffer(firstSequence) else null
    }
}
