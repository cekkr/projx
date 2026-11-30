import Foundation
import Testing
@testable import ProjXCore

struct DeliveryWindowEstimatorTests {
    @Test func quantileUsesSortedArrivalsAndTheSpecifiedRank() {
        var estimator = DeliveryWindowEstimator()
        for sequence in 0..<1_000 {
            estimator.finalizeFrame(sequence: Int64(sequence), availabilityNanos: Int64(999 - sequence))
        }
        let bound = estimator.estimate()
        #expect(bound.frameCount == 1_000)
        #expect(bound.missingFrameCount == 0)
        #expect(bound.availabilityNanos == 995)
    }

    @Test func exactlyFivePercentLossAllowsABound() {
        var estimator = DeliveryWindowEstimator()
        #expect(estimator.estimate().availabilityNanos == nil)
        for sequence in 0..<20 {
            estimator.finalizeFrame(sequence: Int64(sequence), availabilityNanos: sequence == 0 ? nil : 100)
        }
        #expect(estimator.estimate() == DeliveryBound(frameCount: 20, missingFrameCount: 1, availabilityNanos: 100))
        estimator.finalizeFrame(sequence: 20, availabilityNanos: nil)
        #expect(estimator.estimate() == DeliveryBound(frameCount: 21, missingFrameCount: 2, availabilityNanos: nil))
    }

    @Test func evictionAgesOutMissingAndSlowSlots() {
        var estimator = DeliveryWindowEstimator()
        let count = DeliveryWindowEstimator.windowFrameCount
        estimator.finalizeFrame(sequence: 900, availabilityNanos: nil)
        for index in 1..<count {
            estimator.finalizeFrame(sequence: Int64(900 + index), availabilityNanos: index <= 20 ? 500 : 100)
        }
        #expect(estimator.estimate() == DeliveryBound(frameCount: count, missingFrameCount: 1, availabilityNanos: 500))
        for index in count...(count + 20) {
            estimator.finalizeFrame(sequence: Int64(900 + index), availabilityNanos: 100)
        }
        #expect(estimator.estimate() == DeliveryBound(frameCount: count, missingFrameCount: 0, availabilityNanos: 100))
    }

    @Test func rejectedSlotsLeaveTheWindowAndSequenceUnchanged() {
        var estimator = DeliveryWindowEstimator()
        let negative = estimator.finalizeFrame(sequence: -1, availabilityNanos: 5)
        let first = estimator.finalizeFrame(sequence: .max - 1, availabilityNanos: 0)
        let replay = estimator.finalizeFrame(sequence: .max - 1, availabilityNanos: nil)
        let invalid = estimator.finalizeFrame(sequence: .max, availabilityNanos: -1)
        let last = estimator.finalizeFrame(sequence: .max, availabilityNanos: 10)
        let overflow = estimator.finalizeFrame(sequence: 0, availabilityNanos: 5)
        #expect([negative, first, replay, invalid, last, overflow] == [false, true, false, false, true, false])
        #expect(estimator.estimate() == DeliveryBound(frameCount: 2, missingFrameCount: 0, availabilityNanos: 10))

        var fresh = DeliveryWindowEstimator()
        fresh.finalizeFrame(sequence: 57, availabilityNanos: 0)
        let gap = fresh.finalizeFrame(sequence: 59, availabilityNanos: 125)
        let next = fresh.finalizeFrame(sequence: 58, availabilityNanos: 100)
        #expect(!gap && next)
        #expect(fresh.estimate().availabilityNanos == 100)
    }

    @Test func sharedDeliveryWindowVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/delivery-window-vectors.tsv"), encoding: .utf8)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let fastCount = try #require(Int(fields[1]))
            let slowCount = try #require(Int(fields[2]))
            let missingCount = try #require(Int(fields[3]))
            let fast = try #require(Int64(fields[4]))
            let slow = try #require(Int64(fields[5]))
            let outputLatency = try #require(Int64(fields[6]))
            let decode = try #require(Int64(fields[7]))
            let paOutputLatency = try #require(Int64(fields[8]))
            let expectedBound = Int64(fields[9])
            if fields[9] != "none" { try #require(expectedBound != nil) }
            let expectedMin = try #require(Int64(fields[10]))
            let samples = [Int64?](repeating: nil, count: missingCount)
                + [Int64?](repeating: slow, count: slowCount) + [Int64?](repeating: fast, count: fastCount)
            var estimator = DeliveryWindowEstimator()
            for (index, sample) in samples.enumerated() {
                estimator.finalizeFrame(sequence: Int64(index), availabilityNanos: sample)
            }
            let bound = estimator.estimate()
            let minimum = bound.minimumDelayNanos(outputLatencyNanos: outputLatency, decodeNanos: decode, paOutputLatencyNanos: paOutputLatency)
            #expect(bound.availabilityNanos == expectedBound, Comment(rawValue: String(fields[0])))
            #expect(minimum == expectedMin, Comment(rawValue: String(fields[0])))
        }
    }
}
