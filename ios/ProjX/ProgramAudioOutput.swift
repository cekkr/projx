import AVFAudio
import Darwin
import os
import ProjXCore

/// Writes on the hardware-paced player timeline. Confine it to one serialized worker, and use a new instance
/// after a route reset.
final class ProgramAudioOutput {
    private static let rate = Double(ProgramPcmFrame.sampleRate)
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    private let format: AVAudioFormat
    private var queue: ProgramPcmQueue
    private var scratch = [Int16](repeating: 0, count: ProgramPcmFrame.framesPerSlot)
    private var configurationObserver: NSObjectProtocol?
    private var lastRenderAnchor: OutputClockAnchor?
    private var pendingAnchor: OutputClockAnchor?
    private var retired = false
    /// Set by the engine's notification on any thread. The worker retires the writer when it sees it.
    private let reconfigured = OSAllocatedUnfairLock(initialState: false)

    init?() {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Self.rate, channels: 1),
              let queue = ProgramPcmQueue(startingAt: 0, capacityFrames: ProgramPcmQueue.maxFrames) else { return nil }
        self.format = format
        self.queue = queue
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
    }

    var isRunning: Bool { !retired && !reconfigured.withLock { $0 } && engine.isRunning && player.isPlaying }

    /// From the player's timeline to the loudspeaker, as the system reports it for this route. Read once, at the start:
    /// asking the audio system can block, and a new route brings a new writer.
    private(set) var presentationLatencyNanos: Int64 = 0

    /// The first frame a render can still take, whatever is queued for it.
    var earliestWritableFrame: Int64? { minimumWritableFrame() }

    func start() -> Bool {
        guard !retired, !engine.isRunning else { return false }
        do {
            try engine.start()
        } catch {
            stop()
            return false
        }
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [reconfigured] _ in reconfigured.withLock { $0 = true } }
        presentationLatencyNanos = Int64((engine.outputNode.presentationLatency * 1e9).rounded())
        player.play()
        if !isRunning { stop() }
        return isRunning
    }

    func observe() -> OutputClockAnchor? {
        guard let anchor = renderAnchor() else { return nil }
        let now = HostTimeClock().nowNanos()
        if anchor.localNanos <= now {
            pendingAnchor = nil
            return anchor
        }
        // The player can render ahead of its timestamp. Keep the first future observation until it matures.
        let ready = pendingAnchor.flatMap { $0.localNanos <= now ? $0 : nil }
        if pendingAnchor == nil || ready != nil { pendingAnchor = anchor }
        return ready
    }

    private func renderAnchor() -> OutputClockAnchor? {
        guard isRunning, let time = player.lastRenderTime, time.isSampleTimeValid,
              let mapped = player.playerTime(forNodeTime: time), mapped.isSampleTimeValid, mapped.sampleRate == Self.rate,
              let anchor = time.outputClockAnchor(framePosition: mapped.sampleTime) else { return nil }
        if let previous = lastRenderAnchor {
            // Core Audio can revise the host time of a render it already reported.
            if anchor.framePosition == previous.framePosition { return previous }
            if anchor.framePosition < previous.framePosition || anchor.localNanos < previous.localNanos {
                stop()
                return nil
            }
        }
        lastRenderAnchor = anchor
        return anchor
    }

    var firstWritableFrame: Int64? {
        minimumWritableFrame().map { max($0, queue.firstWritableFrame) }
    }

    func apply(_ decision: ProgramPcmDecision) -> Bool {
        if decision.clearQueuedAudio {
            stop()
            return true
        }
        guard let write = decision.write else { return isRunning }
        guard let floor = minimumWritableFrame() else { return false }
        queue.discard(beforeFrame: floor)
        // Renders went on while the slot was decoded. What is left of it still plays on time.
        guard let rest = write.remaining(from: queue.nextOutputFrame) else { return true }
        return queue.offer(rest)
    }

    /// Ask for another bounded write when the worker wakes. The player schedules by frame number.
    func pump(untilFrame end: Int64) -> Int? {
        guard let floor = minimumWritableFrame() else { return nil }
        queue.discard(beforeFrame: floor)
        return queue.transfer(untilFrame: end, scratch: &scratch) { start, samples, count in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: self.format, frameCapacity: AVAudioFrameCount(count)),
                  let channel = buffer.floatChannelData?[0] else { return -1 }
            buffer.frameLength = AVAudioFrameCount(count)
            for index in 0..<count { channel[index] = Float(samples[index]) / 32_768 }
            // A render can begin while preparing the buffer. Retry with a fresh floor if it did.
            guard let current = self.minimumWritableFrame(), start >= current else { return 0 }
            let time = AVAudioTime(sampleTime: start, atRate: Self.rate)
            self.player.scheduleBuffer(buffer, at: time, options: [])
            return count
        }
    }

    func stop() {
        guard !retired else { return }
        retired = true
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
        player.stop()
        engine.stop()
    }

    private func minimumWritableFrame() -> Int64? {
        guard let anchor = renderAnchor() else { return nil }
        // The published render time can describe a render still in flight.
        let renderFrames = max(Int64(player.auAudioUnit.maximumFramesToRender), Int64(ProgramPcmFrame.framesPerSlot))
        let (floor, overflow) = anchor.framePosition.addingReportingOverflow(renderFrames)
        return overflow ? nil : floor
    }
}

extension AVAudioTime {
    /// Transform Mach host ticks to the same uptime clock used by the phone's clock probes.
    func outputClockAnchor(framePosition: Int64) -> OutputClockAnchor? {
        guard isHostTimeValid, framePosition >= 0 else { return nil }
        var scale = mach_timebase_info_data_t()
        guard mach_timebase_info(&scale) == KERN_SUCCESS, scale.denom > 0 else { return nil }
        let scaled = hostTime.multipliedFullWidth(by: UInt64(scale.numer))
        let denominator = UInt64(scale.denom)
        guard scaled.high < denominator,
              let nanos = Int64(exactly: denominator.dividingFullWidth(scaled).quotient) else { return nil }
        return OutputClockAnchor(framePosition: framePosition, localNanos: nanos)
    }
}
