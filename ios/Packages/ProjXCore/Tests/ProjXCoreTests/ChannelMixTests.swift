import Foundation
import Testing
@testable import ProjXCore

/// `docs/PROTOCOL.md` §11, with the vectors `ChannelMixTest.kt` shares.
struct ChannelMixTests {
    @Test func layoutsMatchTheWire() {
        #expect(ProgramLayout.allCases.map(\.channelCount) == [1, 2, 6])
        #expect(ProgramLayout.allCases.map(\.streamCount) == [1, 1, 3])
        #expect(ProgramLayout.allCases.allSatisfy { $0.streamCount * $0.channelsPerStream == $0.channelCount })
        #expect(ProgramLayout.allCases.allSatisfy { $0.downmix.isSafe && $0.downmix.gains.count == $0.channelCount })
        #expect(ProgramLayout.allCases.map(\.mixerLeadNanos) == [0, 20_000_000, 20_000_000])
    }

    @Test func sharedSurroundPayloadVectors() throws {
        for fields in try vectors("surround-payload-vectors.tsv") {
            let packets = ProgramLayout.surround.packets(in: bytes(fields[0]))
            #expect(packets == (fields[1] == "-" ? nil : fields[1...3].map(bytes)), Comment(rawValue: String(fields[0])))
        }
        #expect(ProgramLayout.stereo.packets(in: Data([0xf4, 1])) == [Data([0xf4, 1])])
        #expect(ProgramLayout.mono.packets(in: Data()) == nil)
    }

    @Test func sharedChannelMixVectors() throws {
        let capabilities = SpeakerCapabilities(
            minDelayNanos: 0, maxDelayNanos: 1_000_000_000, supportedBands: Array(repeating: true, count: 6)
        )
        for fields in try vectors("channel-mix-vectors.tsv") {
            var message: [String: Any] = [
                "version": 1, "delayNanos": 0,
                "bandGainDb": Array(repeating: 0, count: 6), "bandDelayNanos": Array(repeating: 0, count: 6),
            ]
            for (name, list) in [("channelGain", fields[1]), ("channelDelayNanos", fields[2])] where list != "-" {
                message[name] = list.split(separator: ",").map { Double($0).map { $0 as Any } ?? String($0) }
            }
            let (accepted, ack) = PlanAcceptance.decide(message, currentVersion: 0, capabilities: capabilities)
            #expect(ack?.rejection?.rawValue ?? "accept" == fields[3], Comment(rawValue: String(fields[0])))
            #expect((accepted?.channelMix != nil) == (fields[3] == "accept"))
        }
    }

    @Test func sharedMixerTrace() throws {
        var mixer = ChannelMixer(layout: .mono)
        for fields in try vectors("channel-mixer-vectors.tsv") {
            let context = Comment(rawValue: "step \(fields[0])")
            switch fields[1] {
            case "start":
                mixer = ChannelMixer(layout: try #require(ProgramLayout(rawValue: String(fields[2]))))
            case "mix":
                mixer.retarget(ChannelMix(
                    gains: fields[2].split(separator: ",").compactMap { Double($0) },
                    delaysNanos: fields[3].split(separator: ",").compactMap { Int64($0) }
                ))
            case "gap":
                let silent = mixer.mix(sequence: 0, frame: nil)
                #expect(silent == nil, context)
            default:
                let first = fields[2].split(separator: ":")
                let trim = first.count > 1 ? try #require(Int(first[1])) : 0
                let range = try #require(Int64(first[0]))...(try #require(Int64(fields[3])))
                var checksum: UInt32 = 0
                var samples: [Int16] = []
                for sequence in range {
                    let mixed = mixer.mix(sequence: sequence, frame: input(sequence, channels: mixer.layout.channelCount, trim: trim))
                    samples = try #require(mixed).samples
                    for sample in samples { checksum = checksum &* 31 &+ UInt32(bitPattern: Int32(sample)) }
                }
                #expect([0, 1, 119, 240, 479].map { String(samples[$0]) }.joined(separator: ",") == fields[4], context)
                #expect(checksum == UInt32(fields[5]), context)
            }
        }
    }

    @Test func aMonoProgramPassesUntouchedWhateverThePlan() throws {
        var mixer = ChannelMixer(layout: .mono)
        mixer.retarget(ChannelMix(gains: [1, 0], delaysNanos: [0, 0]))
        let pcm = try #require(ProgramPcmFrame(samples: (100..<480).map(Int16.init), leadingTrimFrames: 100))
        let mixed = mixer.mix(sequence: 3, frame: pcm)
        #expect(mixed?.samples == pcm.samples && mixed?.leadingTrimFrames == 100)
    }

    @Test func noMixIsLouderThanTheProgram() throws {
        // Full-scale correlated channels are the loudest input. A plan for another layout gives the downmix.
        for (layout, mixes) in [
            (ProgramLayout.stereo, [[1, 0], [0, 1], [0.5, 0.5]]),
            (.surround, [[0.854, 0, 0, 0.146, 0, 0], [0, 0, 0, 0.146, 0.427, 0.427], [1, 0]]),
        ] {
            var mixer = ChannelMixer(layout: layout)
            let loud = try #require(ProgramPcmFrame(
                samples: Array(repeating: .min, count: 480 * layout.channelCount), channels: layout.channelCount
            ))
            var sequence: Int64 = 0
            for gains in mixes {
                mixer.retarget(ChannelMix(gains: gains, delaysNanos: gains.map { _ in 0 }))
                for _ in 0..<120 {
                    let mixed = mixer.mix(sequence: sequence, frame: loud)
                    let quietest = try #require(mixed).samples.max()
                    if sequence > 5 { #expect(try #require(quietest) < -32_000) }
                    sequence += 1
                }
            }
        }
    }

    private func input(_ sequence: Int64, channels: Int, trim: Int) -> ProgramPcmFrame? {
        var samples: [Int16] = []
        for index in trim..<480 {
            let frame = Int(sequence) * 480 + index
            for channel in 0..<channels { samples.append(Int16((frame * (7 + 6 * channel) + 1_000 * channel) % 20_001 - 10_000)) }
        }
        return ProgramPcmFrame(samples: samples, leadingTrimFrames: trim, channels: channels)
    }

    private func vectors(_ name: String) throws -> [[Substring]] {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let text = try String(contentsOf: repo.appending(path: "docs/\(name)"), encoding: .utf8)
        return text.split(whereSeparator: \.isNewline).dropFirst().map { $0.split(separator: "\t") }
    }

    private func bytes(_ hex: Substring) -> Data {
        if hex == "-" { return Data() }
        let chars = Array(hex)
        return Data(stride(from: 0, to: chars.count, by: 2).compactMap { UInt8(String(chars[$0...($0 + 1)]), radix: 16) })
    }
}
