import Foundation
import Testing
@testable import ProjXCore

/// `#expect` cannot call mutating members, so the tests hold the transport by reference.
private final class Phone {
    private var transport: ProgramTransport

    init(token: Data) { transport = ProgramTransport(token: token) }
    func follow(_ stream: ProgramStream?) { transport.follow(stream) }
    func isActive(atNanos now: Int64) -> Bool { transport.isActive(atNanos: now) }
    func probe(atNanos now: Int64) -> Data? { transport.probe(atNanos: now) }
    func receive(_ datagram: Data, atNanos now: Int64) -> ProgramTransport.Event? { transport.receive(datagram, atNanos: now) }
    func receiveProgram(_ datagram: Data, atNanos now: Int64) -> [ProgramArrival] { transport.receiveProgram(datagram, atNanos: now) }
    func fallBack(atNanos now: Int64) -> ProgramTransport.Fallback? { transport.fallBack(atNanos: now) }
    func repairRequest(atNanos now: Int64) -> Data? { transport.repairRequest(atNanos: now) }
    func repairDeadlineNanos(sequence: Int64, clock: ClockEstimate?) -> Int64? { transport.repairDeadlineNanos(sequence: sequence, clock: clock) }
}

struct ProgramTransportTests {
    private static let ms: Int64 = 1_000_000
    private let token = Data(0..<16)

