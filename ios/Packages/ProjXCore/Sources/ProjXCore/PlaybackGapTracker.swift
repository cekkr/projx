/// Action for one audio frame slot. The audio engine applies the concealment and gain envelope.
public enum PlaybackGapAction: Sendable, Equatable {
    case play
    case conceal
    case fadeOut
    case silence
    case fadeIn
}

/// Chooses an action after the audio engine knows if a decoded frame met its submission deadline.
public struct PlaybackGapTracker: Sendable {
    public static let concealmentFrames = 2
    private var consecutiveMissing = concealmentFrames + 1

    public init() {}

    public mutating func advance(frameReady: Bool) -> PlaybackGapAction {
        if frameReady {
            let wasSilent = consecutiveMissing > Self.concealmentFrames
            consecutiveMissing = 0
            return wasSilent ? .fadeIn : .play
        }

        guard consecutiveMissing <= Self.concealmentFrames else { return .silence }
        consecutiveMissing += 1
        return consecutiveMissing == Self.concealmentFrames + 1 ? .fadeOut : .conceal
    }
}
