import Foundation

/// Phone-side repair policy for one announced stream. The transport serializes calls
/// and supplies a distinct link identifier for each authenticated connection.
public struct ProgramMesh: Sendable {
    public static let maxNeighbours = 4
    public static let maxHaveMapAgeNanos: Int64 = 100_000_000

    private struct Snapshot: Sendable {
        let map: ProgramHaveMap
        let receivedLocalNanos: Int64
    }

    private struct Link: Sendable {
        var snapshot: Snapshot?
        var attempts: ProgramFrameBuffer<Bool>
    }

    private var relay: ProgramRelayBuffer
    private var firstSequence: Int64
    private var links: [String: Link] = [:]
    public var stream: ProgramStream { relay.stream }

    private init(relay: ProgramRelayBuffer, firstSequence: Int64) {
        self.relay = relay
        self.firstSequence = firstSequence
    }

    public static func start(stream: ProgramStream, firstSequence: Int64) -> Self? {
        ProgramRelayBuffer.start(stream: stream, firstSequence: firstSequence)
            .map { Self(relay: $0, firstSequence: firstSequence) }
    }

    /// Link IDs are local to the transport. A second registration leaves the live link intact.
    @discardableResult
    public mutating func connect(linkID: String) -> Bool {
        guard links.count < Self.maxNeighbours, links[linkID] == nil,
              let attempts = ProgramFrameBuffer<Bool>.start(firstSequence: firstSequence)
        else { return false }
        links[linkID] = Link(attempts: attempts)
        return true
    }

    public mutating func disconnect(linkID: String) {
        links.removeValue(forKey: linkID)
    }

    /// Pass program datagrams from either route with their original local receipt time.
    @discardableResult
    public mutating func offer(_ datagram: Data, arrivalLocalNanos: Int64) -> Bool {
        relay.offer(datagram, arrivalLocalNanos: arrivalLocalNanos)
    }

    public func haveMap() -> Data? { relay.haveMap()?.encode() }

    @discardableResult
    public mutating func advanceWindow(startingAt sequence: Int64) -> Bool {
        guard relay.advanceWindow(startingAt: sequence) else { return false }
        firstSequence = sequence
        for id in Array(links.keys) { _ = links[id]?.attempts.advance(to: sequence) }
        return true
    }

    @discardableResult
    public mutating func receiveHaveMap(_ message: Data, from linkID: String, receivedLocalNanos: Int64) -> Bool {
        guard let link = links[linkID], let map = ProgramHaveMap.parse(message),
              map.epoch == stream.epoch, map.firstSequence >= stream.firstSequence
        else { return false }
        if let snapshot = link.snapshot {
            guard receivedLocalNanos >= snapshot.receivedLocalNanos, map.isUpdate(of: snapshot.map) else { return false }
        }
        links[linkID]?.snapshot = Snapshot(map: map, receivedLocalNanos: receivedLocalNanos)
        return true
    }

    /// Returns true only if the synchronous, non-reentrant send callback admits the repair.
    /// The caller includes link time in the latest useful send instant.
    @discardableResult
    public mutating func sendRepair(
        sequence: Int64, to linkID: String, nowLocalNanos: Int64, sendBeforeLocalNanos: Int64,
        afterNanos: Int64 = ProgramRelayBuffer.repairAfterNanos, enqueue: (Data) -> Bool
    ) -> Bool {
        guard let link = links[linkID], let snapshot = link.snapshot,
              link.attempts.packet(at: sequence) == nil, snapshot.map.has(sequence) == false
        else { return false }
        let age = nowLocalNanos.subtractingReportingOverflow(snapshot.receivedLocalNanos)
        guard !age.overflow, (0...Self.maxHaveMapAgeNanos).contains(age.partialValue),
              let packet = relay.repairDatagram(sequence: sequence, nowLocalNanos: nowLocalNanos,
                                               sendBeforeLocalNanos: sendBeforeLocalNanos, afterNanos: afterNanos),
              enqueue(packet)
        else { return false }
        _ = links[linkID]?.attempts.offer(sequence: sequence, packet: true)
        return true
    }
}
