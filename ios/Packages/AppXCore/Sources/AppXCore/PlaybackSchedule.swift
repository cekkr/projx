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
}
