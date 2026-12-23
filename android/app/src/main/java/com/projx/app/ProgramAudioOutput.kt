package com.projx.app

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTimestamp
import android.media.AudioTrack
import com.projx.core.OutputClockAnchor
import com.projx.core.ProgramPcmDecision
import com.projx.core.ProgramPcmFrame
import com.projx.core.ProgramPcmQueue
import java.io.Closeable

/** Writes on the streaming AudioTrack frame counter. Use on a serialized output worker. */
internal class ProgramAudioOutput private constructor(
    private var track: AudioTrack?, private val queue: ProgramPcmQueue, private val scratch: ShortArray,
) : Closeable {
    private val timestamp = AudioTimestamp()
    private var started = false
    private var underruns = 0
    private var routeId: Int? = null
    private var lastAnchor: OutputClockAnchor? = null
    private var playedFrames = 0L

    val isRunning get() = activeTrack() != null

    fun start(): Boolean {
        val active = track ?: return false
        if (started) return false
        return try {
            val primed = transfer(active, active.bufferSizeInFrames.toLong())
            if (primed == null || primed == 0) {
                close()
                return false
            }
            underruns = active.underrunCount
            active.play()
            started = true
            true
        } catch (_: IllegalStateException) {
            close()
            false
        }
    }

    fun observe(): OutputClockAnchor? {
        val active = activeTrack() ?: return null
        if (!active.getTimestamp(timestamp) || timestamp.framePosition < 0) return null
        val anchor = OutputClockAnchor(timestamp.framePosition, timestamp.nanoTime)
        val previous = lastAnchor
        if (previous != null && (anchor.framePosition < previous.framePosition || anchor.localNanos < previous.localNanos)) {
            close()
            return null
        }
        lastAnchor = anchor
        return anchor
    }

    val firstWritableFrame: Long?
        get() = if (activeTrack() != null) queue.firstWritableFrame else null

    /** The first frame the track can still take. Frames already handed to it are final. */
    val earliestWritableFrame: Long?
        get() = if (activeTrack() != null) queue.nextOutputFrame else null

    fun apply(decision: ProgramPcmDecision): Boolean {
        if (decision.clearQueuedAudio) {
            close()
            return true
        }
        activeTrack() ?: return false
        // What is left of a slot that took too long to decode still plays on time.
        return decision.write?.remaining(queue.nextOutputFrame)?.let(queue::offer) ?: true
    }

    /** Submits the next contiguous chunk without blocking. Short writes leave their suffix queued. */
    fun pump(untilFrame: Long): Int? {
        val active = activeTrack() ?: return null
        return try {
            val accepted = transfer(active, untilFrame)
            if (accepted == null || activeTrack() == null) {
                close()
                null
            } else accepted
        } catch (_: IllegalStateException) {
            close()
            null
        }
    }

    /**
     * Hands over the queued audio, as far as the track has room. A streaming track that runs dry loses its timeline,
     * so silence follows once less than half its buffer is left.
     */
    fun keepFilled(): Boolean {
        val active = activeTrack() ?: return false
        // The head position is an unsigned 32-bit counter that wraps after a day.
        playedFrames += (active.playbackHeadPosition - playedFrames.toInt()).toLong() and 0xffff_ffffL
        val end = maxOf(queue.firstWritableFrame, playedFrames + active.bufferSizeInFrames / 2)
        while (true) {
            val accepted = pump(untilFrame = end) ?: return false
            if (accepted == 0) return true
        }
    }

    private fun transfer(active: AudioTrack, untilFrame: Long): Int? = queue.transfer(untilFrame, scratch) { _, samples, count ->
        active.write(samples, 0, count, AudioTrack.WRITE_NON_BLOCKING)
    }

    private fun activeTrack(): AudioTrack? {
        val active = track ?: return null
        if (!started) return null
        val route = active.routedDevice?.id
        if ((routeId != null && route != routeId) || active.underrunCount != underruns ||
            active.playState != AudioTrack.PLAYSTATE_PLAYING
        ) {
            close()
            return null
        }
        routeId = route
        return active
    }

    override fun close() {
        val active = track ?: return
        track = null
        try {
            if (started) active.pause()
            active.flush()
        } catch (_: IllegalStateException) {
            // The route may already have torn down the track.
        } finally {
            active.release()
        }
    }

    companion object {
        fun create(): ProgramAudioOutput? {
            val rate = ProgramPcmFrame.SAMPLE_RATE
            val minimum = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minimum <= 0) return null
            val queue = ProgramPcmQueue.create(startingAt = 0, capacityFrames = ProgramPcmQueue.MAX_FRAMES) ?: return null
            val track = try {
                AudioTrack.Builder()
                    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                    .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setSampleRate(rate).build())
                    .setBufferSizeInBytes(minimum)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
            } catch (_: RuntimeException) {
                return null
            }
            if (track.state != AudioTrack.STATE_INITIALIZED ||
                track.bufferSizeInFrames !in 1..ProgramPcmQueue.MAX_FRAMES
            ) {
                track.release()
                return null
            }
            return ProgramAudioOutput(track, queue, ShortArray(track.bufferSizeInFrames))
        }
    }
}
