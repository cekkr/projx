import Foundation
import Testing
@testable import ProjXCore

struct ProgramFrameBufferTests {
    @Test func theForwardWindowPreservesPacketsAtTheRingBoundary() throws {
        var buffer = try #require(ProgramFrameBuffer<String>.start(firstSequence: 10))
        #expect(ProgramFrameBuffer<String>.capacity == 300)
        let first = buffer.offer(sequence: 10, packet: "first")
        let last = buffer.offer(sequence: 309, packet: "last")
        let tooFar = buffer.offer(sequence: 310, packet: "too far")
        #expect(first && last && !tooFar)
        let firstPacket = buffer.takeNext()
        #expect(firstPacket == "first")

        let nowInWindow = buffer.offer(sequence: 310, packet: "next window")
        let expired = buffer.offer(sequence: 10, packet: "expired")
        #expect(nowInWindow && !expired)
        for sequence in 11..<309 {
            #expect(buffer.nextSequence == Int64(sequence))
            let packet = buffer.takeNext()
            #expect(packet == nil)
        }
        let lastPacket = buffer.takeNext()
        let nextPacket = buffer.takeNext()
        #expect(lastPacket == "last")
        #expect(nextPacket == "next window")
        #expect(buffer.nextSequence == 311)
    }

    @Test func theSequenceCursorCannotWrap() throws {
        #expect(ProgramFrameBuffer<String>.start(firstSequence: -1) == nil)
        var buffer = try #require(ProgramFrameBuffer<String>.start(firstSequence: .max - 1))
        let last = buffer.offer(sequence: .max, packet: "last")
        let missing = buffer.takeNext()
        let packet = buffer.takeNext()
        let afterEnd = buffer.offer(sequence: .max, packet: "repeat")
        #expect(last && !afterEnd)
        #expect(missing == nil)
        #expect(packet == "last")
        #expect(buffer.nextSequence == nil)
    }

    @Test func sharedProgramPlaybackVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-playback-vectors.tsv"), encoding: .utf8)
        let actions: [Substring: PlaybackGapAction] = [
            "play": .play, "conceal": .conceal, "fade_out": .fadeOut, "silence": .silence, "fade_in": .fadeIn,
        ]
        var buffer = try #require(ProgramFrameBuffer<Int64>.start(firstSequence: 100))
        var gaps = PlaybackGapTracker()
        let clock = ClockEstimate(offsetNanos: 1_000_000_000, uncertaintyNanos: 0)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let sequence = try #require(Int64(fields[1]))
            if fields[0] == "offer" {
                let readyLocal = try #require(Int64(fields[2]))
                let accepted = buffer.offer(sequence: sequence, packet: readyLocal)
                #expect(accepted == (fields[3] == "accepted"), Comment(rawValue: String(line)))
            } else {
                try #require(fields[0] == "take")
                #expect(buffer.nextSequence == sequence)
                let decodedReady = buffer.takeNext()
                let submission = decodedReady.flatMap {
                    PlaybackSchedule.frameSubmitTimeNanos(
                        hostStartNanos: 2_000_000_000 + sequence * DeliveryWindowEstimator.frameDurationNanos,
                        clock: clock, compensationDelayNanos: 20_000_000, outputLatencyNanos: 10_000_000,
                        earliestSubmitNanos: $0
                    )
                }
                let action = gaps.advance(frameReady: submission != nil)
                #expect(action == actions[fields[3]], Comment(rawValue: String(line)))
            }
        }
    }
}
