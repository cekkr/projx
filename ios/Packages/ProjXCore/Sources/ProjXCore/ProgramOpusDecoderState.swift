import Foundation

public struct ProgramOpusDecode: Sendable {
    public let decoded: ProgramPcmFrame?
    public let concealment: ProgramPcmFrame?
}

/// Packet duration, loss signaling and startup trimming for one set of platform decoders: one instance per
/// Opus packet of a slot (`ProgramLayout.streamCount`).
public struct ProgramOpusDecoderState: Sendable {
    private let stream: ProgramStream
    private var lastSequence: Int64?
    private var lossPayloads: [Data]?
    private var remainingPreSkip: Int

    public init(stream: ProgramStream) {
        self.stream = stream
        remainingPreSkip = stream.preSkip
    }

    /// Decodes a slot into interleaved PCM in the layout's channel order. The callback takes the decoder's
    /// index and its packet, returns a raw slot and specifies any prefix the codec already discarded.
    public mutating func decode(
        _ slot: ProgramDecodeSlot, using decodeRaw: (Int, Data) -> ProgramPcmFrame?
    ) -> ProgramOpusDecode? {
        guard slot.sequence >= stream.firstSequence, lastSequence.map({ slot.sequence > $0 }) ?? true,
              slot.packet.map({ $0.epoch == stream.epoch }) ?? true else { return nil }
        lastSequence = slot.sequence

        let channels = stream.layout.channelsPerStream
        let packets = slot.packet.flatMap { stream.layout.packets(in: $0.payload) }
        let nextLossPayloads = packets?.compactMap { Self.makeLossPayload(for: $0, channels: channels) }
        // A slot is program audio only when every one of its packets is usable.
        let isProgram = nextLossPayloads != nil && nextLossPayloads?.count == packets?.count
        guard let payloads = isProgram ? packets : lossPayloads else { return nil }
        var raw: [ProgramPcmFrame] = []
        for (index, payload) in payloads.enumerated() {
            guard let frame = decodeRaw(index, payload), frame.channels == channels else { return nil }
            raw.append(frame)
        }

        let skip = min(remainingPreSkip, ProgramPcmFrame.framesPerSlot)
        remainingPreSkip -= skip
        let trim = raw.reduce(skip) { max($0, $1.leadingTrimFrames) }
        guard let frame = Self.interleave(raw, trim: trim) else { return nil }
        if isProgram {
            lossPayloads = nextLossPayloads
            return ProgramOpusDecode(decoded: frame, concealment: nil)
        }
        return ProgramOpusDecode(decoded: nil, concealment: frame)
    }

    private static func interleave(_ streams: [ProgramPcmFrame], trim: Int) -> ProgramPcmFrame? {
        if streams.count == 1, streams[0].leadingTrimFrames == trim { return streams[0] }
        let channels = streams.reduce(0) { $0 + $1.channels }
        var samples: [Int16] = []
        samples.reserveCapacity((ProgramPcmFrame.framesPerSlot - trim) * channels)
        for frame in trim..<ProgramPcmFrame.framesPerSlot {
            for stream in streams {
                let start = (frame - stream.leadingTrimFrames) * stream.channels
                samples.append(contentsOf: stream.samples[start..<start + stream.channels])
            }
        }
        return ProgramPcmFrame(samples: samples, leadingTrimFrames: trim, channels: channels)
    }

    /// RFC 6716 §3. Use zero-length frames with the last packet's configuration, stereo flag and duration.
    static func makeLossPayload(for payload: Data, channels: Int = 1) -> Data? {
        // A mono program admits only mono packets. A stereo encoder may code a slot in mono.
        guard payload.count <= ProgramDatagram.maxPayloadBytes, let toc = payload.first,
              channels == 2 || toc & 4 == 0 else { return nil }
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
        let header = toc & 0xfc
        switch frameCount {
        case 1: return Data([header])
        case 2: return Data([header | 1])
        default: return Data([header | 3, UInt8(frameCount)])
        }
    }
}
