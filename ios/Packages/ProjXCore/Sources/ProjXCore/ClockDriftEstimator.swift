/// Follows the reference clock through the drift between two devices' oscillators (`docs/PROTOCOL.md` §2).
///
/// `ClockSyncEstimator` keeps the least-delayed sample, which ages by up to 50 µs a second and errs by half of what
/// its two trips differ. This one takes the fastest trip each way in every 5 s, whichever samples they are from, fits
/// a line through what they say, and projects it to the asked instant.
public struct ClockDriftEstimator: Sendable {
    public static let windowNanos: Int64 = 60_000_000_000
    public static let maxSamples = 256
    static let binNanos: Int64 = 5_000_000_000
    static let passes = 3
    /// Two device clocks drift apart by tens of ppm. The fit leans towards none until its samples say otherwise.
    static let expectedRate = 50_000.0
    static let maxRate = 200_000.0
    /// A reference that moved this far was restarted.
    static let restartNanos: UInt64 = 1_000_000_000

    private struct Point: Sendable {
        let local: Int64
        /// Trip times to the reference and back, off by the clocks' difference since the origin in opposite ways.
        let forward: Int64
        let back: Int64
        let roundTrip: Int64
    }

    private struct Bin {
        var forward = Double.infinity, back = Double.infinity, time = 0.0, count = 0.0
    }

    private var origin: (local: Int64, offset: Int64)?
    private var points: [Point] = []

    public init() {}

    /// Returns `false` and discards the sample when its timestamps are physically impossible.
    @discardableResult
    public mutating func add(_ sample: ClockSample) -> Bool {
        guard sample.isValid else { return false }
        let local = sample.clientSend + (sample.clientReceive - sample.clientSend) / 2, offset = sample.offsetNanos
        let (moved, overflow) = offset.subtractingReportingOverflow(origin?.offset ?? offset)
        if origin == nil || overflow || moved.magnitude > Self.restartNanos {
            origin = (local, offset)
            points = []
        }
        let reference = origin?.offset ?? offset
        let point = Point(
            local: local, forward: sample.hostReceive &- sample.clientSend &- reference,
            back: sample.clientReceive &- sample.hostSend &+ reference, roundTrip: sample.roundTripNanos
        )
        points.append(point)
        let newest = points.reduce(point.local) { max($0, $1.local) }
        points.removeAll { newest - $0.local > Self.windowNanos }
        if points.count > Self.maxSamples { points.removeFirst(points.count - Self.maxSamples) }
        return true
    }

    public var minRoundTripNanos: Int64? { points.map(\.roundTrip).min() }

    public func estimate(atNanos now: Int64) -> ClockEstimate? {
        guard let origin, let least = minRoundTripNanos else { return nil }
        var rate = 0.0, x = 0.0, y = 0.0
        // The clocks drift apart within a bin too, so each pass compares its trips along the rate found so far.
        for _ in 0..<Self.passes {
            var bins: [Int64: Bin] = [:]
            for point in points {
                let elapsed = point.local - origin.local, at = Double(elapsed) / 1e9
                let (whole, part) = elapsed.quotientAndRemainder(dividingBy: Self.binNanos)
                var bin = bins[part < 0 ? whole - 1 : whole] ?? Bin()
                bin.forward = min(bin.forward, Double(point.forward) - rate * at)
                bin.back = min(bin.back, Double(point.back) + rate * at)
                bin.time += at
                bin.count += 1
                bins[part < 0 ? whole - 1 : whole] = bin
            }
            let ordered = bins.sorted { $0.key < $1.key }.map(\.value)
            let fastest = ordered.reduce(.infinity) { min($0, $1.forward + $1.back) }
            // Delay beyond the least seen may all lie on one leg. The least itself is close to symmetric.
            let fit = ordered.map { bin in
                let error = fastest / 64 + (bin.forward + bin.back - fastest) / 2 + 5_000, x = bin.time / bin.count
                return (w: 1 / (error * error), x: x, y: (bin.forward - bin.back) / 2 + rate * x)
            }
            let weight = fit.reduce(0) { $0 + $1.w }
            x = fit.reduce(0) { $0 + $1.w * $1.x } / weight
            y = fit.reduce(0) { $0 + $1.w * $1.y } / weight
            let xx = fit.reduce(0) { $0 + $1.w * ($1.x - x) * ($1.x - x) }
            let xy = fit.reduce(0) { $0 + $1.w * ($1.x - x) * ($1.y - y) }
            rate = max(-Self.maxRate, min(Self.maxRate, xy / (xx + 1 / (Self.expectedRate * Self.expectedRate))))
        }
        let (elapsed, overflow) = now.subtractingReportingOverflow(origin.local)
        guard !overflow, let moved = Int64(exactly: (y + rate * (Double(elapsed) / 1e9 - x)).rounded()) else { return nil }
        let (offset, offsetOverflow) = origin.offset.addingReportingOverflow(moved)
        return offsetOverflow ? nil : ClockEstimate(offsetNanos: offset, uncertaintyNanos: least / 2)
    }
}
