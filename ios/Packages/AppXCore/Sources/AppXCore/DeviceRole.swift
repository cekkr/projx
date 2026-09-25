/// Role a device plays in a session. The raw values are the wire names defined in `docs/PROTOCOL.md`.
public enum DeviceRole: String, Sendable, CaseIterable {
    /// The DJ device: owns the session, the audio source, and the reference clock.
    case host
    /// A peer device that plays the session audio through its own output.
    case speaker
}
