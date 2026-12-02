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

    @Test func sharedProgramMeshTrace() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-mesh-vectors.tsv"), encoding: .utf8)
        var mesh = try #require(ProgramMesh.start(stream: stream(epoch: 7), firstSequence: 100))
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let linkID = String(fields[1])
            let context = Comment(rawValue: String(line))
            let accepted: Bool
            switch fields[0] {
            case "connect":
                accepted = mesh.connect(linkID: linkID)
            case "disconnect":
                mesh.disconnect(linkID: linkID)
                continue
            case "offer":
                let sequence = try #require(Int64(fields[2]))
                let epoch = try #require(UInt32(fields[3]))
                let timeMs = try #require(Int64(fields[4]))
                accepted = mesh.offer(datagram(epoch, sequence, payload: 17), arrivalLocalNanos: timeMs * 1_000_000)
            case "map":
                let sequence = try #require(Int64(fields[2]))
                let epoch = try #require(UInt32(fields[3]))
                let timeMs = try #require(Int64(fields[4]))
                let held = try fields[5].split(separator: ",").filter { $0 != "-" }.map { try #require(Int64($0)) }
                let map = ProgramHaveMap(epoch: epoch, firstSequence: sequence, held: held)
                accepted = mesh.receiveHaveMap(map.encode(), from: linkID, receivedLocalNanos: timeMs * 1_000_000)
            case "advance":
                let sequence = try #require(Int64(fields[2]))
                accepted = mesh.advanceWindow(startingAt: sequence)
            case "send":
                let sequence = try #require(Int64(fields[2]))
                let deadlineMs = try #require(Int64(fields[3]))
                let timeMs = try #require(Int64(fields[4]))
                var calls = 0
                let sent = mesh.sendRepair(sequence: sequence, to: linkID, nowLocalNanos: timeMs * 1_000_000,
                                           sendBeforeLocalNanos: deadlineMs * 1_000_000) { packet in
                    calls += 1
                    #expect(packet == datagram(7, sequence, payload: 17), context)
                    return fields[6] != "declined"
                }
                #expect(sent == (fields[6] == "sent"), context)
                #expect(calls == (fields[6] == "blocked" ? 0 : 1), context)
                continue
            default:
                Issue.record("Unknown mesh operation: \(line)")
                continue
            }
            #expect(accepted == (fields[6] == "accept"), context)
        }
    }

    @Test func exchangesInventoryAndRepairsOnlyTheMissingProgramFrame() throws {
        let stream = try stream(epoch: 7)
        var sender = try #require(ProgramMesh.start(stream: stream, firstSequence: 100))
        var peer = try #require(ProgramMesh.start(stream: stream, firstSequence: 100))
        var receiver = try #require(ProgramReceiver.start(stream: stream, firstSequence: 100))
        let connected = sender.connect(linkID: "peer")
        #expect(connected)
        let first = datagram(7, 100, payload: 17)
        let missing = datagram(7, 101, payload: 34)
        let local = sender.offer(first, arrivalLocalNanos: 10_000_000)
        let cached = sender.offer(missing, arrivalLocalNanos: 20_000_000)
        let peerLocal = peer.offer(first, arrivalLocalNanos: 40_000_000)
        let clock = ClockEstimate(offsetNanos: 0, uncertaintyNanos: 0)
        let receivedLocal = receiver.offer(first, arrivalLocalNanos: 40_000_000, clockAtReceipt: clock)
        #expect(local && cached && peerLocal && receivedLocal)
        let haveMap = try #require(peer.haveMap())
        let informed = sender.receiveHaveMap(haveMap, from: "peer", receivedLocalNanos: 60_000_000)
        #expect(informed)
        let suppressed = sender.sendRepair(sequence: 100, to: "peer", nowLocalNanos: 80_000_000,
                                           sendBeforeLocalNanos: 100_000_000) { _ in
            Issue.record("Peer already holds this frame")
            return true
        }
        #expect(!suppressed)
        var queued: Data?
        let sent = sender.sendRepair(sequence: 101, to: "peer", nowLocalNanos: 80_000_000,
                                     sendBeforeLocalNanos: 100_000_000) {
            queued = $0
            return true
        }
        #expect(sent && queued == missing)
        let packet = try #require(queued)
        let peerRepair = peer.offer(packet, arrivalLocalNanos: 90_000_000)
        let receivedRepair = receiver.offer(packet, arrivalLocalNanos: 90_000_000, clockAtReceipt: clock)
        #expect(peerRepair && receivedRepair)
        let pending = receiver.beginDecode()
        let firstSlot = try #require(pending)
        _ = receiver.finishDecode(firstSlot, decoded: false, clock: nil, playableDelayNanos: nil,
                                  outputLatencyNanos: 0, earliestSubmitNanos: 90_000_000)
        let repaired = receiver.beginDecode()
        #expect(repaired?.packet?.payload == Data([34]))
        let finalized = receiver.finalizeDueDeliverySlots(nowLocalNanos: 100_000_000) {
            $0 <= 101 ? 100_000_000 : nil
        }
        let bound = receiver.deliveryBound()
        #expect(finalized == 2 && bound.missingFrameCount == 0)
        #expect(bound.availabilityNanos == 89_000_000)
        #expect(bound.minimumDelayNanos(outputLatencyNanos: 10_000_000, decodeNanos: 5_000_000,
                                       paOutputLatencyNanos: 0) == 124_000_000)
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
