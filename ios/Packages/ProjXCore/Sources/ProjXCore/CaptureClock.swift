/// A microphone frame position and timestamp mapped onto the program reference clock.
public struct CaptureClockAnchor: Sendable {
    public let frame: Int64
    public let referenceNanos: Int64
    public let uncertaintyNanos: Int64

    public init(frame: Int64, referenceNanos: Int64, uncertaintyNanos: Int64) {
        self.frame = frame
        self.referenceNanos = referenceNanos
        self.uncertaintyNanos = uncertaintyNanos
    }

    /// Maps a hardware timestamp with the clock estimate available when the capture was observed.
    public static func fromLocal(
        frame: Int64, localNanos: Int64, timestampUncertaintyNanos: Int64, clock: ClockEstimate?
    ) -> Self? {
        guard let clock, frame >= 0, timestampUncertaintyNanos >= 0, clock.uncertaintyNanos >= 0 else { return nil }
        let (referenceNanos, timeOverflow) = localNanos.addingReportingOverflow(clock.offsetNanos)
        let (uncertainty, uncertaintyOverflow) = timestampUncertaintyNanos.addingReportingOverflow(clock.uncertaintyNanos)
        guard !timeOverflow, !uncertaintyOverflow else { return nil }
        return Self(frame: frame, referenceNanos: referenceNanos, uncertaintyNanos: uncertainty)
    }
}

/// Fits the microphone rate for passive program correlation. See `docs/PROTOCOL.md` §7.
public enum CaptureClock {
    private static let minBaselineNanos: Int64 = 2_000_000_000
    private static let maxBaselineNanos: Int64 = 8_000_000_000
    private static let maxUncertaintyNanos: Int64 = 1_000_000
    private static let maxRateOffset = 1_000e-6
    private static let maxEstimateError = 50e-6

    /// Returns microphone samples per nominal sample for one uninterrupted capture.
    public static func rateRatio(anchors: [CaptureClockAnchor], sampleRate: Int) -> Double? {
        guard sampleRate > 0, anchors.count >= 3, let first = anchors.first, let last = anchors.last else { return nil }
        let (span, overflow) = last.referenceNanos.subtractingReportingOverflow(first.referenceNanos)
        guard !overflow, (minBaselineNanos...maxBaselineNanos).contains(span) else { return nil }

        var minimum = 1 - maxRateOffset
        var maximum = 1 + maxRateOffset
        for (index, current) in anchors.enumerated() {
            guard current.frame >= 0, current.referenceNanos <= last.referenceNanos,
                  (0...maxUncertaintyNanos).contains(current.uncertaintyNanos) else { return nil }
            if index > 0 {
                let previous = anchors[index - 1]
                guard current.frame > previous.frame, current.referenceNanos > previous.referenceNanos else { return nil }
            }
            for earlier in 0..<index {
                let start = anchors[earlier]
                let elapsed = current.referenceNanos - start.referenceNanos
                let slack = current.uncertaintyNanos + start.uncertaintyNanos
                let nominalNanos = Double(current.frame - start.frame) / Double(sampleRate) * 1e9
                minimum = max(minimum, nominalNanos / Double(elapsed + slack))
                if elapsed > slack { maximum = min(maximum, nominalNanos / Double(elapsed - slack)) }
            }
        }
        guard minimum <= maximum, maximum - minimum <= 2 * maxEstimateError else { return nil }
        return (minimum + maximum) / 2
    }
}
