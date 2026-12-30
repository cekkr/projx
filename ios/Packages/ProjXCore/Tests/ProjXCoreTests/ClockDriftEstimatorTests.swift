import Foundation
import Testing
@testable import ProjXCore

struct ClockDriftEstimatorTests {
    @Test func sharedDriftVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/clock-drift-vectors.tsv"), encoding: .utf8)
        var estimators: [Substring: ClockDriftEstimator] = [:]
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let values = fields[2...].compactMap { Int64($0) }
            if fields[1] == "sample" {
                let sample = ClockSample(clientSend: values[0], hostReceive: values[1], hostSend: values[2], clientReceive: values[3])
                let accepted = estimators[fields[0], default: ClockDriftEstimator()].add(sample)
                #expect(accepted)
            } else {
                let expected = ClockEstimate(offsetNanos: values[1], uncertaintyNanos: values[2])
                #expect(estimators[fields[0]]?.estimate(atNanos: values[0]) == expected, Comment(rawValue: String(line)))
            }
        }
    }

    @Test func rejectsImpossibleSamplesAndInstants() {
        var estimator = ClockDriftEstimator()
        let impossible = estimator.add(ClockSample(clientSend: 100, hostReceive: 0, hostSend: 0, clientReceive: 50))
        #expect(!impossible)
        #expect(estimator.estimate(atNanos: 0) == nil)
        #expect(estimator.minRoundTripNanos == nil)
        for second in [0, 6] as [Int64] {
            let sent = second * 1_000_000_000
            let accepted = estimator.add(ClockSample(clientSend: sent, hostReceive: sent + 1_100, hostSend: sent + 1_150, clientReceive: sent + 250))
            #expect(accepted)
        }
        #expect(estimator.estimate(atNanos: 7_000_000_000) == ClockEstimate(offsetNanos: 1_000, uncertaintyNanos: 100))
        #expect(estimator.estimate(atNanos: .min) == nil)
    }
}
