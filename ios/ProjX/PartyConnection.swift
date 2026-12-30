import Dispatch
import Foundation
import Network
import OSLog
import ProjXCore
#if os(iOS)
import AVFAudio
#endif

/// Connects this phone to a party's LAN helper and plays its program (`docs/PROTOCOL.md` §10.8). `PartyLink` decides
/// what to send. This actor owns the two sockets and the playback worker, on one serial queue.
actor PartyConnection {
    /// Fine enough for the 5 ms repair tolerance. Playback never waits for it.
    private static let tick = DispatchTimeInterval.milliseconds(5)
    /// Plan, clock and delivery reach the worker every 10 ticks, its status comes back every 40.
    private static let followTicks = 10, statusTicks = 40
    private static let reconnectAfter = DispatchTimeInterval.seconds(2)

    private nonisolated let queue = DispatchSerialQueue(label: "com.projx.party", qos: .userInitiated)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private let helper: HelperLink
    private let clock = HostTimeClock()
    private let log = Logger(subsystem: "com.projx.app", category: "party")
    private var link: PartyLink?
    private var control: NWConnection?
    private var datagrams: NWConnection?
    private var player: (stream: ProgramStream, worker: ProgramPlaybackWorker)?
    private var status: ProgramPlaybackStatus?
    private var timer: (any DispatchSourceTimer)?
    private var ticks = 0
    private let radio: (any NeighbourRadio)?
    private var neighbours: Set<String> = []
    private var joining: [CheckedContinuation<String?, Never>] = []

    init(helper: HelperLink, radio: (any NeighbourRadio)? = nil) {
        self.helper = helper
        self.radio = radio
    }

    /// Joins a party and stays in it, reconnecting when the network drops. Returns an error code if it cannot.
    func join(_ sessionCode: String) async -> String? {
        guard SpeakerSession(sessionCode: sessionCode, usesLanReference: true) != nil else { return "invalid_params" }
        leave()
        radio?.start { [weak self] event in
            guard let self else { return }
            self.queue.async { self.assumeIsolated { $0.follow(event) } }
        }
        connect(sessionCode)
        return await withCheckedContinuation { joining.append($0) }
    }

    func leave() {
        if var session = link?.session, let message = session.leave() { send(message) }
        close()
        link = nil
        radio?.stop()
        neighbours = []
        finishJoining("cancelled")
    }

    /// The `party.nearby` result. Without discovery (§8) it lists no other party.
    func nearby() -> sending [String: Any] {
        ["location": "ready", "sets": [Any](), "joined": link?.snapshot(isPlaying: status?.isPlaying == true, delivery: status?.delivery) ?? NSNull()]
    }

    /// For diagnostics: the worker of the epoch playing now, its last status and the clock.
    func playback() -> (worker: ProgramPlaybackWorker?, status: ProgramPlaybackStatus?, clock: ClockEstimate?) {
        (player?.worker, status, link?.clock(atNanos: clock.nowNanos()))
    }

    private func connect(_ sessionCode: String) {
        guard let session = SpeakerSession(sessionCode: sessionCode, usesLanReference: true),
              let url = URL(string: "ws://\(helper.host):\(helper.port)/ws") else { return }
        link = PartyLink(session: session, stageNanos: helper.stageNanos)
        for id in neighbours { link?.connectNeighbour(id) }
        let parameters = NWParameters.tcp
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        options.maximumMessageSize = 65_536
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        let connection = NWConnection(to: .url(url), using: parameters)
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection else { return }
            switch state {
            case .waiting, .failed: self.assumeIsolated { $0.lost(connection) }
            default: break
            }
        }
        control = connection
        connection.start(queue: queue)
        receiveControl(connection)

        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now(), repeating: Self.tick, leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in self?.assumeIsolated { $0.step() } }
        timer.resume()
        self.timer = timer
    }

    private func receiveControl(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, context, _, error in
            self?.assumeIsolated { party in
                guard party.control === connection else { return }
                let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                guard error == nil, let metadata, metadata.opcode != .close else { return party.lost(connection) }
                let now = party.clock.nowNanos()
                // The helper's pings come here too, without data. The connection answers them itself.
                let data = data ?? Data()
                switch metadata.opcode {
                case .text:
                    party.perform(party.link?.receiveControl(try? JSONSerialization.jsonObject(with: data), atNanos: now))
                    party.followSession()
                case .binary:
                    party.perform(party.link?.receiveFrame(data, atNanos: now))
                default: break
                }
                if party.control === connection { party.receiveControl(connection) }
            }
        }
    }

    private func receiveDatagrams(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, _, _, error in
            self?.assumeIsolated { party in
                guard party.datagrams === connection else { return }
                if let data { party.perform(party.link?.receiveDatagram(data, atNanos: party.clock.nowNanos())) }
                // An unreachable port is reported here. The probes find out when it answers again.
                if error == nil || connection.state == .ready { party.receiveDatagrams(connection) }
            }
        }
    }

    private func perform(_ effects: [PartyLink.Effect]?) {
        for effect in effects ?? [] {
            switch effect {
            case .control(let message):
                send(message)
            case .openDatagrams(let offer):
                guard let port = NWEndpoint.Port(rawValue: offer.port) else { continue }
                let connection = NWConnection(host: NWEndpoint.Host(helper.host), port: port, using: .udp)
                datagrams = connection
                connection.start(queue: queue)
                receiveDatagrams(connection)
            case .datagram(let data):
                datagrams?.send(content: data, completion: .idempotent)
            case let .neighbour(id, message):
                radio?.send(message, to: id)
            case let .play(arrival, stream, estimate):
                guard let worker = worker(for: stream, from: arrival.sequence) else { continue }
                worker.post { $0.offer(arrival.frame, arrivalLocalNanos: arrival.atNanos, clockAtReceipt: estimate) }
            }
        }
    }

    private func follow(_ event: NeighbourEvent) {
        switch event {
        case .connected(let id):
            neighbours.insert(id)
            link?.connectNeighbour(id)
        case .disconnected(let id):
            neighbours.remove(id)
            link?.disconnectNeighbour(id)
        case let .received(message, id):
            perform(link?.receiveNeighbour(message, from: id, atNanos: clock.nowNanos()))
        }
    }

    /// Acts on what a control message did to the session: joined, refused, or a new or ended program.
    private func followSession() {
        guard let session = link?.session else { return }
        if session.phase == .joined { finishJoining(nil) }
        if session.phase == .closed {
            let code = session.joinErrorCode ?? "session_closed"
            log.info("Left the party: \(code, privacy: .public)")
            close()
            link = nil
            finishJoining(code)
            return
        }
        if player?.stream != session.programStream { stopPlayer() }
    }

    private func worker(for stream: ProgramStream, from sequence: Int64) -> ProgramPlaybackWorker? {
        if let player, player.stream == stream { return player.worker }
        stopPlayer()
        activateAudioSession()
        guard let worker = ProgramPlaybackWorker(stream: stream, firstSequence: sequence) else { return nil }
        player = (stream, worker)
        worker.post { $0.start() }
        log.info("Playing epoch \(stream.epoch, privacy: .public) from frame \(sequence, privacy: .public)")
        return worker
    }

    private func step() {
        let now = clock.nowNanos()
        perform(link?.tick(atNanos: now, minimumDelayNanos: status?.minimumDelayNanos) { [radio] in radio?.room(for: $0) ?? 0 })
        ticks += 1
        guard ticks % Self.followTicks == 0, let link, let player else { return }
        let plan = link.session.playablePlan, estimate = link.clock(atNanos: now)
        let reportsStatus = ticks % Self.statusTicks == 0
        player.worker.post { [weak self] worker in
            worker.follow(plan, clock: estimate)
            worker.finalizeDueDeliverySlots { link.repairDeadlineNanos(sequence: $0, clock: estimate) }
            guard reportsStatus else { return }
            let status = worker.status(paOutputLatencyNanos: player.stream.paLatencyNanos)
            self?.received(status, from: worker)
        }
    }

    private nonisolated func received(_ status: ProgramPlaybackStatus, from worker: ProgramPlaybackWorker) {
        queue.async {
            self.assumeIsolated { if $0.player?.worker === worker { $0.status = status } }
        }
    }

    private func send(_ message: [String: Any]) {
        guard let control, let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        let context = NWConnection.ContentContext(identifier: "text", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        control.send(content: data, contentContext: context, completion: .idempotent)
    }

    /// The control connection dropped: stop, then try the same party again until it is gone or the person leaves.
    private func lost(_ connection: NWConnection) {
        guard connection === control, let code = link?.session.sessionCode else { return }
        log.info("Lost the helper, reconnecting")
        close()
        finishJoining("helper_unreachable")
        guard let session = SpeakerSession(sessionCode: code, usesLanReference: true) else { return }
        // A link without a connection reads "joining" until the next attempt.
        link = PartyLink(session: session, stageNanos: helper.stageNanos)
        queue.asyncAfter(deadline: .now() + Self.reconnectAfter) { [weak self] in
            self?.assumeIsolated { party in
                if party.control == nil, party.link?.session.sessionCode == code { party.connect(code) }
            }
        }
    }

    private func close() {
        timer?.cancel()
        timer = nil
        stopPlayer()
        // Lets a last message out, such as leaving.
        control?.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [control] _ in control?.cancel() })
        control = nil
        datagrams?.cancel()
        datagrams = nil
    }

    private func stopPlayer() {
        player?.worker.post { $0.stop() }
        player = nil
        status = nil
    }

    private func finishJoining(_ code: String?) {
        for continuation in joining { continuation.resume(returning: code) }
        joining = []
    }

    private func activateAudioSession() {
        #if os(iOS)
        // A speaker plays with the ring switch off too.
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
    }
}
