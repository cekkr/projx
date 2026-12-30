import Foundation
import Testing
@testable import ProjXCore

/// Speakers joined by links that take 20 ms, each fed by its own helper.
private final class Neighbourhood {
    static let ms: Int64 = 1_000_000
    var speakers: [String: NeighbourExchange] = [:]
    var canShare: Set<String>
    var cutOff: Set<String> = []
    /// Bytes a link takes in one tick.
    var room = Int.max
    /// Links that carry nothing for now.
    var silent: Set<String> = []
    /// Program frames each speaker got from its neighbours, with their times, and how many messages brought them.
    var brought: [String: [(sequence: Int64, atMs: Int64)]] = [:]
    var programMessages = 0
    private var transit: [(at: Int64, from: String, to: String, message: Data)] = []
    private(set) var nowMs: Int64 = 0
    private let stream: ProgramStream

    init(ranks: [String: UInt32], links: [(String, String)]) throws {
        stream = try #require(ProgramStream.parse(["epoch": 7, "firstSequence": "0", "opusHead": "4f707573486561640101380180bb0000000000"]))
        canShare = Set(ranks.keys)
        for (name, rank) in ranks {
            speakers[name] = NeighbourExchange(rank: rank)
            speakers[name]?.follow(stream)
        }
        for (a, b) in links {
            speakers[a]?.connect(b)
            speakers[b]?.connect(a)
        }
    }

    /// Runs in steps of 5 ms. `feed` says which slots a speaker's own network brings.
    func run(untilMs end: Int64, feed: (String, Int64) -> Bool) {
        while nowMs < end {
            for item in transit.filter({ $0.at <= nowMs }) {
                for frame in speakers[item.to]!.receive(item.message, from: item.from, atNanos: nowMs * Self.ms) {
                    let sequence = ProgramDatagram.parse(frame)!.sequence
                    speakers[item.to]!.hold(frame, sequence: sequence, atNanos: nowMs * Self.ms)
                    brought[item.to, default: []].append((sequence, nowMs))
                }
            }
            transit.removeAll { $0.at <= nowMs }
            for name in speakers.keys.sorted() {
                if nowMs % 10 == 0, feed(name, nowMs / 10) { speakers[name]!.hold(frame(nowMs / 10), sequence: nowMs / 10, atNanos: nowMs * Self.ms) }
                let due = speakers[name]!.tick(atNanos: nowMs * Self.ms, canShare: canShare.contains(name), isCutOff: cutOff.contains(name)) { _ in room }
                for (id, message) in due where !silent.contains(name) && !silent.contains(id) {
                    if !ProgramBundle.unpack(message).isEmpty { programMessages += 1 }
                    transit.append((nowMs + 20, name, id, message))
                }
            }
            nowMs += 5
        }
    }

    private func frame(_ sequence: Int64) -> Data {
        let instant = sequence * 10 * Self.ms
        return ProgramDatagram(
            epoch: 7, sequence: sequence, captureReferenceNanos: instant, presentationReferenceNanos: instant, payload: Data(count: 120)
        ).encode()
    }
}

