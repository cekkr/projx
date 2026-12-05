import Foundation
import Testing
@testable import ProjXCore

struct CaptureClockTests {
    @Test func localAnchorUsesObservedClockAndAddsUncertainties() throws {
        let clock = ClockEstimate(offsetNanos: -2_000, uncertaintyNanos: 300)
        let anchor = try #require(CaptureClockAnchor.fromLocal(frame: 48, localNanos: 100_000, timestampUncertaintyNanos: 200, clock: clock))
        #expect(anchor.frame == 48)
        #expect(anchor.referenceNanos == 98_000)
        #expect(anchor.uncertaintyNanos == 500)
        #expect(CaptureClockAnchor.fromLocal(frame: 0, localNanos: .min, timestampUncertaintyNanos: 0, clock: clock) == nil)
        #expect(CaptureClockAnchor.fromLocal(frame: 0, localNanos: 0, timestampUncertaintyNanos: .max, clock: clock) == nil)
        #expect(CaptureClockAnchor.fromLocal(frame: 0, localNanos: 0, timestampUncertaintyNanos: 0, clock: nil) == nil)
    }

    @Test func sharedCaptureClockVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/capture-clock-vectors.tsv"), encoding: .utf8)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let sampleRate = try #require(Int(fields[1]))
            let anchors = try fields[4].split(separator: ";").map { anchor in
                let values = anchor.split(separator: ",")
                return CaptureClockAnchor(
                    frame: try #require(Int64(values[0])), referenceNanos: try #require(Int64(values[1])),
                    uncertaintyNanos: try #require(Int64(values[2]))
                )
            }
            let ratio = CaptureClock.rateRatio(anchors: anchors, sampleRate: sampleRate)
            let label = Comment(rawValue: String(fields[0]))
            if fields[2] == "reject" {
                #expect(ratio == nil, label)
            } else {
                let expected = try #require(Double(fields[2]))
                let tolerance = try #require(Double(fields[3]))
                let actual = try #require(ratio, label)
                #expect(abs(actual - expected) <= tolerance, label)
            }
        }
    }
}
