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
        guard let clock, outputLatencyNanos >= 0,
              let deadline = differenceOfSums(hostStartNanos, compensationDelayNanos, minus: clock.offsetNanos, outputLatencyNanos)
        else { return nil }
        return deadline >= earliestSubmitNanos ? deadline : nil
    }

    /// The hardware position for a decoded frame. Use the latency from hardware presentation to sound.
    public static func frameOutputPosition(
        hostStartNanos: Int64,
        clock: ClockEstimate?,
        compensationDelayNanos: Int64,
        acousticLatencyNanos: Int64,
        localNowNanos: Int64,
        outputClock: OutputClock?,
        earliestWritableFrame: Int64
    ) -> Int64? {
        guard let outputClock, outputClock.latest.localNanos <= localNowNanos, earliestWritableFrame >= 0,
              let target = frameSubmitTimeNanos(
                hostStartNanos: hostStartNanos, clock: clock, compensationDelayNanos: compensationDelayNanos,
                outputLatencyNanos: acousticLatencyNanos, earliestSubmitNanos: localNowNanos
              ), let frame = outputClock.framePosition(atOrAfterLocalNanos: target), frame >= earliestWritableFrame
        else { return nil }
        return frame
    }
}