struct NeighbourExchangeTests {
    @Test func sharedStandingVectors() throws {
        let repo = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let text = try String(contentsOf: repo.appending(path: "docs/neighbour-standing-vectors.tsv"), encoding: .utf8)
        for line in text.split(whereSeparator: \.isNewline).dropFirst() {
            let fields = line.split(separator: "\t"), digits = Array(fields[0].utf8)
            let message = Data(stride(from: 0, to: digits.count, by: 2).map { UInt8(String(decoding: digits[$0...($0 + 1)], as: UTF8.self), radix: 16)! })
            let parsed = NeighbourExchange.parse(message)
            #expect(parsed.map { [Int64($0.epoch), Int64($0.rank), Int64($0.standing.rawValue)] } == Int64(fields[1]).map { [$0, Int64(fields[2])!, Int64(fields[3])!] }, "\(line)")
            if let parsed { #expect(NeighbourExchange.encode(epoch: parsed.epoch, rank: parsed.rank, standing: parsed.standing) == message) }
        }
    }

    @Test func twoSpeakersTakeHalfEachAndSwap() throws {
        let party = try Neighbourhood(ranks: ["a": 5, "b": 9], links: [("a", "b")])
        party.run(untilMs: 300) { _, _ in true }
        #expect(party.speakers["a"]?.half == 0)
        #expect(party.speakers["b"]?.half == 1)
        party.brought = [:]
        party.run(untilMs: 2_300) { name, sequence in NeighbourExchange.half(of: sequence) == (name == "a" ? 0 : 1) }
        for (name, half) in [("a", Int64(1)), ("b", 0)] {
            // The half taken over began before this did, and the last frames are on their way.
            let got = party.brought[name, default: []].filter { $0.sequence >= 32 && $0.sequence < 224 }
            #expect(got.map(\.sequence).sorted() == (32..<224).filter { NeighbourExchange.half(of: $0) == half }, "\(name)")
            #expect(got.allSatisfy { $0.atMs - 10 * $0.sequence == 20 }, "sent as soon as it is here")
        }

        // One can no longer afford it. Both know within a message, and neither starts again at once.
        party.canShare = ["a"]
        party.run(untilMs: 2_400) { _, _ in true }
        #expect(party.speakers.values.allSatisfy { !$0.isSharing })
        party.canShare = ["a", "b"]
        party.run(untilMs: 12_200) { _, _ in true }
        #expect(party.speakers.values.allSatisfy { !$0.isSharing })
        party.run(untilMs: 12_600) { _, _ in true }
        #expect(party.speakers.values.allSatisfy { $0.isSharing })

        // A partner that falls silent is gone.
        party.silent = ["b"]
        party.run(untilMs: 13_000) { _, _ in true }
        #expect(party.speakers["a"]?.half == nil)
    }

    @Test func aChainPairsUpWithoutLeavingAnyoneHanging() throws {
        // b and c are the closest in rank, so a stays alone.
        let party = try Neighbourhood(ranks: ["a": 0b1000, "b": 0b0010, "c": 0b0011], links: [("a", "b"), ("b", "c")])
        party.run(untilMs: 500) { _, _ in true }
        #expect(party.speakers["a"]?.isSharing == false)
        #expect(party.speakers["b"]?.half == 0)
        #expect(party.speakers["c"]?.half == 1)
        // c leaves, and b turns to a once it has rested.
        party.speakers["b"]?.disconnect("c")
        party.speakers["c"]?.disconnect("b")
        party.run(untilMs: 11_000) { _, _ in true }
        #expect(party.speakers["a"]?.half == 1)
        #expect(party.speakers["b"]?.half == 0)
    }

    @Test func oneNeighbourCarriesASpeakerWithoutNetwork() throws {
        let party = try Neighbourhood(ranks: ["a": 1, "b": 2, "c": 3], links: [("a", "b"), ("a", "c")])
        party.canShare = []
        party.run(untilMs: 500) { _, _ in true }
        #expect(party.brought.isEmpty, "nobody misses anything")
        party.cutOff = ["a"]
        party.run(untilMs: 1_500) { name, _ in name != "a" }
        let got = party.brought["a", default: []]
        #expect(Set(got.map(\.sequence)).isSuperset(of: 50..<145))
        #expect(Double(got.count) < 1.1 * Double(Set(got.map(\.sequence)).count), "c holds back")
        #expect(got.filter { $0.sequence > 60 }.allSatisfy { $0.atMs - 10 * $0.sequence <= 25 })
    }

    @Test func bringsALateFrameAndRespectsTheLinksRoom() throws {
        let party = try Neighbourhood(ranks: ["a": 1, "b": 2], links: [("a", "b")])
        party.canShare = []
        party.run(untilMs: 1_000) { name, sequence in name == "b" || sequence != 20 }
        let late = try #require(party.brought["a"])
        #expect(late.map(\.sequence) == [20])
        #expect((late[0].atMs - 200) >= 180)

        // A link that takes two frames a tick, then none, and catches up in bundles once it can.
        party.cutOff = ["a"]
        party.room = 0
        party.run(untilMs: 1_400) { name, _ in name == "b" }
        #expect(party.brought["a"]?.count == 1)
        (party.room, party.programMessages) = (320, 0)
        party.run(untilMs: 1_700) { name, _ in name == "b" }
        #expect(Set(party.brought["a", default: []].map(\.sequence)).isSuperset(of: 100..<165))
        #expect(party.programMessages < 60)
    }
}
