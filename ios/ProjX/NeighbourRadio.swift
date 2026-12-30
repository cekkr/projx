import Foundation

enum NeighbourEvent: Sendable {
    /// A link opened to a speaker that proved it is in this party.
    case connected(String)
    case disconnected(String)
    case received(Data, from: String)
}

/// Carries messages between speakers of one party, whole and in order (PROTOCOL §10.9). No Bluetooth implementation
/// exists yet. The transport experiment simulates one.
protocol NeighbourRadio: Sendable {
    /// Calls `event` from any queue until `stop`.
    func start(_ event: @escaping @Sendable (NeighbourEvent) -> Void)
    func stop()
    /// Bytes the link takes now without queueing more than a few connection events of audio.
    func room(for id: String) -> Int
    func send(_ message: Data, to id: String)
}
