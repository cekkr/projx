/// A frame position and monotonic presentation timestamp from one output stream.
public struct OutputClockAnchor: Sendable {
    public let framePosition: Int64
    public let localNanos: Int64

    public init(framePosition: Int64, localNanos: Int64) {
        self.framePosition = framePosition
        self.localNanos = localNanos
    }
}

/// A short-lived frame projection from two hardware timestamps on an uninterrupted output route.
public struct OutputClock: Sendable {
    public let latest: OutputClockAnchor
    private let frameDelta: Int64
    private let timeDelta: Int64
    private let maxExtrapolationNanos: Int64

    public init?(earlier: OutputClockAnchor, latest: OutputClockAnchor, maxExtrapolationNanos: Int64) {
        let (timeDelta, overflow) = latest.localNanos.subtractingReportingOverflow(earlier.localNanos)
        guard earlier.framePosition >= 0, latest.framePosition > earlier.framePosition,
              !overflow, timeDelta > 0, maxExtrapolationNanos >= 0 else { return nil }
        self.latest = latest
        self.frameDelta = latest.framePosition - earlier.framePosition
        self.timeDelta = timeDelta
        self.maxExtrapolationNanos = maxExtrapolationNanos
    }

    /// Round up to the first hardware frame whose timestamp is at or after the target.
    public func framePosition(atOrAfterLocalNanos localNanos: Int64) -> Int64? {
        guard let elapsed = elapsedNanos(at: localNanos) else { return nil }
        let (numerator, productOverflow) = elapsed.multipliedReportingOverflow(by: frameDelta)
        guard !productOverflow else { return nil }
        let (whole, remainder) = numerator.quotientAndRemainder(dividingBy: timeDelta)
        let (frame, frameOverflow) = latest.framePosition.addingReportingOverflow(whole + (remainder == 0 ? 0 : 1))
        return frameOverflow ? nil : frame
    }

    func isCurrent(atLocalNanos localNanos: Int64) -> Bool { elapsedNanos(at: localNanos) != nil }

    private func elapsedNanos(at localNanos: Int64) -> Int64? {
        let (elapsed, overflow) = localNanos.subtractingReportingOverflow(latest.localNanos)
        return !overflow && (0...maxExtrapolationNanos).contains(elapsed) ? elapsed : nil
    }
}
