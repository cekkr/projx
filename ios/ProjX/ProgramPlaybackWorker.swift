import Dispatch
import Foundation
import ProjXCore

/// What live playback tells the control session.
struct ProgramPlaybackStatus: Sendable {
    let isPlaying: Bool
    /// Content ahead of its appointment.
    let timingErrorNanos: Int64
    /// The delivery window minimum to report (PROTOCOL §10.2), once the output's latency and a second of delivery are known.
    let minimumDelayNanos: Int64?
    let delivery: DeliveryBound?
}

/// Plays one announced epoch: decodes each slot when it is due, renders it through `ProgramPlayer` and hands it to
/// the hardware-paced writer. Everything runs on one serial queue. Its wake-ups decide only when work is done;
/// every frame is placed on the hardware clock. Call `stop` when the epoch or the party ends.
actor ProgramPlaybackWorker {
    /// Wakes twice a slot. Slots are decoded 50 ms ahead.
    private static let wake = DispatchTimeInterval.milliseconds(5)
    private static let retryNanos: Int64 = 500_000_000
    /// Room between finishing a slot and the first render that can take it.
    private static let submitMarginFrames = Int64(ProgramPcmFrame.framesPerSlot)
    /// Decoding, mixing and filtering a slot.
    private static let decodeNanos: Int64 = 5_000_000

    private nonisolated let queue = DispatchSerialQueue(label: "com.projx.playback", qos: .userInteractive)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private let stream: ProgramStream
    private let routeLatencyNanos: Int64?
    private let clock = HostTimeClock()
    private var player: ProgramPlayer
    private var decoder: ProgramOpusDecoder?
    private(set) var output: ProgramAudioOutput?
    private var tracker = OutputClockTracker()
    private var estimate: ClockEstimate?
    /// The output's last measured latency. It outlives the output, so a silent speaker still reports a window.
    private var latencyNanos: Int64?
    private var retryAt = Int64.min
    private var timer: (any DispatchSourceTimer)?

    /// `routeLatencyNanos` is the route's measured latency from the player's timeline to sound (§7). Without one, the
    /// system's own figure is used.
    init?(stream: ProgramStream, firstSequence: Int64, routeLatencyNanos: Int64? = nil) {
        guard routeLatencyNanos ?? 0 >= 0, let player = ProgramPlayer.start(stream: stream, firstSequence: firstSequence) else { return nil }
        self.stream = stream
        self.routeLatencyNanos = routeLatencyNanos
        self.player = player
    }

    func start() {
        guard timer == nil else { return }
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now(), repeating: Self.wake, leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in self?.assumeIsolated { $0.step() } }
        timer.resume()
        self.timer = timer
    }

    func stop() {
        timer?.cancel()
        timer = nil
        retire()
    }

    /// Runs `body` on the worker's queue, after everything posted before it.
    nonisolated func post(_ body: @escaping @Sendable (isolated ProgramPlaybackWorker) -> Void) {
        queue.async { self.assumeIsolated(body) }
    }

    func offer(_ datagram: Data, arrivalLocalNanos: Int64, clockAtReceipt: ClockEstimate?) {
        player.offer(datagram, arrivalLocalNanos: arrivalLocalNanos, clockAtReceipt: clockAtReceipt)
    }

    /// Follows the session's playable plan and current clock estimate. Without either, nothing plays.
    func follow(_ plan: SpeakerPlan?, clock: ClockEstimate?) {
        player.follow(plan)
        estimate = clock
    }

    /// Closes delivery slots whose repair deadline passed (§10.2).
    func finalizeDueDeliverySlots(repairDeadlineLocalNanos: @Sendable (Int64) -> Int64?) {
        player.finalizeDueDeliverySlots(nowLocalNanos: clock.nowNanos(), repairDeadlineLocalNanos: repairDeadlineLocalNanos)
    }

    func status(paOutputLatencyNanos: Int64) -> ProgramPlaybackStatus {
        latencyNanos = output.flatMap(outputState)?.latencyNanos(atLocalNanos: clock.nowNanos()) ?? latencyNanos
        let delivery = player.measuredDelivery
        return ProgramPlaybackStatus(
            isPlaying: player.isPlaying,
            timingErrorNanos: Int64((player.timingErrorFrames * 1e9 / Double(ProgramPcmFrame.sampleRate)).rounded()),
            minimumDelayNanos: delivery == nil ? nil : latencyNanos.map {
                player.minimumDelayNanos(outputLatencyNanos: $0, decodeNanos: Self.decodeNanos, paOutputLatencyNanos: paOutputLatencyNanos)
            },
            delivery: delivery
        )
    }

    private func step() {
        // A plan needs a report, and a report needs the output's latency: open once without a plan to measure it.
        guard let estimate, player.plan != nil || latencyNanos == nil else { return retire() }
        guard let output = output ?? open() else { return }
        guard output.isRunning else { return retire() }
        if let anchor = output.observe(), !tracker.observe(anchor) { return retire() }
        while let state = outputState(output), let slot = player.nextSlot(clock: estimate, output: state, localNowNanos: clock.nowNanos()) {
            prepareDecoder()
            let decoded = decoder?.decode(slot)
            // Renders went on while the codec worked.
            let decision = player.finish(slot, decoded, clock: estimate, output: outputState(output), localNowNanos: clock.nowNanos())
            guard let decision, output.apply(decision), output.isRunning else { return retire() }
        }
        while let end = output.firstWritableFrame, let written = output.pump(untilFrame: end), written > 0 {}
    }

    private func open() -> ProgramAudioOutput? {
        let now = clock.nowNanos()
        guard now >= retryAt else { return nil }
        retryAt = now + Self.retryNanos
        // Creating a codec takes longer than a slot, so it is ready before the hardware runs.
        prepareDecoder()
        guard let next = ProgramAudioOutput(), next.start() else { return nil }
        tracker = OutputClockTracker()
        player.resetOutput()
        output = next
        return next
    }

    private func prepareDecoder() {
        if decoder?.isUsable != true { decoder = ProgramOpusDecoder(stream: stream) }
    }

    private func retire() {
        guard let output else { return }
        output.stop()
        self.output = nil
        player.resetOutput()
    }

    private func outputState(_ output: ProgramAudioOutput) -> ProgramOutputState? {
        guard let mapping = tracker.clock, let earliest = output.earliestWritableFrame else { return nil }
        return ProgramOutputState(
            clock: mapping, earliestWritableFrame: earliest + Self.submitMarginFrames,
            acousticLatencyNanos: routeLatencyNanos ?? output.presentationLatencyNanos
        )
    }
}
