package com.projx.core

/** Converts host-clock start instants into local submission times. See `docs/PROTOCOL.md` §4. */
object PlaybackSchedule {
    /**
     * Local-clock instant at which the first audio frame must be submitted to the output so that it
     * leaves the speaker at [hostStartNanos] plus the speaker's compensation delay.
     *
     * @param hostStartNanos Session start instant on the host clock.
     * @param clock Current host-clock estimate.
     * @param compensationDelayNanos [SpeakerCompensation.delayNanos] for this speaker.
     * @param outputLatencyNanos Measured time from submitting a frame to sound leaving this device.
     */
    fun localSubmitTimeNanos(
        hostStartNanos: Long,
        clock: ClockEstimate,
        compensationDelayNanos: Long,
        outputLatencyNanos: Long,
    ): Long = clock.hostToLocal(hostStartNanos) + compensationDelayNanos - outputLatencyNanos

    /**
     * Submission deadline for a decoded frame, or null if it cannot be submitted on time.
     * Pass a fresh clock estimate and an earliest submission time on the same local clock.
     */
    fun frameSubmitTimeNanos(
        hostStartNanos: Long,
        clock: ClockEstimate?,
        compensationDelayNanos: Long,
        outputLatencyNanos: Long,
        earliestSubmitNanos: Long,
    ): Long? {
        if (clock == null || outputLatencyNanos < 0) return null
        val deadline = differenceOfSums(hostStartNanos, compensationDelayNanos, clock.offsetNanos, outputLatencyNanos) ?: return null
        return deadline.takeIf { it >= earliestSubmitNanos }
    }

    /** The hardware position for a decoded frame. Use the latency from hardware presentation to sound. */
    fun frameOutputPosition(
        hostStartNanos: Long,
        clock: ClockEstimate?,
        compensationDelayNanos: Long,
        acousticLatencyNanos: Long,
        localNowNanos: Long,
        outputClock: OutputClock?,
        earliestWritableFrame: Long,
    ): Long? {
        if (outputClock == null || outputClock.latest.localNanos > localNowNanos || earliestWritableFrame < 0) return null
        val target = frameSubmitTimeNanos(hostStartNanos, clock, compensationDelayNanos, acousticLatencyNanos, localNowNanos) ?: return null
        val frame = outputClock.framePosition(target) ?: return null
        return frame.takeIf { it >= earliestWritableFrame }
    }
}
