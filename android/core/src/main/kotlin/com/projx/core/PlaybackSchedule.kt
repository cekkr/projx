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

        // Compute the signed sum in two 32-bit parts. Terms may cancel across a 64-bit boundary.
        val mask = 0xffff_ffffL
        val low = (hostStartNanos and mask) - (clock.offsetNanos and mask) +
            (compensationDelayNanos and mask) - (outputLatencyNanos and mask)
        val high = (hostStartNanos shr 32) - (clock.offsetNanos shr 32) +
            (compensationDelayNanos shr 32) - (outputLatencyNanos shr 32) + (low shr 32)
        if (high < Int.MIN_VALUE || high > Int.MAX_VALUE) return null
        val deadline = (high shl 32) or (low and mask)
        return deadline.takeIf { it >= earliestSubmitNanos }
    }
}
