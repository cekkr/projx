package com.projx.app

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaFormat
import com.projx.core.ProgramDecodeSlot
import com.projx.core.ProgramOpusDecode
import com.projx.core.ProgramOpusDecoderState
import com.projx.core.ProgramPcmFrame
import com.projx.core.ProgramStream
import java.io.Closeable
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Owns one codec instance. Use on a serialized decode worker and close when retiring it. */
internal class ProgramOpusDecoder private constructor(stream: ProgramStream, private var codec: MediaCodec?) : Closeable {
    private val state = ProgramOpusDecoderState(stream)
    private val outputInfo = MediaCodec.BufferInfo()
    private var nextTimestampMicros = 0L
    val isUsable get() = codec != null

    fun decode(slot: ProgramDecodeSlot, timeoutMicros: Int): ProgramOpusDecode? {
        require(timeoutMicros >= 0)
        val active = codec ?: return null
        return state.decode(slot) { payload ->
            try {
                decodeRaw(active, payload, timeoutMicros)
            } catch (_: IllegalStateException) {
                close()
                null
            }
        }
    }

    private fun decodeRaw(active: MediaCodec, payload: ByteArray, timeoutMicros: Int): ProgramPcmFrame? {
        val began = System.nanoTime()
        fun remainingMicros(): Long = (timeoutMicros - (System.nanoTime() - began) / 1_000).coerceAtLeast(0)

        val inputIndex = active.dequeueInputBuffer(remainingMicros())
        if (inputIndex < 0) return null
        val input = active.getInputBuffer(inputIndex)
        if (input == null || input.remaining() < payload.size) {
            close()
            return null
        }
        input.put(payload)
        val timestamp = nextTimestampMicros
        // MediaCodec's PTS only identifies the result. Appointments remain on the party clock.
        nextTimestampMicros += 10_000
        active.queueInputBuffer(inputIndex, 0, payload.size, timestamp, 0)

        var index = active.dequeueOutputBuffer(outputInfo, remainingMicros())
        while (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED || index == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) {
            index = active.dequeueOutputBuffer(outputInfo, remainingMicros())
        }
        val frame = if (index >= 0) {
            try {
                readOutput(active, index, timestamp)
            } finally {
                active.releaseOutputBuffer(index, false)
            }
        } else null
        // An abandoned submission can still produce PCM. Retire the instance before decoding another slot.
        if (frame == null) close()
        return frame
    }

    private fun readOutput(active: MediaCodec, index: Int, timestamp: Long): ProgramPcmFrame? {
        val frames = ProgramPcmFrame.FRAMES_PER_SLOT
        if (outputInfo.presentationTimeUs != timestamp || outputInfo.size != frames * Short.SIZE_BYTES) return null
        val format = active.getOutputFormat(index)
        if (format.getInteger(MediaFormat.KEY_SAMPLE_RATE) != ProgramPcmFrame.SAMPLE_RATE ||
            format.getInteger(MediaFormat.KEY_CHANNEL_COUNT) != 1 ||
            (format.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
                format.getInteger(MediaFormat.KEY_PCM_ENCODING) != AudioFormat.ENCODING_PCM_16BIT)
        ) return null
        // MediaCodec sets the output buffer's position and limit to the valid data range.
        val output = active.getOutputBuffer(index) ?: return null
        if (output.remaining() != outputInfo.size) return null
        val samples = ShortArray(frames)
        output.order(ByteOrder.nativeOrder()).asShortBuffer().get(samples)
        return ProgramPcmFrame.create(samples)
    }

    override fun close() {
        val active = codec ?: return
        codec = null
        try {
            active.release()
        } catch (_: IllegalStateException) {
            // The codec may already have failed while processing the last slot.
        }
    }

    companion object {
        fun create(stream: ProgramStream): ProgramOpusDecoder? {
            val active = try {
                MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
            } catch (_: IOException) {
                return null
            } catch (_: IllegalArgumentException) {
                return null
            }
            val decoder = ProgramOpusDecoder(stream, active)
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, ProgramPcmFrame.SAMPLE_RATE, 1)
            val header = stream.opusHead.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            // Zero the platform's pre-skip. Both cores apply the original announcement in samples.
            header[10] = 0
            header[11] = 0
            format.setByteBuffer("csd-0", ByteBuffer.wrap(header))
            format.setByteBuffer("csd-1", zeroNanos())
            format.setByteBuffer("csd-2", zeroNanos())
            try {
                active.configure(format, null, null, 0)
                active.start()
            } catch (_: IllegalStateException) {
                decoder.close()
                return null
            } catch (_: IllegalArgumentException) {
                decoder.close()
                return null
            }
            return decoder
        }

        private fun zeroNanos(): ByteBuffer = ByteBuffer.allocate(Long.SIZE_BYTES).order(ByteOrder.nativeOrder()).putLong(0, 0L)
    }
}
