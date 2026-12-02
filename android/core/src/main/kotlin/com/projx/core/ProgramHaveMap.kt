package com.projx.core

import java.nio.ByteBuffer

/** One peer's relay inventory (PROTOCOL §10.4). The link supplies the sender and session. */
class ProgramHaveMap private constructor(val epoch: Long, val firstSequence: Long, private val bitmap: ByteArray) {
    private val span = minOf((SLOT_COUNT - 1).toLong(), Long.MAX_VALUE - firstSequence).toInt() + 1

    /** `null` outside the advertised window, so unknown sequences cannot trigger repair. */
    fun has(sequence: Long): Boolean? {
        if (sequence < firstSequence || sequence - firstSequence >= span) return null
        return holds((sequence - firstSequence).toInt())
    }

    private fun holds(slot: Int): Boolean = (bitmap[slot / 8].toInt() and (1 shl (slot % 8))) != 0

    internal fun isUpdate(previous: ProgramHaveMap): Boolean {
        if (epoch != previous.epoch || firstSequence < previous.firstSequence) return false
        val shift = firstSequence - previous.firstSequence
        if (shift >= previous.span) return true
        return (shift.toInt() until previous.span).all { slot ->
            !previous.holds(slot) || holds(slot - shift.toInt())
        }
    }

    fun encode(): ByteArray = ByteBuffer.allocate(BYTE_COUNT)
        .putInt(FORMAT).putInt(epoch.toInt()).putLong(firstSequence).put(bitmap).array()

    companion object {
        const val SLOT_COUNT = 300
        private const val FORMAT = 0x50584801
        private const val HEADER_BYTES = 16
        private const val BITMAP_BYTES = (SLOT_COUNT + 7) / 8
        const val BYTE_COUNT = HEADER_BYTES + BITMAP_BYTES

        internal fun create(epoch: Long, firstSequence: Long, held: List<Long>): ProgramHaveMap {
            val bitmap = ByteArray(BITMAP_BYTES)
            for (sequence in held) {
                val slot = (sequence - firstSequence).toInt()
                bitmap[slot / 8] = (bitmap[slot / 8].toInt() or (1 shl (slot % 8))).toByte()
            }
            return ProgramHaveMap(epoch, firstSequence, bitmap)
        }

        fun parse(message: ByteArray): ProgramHaveMap? {
            if (message.size != BYTE_COUNT) return null
            val bytes = ByteBuffer.wrap(message)
            if (bytes.int != FORMAT) return null
            val epoch = bytes.int.toLong() and ProgramDatagram.MAX_EPOCH
            val first = bytes.long
            if (epoch == 0L || first < 0L) return null
            val map = ProgramHaveMap(epoch, first, message.copyOfRange(HEADER_BYTES, BYTE_COUNT))
            return map.takeIf { (map.span until BITMAP_BYTES * 8).none(map::holds) }
        }
    }
}
