import Foundation
import Testing
@testable import ProjXCore

struct ProgramDatagramTests {
    @Test func sharedProgramDatagramVectors() throws {
        for fields in try vectors() {
            let datagram = try bytes(from: fields[1])
            let result = ProgramDatagram.parse(datagram)
            if fields[2] == "reject" {
                #expect(result == nil, Comment(rawValue: String(fields[0])))
                continue
            }
            let frame = try #require(result)
            #expect(frame.epoch == UInt32(fields[2]))
            #expect(frame.sequence == Int64(fields[3]))
            #expect(frame.captureReferenceNanos == Int64(fields[4]))
            #expect(frame.presentationReferenceNanos == Int64(fields[5]))
            let payload = try bytes(from: fields[6])
            #expect(frame.payload == payload)
        }
    }

    @Test func respectsDatagramBoundariesAndOwnsPayloadBytes() throws {
        let ordinary = try ordinaryDatagram()
        var largest = ordinary + Data(repeating: 0xff, count: 1_024 - ordinary.count)
        let parsed = try #require(ProgramDatagram.parse(largest))
        #expect(parsed.payload.count == 992)
        largest.append(0xff)
        #expect(ProgramDatagram.parse(largest) == nil)

        var padded = Data([0]) + ordinary + Data([0])
        let frame = try #require(ProgramDatagram.parse(padded[1..<(1 + ordinary.count)]))
        padded[ordinary.count] = 0xff
        #expect(frame.payload == Data([0xfb, 1, 0]))
    }

    @Test func buffersFirstCopyFromAnnouncedEpochAndKeepsClockPositionsDistinct() throws {
        let ordinary = try ordinaryDatagram()
        var resetFrame = ordinary
        resetFrame[7] = 8
        resetFrame[resetFrame.count - 1] = 0xff
        var duplicate = ordinary
        duplicate[duplicate.count - 1] = 0x55
        #expect(ProgramDatagramBuffer(epoch: 0, firstSequence: 99) == nil)
        #expect(ProgramDatagramBuffer(epoch: 7, firstSequence: -1) == nil)
        var buffer = try #require(ProgramDatagramBuffer(epoch: 7, firstSequence: 99))
        let malformed = buffer.offer(Data(ordinary.prefix(20)))
        let futureEpoch = buffer.offer(resetFrame)
        let offered = buffer.offer(ordinary)
        let repeated = buffer.offer(duplicate)
        #expect(!malformed && !futureEpoch && offered && !repeated)
        #expect(buffer.nextSequence == 99)
        let missing = buffer.takeNext()
        let packet = buffer.takeNext()
        let frame = try #require(packet)
        #expect(missing == nil)
        #expect(frame.sequence == 100)
        #expect(frame.payload == Data([0xfb, 1, 0]))
        let expired = buffer.offer(ordinary)
        #expect(!expired)

        let clock = ClockEstimate(offsetNanos: 1_000_000_000, uncertaintyNanos: 0)
        var estimator = DeliveryWindowEstimator()
        let measured = estimator.finalizeReceivedFrame(
            sequence: frame.sequence, captureReferenceNanos: frame.captureReferenceNanos,
            arrivalLocalNanos: 2_070_000_001, clock: clock
        )
        #expect(measured)
        #expect(estimator.estimate().availabilityNanos == 70_000_000)
        let deadline = PlaybackSchedule.frameSubmitTimeNanos(
            hostStartNanos: frame.presentationReferenceNanos, clock: clock, compensationDelayNanos: 20_000_000,
            outputLatencyNanos: 10_000_000, earliestSubmitNanos: 2_110_000_001
        )
        #expect(deadline == 2_110_000_001)

        let resetStream = try #require(ProgramStream.parse([
            "epoch": 8, "firstSequence": "99", "opusHead": "4f707573486561640101380180bb0000000000",
        ]))
        var reset = try #require(resetStream.makeBuffer(startingAt: 100))
        let staleEpoch = reset.offer(ordinary)
        let newEpoch = reset.offer(resetFrame)
        let current = reset.takeNext()
        #expect(!staleEpoch && newEpoch)
        #expect(current?.epoch == 8)
        #expect(current?.payload == Data([0xfb, 1, 0xff]))
    }

    @Test func sharedProgramStreamVectors() throws {
        for fields in try vectors("program-stream-vectors.tsv") {
            let epoch = try #require(Double(fields[1]))
            var message: [String: Any] = ["epoch": epoch, "firstSequence": String(fields[2]), "opusHead": String(fields[3])]
            if fields[6] != "-" { message["layout"] = String(fields[6]) }
            if fields[7] != "-" { message["paLatencyNanos"] = Double(fields[7]) ?? String(fields[7]) }
            let stream = ProgramStream.parse(message)
            if fields[4] == "reject" {
                #expect(stream == nil, Comment(rawValue: String(fields[0])))
            } else {
                let accepted = try #require(stream)
                #expect(accepted.epoch == UInt32(fields[1]))
                #expect(accepted.firstSequence == Int64(fields[2]))
                #expect(accepted.opusHead == fields[3])
                #expect(accepted.layout.rawValue == fields[5])
                #expect(accepted.paLatencyNanos == Int64(fields[7]) ?? 0)
            }
        }
    }

    @Test func sharedCodecDelayVectors() throws {
        for fields in try vectors("codec-delay-vectors.tsv") {
            let stream = try #require(ProgramStream.parse(["epoch": 1, "firstSequence": "0", "opusHead": String(fields[1])]))
            let context = Comment(rawValue: String(fields[0]))
            #expect(stream.preSkip == Int(fields[2]), context)
            #expect(stream.codecDelayNanos == Int64(fields[3]), context)
        }
    }

    private func vectors(_ name: String = "program-datagram-vectors.tsv") throws -> [[Substring]] {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let text = try String(contentsOf: repo.appending(path: "docs/\(name)"), encoding: .utf8)
        return text.split(whereSeparator: \.isNewline).dropFirst().map { $0.split(separator: "\t") }
    }

    private func ordinaryDatagram() throws -> Data {
        let rows = try vectors()
        let ordinary = try #require(rows.first { $0[0] == "ordinary-frame" })
        return try bytes(from: ordinary[1])
    }

    private func bytes(from hex: Substring) throws -> Data {
        let characters = Array(hex.utf8)
        try #require(characters.count.isMultiple(of: 2))
        return try Data(stride(from: 0, to: characters.count, by: 2).map { index in
            try #require(UInt8(String(decoding: characters[index..<(index + 2)], as: UTF8.self), radix: 16))
        })
    }
}
