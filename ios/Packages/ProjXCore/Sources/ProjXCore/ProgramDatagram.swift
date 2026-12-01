import Foundation

/// Reliable decoder configuration for one program epoch (PROTOCOL §10.4).
public struct ProgramStream: Sendable, Equatable {
    public let epoch: UInt32
    public let firstSequence: Int64
    public let opusHead: String

    static func parse(_ fields: [String: Any]) -> Self? {
        guard let wireEpoch = SpeakerPlan.integer(fields["epoch"]),
              let epoch = UInt32(exactly: wireEpoch), epoch > 0,
              let wireSequence = fields["firstSequence"] as? String, wireSequence.utf8.count <= 19,
              let firstSequence = Int64(wireSequence), firstSequence >= 0, String(firstSequence) == wireSequence,
              let opusHead = fields["opusHead"] as? String, opusHead.utf8.count == 38,
              opusHead.wholeMatch(of: /4f707573486561640101[0-9a-f]{12}000000/) != nil
        else { return nil }
        return Self(epoch: epoch, firstSequence: firstSequence, opusHead: opusHead)
    }

    /// Late joiners may start at a later slot of the same epoch.
    public func makeBuffer(startingAt sequence: Int64) -> ProgramDatagramBuffer? {
        guard sequence >= firstSequence else { return nil }
        return ProgramDatagramBuffer(epoch: epoch, firstSequence: sequence)
    }
}

/// One raw Opus frame and its two reference-clock positions (PROTOCOL §10.4).
public struct ProgramDatagram: Sendable, Equatable {
    private static let format: UInt32 = 0x5058_4101
    private static let headerBytes = 32
    private static let maxDatagramBytes = 1_024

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
}
