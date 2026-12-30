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

    /// Seconds one frame lasts, in frames at the nominal rate.
    var frameDuration: Double { Double(timeDelta) * Double(ProgramPcmFrame.sampleRate) / 1e9 / Double(frameDelta) }

    func isCurrent(atLocalNanos localNanos: Int64) -> Bool { elapsedNanos(at: localNanos) != nil }

    private func elapsedNanos(at localNanos: Int64) -> Int64? {
        let (elapsed, overflow) = localNanos.subtractingReportingOverflow(latest.localNanos)
        return !overflow && (0...maxExtrapolationNanos).contains(elapsed) ? elapsed : nil
    }
}

/// Turns one route's hardware timestamps into the current `OutputClock` (`docs/PROTOCOL.md` §4). Use a new
/// tracker with each writer.
public struct OutputClockTracker: Sendable {
    /// The rate is measured over the last 8 s, from the first 100 ms on.
    static let maxBaselineNanos: Int64 = 8_000_000_000
    static let minBaselineNanos: Int64 = 100_000_000
    static let maxExtrapolationNanos: Int64 = 2_000_000_000
    /// No converter runs this far from its nominal rate. A timestamp that says so is wrong, as a route's first ones can be.
    static let maxRateDeviation = 0.005
    private static let spacingNanos: Int64 = 250_000_000

    private var anchors: [OutputClockAnchor] = []
    private var latest: OutputClockAnchor?

    public init() {}

    /// Records a timestamp. False when the counter or its time went backwards: the route changed, and the writer must
    /// be replaced. A counter that stands still says nothing about the rate, even where the system revises its time.
    public mutating func observe(_ anchor: OutputClockAnchor) -> Bool {
        if let latest {
            guard anchor.framePosition != latest.framePosition, anchor.localNanos != latest.localNanos else { return true }
            guard anchor.framePosition > latest.framePosition, anchor.localNanos > latest.localNanos else { return false }
        }
        latest = anchor
        if anchors.last.map({ anchor.localNanos - $0.localNanos >= Self.spacingNanos }) ?? true { anchors.append(anchor) }
        while anchors.count > 1, anchor.localNanos - anchors[1].localNanos >= Self.maxBaselineNanos { anchors.removeFirst() }
        while let first = anchors.first, anchor.localNanos - first.localNanos >= Self.minBaselineNanos, !Self.isPlausible(first, anchor) {
            anchors.removeFirst()
        }
        if anchors.isEmpty { anchors.append(anchor) }
        return true
    }

    private static func isPlausible(_ earlier: OutputClockAnchor, _ later: OutputClockAnchor) -> Bool {
        let seconds = Double(later.localNanos - earlier.localNanos) / 1e9
        let rate = Double(later.framePosition - earlier.framePosition) / seconds
        return abs(rate / Double(ProgramPcmFrame.sampleRate) - 1) <= maxRateDeviation
    }

    public var clock: OutputClock? {
        guard let first = anchors.first, let latest, latest.localNanos - first.localNanos >= Self.minBaselineNanos else { return nil }
        return OutputClock(earlier: first, latest: latest, maxExtrapolationNanos: Self.maxExtrapolationNanos)
    }
}
