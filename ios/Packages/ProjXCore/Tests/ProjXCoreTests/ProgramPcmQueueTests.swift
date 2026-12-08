import Foundation
import Testing
@testable import ProjXCore

struct ProgramPcmQueueTests {
    @Test func sharedProgramPcmQueueTrace() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let trace = try String(contentsOf: repo.appending(path: "docs/program-pcm-queue-vectors.tsv"), encoding: .utf8)
        var queue = try #require(ProgramPcmQueue(startingAt: 100, capacityFrames: 8))
        var scratch = [Int16](repeating: 0, count: 8)
        for line in trace.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let context = Comment(rawValue: String(line))
            let frame = try #require(Int64(fields[1]), context)
            switch fields[0] {
            case "offer":
                let samples = fields[2].split(separator: ",").compactMap { Int16($0) }
                let accepted = queue.offer(ProgramPcmWrite(startFrame: frame, samples: samples))
                #expect(accepted == (fields[3] == "true"), context)
            case "transfer":
                let accepted = try #require(Int(fields[2]), context)
                let expected = fields[4].split(separator: ",").compactMap { Int16($0) }
                let start = queue.nextOutputFrame
                let result = queue.transfer(untilFrame: frame, scratch: &scratch) { actualStart, samples, count in
                    #expect(actualStart == start, context)
                    #expect(Array(samples.prefix(count)) == expected, context)
                    return accepted
                }
                #expect(result == Int(fields[3]), context)
            case "discard":
                queue.discard(beforeFrame: frame)
            default:
                Issue.record("Unknown queue operation: \(line)")
            }
            #expect(queue.nextOutputFrame == Int64(fields[5]), context)
            #expect(queue.firstWritableFrame == Int64(fields[6]), context)
        }
    }

    @Test func queueRejectsUnrepresentableRanges() throws {
        #expect(ProgramPcmQueue(startingAt: -1, capacityFrames: 8) == nil)
        #expect(ProgramPcmQueue(startingAt: 0, capacityFrames: 0) == nil)
        var queue = try #require(ProgramPcmQueue(startingAt: .max - 2, capacityFrames: 4))
        let overflow = queue.offer(ProgramPcmWrite(startFrame: .max - 1, samples: [1, 2]))
        let valid = queue.offer(ProgramPcmWrite(startFrame: .max - 1, samples: [7]))
        #expect(!overflow && valid)
        var scratch = [Int16](repeating: 0, count: 4)
        let impossibleCount = queue.transfer(untilFrame: .max, scratch: &scratch) { _, _, _ in 3 }
        #expect(impossibleCount == nil && queue.nextOutputFrame == .max - 2)
        let drained = queue.transfer(untilFrame: .max, scratch: &scratch) { _, samples, count in
            #expect(Array(samples.prefix(count)) == [0, 7])
            return count
        }
        #expect(drained == 2 && queue.nextOutputFrame == .max)
    }
}
