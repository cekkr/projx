package com.projx.app

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRouting
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.os.Handler
import android.util.Log
import com.projx.core.OutputClock
import com.projx.core.OutputClockAnchor
import com.projx.core.SimulatorLink

/** Plays the debug venue clip and observes AudioTrack's presentation clock while it runs. */
internal class SimulatorAudition private constructor(private val track: AudioTrack, private val main: Handler) {
    private val timestamp = AudioTimestamp()
    private var firstAnchor: OutputClockAnchor? = null
    private var readsRemaining = 8
    private var closed = false
    private var routeListener: AudioRouting.OnRoutingChangedListener? = null
    private val readClock = Runnable { observeClock() }

    fun start(onFinished: () -> Unit): Boolean {
        return try {
            track.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
                override fun onMarkerReached(track: AudioTrack) = onFinished()
                override fun onPeriodicNotification(track: AudioTrack) = Unit
            }, main)
            var route = track.routedDevice?.id
            val listener = AudioRouting.OnRoutingChangedListener { output ->
                val current = output.routedDevice?.id
                if (route != null && current != route) onFinished()
                else route = current
            }
            routeListener = listener
            track.addOnRoutingChangedListener(listener, main)
            track.play()
            main.postDelayed(readClock, 200)
            true
        } catch (_: IllegalStateException) {
            false
        }
    }

    fun release() {
        if (closed) return
        closed = true
        main.removeCallbacks(readClock)
        routeListener?.let(track::removeOnRoutingChangedListener)
        routeListener = null
        track.setPlaybackPositionUpdateListener(null)
        track.release()
    }

    private fun observeClock() {
        if (closed) return
        if (track.getTimestamp(timestamp)) {
            val anchor = OutputClockAnchor(timestamp.framePosition, timestamp.nanoTime)
            val first = firstAnchor
            if (first != null && OutputClock.create(first, anchor, maxExtrapolationNanos = 500_000_000) != null) {
                Log.i(TAG, "Observed simulator output clock (presentation timeline, ${anchor.framePosition - first.framePosition} frames)")
                return
            }
            firstAnchor = anchor
        }
        if (--readsRemaining > 0) main.postDelayed(readClock, 200)
    }

    companion object {
        private const val TAG = "SimulatorAudition"

        /** Allocate and fill the static clip on the same worker that retrieves it. */
        fun prepare(pcm: ShortArray, main: Handler): SimulatorAudition? {
            val track = try {
                AudioTrack.Builder()
                    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                    .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setSampleRate(SimulatorLink.AUDITION_SAMPLE_RATE).build())
                    .setBufferSizeInBytes(pcm.size * Short.SIZE_BYTES)
                    .setTransferMode(AudioTrack.MODE_STATIC)
                    .build()
            } catch (_: RuntimeException) {
                return null
            }
            val ready = try {
                track.write(pcm, 0, pcm.size, AudioTrack.WRITE_BLOCKING) == pcm.size &&
                    track.setNotificationMarkerPosition(pcm.size) == AudioTrack.SUCCESS
            } catch (_: IllegalStateException) {
                false
            }
            if (ready) return SimulatorAudition(track, main)
            track.release()
            return null
        }
    }
}
