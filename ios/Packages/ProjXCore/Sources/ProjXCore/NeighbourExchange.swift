import Foundation

/// Trades program frames with nearby speakers over Bluetooth, beside the helper's (`docs/PROTOCOL.md` §10.9). Two
/// neighbours with time to spare each take half the program from the helper and swap. A speaker whose network went
/// silent gets everything from one neighbour. The transport owns the links and carries messages whole and in order.
public struct NeighbourExchange: Sendable {
    /// What a speaker tells one neighbour about itself.
    enum Standing: UInt8 {
        case busy = 0
        case willing = 1
        /// It picked this neighbour to share the program with. Two that picked each other share.
        case chosen = 2
        /// Its network is silent and it wants everything from this neighbour.
        case cutOff = 3
    }

    private struct Neighbour: Sendable {
        var standing = Standing.busy
        var rank: UInt32 = 0
        var heard: Int64?
    }

    private static let format: UInt32 = 0x5058_5301
    private static let messageBytes = 13
    static let statusNanos: Int64 = 50_000_000
    /// Six messages that did not come.
    static let silenceNanos: Int64 = 300_000_000
    /// After sharing ended, for whatever reason.
    static let restNanos: Int64 = 10_000_000_000
    /// A lost frame is first the helper's to repair, and a bundle may still be bringing it.
    static let spareAfterNanos: Int64 = 160_000_000
    /// Blocks of this many slots go to one half or the other in turn.
    static let halfSlots: Int64 = 8
    private static let windowSlots: Int64 = 200

    /// Random for each connection. It decides who takes which half, and who pairs with whom.
    private let rank: UInt32
    private var stream: ProgramStream?
    private var mesh: ProgramMesh?
    private var firstHeld: Int64 = 0
    private var newest: Int64 = 0
    private var neighbours: [String: Neighbour] = [:]
    private var partner: String?
    private var restsUntil: Int64?
    private var lastStatus: Int64?
    private var hasNews = false
    public private(set) var isSharing = false

    public init(rank: UInt32 = .random(in: 0 ... .max)) { self.rank = rank }

    /// The half to take from the helper while a neighbour brings the other.
    public var half: Int64? {
        guard isSharing, let partner, let other = neighbours[partner]?.rank else { return nil }
        return rank < other ? 0 : 1
    }

    static func half(of sequence: Int64) -> Int64 { sequence / halfSlots % 2 }

    public mutating func follow(_ next: ProgramStream?) {
        guard next != stream else { return }
        stream = next
        mesh = nil
    }

    @discardableResult
    public mutating func connect(_ id: String) -> Bool {
        guard neighbours.count < ProgramMesh.maxNeighbours, neighbours[id] == nil else { return false }
        neighbours[id] = Neighbour()
        mesh?.connect(linkID: id)
        return true
    }

    public mutating func disconnect(_ id: String) {
        neighbours[id] = nil
        mesh?.disconnect(linkID: id)
    }

    /// Keeps a frame of the followed stream for the neighbours, whichever way it came. False when it was already held.
    @discardableResult
    public mutating func hold(_ frame: Data, sequence: Int64, atNanos now: Int64) -> Bool {
        guard let stream else { return false }
        if mesh == nil {
            mesh = ProgramMesh.start(stream: stream, firstSequence: sequence)
            (firstHeld, newest) = (sequence, sequence)
            for id in neighbours.keys { mesh?.connect(linkID: id) }
        }
        newest = max(newest, sequence)
        if newest - firstHeld >= Self.windowSlots {
            firstHeld = newest - Self.windowSlots + 1
            mesh?.advanceWindow(startingAt: firstHeld)
        }
        guard mesh?.offer(frame, arrivalLocalNanos: now) == true else { return false }
        hasNews = true
        return true
    }

    /// Takes a neighbour's message. Returns the program frames in it, which the caller gives back through `hold`.
    public mutating func receive(_ message: Data, from id: String, atNanos now: Int64) -> [Data] {
        guard neighbours[id] != nil else { return [] }
        if mesh?.receiveHaveMap(message, from: id, receivedLocalNanos: now) == true {
            hasNews = true
            return []
        }
        guard let (epoch, rank, standing) = Self.parse(message) else { return ProgramBundle.unpack(message) }
        if epoch == stream?.epoch { neighbours[id] = Neighbour(standing: standing, rank: rank, heard: now) }
        return []
    }

