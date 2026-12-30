import Foundation
import ProjXCore

/// Joins a party through the app's own `PartyConnection` and plays it on this Mac's audio hardware, muted at the
/// mixer, with a simulated Bluetooth radio when `radioPort` is not 0. Records what the hardware clock pulled, and what the phone believed about its clock and its party.
func party(url: String, code: String, stageMs: String, seconds: Double, to path: String, radioPort: UInt16) async throws {
    guard let helper = HelperLink.parse(url: url, sessionCode: code, stageMs: stageMs) else { fatalError("bad helper link") }
    let clock = HostTimeClock()
    // Node's clock may count the time this Mac slept. Both advance alike while it is awake.
    let uptime = clock.nowNanos(), continuous = Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)), again = clock.nowNanos()
    let connection = PartyConnection(helper: helper, radio: radioPort == 0 ? nil : SimulatedRadio(port: radioPort))
    if let error = await connection.join(code) { fatalError("could not join: \(error)") }
    let recorder = Recorder()
    let started = clock.nowNanos(), end = started + Int64(seconds * 1e9)
    var latency: Int64 = 0, worst: Int64 = 0, playing = 0, polls = 0
    var log: [String] = [], syncs: [String] = [], delivery: Any?, delays: [Double] = []
    while clock.nowNanos() < end {
        try await Task.sleep(for: .milliseconds(20))
        let (worker, status, estimate) = await connection.playback()
        latency = await worker?.tapNewWriter(with: recorder) ?? latency
        polls += 1
        if let status, status.isPlaying {
            playing += 1
            worst = max(worst, abs(status.timingErrorNanos))
        }
        guard polls % 10 == 0 else { continue }
        if let estimate { log.append("\(clock.nowNanos())\t\(estimate.offsetNanos)\t\(estimate.uncertaintyNanos)") }
        let joined = await connection.nearby()["joined"] as? [String: Any]
        let details = joined?["details"] as? [String: Any]
        if let next = details?["delivery"] { delivery = next }
        if let delay = (details?["playback"] as? [String: Any])?["afterStageMs"] as? Double, delays.last != delay { delays.append(delay) }
        if let sync = joined?["sync"] as? String, syncs.last?.hasPrefix(sync) != true {
            syncs.append("\(sync)@\(Double((clock.nowNanos() - started) / 100_000_000) / 10)")
        }
    }
    await connection.leave()
    try await Task.sleep(for: .milliseconds(200))
    let (samples, buffers) = recorder.result()
    try samples.withUnsafeBytes { try Data($0).write(to: URL(filePath: path + ".f32")) }
    try buffers.map { "\($0.writer)\t\($0.hostNanos)\t\($0.count)" }.joined(separator: "\n").write(toFile: path + ".tsv", atomically: true, encoding: .utf8)
    try log.joined(separator: "\n").write(toFile: path + ".clock.tsv", atomically: true, encoding: .utf8)
    let result: [String: Any] = [
        "uptimeNanos": String((uptime + again) / 2), "continuousNanos": String(continuous), "outputLatencyNanos": latency, "writers": recorder.writers,
        "worstLoopErrorMicros": Double(worst) / 1_000, "playingShare": Double(playing) / Double(max(1, polls)), "sync": syncs, "delaysMs": delays,
        "delivery": delivery ?? NSNull(),
    ]
    print(String(decoding: try JSONSerialization.data(withJSONObject: result, options: .sortedKeys), as: UTF8.self))
}
