package com.projx.core

/** The retained part of one 10 ms PCM16 slot at 48 kHz: interleaved channels, one for what a speaker plays. */
class ProgramPcmFrame private constructor(
    internal val samples: ShortArray, internal val leadingTrimFrames: Int, internal val channels: Int,
) {
    companion object {
        const val SAMPLE_RATE = 48_000
        const val FRAMES_PER_SLOT = 480

        /** The input buffer may be reused after the call to finishDecodeForPcmOutput. */
        fun create(samples: ShortArray, leadingTrimFrames: Int = 0, channels: Int = 1): ProgramPcmFrame? {
            if (leadingTrimFrames !in 0..FRAMES_PER_SLOT || channels <= 0 ||
                samples.size != (FRAMES_PER_SLOT - leadingTrimFrames) * channels
            ) return null
            return ProgramPcmFrame(samples, leadingTrimFrames, channels)
        }
    }
}

class ProgramPcmWrite internal constructor(val startFrame: Long, val samples: ShortArray) {
    /** What is left of it from [frame] on. Null when the hardware has passed all of it. */
    fun remaining(frame: Long): ProgramPcmWrite? {
        if (frame <= startFrame) return this
        val elapsed = frame - startFrame
        // A difference that overflows is negative.
        if (elapsed < 0 || elapsed >= samples.size) return null
        return ProgramPcmWrite(frame, samples.copyOfRange(elapsed.toInt(), samples.size))
    }
}

class ProgramPcmDecision internal constructor(val write: ProgramPcmWrite?, val clearQueuedAudio: Boolean)

/** Prepares writes outside the audio callback. The writer owns the hardware queue. */
internal class ProgramPcmOutput {
    private var audible = false

    fun prepare(
        action: PlaybackGapAction, frame: ProgramPcmFrame?, position: Long?, clearQueuedAudio: Boolean,
    ): ProgramPcmDecision {
        if (frame == null || frame.channels != 1 || frame.samples.isEmpty() || position == null ||
            position > Long.MAX_VALUE - ProgramPcmFrame.FRAMES_PER_SLOT || action == PlaybackGapAction.SILENCE ||
            (!audible && (action == PlaybackGapAction.CONCEAL || action == PlaybackGapAction.FADE_OUT))
        ) {
            audible = false
            return ProgramPcmDecision(null, clearQueuedAudio)
        }

        val samples = frame.samples.copyOf()
        val last = samples.lastIndex
        val fading = !audible || action == PlaybackGapAction.FADE_IN || action == PlaybackGapAction.FADE_OUT
        if (fading) {
            for (index in samples.indices) {
                val numerator = if (action == PlaybackGapAction.FADE_OUT) last - index else index
                samples[index] = if (last == 0) 0 else (samples[index] * numerator / last).toShort()
            }
        }
        audible = action != PlaybackGapAction.FADE_OUT && (!fading || last > 0)
        return ProgramPcmDecision(ProgramPcmWrite(position + frame.leadingTrimFrames, samples), false)
    }
}
