package com.projx.core

import java.nio.BufferUnderflowException
import java.nio.ByteBuffer

/**
 * Consecutive program frames under one header (`docs/PROTOCOL.md` §10.8). What comes out is, byte for byte, the
 * program datagrams that went in, so everything behind the transport knows only those.
 */
object ProgramBundle {
    private const val FORMAT = 0x50584201
    private const val HEADER_BYTES = 32
    internal const val MAX_BYTES = 1_200
    internal const val MAX_FRAMES = 8

    /** The frames in a datagram or bundle, in order. Empty when it is neither. */
    fun unpack(datagram: ByteArray): List<ByteArray> {
        if (ProgramDatagram.parse(datagram) != null) return listOf(datagram)
        if (datagram.size !in HEADER_BYTES + 1..MAX_BYTES) return emptyList()
        val bytes = ByteBuffer.wrap(datagram)
        if (bytes.int != FORMAT) return emptyList()
        val epoch = bytes.int
        var sequence = bytes.long
        var capture = bytes.long
        var presentation = bytes.long
        val frames = mutableListOf<ByteArray>()
        try {
            while (bytes.hasRemaining()) {
                if (frames.isNotEmpty()) {
                    sequence = Math.addExact(sequence, 1)
                    capture = Math.addExact(capture, DeliveryWindowEstimator.FRAME_DURATION_NANOS + bytes.short)
                    presentation = Math.addExact(presentation, DeliveryWindowEstimator.FRAME_DURATION_NANOS + bytes.short)
                }
                val payload = ByteArray(bytes.short.toInt() and 0xffff)
                bytes.get(payload)
                val frame = ByteBuffer.allocate(HEADER_BYTES + payload.size)
                    .putInt(ProgramDatagram.FORMAT).putInt(epoch).putLong(sequence).putLong(capture).putLong(presentation).put(payload).array()
                if (frames.size >= MAX_FRAMES || ProgramDatagram.parse(frame) == null) return emptyList()
                frames += frame
            }
        } catch (_: BufferUnderflowException) {
            return emptyList()
        } catch (_: ArithmeticException) {
            return emptyList()
        }
        return if (frames.size >= 2) frames else emptyList()
    }

    /**
     * Packs valid frames, given in order, into as few datagrams as hold them. Only consecutive frames of one epoch
     * share a bundle, and one that shares with none stays as it is.
     */
    fun pack(frames: List<ByteArray>): List<ByteArray> {
        val datagrams = mutableListOf<ByteArray>()
        val bundle = ByteBuffer.allocate(MAX_BYTES)
        var first = ByteArray(0)
        var last: ProgramDatagram? = null
        var count = 0
        fun close() {
            if (count > 0) datagrams += if (count == 1) first else bundle.array().copyOf(bundle.position())
        }
        for (data in frames) {
            val frame = ProgramDatagram.parse(data) ?: continue
            val steps = last?.takeIf { count < MAX_FRAMES && bundle.remaining() >= 6 + frame.payload.size }?.let { steps(it, frame) }
            if (steps != null) {
                bundle.putShort(steps.first).putShort(steps.second)
                count++
            } else {
                close()
                first = data
                count = 1
                bundle.clear()
                bundle.putInt(FORMAT).put(data, 4, HEADER_BYTES - 4)
            }
            bundle.putShort(frame.payload.size.toShort()).put(frame.payload)
            last = frame
        }
        close()
        return datagrams
    }

    /** How far the two instants moved beyond one slot, or null when the frames cannot share a bundle. */
    private fun steps(last: ProgramDatagram, next: ProgramDatagram): Pair<Short, Short>? {
        if (next.epoch != last.epoch || last.sequence == Long.MAX_VALUE || next.sequence != last.sequence + 1) return null
        val capture = step(last.captureReferenceNanos, next.captureReferenceNanos) ?: return null
        val presentation = step(last.presentationReferenceNanos, next.presentationReferenceNanos) ?: return null
        return capture to presentation
    }

    private fun step(last: Long, next: Long): Short? {
        val moved = try {
            Math.subtractExact(next, last)
        } catch (_: ArithmeticException) {
            return null
        }
        if (moved < 0) return null
        val step = moved - DeliveryWindowEstimator.FRAME_DURATION_NANOS
        return if (step in Short.MIN_VALUE..Short.MAX_VALUE) step.toShort() else null
    }
}
