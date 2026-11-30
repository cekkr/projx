/// Converts host-clock start instants into local submission times. See `docs/PROTOCOL.md` §4.
public enum PlaybackSchedule {
    /// Local-clock instant at which the first audio frame must be submitted to the output so that it
    /// leaves the speaker at `hostStartNanos` plus the speaker's compensation delay.
    ///
    /// - Parameters:
    ///   - hostStartNanos: Session start instant on the host clock.
    ///   - clock: Current host-clock estimate.
    ///   - compensationDelayNanos: `SpeakerCompensation.delayNanos` for this speaker.
    ///   - outputLatencyNanos: Measured time from submitting a frame to sound leaving this device.
    public static func localSubmitTimeNanos(
        hostStartNanos: Int64,
        clock: ClockEstimate,
        compensationDelayNanos: Int64,
        outputLatencyNanos: Int64
    ) -> Int64 {
        clock.hostToLocal(hostStartNanos) + compensationDelayNanos - outputLatencyNanos
    }

    /// Submission deadline for a decoded frame, or nil if it cannot be submitted on time.
    /// Pass a fresh clock estimate and an earliest submission time on the same local clock.
    public static func frameSubmitTimeNanos(
        hostStartNanos: Int64,
        clock: ClockEstimate?,
        compensationDelayNanos: Int64,
        outputLatencyNanos: Int64,
        earliestSubmitNanos: Int64
    ) -> Int64? {
        guard let clock, outputLatencyNanos >= 0 else { return nil }

        // Compute the signed sum in two 32-bit parts. Terms may cancel across a 64-bit boundary.
        let mask: Int64 = 0xffff_ffff
        let low = (hostStartNanos & mask) - (clock.offsetNanos & mask)
            + (compensationDelayNanos & mask) - (outputLatencyNanos & mask)
        let high = (hostStartNanos >> 32) - (clock.offsetNanos >> 32)
            + (compensationDelayNanos >> 32) - (outputLatencyNanos >> 32) + (low >> 32)
        guard Int32(exactly: high) != nil else { return nil }
        let deadline = (high << 32) | (low & mask)
        return deadline >= earliestSubmitNanos ? deadline : nil
    }
}