    /// Ends sharing and does not start again for a while.
    public mutating func rest(atNanos now: Int64) {
        partner = nil
        isSharing = false
        restsUntil = now + Self.restNanos
    }

    /// Decides whom to share with and returns the messages due, each with its neighbour. `room` is how many bytes a
    /// link takes now: frames that find none stay for the next call.
    public mutating func tick(atNanos now: Int64, canShare: Bool, isCutOff: Bool, room: (String) -> Int) -> [(id: String, message: Data)] {
        guard let stream else { return [] }
        choose(canShare: canShare && !isCutOff && now >= restsUntil ?? now, atNanos: now)
        var messages: [(id: String, message: Data)] = []
        let ids = neighbours.keys.sorted()
        if lastStatus.map({ now - $0 >= Self.statusNanos }) ?? true, let map = mesh?.haveMap() {
            lastStatus = now
            let source = isCutOff ? ids.first { isHeard($0, atNanos: now) && neighbours[$0]?.standing != .cutOff } : nil
            for id in ids {
                let standing: Standing = isCutOff ? (id == source ? .cutOff : .busy)
                    : id == partner ? .chosen : isSharing || !canShare || now < restsUntil ?? now ? .busy : .willing
                messages.append((id, Self.encode(epoch: stream.epoch, rank: rank, standing: standing)))
                messages.append((id, map))
            }
        }
        if hasNews {
            hasNews = false
            for id in ids where isHeard(id, atNanos: now) {
                for message in frames(for: id, atNanos: now, room: room(id)) { messages.append((id, message)) }
            }
        }
        return messages
    }

    /// Every speaker takes the neighbour with the smallest combination of the two ranks. Both ends of a link see the
    /// same number, so the smallest of all pairs up, then the next.
    private mutating func choose(canShare: Bool, atNanos now: Int64) {
        if isSharing {
            if canShare, let partner, isHeard(partner, atNanos: now), neighbours[partner]?.standing == .chosen { return }
            return rest(atNanos: now)
        }
        partner = canShare ? neighbours.filter { id, other in
            isHeard(id, atNanos: now) && other.rank != rank && (other.standing == .willing || other.standing == .chosen)
        }.min { $0.value.rank ^ rank < $1.value.rank ^ rank }?.key : nil
        isSharing = partner.map { neighbours[$0]?.standing == .chosen } ?? false
    }

    private func isHeard(_ id: String, atNanos now: Int64) -> Bool {
        neighbours[id]?.heard.map { now - $0 <= Self.silenceNanos } ?? false
    }

    /// What this neighbour misses: my half as soon as it is here, everything if it is cut off, the rest once it is late.
    private mutating func frames(for id: String, atNanos now: Int64, room: Int) -> [Data] {
        guard mesh != nil, let standing = neighbours[id]?.standing else { return [] }
        let mine = id == partner && standing == .chosen ? neighbours[id].map { rank < $0.rank ? Int64(0) : 1 } : nil
        var due: [Data] = [], bytes = 0, declined = false
        for sequence in max(firstHeld, newest - ProgramRepair.horizonSlots + 1)...newest {
            let wait = standing == .cutOff || mine == Self.half(of: sequence) ? 0 : Self.spareAfterNanos
            mesh?.sendRepair(sequence: sequence, to: id, nowLocalNanos: now, sendBeforeLocalNanos: .max, afterNanos: wait) { frame in
                guard bytes + frame.count <= room else {
                    declined = true
                    return false
                }
                bytes += frame.count
                due.append(frame)
                return true
            }
        }
        if declined { hasNews = true }
        return ProgramBundle.pack(due)
    }

    static func encode(epoch: UInt32, rank: UInt32, standing: Standing) -> Data {
        var bytes = Data()
        for value in [format, epoch, rank] { withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) } }
        bytes.append(standing.rawValue)
        return bytes
    }

    static func parse(_ message: Data) -> (epoch: UInt32, rank: UInt32, standing: Standing)? {
        guard message.count == messageBytes else { return nil }
        return message.withUnsafeBytes { bytes in
            func integer(_ offset: Int) -> UInt32 { UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self)) }
            guard integer(0) == format, integer(4) > 0, let standing = Standing(rawValue: bytes[12]) else { return nil }
            return (integer(4), integer(8), standing)
        }
    }
}
