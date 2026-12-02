import Foundation

/// One peer's relay inventory (PROTOCOL §10.4). The link supplies the sender and session.
public struct ProgramHaveMap: Sendable {
    public static let slotCount = 300
    private static let format: UInt32 = 0x5058_4801
    private static let headerBytes = 16
    private static let bitmapBytes = (slotCount + 7) / 8
    public static let byteCount = headerBytes + bitmapBytes

    public let epoch: UInt32
    public let firstSequence: Int64
    private let bitmap: [UInt8]

    private init(epoch: UInt32, firstSequence: Int64, bitmap: [UInt8]) {
        self.epoch = epoch
        self.firstSequence = firstSequence
        self.bitmap = bitmap
    }

    init(epoch: UInt32, firstSequence: Int64, held: [Int64]) {
        var bitmap = [UInt8](repeating: 0, count: Self.bitmapBytes)
        for sequence in held {
            let slot = Int(sequence - firstSequence)
            bitmap[slot / 8] |= 1 << (slot % 8)
        }
        self.init(epoch: epoch, firstSequence: firstSequence, bitmap: bitmap)
    }

    private var span: Int { Self.span(startingAt: firstSequence) }

    private static func span(startingAt sequence: Int64) -> Int {
        Int(min(Int64(slotCount - 1), Int64.max - sequence)) + 1
    }

    /// `nil` outside the advertised window, so unknown sequences cannot trigger repair.
    public func has(_ sequence: Int64) -> Bool? {
        guard sequence >= firstSequence, sequence - firstSequence < Int64(span) else { return nil }
        return holds(slot: Int(sequence - firstSequence))
    }

    private func holds(slot: Int) -> Bool {
        bitmap[slot / 8] & (1 << (slot % 8)) != 0
    }

    func isUpdate(of previous: Self) -> Bool {
        guard epoch == previous.epoch, firstSequence >= previous.firstSequence else { return false }
        let shift = firstSequence - previous.firstSequence
        guard shift < Int64(previous.span) else { return true }
        return (Int(shift)..<previous.span).allSatisfy { slot in
            !previous.holds(slot: slot) || holds(slot: slot - Int(shift))
        }
    }

    public func encode() -> Data {
        var bytes = Data()
        withUnsafeBytes(of: Self.format.bigEndian) { bytes.append(contentsOf: $0) }
        withUnsafeBytes(of: epoch.bigEndian) { bytes.append(contentsOf: $0) }
        withUnsafeBytes(of: firstSequence.bigEndian) { bytes.append(contentsOf: $0) }
        bytes.append(contentsOf: bitmap)
        return bytes
    }

    public static func parse(_ message: Data) -> Self? {
        guard message.count == byteCount else { return nil }
        return message.withUnsafeBytes { bytes in
            guard UInt32(bigEndian: bytes.loadUnaligned(as: UInt32.self)) == format else { return nil }
            let epoch = UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: 4, as: UInt32.self))
            let first = Int64(bigEndian: bytes.loadUnaligned(fromByteOffset: 8, as: Int64.self))
            guard epoch > 0, first >= 0 else { return nil }
            let map = Self(epoch: epoch, firstSequence: first, bitmap: Array(bytes.dropFirst(headerBytes)))
            guard (map.span..<(bitmapBytes * 8)).allSatisfy({ !map.holds(slot: $0) }) else { return nil }
            return map
        }
    }
}
