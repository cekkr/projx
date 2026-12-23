package com.projx.core

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Plays consecutive 480-frame slots on a hardware timeline without a seam (`docs/PROTOCOL.md` §4.1). Each slot
 * brings the output frame it is due at. One fractional cursor reads the content, and its rate follows those
 * appointments through clock drift and delay changes. Drive it from the serialized decode worker.
 */
class ProgramRenderer {
    /** The last reads' reach, then the newest slot. */
    private val content = FloatArray(PAST + SLOT)

    /** Content position of the next output frame, relative to the newest slot. */
    private var cursor = 0.0
    private var contentPerFrame = 1.0
    private var drift = 0.0
    private var fadeInFrames = 0

    var isRunning = false
        private set

    /** The first output frame not rendered yet. */
    var nextOutputFrame = 0L
        private set

    /** Content frames the cursor was ahead of the last appointment. */
    var errorFrames = 0.0
        private set

    /**
     * Renders what the newest slot completes. [startFrame] is the first output frame at or after the slot's
     * appointment, or null when it is unknown; [contentRate] the content per unit of time the appointments ask for.
     */
    internal fun render(slot: FloatArray, startFrame: Long?, contentRate: Double, earliestWritableFrame: Long): ProgramPcmWrite? {
        require(slot.size == SLOT) { "one slot" }
        content.copyInto(content, 0, SLOT)
        slot.copyInto(content, PAST)
        cursor -= SLOT
        // The hardware passed the next frame: whatever follows starts over.
        if (nextOutputFrame < earliestWritableFrame) isRunning = false

        var target = contentRate * (1 + drift)
        var fadesOut = false
        if (isRunning && startFrame != null) {
            // Appointments are rounded up to a frame, so on average they fall half a frame earlier.
            errorFrames = cursor - ((nextOutputFrame - startFrame).toDouble() + 0.5) * target
            if (abs(errorFrames) >= 1 && content.all { it == 0f }) {
                isRunning = false
            } else if (abs(errorFrames) > MAX_ERROR_FRAMES) {
                fadesOut = true
            } else {
                val error = errorFrames / RATE
                val correction = -2 * TRACKING_FREQUENCY * error
                if (abs(correction) < MAX_CORRECTION) {
                    val slotSeconds = SLOT / RATE
                    drift = (drift - TRACKING_FREQUENCY * TRACKING_FREQUENCY * error * slotSeconds).coerceIn(-MAX_DRIFT, MAX_DRIFT)
                }
                target = contentRate * (1 + drift) + correction.coerceIn(-MAX_CORRECTION, MAX_CORRECTION)
            }
        }
        if (!isRunning) {
            if (startFrame == null) return null
            val first = maxOf(startFrame, nextOutputFrame, earliestWritableFrame)
            val position = ((first - startFrame).toDouble() + 0.5) * target
            if (position >= SLOT - REACH_FRAMES) return null
            isRunning = true
            nextOutputFrame = first
            cursor = position
            contentPerFrame = target
            fadeInFrames = 0
            errorFrames = 0.0
        }
        return read(target, fadesOut)
    }

    /** Reads up to the newest content a whole kernel fits in. */
    private fun read(target: Double, fadingOut: Boolean): ProgramPcmWrite? {
        val end = (SLOT - REACH_FRAMES).toDouble()
        val fadeOutFrames = max(1, ceil((end - cursor) / contentPerFrame).toInt())
        val slew = MAX_RATE_SLEW_PER_SECOND / RATE
        var samples = ShortArray(SLOT + 2)
        var count = 0
        while (cursor < end && count < Long.MAX_VALUE - nextOutputFrame) {
            var gain = 1.0
            if (fadeInFrames < SLOT) {
                gain = fadeInFrames.toDouble() / SLOT
                fadeInFrames++
            }
            if (fadingOut) gain *= max(0, fadeOutFrames - 1 - count).toDouble() / fadeOutFrames
            val value = SincReader.read(content, cursor + PAST).toDouble() * gain
            if (count == samples.size) samples = samples.copyOf(2 * count)
            samples[count++] = roundHalfAwayFromZero(value).coerceIn(-32_768, 32_767).toInt().toShort()
            contentPerFrame += (target - contentPerFrame).coerceIn(-slew, slew)
            cursor += contentPerFrame
        }
        if (count == 0) return null
        val write = ProgramPcmWrite(nextOutputFrame, samples.copyOf(count))
        nextOutputFrame += count
        if (fadingOut) isRunning = false
        return write
    }

    companion object {
        /** Content after the cursor that a read needs: a slot is finished this many frames after its last sample is due. */
        const val REACH_FRAMES = 32
        const val REACH_NANOS = 666_667L

        /**
         * Design values to validate: the loop's natural frequency (rad/s), its largest correction and integral, how
         * fast its rate moves (per second), and the error beyond which it fades and starts over.
         */
        internal const val TRACKING_FREQUENCY = 0.8
        internal const val MAX_CORRECTION = 0.001
        internal const val MAX_DRIFT = 0.002
        internal const val MAX_RATE_SLEW_PER_SECOND = 0.01
        internal const val MAX_ERROR_FRAMES = 240.0

        private const val SLOT = ProgramPcmFrame.FRAMES_PER_SLOT
        private const val RATE = ProgramPcmFrame.SAMPLE_RATE.toDouble()
        private const val PAST = 2 * REACH_FRAMES
    }
}

/**
 * Band-limited reads at fractional positions: the `dsp` kernel `resample`'s Kaiser-windowed sinc, 64 taps
 * tabulated at 128 phases with linear interpolation between them.
 */
private object SincReader {
    private const val TAPS = 2 * ProgramRenderer.REACH_FRAMES
    private const val PHASES = 128
    private const val BETA = 8.6

    /** Tap k weighs content frame floor(position) + k − 31. */
    private val table = FloatArray((PHASES + 1) * TAPS) {
        kernel((it % TAPS - ProgramRenderer.REACH_FRAMES + 1).toDouble() - (it / TAPS).toDouble() / PHASES).toFloat()
    }

    private fun besselI0(x: Double): Double {
        var term = 1.0
        var sum = 1.0
        for (k in 1 until 64) {
            val factor = x / 2 / k
            term *= factor * factor
            sum += term
            if (term < 1e-17 * sum) break
        }
        return sum
    }

    private fun kernel(u: Double): Double {
        val ratio = u / ProgramRenderer.REACH_FRAMES
        if (ratio <= -1 || ratio >= 1) return 0.0
        val window = besselI0(BETA * sqrt(1 - ratio * ratio)) / besselI0(BETA)
        if (abs(u) < 1e-12) return window
        return sin(PI * u) / (PI * u) * window
    }

    fun read(content: FloatArray, position: Double): Float {
        val base = floor(position)
        val scaled = (position - base) * PHASES
        val phase = min(PHASES - 1, scaled.toInt())
        val blend = (scaled - phase).toFloat()
        val first = base.toInt() - ProgramRenderer.REACH_FRAMES + 1
        val low = phase * TAPS
        var sum = 0f
        for (tap in 0 until TAPS) {
            val weight = table[low + tap]
            sum += (weight + (table[low + TAPS + tap] - weight) * blend) * content[first + tap]
        }
        return sum
    }
}