    @Test func sharedDatagramPathVectors() throws {
        for fields in try vectors("datagram-path-vectors.tsv") {
            let datagram = bytes(fields[1])
            switch fields[0] {
            case "probe":
                let t0 = try #require(Int64(fields[3])), cookie = try #require(UInt64(fields[4]))
                #expect(ProgramTransport.encodeProbe(token: bytes(fields[2]), t0: t0, cookie: cookie) == datagram)
            case "reply":
                let reply = try #require(ProgramTransport.parseReply(datagram))
                #expect(reply == ProgramTransport.Reply(
                    t0: try #require(Int64(fields[2])), t1: try #require(Int64(fields[3])), t2: try #require(Int64(fields[4])),
                    cookie: try #require(UInt64(fields[5]))
                ))
                #expect(ProgramTransport.parseReply(datagram.dropLast()) == nil)
                #expect(ProgramTransport.parseReply(Data([0]) + datagram.dropFirst()) == nil)
            default:
                let first = try #require(Int64(fields[4]))
                #expect(ProgramTransport.encodeRepair(
                    token: bytes(fields[2]), epoch: try #require(UInt32(fields[3])), firstSequence: first,
                    missing: try bitmap(fields[5], from: first)
                ) == datagram)
            }
        }
    }

    @Test func sharedRepairTrace() throws {
        var repair = ProgramRepair()
        for (row, fields) in try vectors("program-repair-vectors.tsv").enumerated() {
            let at = try #require(Int64(fields[2]))
            if fields[0] == "frame" {
                repair.receive(sequence: try #require(Int64(fields[1])), captureReferenceNanos: 0, atNanos: at)
                continue
            }
            let request = repair.request(atNanos: at, roundTripNanos: try #require(Int64(fields[3])))
            #expect(request?.firstSequence == Int64(fields[4]), "row \(row)")
            if let request { #expect(request.missing == (try bitmap(fields[5], from: request.firstSequence)), "row \(row)") }
        }
    }

    @Test func probesFourTimesASecondAndConfirmsItsAddress() throws {
        let transport = Phone(token: token)
        let start = 500 * Self.ms
        let first = try #require(transport.probe(atNanos: start))
        #expect(first == ProgramTransport.encodeProbe(token: token, t0: 0, cookie: 0))
        #expect(transport.probe(atNanos: start + 249 * Self.ms) == nil)

        // The reply measures the clock and brings the cookie, which goes back at once.
        let sample = transport.receive(reply(t0: 0, cookie: 7), atNanos: start + 2 * Self.ms)
        #expect(sample == .clock(ClockSample(clientSend: start, hostReceive: 1_000, hostSend: 1_010, clientReceive: start + 2 * Self.ms)))
        #expect(!transport.isActive(atNanos: start + 2 * Self.ms))
        #expect(transport.receive(reply(t0: 0, cookie: 7), atNanos: start + 3 * Self.ms) == nil, "a reply counts once")
        #expect(transport.probe(atNanos: start + 3 * Self.ms) == ProgramTransport.encodeProbe(token: token, t0: 3 * Self.ms, cookie: 7))
        _ = transport.receive(reply(t0: 3 * Self.ms, cookie: 7), atNanos: start + 5 * Self.ms)
        #expect(transport.isActive(atNanos: start + 5 * Self.ms))
        #expect(!transport.isActive(atNanos: start + 5 * Self.ms + ProgramTransport.pathTimeoutNanos))

        #expect(transport.probe(atNanos: start + 252 * Self.ms) == nil)
        #expect(transport.probe(atNanos: start + 1_800 * Self.ms) != nil)
        #expect(transport.probe(atNanos: start + 2_800 * Self.ms) != nil)
        // Too late to say anything about the clock, and one never sent.
        #expect(transport.receive(reply(t0: 1_800 * Self.ms, cookie: 7), atNanos: start + 3_800 * Self.ms) == nil)
        #expect(transport.receive(reply(t0: 9, cookie: 7), atNanos: start + 2_801 * Self.ms) == nil)
        // The network moved this phone to another address.
        _ = transport.receive(reply(t0: 2_800 * Self.ms, cookie: 9), atNanos: start + 2_802 * Self.ms)
        #expect(transport.probe(atNanos: start + 2_803 * Self.ms) == ProgramTransport.encodeProbe(token: token, t0: 2_803 * Self.ms, cookie: 9))
    }

    @Test func asksForMissingFramesOfTheAnnouncedEpochOnAnOpenPath() throws {
        let transport = Phone(token: token)
        #expect(transport.receive(frame(epoch: 3, sequence: 10), atNanos: 0) == nil, "nothing is announced")
        let stream = try #require(ProgramStream.parse(["epoch": 3, "firstSequence": "0", "opusHead": "4f707573486561640101380180bb0000000000"]))
        transport.follow(stream)
        #expect(transport.receive(frame(epoch: 3, sequence: 10), atNanos: 0) == .program([arrival(10, atNanos: 0)]))
        #expect(transport.receive(frame(epoch: 2, sequence: 11), atNanos: 0) == nil)
        #expect(transport.receiveProgram(frame(epoch: 3, sequence: 12), atNanos: 20 * Self.ms) == [arrival(12, atNanos: 20 * Self.ms)])
        #expect(transport.repairRequest(atNanos: 40 * Self.ms) == nil, "the path is not open")

        _ = transport.probe(atNanos: 40 * Self.ms)
        _ = transport.receive(reply(t0: 0, cookie: 7), atNanos: 41 * Self.ms)
        _ = transport.probe(atNanos: 42 * Self.ms)
        _ = transport.receive(reply(t0: 2 * Self.ms, cookie: 7), atNanos: 43 * Self.ms)
        #expect(transport.repairRequest(atNanos: 44 * Self.ms) == ProgramTransport.encodeRepair(token: token, epoch: 3, firstSequence: 11, missing: 1))
        #expect(transport.repairRequest(atNanos: 44 * Self.ms) == nil)

        // Slot 12 was captured at 120 ms on a reference clock 50 ns ahead.
        let clock = ClockEstimate(offsetNanos: 50, uncertaintyNanos: 0)
        #expect(transport.repairDeadlineNanos(sequence: 12, clock: clock) == 1_120 * Self.ms - 50)
        #expect(transport.repairDeadlineNanos(sequence: 9, clock: clock) == 1_090 * Self.ms - 50)
        #expect(transport.repairDeadlineNanos(sequence: 12, clock: nil) == nil)
        #expect(transport.repairDeadlineNanos(sequence: .max, clock: clock) == nil)
        transport.follow(nil)
        #expect(transport.repairRequest(atNanos: 400 * Self.ms) == nil)
        #expect(transport.repairDeadlineNanos(sequence: 12, clock: clock) == nil)
    }

    @Test func datesBundledFramesAsIfTheyHadBeenSentAtOnce() throws {
        let transport = Phone(token: token)
        transport.follow(try #require(ProgramStream.parse(["epoch": 3, "firstSequence": "0", "opusHead": "4f707573486561640101380180bb0000000000"])))
        let bundle = { (sequences: ClosedRange<Int64>) in ProgramBundle.pack(sequences.map { frame(epoch: 3, sequence: $0) })[0] }
        #expect(transport.receive(bundle(0...3), atNanos: 45 * Self.ms)
            == .program((0...3).map { arrival($0, atNanos: (15 + 10 * $0) * Self.ms) }))
        _ = transport.receive(bundle(8...11), atNanos: 125 * Self.ms)
        // Repaired frames did not wait for a bundle.
        #expect(transport.receive(bundle(4...7), atNanos: 150 * Self.ms) == .program((4...7).map { arrival($0, atNanos: 150 * Self.ms) }))
        #expect(transport.receive(ProgramBundle.pack([frame(epoch: 2, sequence: 12), frame(epoch: 2, sequence: 13)])[0], atNanos: 0) == nil)
    }

    @Test func sharedBundleVectors() throws {
        for fields in try vectors("program-bundle-vectors.tsv") {
            let frames = fields[2] == "-" ? [] : fields[2].split(separator: ",").map { bytes($0) }, context = Comment(rawValue: String(fields[0]))
            #expect(ProgramBundle.unpack(bytes(fields[1])) == frames, context)
            if !frames.isEmpty { #expect(ProgramBundle.pack(frames) == [bytes(fields[1])], context) }
        }
    }

    @Test func splitsBundlesAtGapsAndEpochsAndTheSizeLimit() {
        func sizes(_ sequences: [Int64], payload: Int = 1) -> [Int] {
            ProgramBundle.pack(sequences.map { frame(epoch: 3, sequence: $0) + Data(count: payload - 1) }).map { ProgramBundle.unpack($0).count }
        }
        #expect(sizes([1, 2, 4, 5, 6, 9]) == [2, 3, 1])
        #expect(sizes(Array(0..<10)) == [8, 2])
        #expect(sizes([1, 2, 3, 4, 5], payload: 380) == [3, 2])
        #expect(sizes([]) == [])
        #expect(ProgramBundle.pack([frame(epoch: 3, sequence: 1), frame(epoch: 4, sequence: 2)]).count == 2)
    }

    @Test func givesANeighbourLongerBeforeAskingTheHelper() {
        var repair = ProgramRepair()
        repair.receive(sequence: 6, captureReferenceNanos: 0, atNanos: 0)
        repair.receive(sequence: 9, captureReferenceNanos: 0, atNanos: 0)
        let fromNeighbour = { (sequence: Int64) in sequence >= 8 }
        #expect(repair.request(atNanos: 5 * Self.ms, roundTripNanos: 0, fromNeighbour: fromNeighbour)?.missing == 1)
        #expect(repair.lateNeighbourSlots == 0)
        #expect(repair.request(atNanos: 6 * Self.ms, roundTripNanos: 0, fromNeighbour: fromNeighbour) == nil)
        repair.receive(sequence: 7, captureReferenceNanos: 0, atNanos: 50 * Self.ms)
        #expect(repair.request(atNanos: 99 * Self.ms, roundTripNanos: 0, fromNeighbour: fromNeighbour) == nil)
        #expect(repair.request(atNanos: 100 * Self.ms, roundTripNanos: 0, fromNeighbour: fromNeighbour)?.firstSequence == 8)
        #expect(repair.lateNeighbourSlots == 1)
        #expect(repair.request(atNanos: 120 * Self.ms, roundTripNanos: 0, fromNeighbour: fromNeighbour)?.firstSequence == 8)
        #expect(repair.lateNeighbourSlots == 1)
    }

    @Test func fallsBackWhenAnOpenPathGoesSilent() throws {
        let transport = Phone(token: token)
        let stream = try #require(ProgramStream.parse(["epoch": 3, "firstSequence": "0", "opusHead": "4f707573486561640101380180bb0000000000"]))
        transport.follow(stream)
        _ = transport.probe(atNanos: 0)
        _ = transport.receive(reply(t0: 0, cookie: 7), atNanos: Self.ms)
        #expect(transport.fallBack(atNanos: 900 * Self.ms) == nil, "the path never opened")
        _ = transport.probe(atNanos: 900 * Self.ms)
        _ = transport.receive(reply(t0: 900 * Self.ms, cookie: 7), atNanos: 901 * Self.ms)
        for sequence in [4, 5, 7] as [Int64] { _ = transport.receive(frame(epoch: 3, sequence: sequence), atNanos: 1_000 * Self.ms) }
        // Frames over the control connection are no sign of life.
        _ = transport.receiveProgram(frame(epoch: 3, sequence: 8), atNanos: 1_400 * Self.ms)
        #expect(transport.fallBack(atNanos: 1_499 * Self.ms) == nil)
        #expect(transport.fallBack(atNanos: 1_500 * Self.ms) == ProgramTransport.Fallback(from: 6))
        #expect(!transport.isActive(atNanos: 1_500 * Self.ms))
        #expect(transport.fallBack(atNanos: 1_500 * Self.ms) == nil)
        #expect(transport.probe(atNanos: 1_501 * Self.ms) == ProgramTransport.encodeProbe(token: token, t0: 1_501 * Self.ms, cookie: 0))
    }

    @Test func validatesTheHelpersOffer() {
        let hex = "000102030405060708090a0b0c0d0e0f"
        #expect(DatagramOffer.parse(["port": 8_787, "token": hex]) == DatagramOffer(port: 8_787, token: token, bundles: false))
        #expect(DatagramOffer.parse(["port": 8_787, "token": hex, "bundles": true])?.bundles == true)
        let bad: [[String: Any]] = [
            ["port": 0, "token": hex], ["port": 65_536, "token": hex], ["port": 1.5, "token": hex], ["port": 1],
            ["port": 1, "token": String(hex.dropLast())], ["port": 1, "token": hex.uppercased()],
        ]
        for offer in bad { #expect(DatagramOffer.parse(offer) == nil) }
        #expect(DatagramOffer.parse(nil) == nil)
    }

    private func reply(t0: Int64, cookie: UInt64) -> Data {
        var data = bytes("50585101")
        for value in [UInt64(bitPattern: t0), 1_000, 1_010, cookie] { withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) } }
        return data
    }

    private func arrival(_ sequence: Int64, atNanos: Int64) -> ProgramArrival {
        ProgramArrival(frame: frame(epoch: 3, sequence: sequence), sequence: sequence, atNanos: atNanos)
    }

    /// Slot `sequence` is captured at 10 ms times its number.
    private func frame(epoch: UInt32, sequence: Int64) -> Data {
        var data = bytes("50584101")
        withUnsafeBytes(of: epoch.bigEndian) { data.append(contentsOf: $0) }
        for value in [sequence, sequence * 10 * Self.ms, sequence * 10 * Self.ms] {
            withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
        }
        return data + [0xf0]
    }

    private func bitmap(_ list: Substring, from first: Int64) throws -> UInt64 {
        try list.split(separator: ",").reduce(0) { $0 | 1 << UInt64(try #require(Int64($1)) - first) }
    }

    private func bytes(_ hex: some StringProtocol) -> Data {
        let digits = Array(hex.utf8)
        return Data(stride(from: 0, to: digits.count, by: 2).map { UInt8(String(decoding: digits[$0...($0 + 1)], as: UTF8.self), radix: 16)! })
    }

    private func vectors(_ name: String) throws -> [[Substring]] {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let text = try String(contentsOf: repo.appending(path: "docs/\(name)"), encoding: .utf8)
        return text.split(whereSeparator: \.isNewline).dropFirst().map { $0.split(separator: "\t") }
    }
}
