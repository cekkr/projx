import Foundation
import Testing
@testable import ProjXCore

struct PlaybackScheduleTests {
    @Test func sharedOutputClockVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/output-clock-vectors.tsv"), encoding: .utf8)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            func number(_ index: Int) throws -> Int64 { try #require(Int64(fields[index])) }
            let outputClock = OutputClock(
                earlier: OutputClockAnchor(framePosition: try number(1), localNanos: try number(2)),
                latest: OutputClockAnchor(framePosition: try number(3), localNanos: try number(4)),
                maxExtrapolationNanos: try number(5)
            )
            let clock = Int64(fields[7]).map { ClockEstimate(offsetNanos: $0, uncertaintyNanos: 0) }
            let actual = PlaybackSchedule.frameOutputPosition(
                hostStartNanos: try number(6), clock: clock, compensationDelayNanos: try number(8),
                acousticLatencyNanos: try number(9), localNowNanos: try number(10), outputClock: outputClock,
                earliestWritableFrame: try number(11)
            )
            let expected = fields[12] == "reject" ? nil : try number(12)
            #expect(actual == expected, Comment(rawValue: String(fields[0])))
        }
    }

    @Test func sharedPlaybackScheduleVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/playback-schedule-vectors.tsv"), encoding: .utf8)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let hostStart = try #require(Int64(fields[1]))
            let clock = Int64(fields[2]).map { ClockEstimate(offsetNanos: $0, uncertaintyNanos: 0) }
            let compensation = try #require(Int64(fields[3]))
            let outputLatency = try #require(Int64(fields[4]))
            let earliestSubmit = try #require(Int64(fields[5]))
            let expected = Int64(fields[6])
            if fields[6] != "reject" { try #require(expected != nil) }
            let actual = PlaybackSchedule.frameSubmitTimeNanos(
                hostStartNanos: hostStart, clock: clock, compensationDelayNanos: compensation,
                outputLatencyNanos: outputLatency, earliestSubmitNanos: earliestSubmit
            )
            #expect(actual == expected, Comment(rawValue: String(fields[0])))
        }
    }

    @Test func submitTimeAppliesOffsetDelayAndLatency() {
        let submit = PlaybackSchedule.localSubmitTimeNanos(
            hostStartNanos: 10_000_000,
            clock: ClockEstimate(offsetNanos: 1_000_000, uncertaintyNanos: 0),
            compensationDelayNanos: 250_000,
            outputLatencyNanos: 50_000
        )
        #expect(submit == 9_200_000)
    }
}
