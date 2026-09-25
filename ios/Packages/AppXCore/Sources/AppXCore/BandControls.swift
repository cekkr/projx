/// The six frequency bands of spatial alignment. See `docs/PROTOCOL.md` §9.2.
public enum FrequencyBands {
    public static let count = 6
    /// Band `b` covers `[edgesHz[b], edgesHz[b + 1])`; the last band includes its upper edge.
    public static let edgesHz: [Double] = [40, 120, 300, 800, 2_000, 5_000, 16_000]

    /// The band containing `frequencyHz`, or `nil` outside 40 Hz to 16 kHz.
    public static func bandIndex(frequencyHz: Double) -> Int? {
        guard frequencyHz >= edgesHz[0], frequencyHz <= edgesHz[count] else { return nil }
        return (0..<count).first { frequencyHz < edgesHz[$0 + 1] } ?? count - 1
    }
}

/// Per-band level and timing controls of one speaker. See `docs/PROTOCOL.md` §9.2.
///
/// A band is active when the device supports it and its gain is not `nil`.
public struct BandControls: Sendable, Equatable {
    /// Gains never rise above the level the user set (hearing safety).
    public static let maximumGainDb = 0.0
    public static let minimumGainDb = -24.0
    /// Trial cap on the spread of band delays; not a validated perceptual threshold.
    public static let maximumSpreadNanos: Int64 = 3_000_000

    /// Gain per band in dB; `nil` mutes the band.
    public let gainsDb: [Double?]
    /// Band corrections ε in nanoseconds; zero for inactive bands.
    public let delaysNanos: [Int64]

    public init(gainsDb: [Double?], delaysNanos: [Int64]) {
        precondition(
            gainsDb.count == FrequencyBands.count && delaysNanos.count == FrequencyBands.count,
            "one gain and one delay per band"
        )
        self.gainsDb = gainsDb
        self.delaysNanos = delaysNanos
    }

    /// 0 dB on supported bands, muted elsewhere, no band corrections.
    public static func neutral(supportedBands: [Bool]) -> BandControls {
        precondition(supportedBands.count == FrequencyBands.count, "one flag per band")
        return BandControls(
            gainsDb: supportedBands.map { $0 ? 0 : nil },
            delaysNanos: Array(repeating: 0, count: FrequencyBands.count)
        )
    }

    /// Largest difference of `residual + correction` between any two active bands (0 with fewer than two).
    ///
    /// - Parameter chainResidualNanos: The device's calibrated residual delay per band.
    public func spreadNanos(supportedBands: [Bool], chainResidualNanos: [Int64] = BandControls.zeroResiduals) -> Int64 {
        precondition(supportedBands.count == FrequencyBands.count, "one flag per band")
        let effective = (0..<FrequencyBands.count)
            .filter { supportedBands[$0] && gainsDb[$0] != nil }
            .map { chainResidualNanos[$0] + delaysNanos[$0] }
        guard let min = effective.min(), let max = effective.max() else { return 0 }
        return max - min
    }

    /// The first §9.2 rule these controls break on a device with these capabilities, or `nil`.
    /// Checks, in order: `unsupportedBand`, `unsafeGain`, `bandDelay`.
    public func violation(
        supportedBands: [Bool],
        maxSpreadNanos: Int64,
        chainResidualNanos: [Int64] = BandControls.zeroResiduals
    ) -> PlanRejection? {
        precondition(supportedBands.count == FrequencyBands.count, "one flag per band")
        for band in 0..<FrequencyBands.count where !supportedBands[band] && gainsDb[band] != nil {
            return .unsupportedBand
        }
        for case let gain? in gainsDb where !(gain >= Self.minimumGainDb && gain <= Self.maximumGainDb) {
            return .unsafeGain
        }
        var minActiveDelay: Int64?
        for band in 0..<FrequencyBands.count {
            let active = supportedBands[band] && gainsDb[band] != nil
            let delay = delaysNanos[band]
            if active ? delay < 0 : delay != 0 { return .bandDelay }
            if active { minActiveDelay = Swift.min(minActiveDelay ?? delay, delay) }
        }
        if let minActiveDelay, minActiveDelay != 0 { return .bandDelay }
        let limit = Swift.min(maxSpreadNanos, Self.maximumSpreadNanos)
        let spread = spreadNanos(supportedBands: supportedBands, chainResidualNanos: chainResidualNanos)
        return spread > limit ? .bandDelay : nil
    }

    public static let zeroResiduals: [Int64] = Array(repeating: 0, count: FrequencyBands.count)
}
