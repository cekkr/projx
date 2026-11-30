package com.projx.core

/** Action for one audio frame slot. The audio engine applies the concealment and gain envelope. */
enum class PlaybackGapAction { PLAY, CONCEAL, FADE_OUT, SILENCE, FADE_IN }

/** Chooses an action after the audio engine knows if a decoded frame met its submission deadline. */
class PlaybackGapTracker {
    private var consecutiveMissing = CONCEALMENT_FRAMES + 1

    fun advance(frameReady: Boolean): PlaybackGapAction {
        if (frameReady) {
            val wasSilent = consecutiveMissing > CONCEALMENT_FRAMES
            consecutiveMissing = 0
            return if (wasSilent) PlaybackGapAction.FADE_IN else PlaybackGapAction.PLAY
        }

        if (consecutiveMissing > CONCEALMENT_FRAMES) return PlaybackGapAction.SILENCE
        consecutiveMissing++
        return if (consecutiveMissing == CONCEALMENT_FRAMES + 1) PlaybackGapAction.FADE_OUT else PlaybackGapAction.CONCEAL
    }

    companion object {
        const val CONCEALMENT_FRAMES = 2
    }
}
