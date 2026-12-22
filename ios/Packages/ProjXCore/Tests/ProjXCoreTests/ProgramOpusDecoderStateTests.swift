import Foundation
import Testing
@testable import ProjXCore

struct ProgramOpusDecoderStateTests {
    @Test func lossPacketsPreserveTenMillisecondFraming() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vectors = try String(contentsOf: repo.appending(path: "docs/program-opus-vectors.tsv"), encoding: .utf8)
        for line in vectors.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t")
            let channels = try #require(Int(fields[0]))
            #expect(ProgramOpusDecoderState.makeLossPayload(for: bytes(fields[1]), channels: channels)
                        == (fields[2] == "-" ? nil : bytes(fields[2])),
                    Comment(rawValue: String(line)))
        }
    }

    @Test func preSkipSpansSlotsAndCountsNativeTrimOnce() throws {
        let stream = try stream(preSkipHex: "5802")
        var receiver = try #require(ProgramReceiver.start(stream: stream, firstSequence: 101))
        var decoder = ProgramOpusDecoderState(stream: stream)
        let beforeAudio = try slot(&receiver, sequence: 101, payload: nil)
        let first = try slot(&receiver, sequence: 102, payload: [0xf0, 0x11])
        let loss = try slot(&receiver, sequence: 103, payload: nil)
        let third = try slot(&receiver, sequence: 104, payload: [0xe9, 0x22, 0x43])
        let stereo = try slot(&receiver, sequence: 105, payload: [0xf4, 0x11])
        let rawFirst = try #require(ProgramPcmFrame(samples: (120..<480).map(Int16.init), leadingTrimFrames: 120))
        let raw = try #require(ProgramPcmFrame(samples: (0..<480).map(Int16.init)))
        var inputs: [Data] = []

        let pending = decoder.decode(beforeAudio) { inputs.append($1); return raw }
        #expect(pending == nil && inputs.isEmpty)
        let startup = decoder.decode(first) { inputs.append($1); return rawFirst }
        #expect(startup?.decoded?.leadingTrimFrames == 480)
        #expect(startup?.decoded?.samples.isEmpty == true)
        let concealed = decoder.decode(loss) { inputs.append($1); return raw }
        #expect(concealed?.decoded == nil)
        #expect(concealed?.concealment?.leadingTrimFrames == 120)
        #expect(concealed?.concealment?.samples.first == 120)
        let resumed = decoder.decode(third) { inputs.append($1); return raw }
        #expect(resumed?.decoded?.samples == raw.samples)
        let replaced = decoder.decode(stereo) { inputs.append($1); return raw }
        #expect(replaced?.decoded == nil && replaced?.concealment?.samples == raw.samples)
        let repeated = decoder.decode(stereo) { inputs.append($1); return raw }
        #expect(repeated == nil)
        #expect(inputs == [Data([0xf0, 0x11]), Data([0xf0]), Data([0xe9, 0x22, 0x43]), Data([0xe9])])
    }

    @Test func nativePrefixDoesNotDoubleTrimFirstAudibleSlot() throws {
        let stream = try stream(preSkipHex: "3801")
        var receiver = try #require(ProgramReceiver.start(stream: stream, firstSequence: 100))
        let first = try slot(&receiver, sequence: 100, payload: [0xf0])
        let full = try #require(ProgramPcmFrame(samples: (0..<480).map(Int16.init)))
        let partial = try #require(ProgramPcmFrame(samples: (120..<480).map(Int16.init), leadingTrimFrames: 120))
        for raw in [full, partial] {
            var decoder = ProgramOpusDecoderState(stream: stream)
            let result = decoder.decode(first) { _, _ in raw }
            #expect(result?.decoded?.leadingTrimFrames == 312)
            #expect(result?.decoded?.samples == (312..<480).map(Int16.init))
        }
    }

    @Test func surroundDecodesThreePacketsIntoOneSlot() throws {
        let surround = try #require(ProgramStream.parse([
            "epoch": 7, "firstSequence": "100", "opusHead": "4f707573486561640102380180bb0000000000", "layout": "surround",
        ]))
        var receiver = try #require(ProgramReceiver.start(stream: surround, firstSequence: 100))
        var decoder = ProgramOpusDecoderState(stream: surround)
        var inputs: [String] = []
        // Stream `s` carries channels 2s and 2s + 1; its codec already dropped `s` frames.
        let raw = { (stream: Int, packet: Data) -> ProgramPcmFrame? in
            inputs.append("\(stream):" + packet.map { String(format: "%02x", $0) }.joined())
            return ProgramPcmFrame(
                samples: (stream..<480).flatMap { [Int16($0 * 10 + 2 * stream), Int16($0 * 10 + 2 * stream + 1)] },
                leadingTrimFrames: stream, channels: 2
            )
        }
        let first = decoder.decode(try slot(&receiver, sequence: 100, payload: [0, 2, 0xf4, 1, 0, 1, 0xf0, 0xf4, 3]), using: raw)
        #expect(first?.decoded?.channels == 6 && first?.decoded?.leadingTrimFrames == 312)
        #expect(first?.decoded?.samples.prefix(7) == [3120, 3121, 3122, 3123, 3124, 3125, 3130])
        // One unusable packet loses the slot: every stream conceals with its own configuration.
        let broken = decoder.decode(try slot(&receiver, sequence: 101, payload: [0, 1, 0xf4, 0, 1, 0xfc, 0xf4]), using: raw)
        #expect(broken?.decoded == nil && broken?.concealment?.leadingTrimFrames == 2)
        #expect(inputs == ["0:f401", "1:f0", "2:f403", "0:f4", "1:f0", "2:f4"])
        let monoPcm = decoder.decode(try slot(&receiver, sequence: 102, payload: nil)) { _, _ in
            ProgramPcmFrame(samples: Array(repeating: 0, count: 480))
        }
        #expect(monoPcm == nil)
    }

    private func stream(preSkipHex: String) throws -> ProgramStream {
        try #require(ProgramStream.parse(
            ["epoch": 7, "firstSequence": "100", "opusHead": "4f707573486561640101\(preSkipHex)80bb0000000000"]
        ))
    }

    private func slot(_ receiver: inout ProgramReceiver, sequence: Int64, payload: [UInt8]?) throws -> ProgramDecodeSlot {
        if let payload {
            var wire = Data([0x50, 0x58, 0x41, 1])
            withUnsafeBytes(of: UInt32(7).bigEndian) { wire.append(contentsOf: $0) }
            for value: Int64 in [sequence, 0, 0] {
                withUnsafeBytes(of: value.bigEndian) { wire.append(contentsOf: $0) }
            }
            wire.append(contentsOf: payload)
            let offered = receiver.offer(wire, arrivalLocalNanos: 0, clockAtReceipt: nil)
            #expect(offered)
        }
        let pending = receiver.beginDecode()
        let slot = try #require(pending)
        _ = receiver.finishDecode(slot, decoded: false, clock: nil, playableDelayNanos: nil, outputLatencyNanos: 0,
                                  earliestSubmitNanos: 0)
        return slot
    }

    private func bytes(_ hex: Substring) -> Data {
        if hex == "-" { return Data() }
        let chars = Array(hex)
        return Data(stride(from: 0, to: chars.count, by: 2).compactMap { UInt8(String(chars[$0...($0 + 1)]), radix: 16) })
    }
}
