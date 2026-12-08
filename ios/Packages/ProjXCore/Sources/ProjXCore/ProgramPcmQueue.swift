/// Fixed-capacity PCM queue for one output timeline. Drive it from a serialized output worker.
public struct ProgramPcmQueue: Sendable {
    public static let maxFrames = 3 * ProgramPcmFrame.sampleRate

    private var ring: [Int16]
    public private(set) var nextOutputFrame: Int64
    public private(set) var firstWritableFrame: Int64

    public init?(startingAt frame: Int64, capacityFrames: Int) {
        guard frame >= 0, (1...Self.maxFrames).contains(capacityFrames) else { return nil }
        ring = Array(repeating: 0, count: capacityFrames)
        nextOutputFrame = frame
        firstWritableFrame = frame
    }

    /// Reserve a non-overlapping range. Uncovered frames stay zero.
    public mutating func offer(_ write: ProgramPcmWrite) -> Bool {
        let count = write.samples.count
        guard count > 0, write.startFrame >= firstWritableFrame,
              write.startFrame - nextOutputFrame <= Int64(ring.count - count),
              write.startFrame <= Int64.max - Int64(count) else { return false }
        var index = ringIndex(write.startFrame)
        for sample in write.samples {
            ring[index] = sample
            index = increment(index)
        }
        firstWritableFrame = write.startFrame + Int64(count)
        return true
    }

    /// Drop elapsed positions when a render counter advances independently of the queue.
    public mutating func discard(beforeFrame frame: Int64) {
        guard frame > nextOutputFrame else { return }
        let count = Int(min(frame - nextOutputFrame, Int64(ring.count)))
        var index = ringIndex(nextOutputFrame)
        for _ in 0..<count {
            ring[index] = 0
            index = increment(index)
        }
        nextOutputFrame = frame
        firstWritableFrame = max(firstWritableFrame, frame)
    }

    /// Offer a bounded prefix to the sink. Only its accepted count advances the cursor.
    /// The sink reads the first `count` samples synchronously and returns an accepted count or an error.
    public mutating func transfer(
        untilFrame end: Int64, scratch: inout [Int16], using sink: (Int64, [Int16], Int) -> Int
    ) -> Int? {
        guard end > nextOutputFrame, !scratch.isEmpty else { return 0 }
        let count = Int(min(end - nextOutputFrame, Int64(min(ring.count, scratch.count))))
        var index = ringIndex(nextOutputFrame)
        for sample in 0..<count {
            scratch[sample] = ring[index]
            index = increment(index)
        }
        let accepted = sink(nextOutputFrame, scratch, count)
        guard (0...count).contains(accepted) else { return nil }
        discard(beforeFrame: nextOutputFrame + Int64(accepted))
        return accepted
    }

    private func ringIndex(_ frame: Int64) -> Int { Int(frame % Int64(ring.count)) }

    private func increment(_ index: Int) -> Int { index + 1 == ring.count ? 0 : index + 1 }
}
