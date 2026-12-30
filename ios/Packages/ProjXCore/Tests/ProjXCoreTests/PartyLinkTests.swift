import Foundation
import Testing
@testable import ProjXCore

/// `#expect` cannot call mutating members, so the tests hold the link by reference.
private final class Phone {
    var link: PartyLink

    init(stageNanos: Int64? = nil) {
        link = PartyLink(session: SpeakerSession(sessionCode: "ABC234", usesLanReference: true)!, stageNanos: stageNanos)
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
        #expect(offer == DatagramOffer(port: 8_787, token: token))

        _ = phone.control(announcement(epoch: 3), at: 0)
        #expect(phone.frame(frame(sequence: 4), at: 0).isEmpty, "no clock yet")
        // The path is not open: probe over both connections.
        let first = phone.tick(at: 0)
        #expect(datagrams(first) == [ProgramTransport.encodeProbe(token: token, t0: 0, cookie: 0)])
        #expect(messages(first).map { $0["type"] as? String } == ["clock.probe"])
        _ = phone.datagram(reply(t0: 0), at: 2 * Self.ms)
        _ = phone.tick(at: 3 * Self.ms)
        _ = phone.datagram(reply(t0: 3 * Self.ms), at: 5 * Self.ms)

        guard case let .play(data, sequence, stream, _)? = phone.datagram(frame(sequence: 5), at: 6 * Self.ms).first else {
            return #expect(Bool(false), "nothing played")
        }
        #expect(data == frame(sequence: 5))
        #expect(sequence == 5)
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

    private var joined: [String: Any] {
        [
            "v": 0, "type": "session.joined", "sessionCode": "ABC234", "peerId": "speaker", "hostPeerId": "host",
            "datagrams": ["port": 8_787, "token": "000102030405060708090a0b0c0d0e0f"] as [String: Any],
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

    private func reply(t0: Int64) -> Data {
        var data = Data([0x50, 0x58, 0x51, 0x01])
        for value in [t0, 1_000_000, 1_000_010, 7] { withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) } }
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
