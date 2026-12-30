import Foundation

/// One announced epoch's recent datagrams, held in memory for Bluetooth repair (§10.4).
/// The transport serializes access and advances the window as repair slots close.
public struct ProgramRelayBuffer: Sendable {
    public static let repairAfterNanos: Int64 = 60_000_000

    private struct Receipt: Sendable {
        let datagram: Data
        let arrivalLocalNanos: Int64
    }

    public let stream: ProgramStream
    private var frames: ProgramFrameBuffer<Receipt>

    private init(stream: ProgramStream, frames: ProgramFrameBuffer<Receipt>) {
        self.stream = stream
        self.frames = frames
    }

    public static func start(stream: ProgramStream, firstSequence: Int64) -> Self? {
        guard firstSequence >= stream.firstSequence,
              let frames = ProgramFrameBuffer<Receipt>.start(firstSequence: firstSequence)
        else { return nil }
        return Self(stream: stream, frames: frames)
    }

    @discardableResult
    public mutating func offer(_ datagram: Data, arrivalLocalNanos: Int64) -> Bool {
        guard let frame = ProgramDatagram.parse(datagram), frame.epoch == stream.epoch else { return false }
        return frames.offer(sequence: frame.sequence, packet: Receipt(
            datagram: datagram.withUnsafeBytes { Data($0) },
            arrivalLocalNanos: arrivalLocalNanos
        ))
    }

    @discardableResult
    public mutating func advanceWindow(startingAt sequence: Int64) -> Bool {
        frames.advance(to: sequence)
    }

    /// The held sequences in the current window. All belong to `stream.epoch`.
    public func availableSequences() -> [Int64] {
        guard let first = frames.nextSequence else { return [] }
        let maxOffset = min(Int64(ProgramFrameBuffer<Receipt>.capacity - 1), Int64.max - first)
        return (0...maxOffset).compactMap { offset in
            let sequence = first + offset
            return frames.packet(at: sequence) == nil ? nil : sequence
        }
    }

    public func haveMap() -> ProgramHaveMap? {
        guard let first = frames.nextSequence else { return nil }
        return ProgramHaveMap(epoch: stream.epoch, firstSequence: first, held: availableSequences())
    }

    /// Called only for a neighbour that still needs this sequence. `afterNanos` counts from the frame's receipt.
    public func repairDatagram(
        sequence: Int64, nowLocalNanos: Int64, sendBeforeLocalNanos: Int64, afterNanos: Int64 = repairAfterNanos
    ) -> Data? {
        guard nowLocalNanos < sendBeforeLocalNanos, let receipt = frames.packet(at: sequence) else { return nil }
        let (ready, overflow) = receipt.arrivalLocalNanos.addingReportingOverflow(afterNanos)
        return !overflow && nowLocalNanos >= ready ? receipt.datagram : nil
    }
}
