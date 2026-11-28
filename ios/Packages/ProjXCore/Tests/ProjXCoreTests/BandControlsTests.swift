import Testing
@testable import ProjXCore

/// Vectors shared with `BandControlsTest.kt` and `node/test/spatial.test.ts`.
struct BandControlsTests {
    private let ms: Int64 = 1_000_000
    private let allBands = [true, true, true, true, true, true]

    private func controls(_ delaysMs: [Int64], gains: [Double?] = [0, 0, 0, 0, 0, 0]) -> BandControls {
        BandControls(gainsDb: gains, delaysNanos: delaysMs.map { $0 * ms })
    }

    @Test func bandEdges() {
        let cases: [(Double, Int?)] = [
            (39.9, nil), (40, 0), (119.9, 0), (120, 1), (799.9, 2), (800, 3), (4_999, 4), (5_000, 5), (16_000, 5),
            (16_000.1, nil), (.nan, nil),
        ]
        for (frequency, band) in cases {
            #expect(FrequencyBands.bandIndex(frequencyHz: frequency) == band, "\(frequency) Hz")
        }
    }

    @Test func bandDelaySpreadAppliesToEveryPairOfActiveBands() {
        #expect(controls([0, 1, 3, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: 3 * ms) == nil)
        #expect(controls([0, 2, 4, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: 3 * ms) == .bandDelay)
        #expect(controls([0, 2, 4, 0, 0, 0]).spreadNanos(supportedBands: allBands) == 4 * ms)
        // The device limit never exceeds the 3 ms trial cap.
        #expect(controls([0, 0, 4, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: 10 * ms) == .bandDelay)
        // Without declared support, every band shares the common delay.
        #expect(controls([0, 1, 0, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: 0) == .bandDelay)
    }

    @Test func bandDelaysAreNonNegativeStartAtZeroAndCountChainResiduals() {
        #expect(controls([1, 2, 1, 1, 1, 1]).violation(supportedBands: allBands, maxSpreadNanos: 3 * ms) == .bandDelay)
        #expect(controls([0, -1, 0, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: 3 * ms) == .bandDelay)
        let lastMuted: [Double?] = [0, 0, 0, 0, 0, nil]
        #expect(controls([0, 0, 0, 0, 0, 2], gains: lastMuted).violation(supportedBands: allBands, maxSpreadNanos: 3 * ms) == .bandDelay)
        #expect(controls([0, 0, 0, 0, 0, 0], gains: lastMuted).violation(supportedBands: allBands, maxSpreadNanos: 0) == nil)

        let residuals: [Int64] = [0, 2 * ms, 0, 0, 0, 0]
        #expect(
            controls([0, 0, 0, 0, 0, 0]).violation(supportedBands: allBands, maxSpreadNanos: ms, chainResidualNanos: residuals)
                == .bandDelay
        )
        // Corrections that compensate the residual leave no spread.
        #expect(
            controls([2, 0, 2, 2, 2, 2]).violation(supportedBands: allBands, maxSpreadNanos: ms, chainResidualNanos: residuals)
                == nil
        )
        #expect(controls([2, 0, 2, 2, 2, 2]).spreadNanos(supportedBands: allBands, chainResidualNanos: residuals) == 0)
    }

    @Test func gainsAreNeverPositiveNeverBelowMinus24AndNilOnUnsupportedBands() {
        let supported = [false, true, true, true, true, true]
        #expect(controls([0, 0, 0, 0, 0, 0], gains: [nil, 0, -24, -3, 0, 0]).violation(supportedBands: supported, maxSpreadNanos: 0) == nil)
        #expect(controls([0, 0, 0, 0, 0, 0]).violation(supportedBands: supported, maxSpreadNanos: 0) == .unsupportedBand)
        for gain in [0.1, -24.5, .nan] {
            let unsafe = controls([0, 0, 0, 0, 0, 0], gains: [nil, 0, gain, 0, 0, 0])
            #expect(unsafe.violation(supportedBands: supported, maxSpreadNanos: 0) == .unsafeGain, "gain \(gain)")
        }
        #expect(BandControls.neutral(supportedBands: supported) == BandControls(gainsDb: [nil, 0, 0, 0, 0, 0], delaysNanos: [0, 0, 0, 0, 0, 0]))
    }
}
