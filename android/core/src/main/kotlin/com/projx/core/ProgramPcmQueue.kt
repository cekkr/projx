package com.projx.core

/** Fixed-capacity PCM queue for one output timeline. Drive it from a serialized output worker. */
class ProgramPcmQueue private constructor(startingAt: Long, capacityFrames: Int) {
    private val ring = ShortArray(capacityFrames)
    var nextOutputFrame = startingAt
        private set
    var firstWritableFrame = startingAt
        private set

    /** Reserve a non-overlapping range. Uncovered frames stay zero. */
    fun offer(write: ProgramPcmWrite): Boolean {
        val count = write.samples.size
        if (count == 0 || write.startFrame < firstWritableFrame ||
            write.startFrame - nextOutputFrame > ring.size - count || write.startFrame > Long.MAX_VALUE - count
        ) return false
        var index = ringIndex(write.startFrame)
        for (sample in write.samples) {
            ring[index] = sample
            index = increment(index)
        }
        firstWritableFrame = write.startFrame + count
        return true
    }

    /** Drop elapsed positions when a render counter advances independently of the queue. */
    fun discard(beforeFrame: Long) {
        if (beforeFrame <= nextOutputFrame) return
        val count = minOf(beforeFrame - nextOutputFrame, ring.size.toLong()).toInt()
        var index = ringIndex(nextOutputFrame)
        repeat(count) {
            ring[index] = 0
            index = increment(index)
        }
        nextOutputFrame = beforeFrame
        firstWritableFrame = maxOf(firstWritableFrame, beforeFrame)
    }

    /** Offer a bounded prefix to the sink. Only its accepted count advances the cursor. */
    fun transfer(untilFrame: Long, scratch: ShortArray, sink: (Long, ShortArray, Int) -> Int): Int? {
        if (untilFrame <= nextOutputFrame || scratch.isEmpty()) return 0
        val count = minOf(untilFrame - nextOutputFrame, minOf(ring.size, scratch.size).toLong()).toInt()
        var index = ringIndex(nextOutputFrame)
        for (sample in 0 until count) {
            scratch[sample] = ring[index]
            index = increment(index)
        }
        val accepted = sink(nextOutputFrame, scratch, count)
        if (accepted !in 0..count) return null
        discard(nextOutputFrame + accepted)
        return accepted
    }

    private fun ringIndex(frame: Long): Int = (frame % ring.size).toInt()

    private fun increment(index: Int): Int = if (index + 1 == ring.size) 0 else index + 1

    companion object {
        const val MAX_FRAMES = 3 * ProgramPcmFrame.SAMPLE_RATE

        fun create(startingAt: Long, capacityFrames: Int): ProgramPcmQueue? {
            if (startingAt < 0 || capacityFrames !in 1..MAX_FRAMES) return null
            return ProgramPcmQueue(startingAt, capacityFrames)
        }
    }
}
