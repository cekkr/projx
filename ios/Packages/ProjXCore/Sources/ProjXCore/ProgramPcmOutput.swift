/// The retained part of one 10 ms PCM16 slot at 48 kHz: interleaved channels, one for what a speaker plays.
public struct ProgramPcmFrame: Sendable {
    public static let sampleRate = 48_000
    public static let framesPerSlot = 480

    let samples: [Int16]
    let leadingTrimFrames: Int
    let channels: Int

    public init?(samples: [Int16], leadingTrimFrames: Int = 0, channels: Int = 1) {
        guard (0...Self.framesPerSlot).contains(leadingTrimFrames), channels > 0,
              samples.count == (Self.framesPerSlot - leadingTrimFrames) * channels else { return nil }
        self.channels = channels
        self.samples = samples
        self.leadingTrimFrames = leadingTrimFrames
    }
}

public struct ProgramPcmWrite: Sendable {
    public let startFrame: Int64
    public let samples: [Int16]

    /// What is left of it from `frame` on. Nil when the hardware has passed all of it.
    public func remaining(from frame: Int64) -> ProgramPcmWrite? {
        guard frame > startFrame else { return self }
        let (elapsed, overflow) = frame.subtractingReportingOverflow(startFrame)
        guard !overflow, elapsed < Int64(samples.count) else { return nil }
        return ProgramPcmWrite(startFrame: frame, samples: Array(samples.dropFirst(Int(elapsed))))
    }
}

public struct ProgramPcmDecision: Sendable {
    public let write: ProgramPcmWrite?
    public let clearQueuedAudio: Bool
}

/// Prepares writes outside the audio callback. The writer owns the hardware queue.
struct ProgramPcmOutput: Sendable {
    private var audible = false

    mutating func prepare(
        action: PlaybackGapAction, frame: ProgramPcmFrame?, position: Int64?, clearQueuedAudio: Bool
    ) -> ProgramPcmDecision {
        guard let frame, frame.channels == 1, !frame.samples.isEmpty, let position,
              position <= Int64.max - Int64(ProgramPcmFrame.framesPerSlot),
              action != .silence, audible || (action != .conceal && action != .fadeOut) else {
            audible = false
            return ProgramPcmDecision(write: nil, clearQueuedAudio: clearQueuedAudio)
        }

        var samples = frame.samples
        let last = samples.count - 1
        let fading = !audible || action == .fadeIn || action == .fadeOut
        if fading {
            for index in samples.indices {
                let numerator = action == .fadeOut ? last - index : index
                samples[index] = last == 0 ? 0 : Int16(Int(samples[index]) * numerator / last)
            }
        }
        audible = action != .fadeOut && (!fading || last > 0)
        return ProgramPcmDecision(
            write: ProgramPcmWrite(startFrame: position + Int64(frame.leadingTrimFrames), samples: samples),
            clearQueuedAudio: false
        )
    }
}
