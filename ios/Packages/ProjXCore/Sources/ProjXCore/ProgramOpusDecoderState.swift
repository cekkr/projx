import Foundation

public struct ProgramOpusDecode: Sendable {
    public let decoded: ProgramPcmFrame?
    public let concealment: ProgramPcmFrame?
}

/// Packet duration, loss signaling and startup trimming for one platform decoder instance.
public struct ProgramOpusDecoderState: Sendable {
    private let stream: ProgramStream
    private var lastSequence: Int64?
    private var lossPayload: Data?
    private var remainingPreSkip: Int

    public init(stream: ProgramStream) {
        self.stream = stream
        remainingPreSkip = stream.preSkip
    }

    /// The codec returns a raw slot and specifies any prefix it already discarded.
    public mutating func decode(
        _ slot: ProgramDecodeSlot, using decodeRaw: (Data) -> ProgramPcmFrame?
    ) -> ProgramOpusDecode? {
        guard slot.sequence >= stream.firstSequence, lastSequence.map({ slot.sequence > $0 }) ?? true,
              slot.packet.map({ $0.epoch == stream.epoch }) ?? true else { return nil }
        lastSequence = slot.sequence

        let nextLossPayload = slot.packet.flatMap { Self.makeLossPayload(for: $0.payload) }
        let isProgram = nextLossPayload != nil
        guard let payload = isProgram ? slot.packet?.payload : lossPayload,
              let raw = decodeRaw(payload) else { return nil }

        let skip = min(remainingPreSkip, ProgramPcmFrame.framesPerSlot)
        remainingPreSkip -= skip
        let trim = max(skip, raw.leadingTrimFrames)
        let frame = trim == raw.leadingTrimFrames ? raw : ProgramPcmFrame(
            samples: Array(raw.samples.dropFirst(trim - raw.leadingTrimFrames)), leadingTrimFrames: trim
        )
        if isProgram {
            lossPayload = nextLossPayload
            return ProgramOpusDecode(decoded: frame, concealment: nil)
        }
        return ProgramOpusDecode(decoded: nil, concealment: frame)
    }

    /// RFC 6716 §3. Use zero-length frames with the last packet's configuration and duration.
    static func makeLossPayload(for payload: Data) -> Data? {
        guard payload.count <= ProgramDatagram.maxPayloadBytes, let toc = payload.first, toc & 4 == 0 else { return nil }
        let config = Int(toc >> 3)
        let framesPerOpusFrame: Int
        switch config {
        case 0..<12: framesPerOpusFrame = config & 3 == 3 ? 2_880 : 480 << (config & 3)
        case 12..<16: framesPerOpusFrame = 480 << (config & 1)
        default: framesPerOpusFrame = 120 << (config & 3)
        }
        let frameCount: Int
        switch toc & 3 {
        case 0: frameCount = 1
        case 1:
            guard !payload.count.isMultiple(of: 2) else { return nil }
            frameCount = 2
        case 2:
            guard payload.count >= 2 else { return nil }
            frameCount = 2
        default:
            guard payload.count >= 2 else { return nil }
            frameCount = Int(payload[payload.index(after: payload.startIndex)] & 63)
        }
        guard framesPerOpusFrame * frameCount == ProgramPcmFrame.framesPerSlot else { return nil }
        let header = toc & 0xf8
        switch frameCount {
        case 1: return Data([header])
        case 2: return Data([header | 1])
        default: return Data([header | 3, UInt8(frameCount)])
        }
    }
}
