import Foundation
import Testing
@testable import ProjXCore

/// `#expect` cannot call mutating members, so the tests hold the link by reference.
private final class Phone {
    var link: PartyLink

    init(stageNanos: Int64? = nil, rank: UInt32 = 0) {
        link = PartyLink(session: SpeakerSession(sessionCode: "ABC234", usesLanReference: true)!, stageNanos: stageNanos, rank: rank)
    }

    func control(_ message: [String: Any], at now: Int64) -> [PartyLink.Effect] { link.receiveControl(message, atNanos: now) }
    func datagram(_ data: Data, at now: Int64) -> [PartyLink.Effect] { link.receiveDatagram(data, atNanos: now) }
    func frame(_ data: Data, at now: Int64) -> [PartyLink.Effect] { link.receiveFrame(data, atNanos: now) }
    func tick(at now: Int64, minimum: Int64? = nil) -> [PartyLink.Effect] { link.tick(atNanos: now, minimumDelayNanos: minimum) }
}

struct PartyLinkTests {
    private static let ms: Int64 = 1_000_000
    private let token = Data(0..<16)

    @Test func joinsOpensThePathAndPlaysItsFramesWithAClock() throws {
        let phone = Phone()
        #expect(phone.tick(at: 0).isEmpty)
        let join = phone.control(["v": 0, "type": "welcome", "protocolVersion": 0, "peerId": "speaker"], at: 0)
        #expect(messages(join).map { $0["type"] as? String } == ["session.join"])
        #expect(phone.link.snapshot(isPlaying: false)["sync"] as? String == "joining")
        guard case .openDatagrams(let offer)? = phone.control(joined, at: 0).first else { return #expect(Bool(false), "no datagram path") }
        #expect(offer == DatagramOffer(port: 8_787, token: token, bundles: true))

        _ = phone.control(announcement(epoch: 3), at: 0)
        #expect(phone.frame(frame(sequence: 4), at: 0).isEmpty, "no clock yet")
        // The path is not open: probe over both connections.
        let first = phone.tick(at: 0)
        #expect(datagrams(first) == [ProgramTransport.encodeProbe(token: token, t0: 0, cookie: 0)])
        #expect(messages(first).map { $0["type"] as? String } == ["clock.probe"])
        _ = phone.datagram(reply(t0: 0), at: 2 * Self.ms)
        _ = phone.tick(at: 3 * Self.ms)
        _ = phone.datagram(reply(t0: 3 * Self.ms), at: 5 * Self.ms)

        guard case let .play(arrival, stream, _)? = phone.datagram(frame(sequence: 5), at: 6 * Self.ms).first else {
            return #expect(Bool(false), "nothing played")
        }
        #expect(arrival == ProgramArrival(frame: frame(sequence: 5), sequence: 5, atNanos: 6 * Self.ms))
        #expect(stream.epoch == 3)
        // Frame 6 is missing, and the open path replaces control probes.
        #expect(phone.datagram(frame(sequence: 7), at: 26 * Self.ms).count == 1)
        let later = phone.tick(at: 400 * Self.ms)
        #expect(messages(later).isEmpty)
        #expect(datagrams(later).contains(ProgramTransport.encodeRepair(token: token, epoch: 3, firstSequence: 6, missing: 1)))
        #expect(phone.link.repairDeadlineNanos(sequence: 7, clock: ClockEstimate(offsetNanos: 0, uncertaintyNanos: 0)) == 1_070 * Self.ms)

        // The path dies: ask for the program over the control connection, and probe it once the last one expired.
        let fallback = messages(phone.tick(at: 600 * Self.ms))
        #expect(fallback.map { $0["type"] as? String } == ["program.fallback"])
        #expect(messages(phone.tick(at: 2_000 * Self.ms)).map { $0["type"] as? String } == ["clock.probe"])
        #expect(fallback.first?["from"] as? String == "6")
    }

    @Test func reportsItsWindowAndFollowsThePlanner() throws {
        let phone = Phone(stageNanos: 35 * Self.ms)
        _ = phone.control(["v": 0, "type": "welcome", "protocolVersion": 0, "peerId": "speaker"], at: 0)
        _ = phone.control(joined, at: 0)
        _ = phone.control(["v": 0, "type": "session.peers", "peers": [
            ["peerId": "host", "role": "host", "name": "Garden"], ["peerId": "speaker", "role": "speaker", "name": ""],
        ]], at: 0)
        _ = phone.tick(at: 0)
        #expect(windows(phone.tick(at: Self.ms)).isEmpty, "nothing measured")

        let report = try #require(messages(phone.tick(at: 2 * Self.ms, minimum: 120 * Self.ms)).first)
        #expect(report["type"] as? String == "acoustic.report")
        let observations = try #require(report["observations"] as? [[String: Any]])
        #expect(observations.map { $0["peerId"] as? String } == ["host", "speaker"])
        #expect(observations.map { $0["propagationNanos"] as? Int64 } == [35 * Self.ms, 0])
        #expect(windows([.control(report)]) == [120 * Self.ms])

        // Small changes wait for the refresh, a later minimum only for the interval.
        #expect(windows(phone.tick(at: 5_000 * Self.ms, minimum: 100 * Self.ms)).isEmpty)
        #expect(windows(phone.tick(at: 1_000 * Self.ms, minimum: 140 * Self.ms)).isEmpty)
        #expect(windows(phone.tick(at: 5_050 * Self.ms, minimum: 130 * Self.ms)).isEmpty)
        #expect(windows(phone.tick(at: 5_100 * Self.ms, minimum: 141 * Self.ms)) == [141 * Self.ms])
        #expect(windows(phone.tick(at: 8_000 * Self.ms, minimum: 90 * Self.ms)) == [90 * Self.ms])
        #expect(windows(phone.tick(at: 37_000 * Self.ms, minimum: 90 * Self.ms)).isEmpty)
        #expect(windows(phone.tick(at: 38_000 * Self.ms, minimum: 90 * Self.ms)) == [90 * Self.ms])

        #expect(sync(phone, isPlaying: false) == "calibrating")
        let plan: [String: Any] = [
            "v": 0, "type": "acoustic.plan", "version": 1, "delayNanos": 135 * Self.ms,
            "bandGainDb": [-3, -3, -3, -3, -3, NSNull()] as [Any], "bandDelayNanos": [0, 0, 0, 0, 0, 0],
        ]
        #expect(messages(phone.control(plan, at: 38_001 * Self.ms)).first?["accepted"] as? Bool == true)
        _ = phone.control(state("wavefront", version: 1), at: 38_001 * Self.ms)
        #expect(sync(phone, isPlaying: false) == "calibrating")
        let joined = phone.link.snapshot(isPlaying: true)
        #expect(joined["sync"] as? String == "in_sync")
        #expect(joined["name"] as? String == "Garden")
        #expect(joined["speakerCount"] as? Int == 1)
        let playback = try #require((joined["details"] as? [String: Any])?["playback"] as? [String: Any])
        #expect(playback["afterStageMs"] as? Double == 135)
        #expect(playback["timing"] as? String == "wavefront")
        #expect(playback["softerDb"] as? Double == 3)
        _ = phone.control(announcement(epoch: 3), at: 38_001 * Self.ms)
        let bound = DeliveryBound(frameCount: 200, missingFrameCount: 1, availabilityNanos: 42_500_000)
        let details = try #require(phone.link.snapshot(isPlaying: true, delivery: bound)["details"] as? [String: Any])
        let delivery = try #require(details["delivery"] as? [String: Any])
        #expect(delivery["codec"] as? String == "Opus")
        #expect(delivery["latencyMs"] as? Double == 42.5)
        #expect(delivery["lossPercent"] as? Double == 0.5)

        _ = phone.control(state("late", version: 1), at: 38_002 * Self.ms)
        #expect(sync(phone, isPlaying: true) == "covered")
        _ = phone.control(state("excluded", version: 1), at: 38_003 * Self.ms)
        #expect(sync(phone, isPlaying: true) == "standby")
        #expect(windows(phone.tick(at: 41_000 * Self.ms, minimum: 3_000 * Self.ms)) == [3_000 * Self.ms])
        #expect(sync(phone, isPlaying: true) == "no_signal")
    }

    @Test func asksForAsMuchInADatagramAsThePlanLeavesTimeFor() throws {
        let phone = Phone()
        try open(phone, delayMs: 400)
        #expect(deliveries(phone.tick(at: 10 * Self.ms, minimum: 190 * Self.ms)).isEmpty, "not yet for long enough")
        #expect(deliveries(phone.tick(at: 2_009 * Self.ms, minimum: 190 * Self.ms)).isEmpty)
        #expect(deliveries(phone.tick(at: 2_010 * Self.ms, minimum: 190 * Self.ms)) == [[8, -1]])
        #expect(deliveries(phone.tick(at: 2_020 * Self.ms, minimum: 200 * Self.ms)).isEmpty)
        // Less time than each size needs: 200, 120 and 80 ms.
        #expect(deliveries(phone.tick(at: 2_030 * Self.ms, minimum: 201 * Self.ms)) == [[4, -1]])
        #expect(deliveries(phone.tick(at: 2_040 * Self.ms, minimum: 281 * Self.ms)) == [[2, -1]])
        #expect(deliveries(phone.tick(at: 2_050 * Self.ms, minimum: 321 * Self.ms)) == [[1, -1]])
        // A moment without enough time starts the wait again.
        #expect(deliveries(phone.tick(at: 2_060 * Self.ms, minimum: 190 * Self.ms)).isEmpty)
        #expect(deliveries(phone.tick(at: 4_000 * Self.ms, minimum: 321 * Self.ms)).isEmpty)
        #expect(deliveries(phone.tick(at: 4_070 * Self.ms, minimum: 190 * Self.ms)).isEmpty)
        #expect(deliveries(phone.tick(at: 6_070 * Self.ms, minimum: 190 * Self.ms)) == [[8, -1]])
        _ = phone.control(state("late", version: 1), at: 6_080 * Self.ms)
        #expect(deliveries(phone.tick(at: 6_080 * Self.ms, minimum: 190 * Self.ms)) == [[1, -1]], "a silent speaker has no plan to spare")
    }

    @Test func asksNothingOfAnOlderHelper() throws {
        let phone = Phone()
        try open(phone, delayMs: 400, bundles: false)
        #expect(deliveries(phone.tick(at: 10 * Self.ms, minimum: 50 * Self.ms)).isEmpty)
        #expect(deliveries(phone.tick(at: 3_000 * Self.ms, minimum: 50 * Self.ms)).isEmpty)
    }

    @Test func sharesWithANeighbourAndSaysWhichHalfItTakes() throws {
        let a = Phone(rank: 5), b = Phone(rank: 9)
        try open(a, delayMs: 400)
        try open(b, delayMs: 400)
        a.link.connectNeighbour("b")
        b.link.connectNeighbour("a")
        var asked: [String: [[Int64]]] = [:], minimums: [Int64] = []
        var minimum = 200 * Self.ms
        /// Both helpers bring everything, or each only its phone's half.
        func run(_ slots: Range<Int64>, halves: Bool = false) {
            for slot in slots {
                let now = slot * 10 * Self.ms
                for (phone, half) in [(a, Int64(0)), (b, 1)] {
                    if !halves || NeighbourExchange.half(of: slot) == half { _ = phone.datagram(frame(sequence: slot), at: now) }
                }
                for (name, phone, other) in [("a", a, b), ("b", b, a)] {
                    let effects = phone.tick(at: now, minimum: minimum)
                    asked[name, default: []] += deliveries(effects)
                    minimums += windows(effects)
                    for probe in datagrams(effects) where probe.count == 36 {
                        let t0 = probe.dropFirst(20).prefix(8).reduce(Int64(0)) { $0 << 8 | Int64($1) }
                        _ = phone.datagram(reply(t0: t0, at: now), at: now + Self.ms)
                    }
                    for case .neighbour(_, let message) in effects { _ = other.link.receiveNeighbour(message, from: name, atNanos: now) }
                }
            }
        }
        run(4..<40)
        #expect(asked["a"]?.first == [1, 0])
        #expect(asked["b"]?.first == [1, 1])
        run(40..<800, halves: true)
        #expect(asked["a"]?.last == [4, 0], "bundles stay short enough for half a program")
        let details = try #require(a.link.snapshot(isPlaying: false)["details"] as? [String: Any])
        let delivery = try #require(details["delivery"] as? [String: Any])
        #expect(delivery["route"] as? String == "both")
        #expect(abs(try #require(delivery["bluetoothPercent"] as? Double) - 47) < 4)

        // Frames that take the second trip come later. The planner hears of it only when the plan cannot hold.
        minimums = []
        minimum = 340 * Self.ms
        run(800..<1_100, halves: true)
        #expect(minimums.allSatisfy { $0 == 200 * Self.ms })
        #expect(asked["a"]?.last == [4, 0])
        minimum = 360 * Self.ms
        run(1_100..<1_110)
        #expect(asked["a"]?.last == [1, -1], "too little time to go on")
        minimum = 410 * Self.ms
        run(1_110..<1_400)
        #expect(minimums.last == 410 * Self.ms)
    }

    @Test func aNeighbourBridgesASilentNetwork() throws {
        let phone = Phone(rank: 1), neighbour = Phone(rank: 2)
        for phone in [phone, neighbour] { try open(phone, delayMs: 400) }
        phone.link.connectNeighbour("n")
        neighbour.link.connectNeighbour("p")
        var played: Set<Int64> = []
        for slot in Int64(4)..<150 {
            let now = slot * 10 * Self.ms
            var effects = slot < 50 ? phone.datagram(frame(sequence: slot), at: now) : []
            _ = neighbour.datagram(frame(sequence: slot), at: now)
            for case .neighbour(_, let message) in neighbour.tick(at: now, minimum: 300 * Self.ms) {
                effects += phone.link.receiveNeighbour(message, from: "n", atNanos: now)
            }
            for case let .play(arrival, _, _) in effects { played.insert(arrival.sequence) }
            for case .neighbour(_, let message) in phone.tick(at: now, minimum: 300 * Self.ms) {
                _ = neighbour.link.receiveNeighbour(message, from: "p", atNanos: now)
            }
        }
        #expect(played.isSuperset(of: 4..<148))
    }

    @Test func takesDevelopmentHelpersOnPrivateAddressesOnly() {
        #expect(HelperLink.parse(url: "ws://192.168.1.20:8787/ws", sessionCode: " abc234", stageMs: "35.5")
            == HelperLink(host: "192.168.1.20", port: 8_787, sessionCode: "ABC234", stageNanos: 35_500_000))
        for host in ["127.0.0.1", "10.0.2.2", "172.16.0.1", "172.31.255.255"] {
            #expect(HelperLink.parse(url: "ws://\(host):1/ws", sessionCode: nil, stageMs: nil)?.host == host)
        }
        for url in [
            "ws://8.8.8.8:8787/ws", "ws://172.32.0.1:8787/ws", "ws://192.169.0.1:8787/ws", "ws://10.0.0.256:1/ws", "ws://10.0.0:8787/ws",
            "ws://10.0.0.1:0/ws", "ws://10.0.0.1:65536/ws", "wss://10.0.0.1:8787/ws", "ws://10.0.0.1:8787/", "ws://localhost:8787/ws",
        ] {
            #expect(HelperLink.parse(url: url, sessionCode: nil, stageMs: nil) == nil, "\(url)")
        }
        for (code, stage) in [("ABC104", "1"), ("ABC234", "-1"), ("ABC234", "3001"), ("ABC234", "nan"), ("ABC234", "near")] {
            #expect(HelperLink.parse(url: "ws://10.0.0.1:8787/ws", sessionCode: code, stageMs: stage) == nil, "\(code) \(stage)")
        }
        #expect(HelperLink.parse(url: nil, sessionCode: nil, stageMs: nil) == nil)
    }

