import AVFAudio
import Darwin
import OSLog
import ProjXCore

/// Plays the debug venue clip and observes the output node's render clock while it runs.
@MainActor
final class SimulatorAudition {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let buffer: AVAudioPCMBuffer
    private let log = Logger(subsystem: "com.projx.app", category: "simulator")
    private var configurationObserver: NSObjectProtocol?
    private var observations: Task<Void, Never>?

    init?(pcm: [Int16]) {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(SimulatorLink.auditionSampleRate), channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)),
              let channel = buffer.floatChannelData?[0] else { return nil }
        buffer.frameLength = AVAudioFrameCount(pcm.count)
        for (frame, sample) in pcm.enumerated() {
            channel[frame] = Float(sample) / 32_768
        }
        self.buffer = buffer
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
    }

    func start(onFinished: @escaping @MainActor @Sendable () -> Void) -> Bool {
        do {
            try engine.start()
        } catch {
            return false
        }
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { _ in
            Task { @MainActor in onFinished() }
        }
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in
            // Stopping from the audio completion callback itself can deadlock the player.
            Task { @MainActor in onFinished() }
        }
        player.play()
        observations = Task { [weak self] in
            var first: OutputClockAnchor?
            for _ in 0..<8 {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled, let self else { return }
                guard let anchor = self.renderAnchor() else { continue }
                if let first, OutputClock(earlier: first, latest: anchor, maxExtrapolationNanos: 500_000_000) != nil {
                    self.log.info("Observed simulator output clock (render timeline, \(anchor.framePosition - first.framePosition, privacy: .public) frames)")
                    return
                }
                first = anchor
            }
        }
        return true
    }

    func stop() {
        observations?.cancel()
        observations = nil
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
        player.stop()
        engine.stop()
    }

    private func renderAnchor() -> OutputClockAnchor? {
        guard let time = engine.outputNode.lastRenderTime, time.isHostTimeValid,
              time.isSampleTimeValid, time.sampleTime >= 0 else { return nil }
        var scale = mach_timebase_info_data_t()
        guard mach_timebase_info(&scale) == KERN_SUCCESS, scale.denom > 0 else { return nil }
        let scaled = time.hostTime.multipliedFullWidth(by: UInt64(scale.numer))
        let denominator = UInt64(scale.denom)
        guard scaled.high < denominator,
              let nanos = Int64(exactly: denominator.dividingFullWidth(scaled).quotient) else { return nil }
        return OutputClockAnchor(framePosition: time.sampleTime, localNanos: nanos)
    }
}
