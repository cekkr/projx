import Foundation
import Testing
@testable import ProjXCore

/// The `docs/PROTOCOL.md` §9.7 equalizer and §4.1 renderer. `ProgramRendererTest.kt` runs the same traces.
struct ProgramRendererTests {
    @Test func equalizerMatchesTheReferenceKernel() throws {
        var equalizer = BandEqualizer(.neutral(supportedBands: Array(repeating: true, count: 6)))
        var noise = Noise()
        for fields in try vectors("band-equalizer-vectors.tsv") {
            let context = Comment(rawValue: "step \(fields[0])")
            switch fields[1] {
            case "controls":
                equalizer.retarget(BandControls(
                    gainsDb: fields[2].split(separator: ",").map { Double($0) },
                    delaysNanos: fields[3].split(separator: ",").compactMap { Int64($0) }
                ))
            case "reset": equalizer.reset()
            default:
                var output: [Float] = []
                for _ in 0..<(try #require(Int(fields[4]))) { output = equalizer.process(noise.slot()) }
                let expected = fields[5].split(separator: ",").compactMap { Float($0) }
                for (index, value) in zip([0, 119, 240, 479], expected) {
                    #expect(abs(output[index] - value) < 0.01, context)
                }
            }
        }
    }

    @Test func neutralControlsOnlyDelayTheProgram() {
        var equalizer = BandEqualizer(.neutral(supportedBands: Array(repeating: true, count: 6)))
        var noise = Noise()
        let input = (0..<4).flatMap { _ in noise.slot() }
        let output = stride(from: 0, to: input.count, by: 480).flatMap { equalizer.process(Array(input[$0..<$0 + 480])) }
        #expect(output.prefix(784).allSatisfy { abs($0) < 0.01 })
        #expect(zip(output.dropFirst(784), input).allSatisfy { abs($0 - $1) < 0.01 })
        #expect(BandEqualizer.latencyNanos == Int64((784.0 / 48_000 * 1e9).rounded()))
        #expect(ProgramRenderer.reachNanos == Int64((32.0 / 48_000 * 1e9).rounded()))
    }

    @Test func sharedRendererTrace() throws {
        var renderer = ProgramRenderer()
        var noise = Noise()
        for fields in try vectors("program-renderer-vectors.tsv") {
            let context = Comment(rawValue: "step \(fields[0])")
            let silent = fields[1] == "silence"
            let first = Double(fields[3]), spacing = try #require(Double(fields[4]))
            let rate = try #require(Double(fields[5])), earliest = try #require(Int64(fields[6]))
            var write: ProgramPcmWrite?
            var frames = 0
            for slot in 0..<(try #require(Int(fields[2]))) {
                write = renderer.render(
                    silent ? [Float](repeating: 0, count: 480) : noise.slot(),
                    startFrame: first.map { Int64(($0 + Double(slot) * spacing).rounded(.up)) }, contentRate: rate, earliestWritableFrame: earliest
                )
                frames += write?.samples.count ?? 0
            }
            #expect(write.map { String($0.startFrame) } ?? "-" == fields[7], context)
            #expect(String(frames) == fields[8], context)
            #expect(abs(renderer.errorFrames - (try #require(Double(fields[9])))) < 1e-5, context)
            let expected = fields[10].split(separator: ",").compactMap { Int($0) }
            #expect(expected.count == (write == nil ? 0 : 4), context)
            for (index, value) in expected.enumerated() {
                let samples = try #require(write).samples
                #expect(abs(Int(samples[index * (samples.count - 1) / 3]) - value) <= 1, context)
            }
        }
    }

    @Test func outputClockTrackerMeasuresTheRateOfOneRoute() throws {
        var tracker = OutputClockTracker()
        #expect(tracker.clock == nil)
        // 48,004.8 frames a second, with timestamps up to 40 µs late.
        func anchor(_ millis: Int64, late: Int64 = 0) -> OutputClockAnchor {
            OutputClockAnchor(framePosition: millis * 480_048 / 10_000, localNanos: 1_000_000_000 + millis * 1_000_000 + late)
        }
        #expect(Self.observe(&tracker, anchor(0)) && tracker.clock == nil)
        #expect(Self.observe(&tracker, anchor(90)) && tracker.clock == nil)
        #expect(Self.observe(&tracker, anchor(100)))
        #expect(tracker.clock?.framePosition(atOrAfterLocalNanos: 1_200_000_000) == 9_600)
        for millis in stride(from: Int64(200), through: 20_000, by: 100) {
            #expect(Self.observe(&tracker, anchor(millis, late: millis % 300 == 0 ? 40_000 : 0)))
        }
        let clock = try #require(tracker.clock)
        #expect(clock.latest.framePosition == 960_096)
        #expect((1_008_100...1_008_102).contains(try #require(clock.framePosition(atOrAfterLocalNanos: 22_000_000_000))))
        #expect(clock.framePosition(atOrAfterLocalNanos: 23_000_000_001) == nil)
        // A repeated timestamp, or one whose counter stood still, changes nothing.
        #expect(Self.observe(&tracker, anchor(20_000)))
        #expect(Self.observe(&tracker, OutputClockAnchor(framePosition: 960_096, localNanos: 21_500_000_000)))
        #expect(tracker.clock?.latest.localNanos == 21_000_000_000)
        // Core Audio revises the time of a frame it already reported by some microseconds.
        #expect(Self.observe(&tracker, anchor(20_000, late: -15_000)))
        #expect(tracker.clock?.latest.localNanos == 21_000_000_000)
        #expect(!Self.observe(&tracker, anchor(19_000)))
        #expect(!Self.observe(&tracker, OutputClockAnchor(framePosition: 5, localNanos: 22_000_000_000)))
    }

    @Test func outputClockTrackerDropsImpossibleTimestamps() throws {
        var tracker = OutputClockTracker()
        // A route whose first timestamp is 20 ms early, then right.
        #expect(Self.observe(&tracker, OutputClockAnchor(framePosition: 0, localNanos: 0)))
        for millis in stride(from: Int64(50), through: 150, by: 50) {
            #expect(Self.observe(&tracker, OutputClockAnchor(framePosition: millis * 48, localNanos: 20_000_000 + millis * 1_000_000)))
            #expect(tracker.clock == nil)
        }
        #expect(Self.observe(&tracker, OutputClockAnchor(framePosition: 9_600, localNanos: 220_000_000)))
        #expect(tracker.clock?.framePosition(atOrAfterLocalNanos: 1_020_000_000) == 48_000)
    }

    @Test func keepsWhatTheHardwareHasNotPassed() throws {
        let write = ProgramPcmWrite(startFrame: 100, samples: [1, 2, 3])
        #expect(write.remaining(from: .min)?.startFrame == 100 && write.remaining(from: 100)?.samples == [1, 2, 3])
        let rest = try #require(write.remaining(from: 102))
        #expect(rest.startFrame == 102 && rest.samples == [3])
        #expect(write.remaining(from: 103) == nil && write.remaining(from: .max) == nil)
        #expect(ProgramPcmWrite(startFrame: .min, samples: [1]).remaining(from: .max) == nil)
    }

    private static func observe(_ tracker: inout OutputClockTracker, _ anchor: OutputClockAnchor) -> Bool { tracker.observe(anchor) }

    private func vectors(_ name: String) throws -> [[Substring]] {
        let repo = (0..<6).reduce(URL(filePath: #filePath)) { path, _ in path.deletingLastPathComponent() }
        let file = try String(contentsOf: repo.appending(path: "docs/\(name)"), encoding: .utf8)
        return file.split(separator: "\n").dropFirst().map { $0.split(separator: "\t", omittingEmptySubsequences: false) }
    }
}

/// The traces' input: 15 random bits a sample.
private struct Noise {
    private var state: UInt32 = 1

    mutating func slot() -> [Float] {
        (0..<480).map { _ in
            state = state &* 1_664_525 &+ 1_013_904_223
            return Float(Int(state >> 17) - 16_384)
        }
    }
}