    /// Joined at time zero with a clock, an open path, a stream and a plan to play.
    private func open(_ phone: Phone, delayMs: Int64, bundles: Bool = true) throws {
        _ = phone.control(["v": 0, "type": "welcome", "protocolVersion": 0, "peerId": "speaker"], at: 0)
        var joined = joined
        joined["datagrams"] = ["port": 8_787, "token": "000102030405060708090a0b0c0d0e0f", "bundles": bundles] as [String: Any]
        _ = phone.control(joined, at: 0)
        _ = phone.control(announcement(epoch: 3), at: 0)
        for t0 in [0, 2 * Self.ms] {
            _ = phone.tick(at: t0)
            _ = phone.datagram(reply(t0: t0), at: t0 + Self.ms)
        }
        _ = phone.tick(at: 4 * Self.ms, minimum: 0)
        let plan: [String: Any] = [
            "v": 0, "type": "acoustic.plan", "version": 1, "delayNanos": delayMs * Self.ms,
            "bandGainDb": [0, 0, 0, 0, 0, 0], "bandDelayNanos": [0, 0, 0, 0, 0, 0],
        ]
        #expect(messages(phone.control(plan, at: 5 * Self.ms)).first?["accepted"] as? Bool == true)
        _ = phone.control(state("aligned", version: 1), at: 5 * Self.ms)
        #expect(phone.link.session.playablePlan != nil)
    }

