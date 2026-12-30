package com.projx.app

import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import com.projx.core.ClockEstimate
import com.projx.core.DeliveryBound
import com.projx.core.OutputClockTracker
import com.projx.core.ProgramOutputState
import com.projx.core.ProgramPcmFrame
import com.projx.core.ProgramPlayer
import com.projx.core.ProgramStream
import com.projx.core.SpeakerPlan
import java.io.Closeable

/** What live playback tells the control session. */
internal class ProgramPlaybackStatus(
    val isPlaying: Boolean,
    /** Content ahead of its appointment. */
    val timingErrorNanos: Long,
    /** The delivery window minimum to report (PROTOCOL §10.2), once the output's latency and a second of delivery are known. */
    val minimumDelayNanos: Long?,
    val delivery: DeliveryBound?,
)

/**
 * Plays one announced epoch: decodes each slot when it is due, renders it through [ProgramPlayer] and hands it to
 * the hardware-paced writer. Everything runs on one thread. Its wake-ups decide only when work is done; every
 * frame is placed on the hardware clock. Close it when the epoch or the party ends.
 */
internal class ProgramPlaybackWorker private constructor(
    private val stream: ProgramStream,
    private val player: ProgramPlayer,
    /** The route's measured latency from its hardware timestamps to sound (§7). */
    private val routeLatencyNanos: Long,
) : Closeable {
    private val thread = HandlerThread("projx-playback", Process.THREAD_PRIORITY_AUDIO).apply { start() }
    private val handler = Handler(thread.looper)
    private var decoder: ProgramOpusDecoder? = null
    private var output: ProgramAudioOutput? = null
    private var tracker = OutputClockTracker()
    private var estimate: ClockEstimate? = null

    /** The output's last measured latency. It outlives the output, so a silent speaker still reports a window. */
    private var latencyNanos: Long? = null
    private var retryAt = Long.MIN_VALUE
    private var observeAt = Long.MIN_VALUE

    fun start() {
        handler.post(::wake)
    }

    override fun close() {
        handler.post {
            handler.removeCallbacksAndMessages(null)
            retire()
            decoder?.close()
            decoder = null
            thread.quit()
        }
    }

    fun offer(datagram: ByteArray, arrivalLocalNanos: Long, clockAtReceipt: ClockEstimate?) {
        handler.post { player.offer(datagram, arrivalLocalNanos, clockAtReceipt) }
    }

    /** Follows the session's playable plan and current clock estimate. Without either, nothing plays. */
    fun follow(plan: SpeakerPlan?, clock: ClockEstimate?) {
        handler.post {
            player.follow(plan)
            estimate = clock
        }
    }

    /** Closes delivery slots whose repair deadline passed (§10.2). */
    fun finalizeDueDeliverySlots(repairDeadlineLocalNanos: (Long) -> Long?) {
        handler.post { player.finalizeDueDeliverySlots(System.nanoTime(), repairDeadlineLocalNanos) }
    }

    /** Reports from the worker's thread. */
    fun status(paOutputLatencyNanos: Long, report: (ProgramPlaybackStatus) -> Unit) {
        handler.post {
            output?.let(::outputState)?.latencyNanos(atLocalNanos = System.nanoTime())?.let { latencyNanos = it }
            val delivery = player.measuredDelivery
            report(
                ProgramPlaybackStatus(
                    isPlaying = player.isPlaying,
                    timingErrorNanos = Math.round(player.timingErrorFrames * 1e9 / ProgramPcmFrame.SAMPLE_RATE),
                    minimumDelayNanos = latencyNanos?.takeIf { delivery != null }?.let { player.minimumDelayNanos(it, DECODE_NANOS, paOutputLatencyNanos) },
                    delivery = delivery,
                ),
            )
        }
    }

    private fun wake() {
        step()
        handler.postDelayed(::wake, WAKE_MILLIS)
    }

    private fun step() {
        val estimate = estimate
        // A plan needs a report, and a report needs the output's latency: open once without a plan to measure it.
        if (estimate == null || (player.plan == null && latencyNanos != null)) return retire()
        val output = output ?: open() ?: return
        val now = System.nanoTime()
        // Reading the timestamp is costly on some devices, and it moves slowly.
        if (now >= observeAt) {
            observeAt = now + OBSERVE_NANOS
            val anchor = output.observe()
            if (anchor != null && !tracker.observe(anchor)) return retire()
        }
        while (true) {
            val state = outputState(output) ?: break
            val slot = player.nextSlot(estimate, state, localNowNanos = System.nanoTime()) ?: break
            val decoded = usableDecoder()?.decode(slot, DECODE_TIMEOUT_MICROS)
            val decision = player.finish(slot, decoded, estimate, outputState(output), localNowNanos = System.nanoTime())
            // Several slots can be due at once, and the track must not run dry while they decode.
            if (decision == null || !output.apply(decision) || !output.keepFilled()) return retire()
        }
        if (!output.keepFilled()) retire()
    }

    private fun open(): ProgramAudioOutput? {
        val now = System.nanoTime()
        if (now < retryAt) return null
        retryAt = now + RETRY_NANOS
        // Creating a codec takes longer than a slot, so it is ready before the hardware runs.
        usableDecoder()
        val next = ProgramAudioOutput.create() ?: return null
        if (!next.start()) return null
        tracker = OutputClockTracker()
        player.resetOutput()
        output = next
        return next
    }

    private fun usableDecoder(): ProgramOpusDecoder? =
        decoder?.takeIf { it.isUsable } ?: ProgramOpusDecoder.create(stream).also { decoder = it }

    private fun retire() {
        val current = output ?: return
        current.close()
        output = null
        player.resetOutput()
    }

    private fun outputState(output: ProgramAudioOutput): ProgramOutputState? {
        val mapping = tracker.clock ?: return null
        val earliest = output.earliestWritableFrame ?: return null
        return ProgramOutputState(mapping, earliest, routeLatencyNanos)
    }

    companion object {
        /** Wakes twice a slot. Slots are decoded 50 ms ahead. */
        private const val WAKE_MILLIS = 5L
        private const val RETRY_NANOS = 500_000_000L
        private const val OBSERVE_NANOS = 50_000_000L
        private const val DECODE_TIMEOUT_MICROS = 10_000

        /** Decoding, mixing and filtering a slot. */
        private const val DECODE_NANOS = 5_000_000L

        fun create(stream: ProgramStream, firstSequence: Long, routeLatencyNanos: Long = 0): ProgramPlaybackWorker? {
            if (routeLatencyNanos < 0) return null
            val player = ProgramPlayer.start(stream, firstSequence) ?: return null
            return ProgramPlaybackWorker(stream, player, routeLatencyNanos)
        }
    }
}
