import Foundation

/// Reliable decoder configuration for one program epoch (PROTOCOL §10.4).
public struct ProgramStream: Sendable, Equatable {
    public let epoch: UInt32
    public let firstSequence: Int64
    public let opusHead: String
    public let layout: ProgramLayout
    /// From capture to the PA's sound without its look-ahead (§10.8), counted in the window minimum (§10.2).
    public let paLatencyNanos: Int64

    static func parse(_ fields: [String: Any]) -> Self? {
        guard let wireEpoch = SpeakerPlan.integer(fields["epoch"]),
              let epoch = UInt32(exactly: wireEpoch), epoch > 0,
              let wireSequence = fields["firstSequence"] as? String, wireSequence.utf8.count <= 19,
              let firstSequence = Int64(wireSequence), firstSequence >= 0, String(firstSequence) == wireSequence,
              let opusHead = fields["opusHead"] as? String, opusHead.utf8.count == 38,
              opusHead.wholeMatch(of: /4f7075734865616401(01|02)[0-9a-f]{12}000000/) != nil
        else { return nil }
        var paLatency: Int64 = 0
        if let wireLatency = fields["paLatencyNanos"] {
            guard let latency = SpeakerPlan.integer(wireLatency), (0...1_000_000_000).contains(latency) else { return nil }
            paLatency = latency
        }
        let coded: ProgramLayout = opusHead.dropFirst(18).hasPrefix("02") ? .stereo : .mono
        guard let wireLayout = fields["layout"] else {
            return Self(epoch: epoch, firstSequence: firstSequence, opusHead: opusHead, layout: coded, paLatencyNanos: paLatency)
        }
        // Three stereo packets per slot share one header (§11.1).
        guard wireLayout as? String == ProgramLayout.surround.rawValue, coded == .stereo else { return nil }
        return Self(epoch: epoch, firstSequence: firstSequence, opusHead: opusHead, layout: .surround, paLatencyNanos: paLatency)
    }

    /// The header's pre-skip in 48 kHz samples: the encoder's algorithmic delay (PROTOCOL §10.4).
    public var preSkip: Int {
        let bytes = Array(opusHead.utf8)
        func nibble(_ index: Int) -> Int {
            let c = Int(bytes[index])
            return c <= 0x39 ? c - 0x30 : c - 0x61 + 10
        }
        // Little-endian bytes 10 and 11 of the header.
        return (nibble(20) << 4 | nibble(21)) | (nibble(22) << 4 | nibble(23)) << 8
    }

    /// Decoded audio of slot `s` starts this long before the slot's PA presentation instant.
    /// Pre-skip at 48 kHz in nanoseconds, rounded half away from zero.
    public var codecDelayNanos: Int64 { (Int64(preSkip) * 1_000_000_000 + 24_000) / 48_000 }

    /// Codec delay plus the channel mixer's hold: how early a slot's output leaves the decode path (§11.4).
    var decodeLeadNanos: Int64 { codecDelayNanos + layout.mixerLeadNanos }

    /// Late joiners may start at a later slot of the same epoch.
    public func makeBuffer(startingAt sequence: Int64) -> ProgramDatagramBuffer? {
        guard sequence >= firstSequence else { return nil }
        return ProgramDatagramBuffer(epoch: epoch, firstSequence: sequence)
    }
}

/// One slot's raw Opus payload (§11.1) and its two reference-clock positions (PROTOCOL §10.4).
public struct ProgramDatagram: Sendable, Equatable {
    private static let format: UInt32 = 0x5058_4101
    private static let headerBytes = 32
    private static let maxDatagramBytes = 1_024
    public static let maxPayloadBytes = maxDatagramBytes - headerBytes

    public let epoch: UInt32
    public let sequence: Int64
    public let captureReferenceNanos: Int64
    public let presentationReferenceNanos: Int64
    public let payload: Data

    public static func parse(_ datagram: Data) -> Self? {
        guard datagram.count > headerBytes, datagram.count <= maxDatagramBytes else { return nil }
        return datagram.withUnsafeBytes { bytes in
            guard UInt32(bigEndian: bytes.loadUnaligned(as: UInt32.self)) == format else { return nil }
            let epoch = UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: 4, as: UInt32.self))
            let sequence = Int64(bigEndian: bytes.loadUnaligned(fromByteOffset: 8, as: Int64.self))
            let capture = Int64(bigEndian: bytes.loadUnaligned(fromByteOffset: 16, as: Int64.self))
            let presentation = Int64(bigEndian: bytes.loadUnaligned(fromByteOffset: 24, as: Int64.self))
            guard epoch > 0, sequence >= 0, presentation >= capture else { return nil }
            return Self(epoch: epoch, sequence: sequence, captureReferenceNanos: capture,
                        presentationReferenceNanos: presentation, payload: Data(bytes.dropFirst(headerBytes)))
        }
    }

    func encode() -> Data {
        var bytes = Data(capacity: Self.headerBytes + payload.count)
        for value in [Self.format, epoch] { withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) } }
        for value in [sequence, captureReferenceNanos, presentationReferenceNanos] {
            withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) }
        }
        return bytes + payload
    }
}

/// Receives datagrams for an epoch chosen on the control connection.
public struct ProgramDatagramBuffer: Sendable {
    public let epoch: UInt32
    private var frames: ProgramFrameBuffer<ProgramDatagram>
    public var nextSequence: Int64? { frames.nextSequence }

    public init?(epoch: UInt32, firstSequence: Int64) {
        guard epoch > 0, let frames = ProgramFrameBuffer<ProgramDatagram>.start(firstSequence: firstSequence)
        else { return nil }
        self.epoch = epoch
        self.frames = frames
    }

    @discardableResult
    public mutating func offer(_ datagram: Data) -> Bool {
        guard let frame = ProgramDatagram.parse(datagram) else { return false }
        return offer(frame)
    }

    mutating func offer(_ frame: ProgramDatagram) -> Bool {
        guard frame.epoch == epoch else { return false }
        return frames.offer(sequence: frame.sequence, packet: frame)
    }

    public mutating func takeNext() -> ProgramDatagram? { frames.takeNext() }

    func peekNext() -> ProgramDatagram? { frames.peekNext() }

    mutating func advance(to sequence: Int64) -> Bool { frames.advance(to: sequence) }
}