    /// The `program.delivery` messages, as frames in a datagram and the half, or -1.
    private func deliveries(_ effects: [PartyLink.Effect]) -> [[Int64]] {
        messages(effects).filter { $0["type"] as? String == "program.delivery" }.map {
            [Int64($0["framesPerDatagram"] as! Int), $0["half"] as? Int64 ?? -1]
        }
    }

    private var joined: [String: Any] {
        [
            "v": 0, "type": "session.joined", "sessionCode": "ABC234", "peerId": "speaker", "hostPeerId": "host",
            "datagrams": ["port": 8_787, "token": "000102030405060708090a0b0c0d0e0f", "bundles": true] as [String: Any],
        ]
    }

    private func announcement(epoch: Int) -> [String: Any] {
        ["v": 0, "type": "program.stream", "epoch": epoch, "firstSequence": "4", "opusHead": "4f707573486561640101380180bb0000000000"]
    }

    private func state(_ name: String, version: Int) -> [String: Any] {
        ["v": 0, "type": "acoustic.state", "state": name, "planVersion": version]
    }

    private func sync(_ phone: Phone, isPlaying: Bool) -> String? { phone.link.snapshot(isPlaying: isPlaying)["sync"] as? String }

    private func messages(_ effects: [PartyLink.Effect]) -> [[String: Any]] {
        effects.compactMap { if case .control(let message) = $0 { message } else { nil } }
    }

    private func datagrams(_ effects: [PartyLink.Effect]) -> [Data] {
        effects.compactMap { if case .datagram(let data) = $0 { data } else { nil } }
    }

    private func windows(_ effects: [PartyLink.Effect]) -> [Int64] {
        messages(effects).compactMap { ($0["delayWindow"] as? [String: Any])?["minNanos"] as? Int64 }
    }

    private func reply(t0: Int64, at reference: Int64 = 1_000_000) -> Data {
        var data = Data([0x50, 0x58, 0x51, 0x01])
        for value in [t0, reference, reference + 10, 7] { withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) } }
        return data
    }

    /// Slot `sequence` of epoch 3 is captured at 10 ms times its number.
    private func frame(sequence: Int64) -> Data {
        var data = Data([0x50, 0x58, 0x41, 0x01, 0, 0, 0, 3])
        for value in [sequence, sequence * 10 * Self.ms, sequence * 10 * Self.ms] {
            withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
        }
        return data + [0xf0]
    }
}
