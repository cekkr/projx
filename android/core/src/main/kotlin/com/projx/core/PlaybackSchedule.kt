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
}
