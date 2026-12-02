import Foundation
import Testing
@testable import ProjXCore

struct ProgramRelayBufferTests {
    @Test func sharedProgramRelayTrace() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-relay-vectors.tsv"), encoding: .utf8)
        var buffer: ProgramRelayBuffer?
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let context = Comment(rawValue: String(line))
            if fields[0] == "start" {
                let epoch = try #require(UInt32(fields[2]))
                let sequence = try #require(Int64(fields[1]))
                buffer = try ProgramRelayBuffer.start(stream: stream(epoch: epoch), firstSequence: sequence)
                #expect((buffer != nil) == (fields[5] == "accept"), context)
                continue
            }
            var active = try #require(buffer)
            switch fields[0] {
            case "offer":
                let sequence = try #require(Int64(fields[1]))
                let epoch = try #require(UInt32(fields[2]))
                let arrival = try #require(Int64(fields[3]))
                let accepted = active.offer(datagram(epoch, sequence, payload: UInt8(fields[4])), arrivalLocalNanos: arrival)
                #expect(accepted == (fields[5] == "accept"), context)
            case "inventory":
                let expected = try fields[5].split(separator: ",").filter { $0 != "-" }.map { try #require(Int64($0)) }
                #expect(active.availableSequences() == expected, context)
            case "repair":
                let sequence = try #require(Int64(fields[1]))
                let epoch = try #require(UInt32(fields[2]))
                let now = try #require(Int64(fields[3]))
                let deadline = try #require(Int64(fields[4]))
                let expected = UInt8(fields[5]).map { datagram(epoch, sequence, payload: $0) }
                #expect(active.repairDatagram(sequence: sequence, nowLocalNanos: now, sendBeforeLocalNanos: deadline) == expected, context)
            case "advance":
                let sequence = try #require(Int64(fields[1]))
                let advanced = active.advanceWindow(startingAt: sequence)
                #expect(advanced == (fields[5] == "accept"), context)
            default:
                Issue.record("Unknown relay operation: \(line)")
            }
            buffer = active
        }
    }

    @Test func forwardsOriginalBytesThroughTwoRelaysToReceiver() throws {
        let stream = try stream(epoch: 7)
        var first = try #require(ProgramRelayBuffer.start(stream: stream, firstSequence: 100))
        var second = try #require(ProgramRelayBuffer.start(stream: stream, firstSequence: 100))
        var receiver = try #require(ProgramReceiver.start(stream: stream, firstSequence: 100))
        let expected = datagram(7, 100, payload: 0x11)
        var incoming = expected
        let acceptedFirst = first.offer(incoming, arrivalLocalNanos: 10_000_000)
        #expect(acceptedFirst)
        incoming[incoming.count - 1] = 0xff
        let firstCopy = try #require(first.repairDatagram(sequence: 100, nowLocalNanos: 70_000_000, sendBeforeLocalNanos: 75_000_000))
        #expect(firstCopy == expected)
        let acceptedSecond = second.offer(firstCopy, arrivalLocalNanos: 80_000_000)
        #expect(acceptedSecond)
        #expect(second.repairDatagram(sequence: 100, nowLocalNanos: 139_999_999, sendBeforeLocalNanos: 145_000_000) == nil)
        var secondCopy = try #require(second.repairDatagram(
            sequence: 100, nowLocalNanos: 140_000_000, sendBeforeLocalNanos: 145_000_000
        ))
        let received = receiver.offer(secondCopy, arrivalLocalNanos: 150_000_000,
                                      clockAtReceipt: ClockEstimate(offsetNanos: 0, uncertaintyNanos: 0))
        #expect(received)
        secondCopy[secondCopy.count - 1] = 0xff
        #expect(second.repairDatagram(sequence: 100, nowLocalNanos: 141_000_000, sendBeforeLocalNanos: 145_000_000) == expected)
        let slot = receiver.beginDecode()
        #expect(slot?.packet?.payload == Data([0x11]))
        #expect(slot?.packet?.captureReferenceNanos == 1_000_000)
        #expect(slot?.packet?.presentationReferenceNanos == 2_000_000)
    }

    private func stream(epoch: UInt32) throws -> ProgramStream {
        try #require(ProgramStream.parse([
            "epoch": Int64(epoch), "firstSequence": "90", "opusHead": "4f707573486561640101380180bb0000000000",
        ]))
    }

    private func datagram(_ epoch: UInt32, _ sequence: Int64, payload: UInt8?) -> Data {
        var bytes = Data([0x50, 0x58, 0x41, 1])
        withUnsafeBytes(of: epoch.bigEndian) { bytes.append(contentsOf: $0) }
        for field in [sequence, 1_000_000, 2_000_000] {
            withUnsafeBytes(of: field.bigEndian) { bytes.append(contentsOf: $0) }
        }
        if let payload { bytes.append(payload) }
        return bytes
    }
}
