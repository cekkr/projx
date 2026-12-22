package com.projx.core

import kotlin.math.abs
import kotlin.math.floor

/** How a program's channels are laid out and carried (`docs/PROTOCOL.md` §11.1). Serialize [wireName]. */
enum class ProgramLayout(
    val wireName: String,
    /** Channels in PCM and plan order: M; L R; L R C LFE Ls Rs. */
    val channelCount: Int,
    /** Opus packets in one datagram, each with its own decoder. */
    val streamCount: Int,
    downmixGains: List<Double>,
) {
    MONO("mono", 1, 1, listOf(1.0)),
    STEREO("stereo", 2, 1, listOf(0.5, 0.5)),
    SURROUND("surround", 6, 3, listOf(0.207, 0.207, 0.146, 0.146, 0.146, 0.146)),
    ;

    /** Channels in each packet. */
    val channelsPerStream: Int = channelCount / streamCount

    /** The whole program in one loudspeaker: what a speaker without a channel mix plays. */
    val downmix = ChannelMix(downmixGains, List(downmixGains.size) { 0L })

    /** How long the mixer holds the program back, so a channel can also play earlier than the common delay (§11.4). */
    val mixerLeadNanos: Long get() = if (this == MONO) 0 else ChannelMix.MAXIMUM_DELAY_NANOS

    /** The packets of one datagram payload, or `null` when the framing is malformed. */
    internal fun packets(payload: ByteArray): List<ByteArray>? {
        if (this != SURROUND) return if (payload.isEmpty()) null else listOf(payload)
        val packets = mutableListOf<ByteArray>()
        var at = 0
        repeat(2) {
            if (payload.size - at < 2) return null
            val length = (payload[at].toInt() and 0xff shl 8) or (payload[at + 1].toInt() and 0xff)
            at += 2
            if (length == 0 || payload.size - at <= length) return null
            packets.add(payload.copyOfRange(at, at + length))
            at += length
        }
        packets.add(payload.copyOfRange(at, payload.size))
        return packets
    }
}

/**
 * What one speaker plays of a stereo or surround program (`docs/PROTOCOL.md` §11.3–§11.4): a linear gain
 * per channel, and each channel's offset from the common delay.
 */
data class ChannelMix(val gains: List<Double>, val delaysNanos: List<Long>) {
    init {
        require(gains.size == delaysNanos.size) { "one delay per channel" }
    }

    /** Never louder than the program itself, with offsets the mixer can hold. */
    val isSafe: Boolean
        get() = gains.all { it >= 0 && it <= 1 } && gains.sum() <= 1 + SUM_TOLERANCE &&
            delaysNanos.all { it in -MAXIMUM_DELAY_NANOS..MAXIMUM_DELAY_NANOS }

    companion object {
        const val MAXIMUM_DELAY_NANOS = 20_000_000L
        internal const val SUM_TOLERANCE = 1e-9
    }
}

/** Arrivals of the host's left and right loudspeakers at this microphone (`docs/PROTOCOL.md` §11.2). */
data class HostSides(
    val leftNanos: Long,
    val rightNanos: Long,
    /** One standard deviation of their difference, without the clock error they share. */
    val sigmaNanos: Long,
) {
    init {
        require(leftNanos in 0..AcousticLimits.MAX_PROPAGATION_NANOS) { "propagation range" }
        require(rightNanos in 0..AcousticLimits.MAX_PROPAGATION_NANOS) { "propagation range" }
        require(sigmaNanos in 0..AcousticLimits.MAX_SIGMA_NANOS) { "sigma range" }
    }
}

/**
 * Mixes the decoded channels into the one signal this speaker plays (`docs/PROTOCOL.md` §11.5). Runs with
 * the decoder on its serialized worker. A mono program passes unchanged.
 */
class ChannelMixer(val layout: ProgramLayout) {
    private val history = ShortArray(HISTORY_FRAMES * layout.channelCount)
    private var target = layout.downmix
    private var gainsFrom = target.gains
    private var gainRampStart = 0L
    private var trajectories = steady(target)
    private var lastSequence: Long? = null

    /** Content frames since the history last started. */
    private var frame = 0L
    private var fadesIn = true

