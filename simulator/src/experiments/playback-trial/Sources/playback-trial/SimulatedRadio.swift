import Foundation
import Network

/// The phone's end of the experiment's Bluetooth simulation (`transport.ts`), over a local TCP connection.
/// Each piece is its length (u32), a kind, the neighbour's number and a body.
final class SimulatedRadio: NeighbourRadio, @unchecked Sendable {
    private enum Kind: UInt8 { case connected, disconnected, message, sent }

    /// A few connection events' worth.
    private static let queueBytes = 3_000

    private let queue = DispatchQueue(label: "simulated-radio")
    private let lock = NSLock()
    private let port: NWEndpoint.Port
    private var connection: NWConnection?
    private var waiting: [String: Int] = [:]
    private var event: (@Sendable (NeighbourEvent) -> Void)?

    init(port: UInt16) {
        self.port = NWEndpoint.Port(rawValue: port)!
    }

    func start(_ event: @escaping @Sendable (NeighbourEvent) -> Void) {
        let connection = NWConnection(host: "127.0.0.1", port: port, using: .tcp)
        lock.withLock { (self.event, self.connection) = (event, connection) }
        connection.start(queue: queue)
        receive(connection)
    }

    func stop() { lock.withLock { connection }?.cancel() }

    func room(for id: String) -> Int { lock.withLock { max(0, Self.queueBytes - (waiting[id] ?? 0)) } }

    func send(_ message: Data, to id: String) {
        let connection = lock.withLock {
            waiting[id, default: 0] += message.count
            return self.connection
        }
        var piece = Data()
        withUnsafeBytes(of: UInt32(message.count + 2).bigEndian) { piece.append(contentsOf: $0) }
        piece.append(contentsOf: [Kind.message.rawValue, UInt8(id)!])
        connection?.send(content: piece + message, completion: .idempotent)
    }

    private func receive(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 4, maximumLength: 4) { [self] header, _, _, _ in
            guard let header, header.count == 4 else { return }
            let length = Int(header.reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
            connection.receive(minimumIncompleteLength: length, maximumLength: length) { [self] body, _, _, _ in
                guard let body, body.count == length, let kind = Kind(rawValue: body[body.startIndex]) else { return }
                let id = String(body[body.startIndex + 1]), rest = Data(body.dropFirst(2))
                switch kind {
                case .connected: event?(.connected(id))
                case .disconnected:
                    lock.withLock { waiting[id] = 0 }
                    event?(.disconnected(id))
                case .message: event?(.received(rest, from: id))
                case .sent: lock.withLock { waiting[id, default: 0] -= Int(rest.reduce(UInt32(0)) { $0 << 8 | UInt32($1) }) }
                }
                receive(connection)
            }
        }
    }
}
