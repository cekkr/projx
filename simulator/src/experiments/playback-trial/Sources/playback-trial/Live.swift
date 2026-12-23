import AVFAudio
import Foundation
@testable import ProjXCore

/// Plays a trace in real time through the app's `ProgramPlaybackWorker` on this Mac's audio hardware, muted at the
/// mixer. A tap on the player records what the hardware clock pulled, with its host times.
func live(_ trace: Trace, to path: String) async throws {
    let clock = HostTimeClock()
    // Trace time plus `shift` is this Mac's clock.
    let shift = clock.nowNanos() + 300_000_000 - trace.events[0].atNanos
    guard let worker = ProgramPlaybackWorker(stream: trace.stream, firstSequence: trace.stream.firstSequence) else { fatalError("no worker") }
    let recorder = Recorder()
    await worker.start()

    var estimate: ClockEstimate?
    var plan: SpeakerPlan?
    var observeAt = Int64.min, behind: Int64 = 0
    var worst: Int64 = 0, latency: Int64 = 0, minimum: Int64?
    for (at, event) in trace.events {
        let due = at + shift
        while clock.nowNanos() < due { try await Task.sleep(nanoseconds: UInt64(max(0, due - clock.nowNanos()))) }
        switch event {
        case let .packet(datagram, clockAtReceipt):
            await worker.offer(datagram, arrivalLocalNanos: due, clockAtReceipt: clockAtReceipt.map { shifted($0, by: shift) })
        case let .clock(next):
            estimate = next.map { shifted($0, by: shift) }
            await worker.follow(plan, clock: estimate)
        case let .plan(next):
            plan = next
            await worker.follow(plan, clock: estimate)
        case .wake:
            // The simulated output is replaced by the real one. Some of its wakes pace this observer.
            guard at >= observeAt else { continue }
            observeAt = at + 50_000_000
            behind = max(behind, clock.nowNanos() - due)
            latency = await worker.tapNewWriter(with: recorder) ?? latency
            if let estimate, let origin = trace.origin {
                await worker.finalizeDueDeliverySlots { (origin + ($0 - trace.stream.firstSequence) * 10_000_000 + 500_000_000) - estimate.offsetNanos }
            }
            let status = await worker.status(paOutputLatencyNanos: 5_000_000)
            if status.isPlaying { worst = max(worst, abs(status.timingErrorNanos)) }
            if status.isPlaying { minimum = status.minimumDelayNanos ?? minimum }
        }
    }
    await worker.stop()
    let (samples, buffers) = recorder.result()
    try samples.withUnsafeBytes { try Data($0).write(to: URL(filePath: path + ".f32")) }
    try buffers.map { "\($0.writer)\t\($0.hostNanos - shift)\t\($0.count)" }.joined(separator: "\n").write(toFile: path + ".tsv", atomically: true, encoding: .utf8)
    let result: [String: Any] = [
        "outputLatencyNanos": latency, "worstLoopErrorMicros": Double(worst) / 1_000, "writers": recorder.writers, "worstBehindMs": Double(behind) / 1e6,
        "minimumDelayMs": minimum.map { Double($0) / 1e6 } ?? -1,
    ]
    print(String(decoding: try JSONSerialization.data(withJSONObject: result, options: .sortedKeys), as: UTF8.self))
}

private func shifted(_ clock: ClockEstimate, by shift: Int64) -> ClockEstimate {
    ClockEstimate(offsetNanos: clock.offsetNanos - shift, uncertaintyNanos: clock.uncertaintyNanos)
}

final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var samples: [Float] = []
    private var buffers: [(writer: Int, hostNanos: Int64, count: Int)] = []
    private(set) var writers = 0

    func begin() -> Int {
        lock.withLock {
            writers += 1
            return writers
        }
    }

    func append(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime, writer: Int) {
        guard let anchor = time.outputClockAnchor(framePosition: 0), let channel = buffer.floatChannelData?[0] else { return }
        lock.withLock {
            samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
            buffers.append((writer, anchor.localNanos, Int(buffer.frameLength)))
        }
    }

    func result() -> ([Float], [(writer: Int, hostNanos: Int64, count: Int)]) { lock.withLock { (samples, buffers) } }
}

extension ProgramPlaybackWorker {
    /// Mutes and taps a writer it has not seen, before the clock lets the player write. Returns the route's latency.
    func tapNewWriter(with recorder: Recorder) -> Int64? {
        guard let output, output.engine.mainMixerNode.outputVolume != 0 else { return nil }
        output.engine.mainMixerNode.outputVolume = 0
        let writer = recorder.begin()
        output.player.installTap(onBus: 0, bufferSize: 4_800, format: nil) { buffer, time in recorder.append(buffer, at: time, writer: writer) }
        return output.presentationLatencyNanos
    }
}