    /** Moves to an accepted plan's mix, without a jump once audio runs. Without a mix for this layout, the downmix. */
    fun retarget(mix: ChannelMix?) {
        val next = mix?.takeIf { it.gains.size == layout.channelCount && it.isSafe } ?: layout.downmix
        if (next == target) return
        if (lastSequence == null) {
            target = next
            settle()
            return
        }
        gainsFrom = target.gains.indices.map { gain(it, frame) }
        gainRampStart = frame
        target = next
        trajectories.forEachIndexed { channel, trajectory ->
            trajectory.retarget(toDelayNanos = wholeFrameNanos(next.delaysNanos[channel]), atNanos = nanosOfFrame(frame))
        }
    }

    /** Mixes the next slot. Without decoded or concealed audio the history starts over from silence. */
    fun mix(sequence: Long, frame: ProgramPcmFrame?): ProgramPcmFrame? {
        if (frame == null || frame.channels != layout.channelCount) {
            reset()
            return null
        }
        if (layout == ProgramLayout.MONO) return frame
        val last = lastSequence
        if (last != null && (last == Long.MAX_VALUE || sequence != last + 1)) reset()
        lastSequence = sequence
        push(frame)

        val channels = layout.channelCount
        val newest = HISTORY_FRAMES - SLOT_FRAMES
        val start = this.frame
        val output = ShortArray(SLOT_FRAMES) { index ->
            val time = nanosOfFrame(start + index)
            var sum = 0.0
            for (channel in 0 until channels) {
                val gain = gain(channel, start + index)
                if (gain == 0.0) continue
                val offset = trajectories[channel].delayNanos(time).toDouble() * 48 / 1_000_000
                val nearest = roundHalfAwayFromZero(offset).toDouble()
                // Settled offsets are whole frames; only a moving one reads between two.
                val position = if (abs(offset - nearest) < 1e-3) nearest else offset
                val whole = floor(position)
                val fraction = position - whole
                val at = newest + index - LEAD_FRAMES - whole.toInt()
                val later = history[at * channels + channel].toDouble()
                val value = if (fraction == 0.0) later else later + fraction * (history[(at - 1) * channels + channel] - later)
                sum += gain * value
            }
            roundHalfAwayFromZero(sum).coerceIn(-32_768, 32_767).toInt().toShort()
        }
        this.frame += SLOT_FRAMES
        return ProgramPcmFrame.create(output)
    }

    private fun push(pcm: ProgramPcmFrame) {
        val channels = layout.channelCount
        val slot = SLOT_FRAMES * channels
        history.copyInto(history, 0, slot)
        val start = history.size - slot
        history.fill(0, start)
        val at = start + pcm.leadingTrimFrames * channels
        if (!fadesIn || pcm.samples.isEmpty()) {
            pcm.samples.copyInto(history, at)
            return
        }
        fadesIn = false
        val last = pcm.samples.size / channels - 1
        pcm.samples.forEachIndexed { index, sample ->
            history[at + index] = if (last == 0) 0 else (sample * (index / channels) / last).toShort()
        }
    }

    /** Nothing sounds yet, so the target applies at once. */
    private fun reset() {
        lastSequence = null
        history.fill(0)
        fadesIn = true
        settle()
    }

    private fun settle() {
        frame = 0
        gainsFrom = target.gains
        gainRampStart = 0
        trajectories = steady(target)
    }

    private fun gain(channel: Int, frame: Long): Double {
        val elapsed = frame - gainRampStart
        val from = gainsFrom[channel]
        val to = target.gains[channel]
        return if (elapsed >= GAIN_RAMP_FRAMES) to else from + (to - from) * elapsed.toDouble() / GAIN_RAMP_FRAMES.toDouble()
    }

    private companion object {
        /** Frames over which gains move to a new mix. */
        const val GAIN_RAMP_FRAMES = 48_000
        const val SLOT_FRAMES = ProgramPcmFrame.FRAMES_PER_SLOT
        val LEAD_FRAMES = framesOfNanos(ChannelMix.MAXIMUM_DELAY_NANOS).toInt()

        /** The slot being mixed, and everything the largest offset can still reach. */
        val HISTORY_FRAMES = SLOT_FRAMES + 2 * LEAD_FRAMES

        fun steady(mix: ChannelMix) = mix.delaysNanos.map { DelayTrajectory(delayNanos = wholeFrameNanos(it), atNanos = 0) }

        fun framesOfNanos(nanos: Long): Long = roundHalfAwayFromZero(nanos.toDouble() * 48 / 1_000_000)

        fun wholeFrameNanos(nanos: Long): Long = roundHalfAwayFromZero(framesOfNanos(nanos).toDouble() * 1_000_000 / 48)

        fun nanosOfFrame(frame: Long): Long = frame * 62_500 / 3
    }
}
