import Foundation
@testable import ProjXCore

/// Runs a trace through the real decoder and `ProgramPlayer` onto a simulated output timeline, faster than real
/// time. Writes the output (`.s16`), the decoded slots for the Kotlin core's replay (`.slots`), and prints JSON.
func replay(_ trace: Trace, to path: String) throws {
    guard var player = ProgramPlayer.start(stream: trace.stream, firstSequence: trace.stream.firstSequence),
          let decoder = ProgramOpusDecoder(stream: trace.stream) else { fatalError("no player") }
    var tracker = OutputClockTracker()
    var clock: ClockEstimate?
    var audio: [Int16] = []
    var slots = Data()
    var plans: [[String: Any]] = []
    var decoded = 0, concealed = 0, seams = 0, cleared = 0
    var lastPresentation: Int64?
    var renderNanos: UInt64 = 0, worstRenderNanos: UInt64 = 0

    for (now, event) in trace.events {
        switch event {
        case let .packet(datagram, clockAtReceipt):
            player.offer(datagram, arrivalLocalNanos: now, clockAtReceipt: clockAtReceipt)
        case let .clock(estimate):
            clock = estimate
        case let .plan(plan):
            player.follow(plan)
            plans.append(["version": plan.version, "fromPresentation": lastPresentation.map { String($0 - player.receiver.leadNanos) } ?? "start"])
        case let .wake(anchor, earliest, acoustic):
            guard tracker.observe(anchor) else { fatalError("the simulated counter went backwards") }
            guard let clock, let mapping = tracker.clock else { continue }
            let output = ProgramOutputState(clock: mapping, earliestWritableFrame: earliest, acousticLatencyNanos: acoustic)
            while let slot = player.nextSlot(clock: clock, output: output, localNowNanos: now) {
                let decode = decoder.decode(slot)
                append(slot, decode, channels: trace.stream.layout.channelCount, to: &slots)
                decode?.decoded == nil ? (concealed += 1) : (decoded += 1)
                lastPresentation = slot.packet?.presentationReferenceNanos ?? lastPresentation.map { $0 + 10_000_000 }
                let started = DispatchTime.now().uptimeNanoseconds
                guard let decision = player.finish(slot, decode, clock: clock, output: output, localNowNanos: now) else { fatalError("lost slot") }
                let elapsed = DispatchTime.now().uptimeNanoseconds - started
                renderNanos += elapsed
                worstRenderNanos = max(worstRenderNanos, elapsed)
                if decision.clearQueuedAudio { cleared += 1 }
                guard let write = decision.write else { continue }
                let start = Int(write.startFrame)
                if start > audio.count {
                    // Starting over in silence is free: the filter's first frames, or after a fade.
                    if audio.suffix(480).contains(where: { $0 != 0 }) { seams += 1 }
                    audio.append(contentsOf: repeatElement(0, count: start - audio.count))
                }
                guard start == audio.count, write.startFrame >= earliest else { fatalError("overlapping or late write") }
                audio.append(contentsOf: write.samples)
            }
            // The transport gives a slot half a second for repair after its presentation.
            player.finalizeDueDeliverySlots(nowLocalNanos: now) { sequence in
                trace.origin.map { $0 + (sequence - trace.stream.firstSequence) * 10_000_000 + 500_000_000 - clock.offsetNanos }
            }
        }
    }
    try audio.withUnsafeBytes { try Data($0).write(to: URL(filePath: path + ".s16")) }
    try slots.write(to: URL(filePath: path + ".slots"))
    let bound = player.receiver.deliveryBound()
    let minimum = player.minimumDelayNanos(outputLatencyNanos: 24_000_000, decodeNanos: 5_000_000, paOutputLatencyNanos: 5_000_000)
    let result: [String: Any] = [
        "decoded": decoded, "concealed": concealed, "seams": seams, "cleared": cleared, "plans": plans,
        "meanRenderMicros": Double(renderNanos) / Double(max(1, decoded + concealed)) / 1_000, "worstRenderMicros": Double(worstRenderNanos) / 1_000,
        "missingFrames": bound.missingFrameCount, "measuredFrames": bound.frameCount, "minimumDelayMs": Double(minimum) / 1e6,
    ]
    print(String(decoding: try JSONSerialization.data(withJSONObject: result, options: .sortedKeys), as: UTF8.self))
}

extension Trace {
    /// The first slot's presentation instant.
    var origin: Int64? {
        for case let (_, .packet(datagram, _)) in events {
            guard let packet = ProgramDatagram.parse(datagram) else { continue }
            return packet.presentationReferenceNanos - (packet.sequence - stream.firstSequence) * 10_000_000
        }
        return nil
    }
}

/// Sequence, kind (0 nothing, 1 decoded, 2 concealed), leading trim, then a whole slot of samples, little-endian.
private func append(_ slot: ProgramDecodeSlot, _ decode: ProgramOpusDecode?, channels: Int, to data: inout Data) {
    let frame = decode?.decoded ?? decode?.concealment
    let kind: Int32 = decode?.decoded != nil ? 1 : frame != nil ? 2 : 0
    withUnsafeBytes(of: slot.sequence.littleEndian) { data.append(contentsOf: $0) }
    withUnsafeBytes(of: kind.littleEndian) { data.append(contentsOf: $0) }
    withUnsafeBytes(of: Int32(frame?.leadingTrimFrames ?? 0).littleEndian) { data.append(contentsOf: $0) }
    let samples = [Int16](repeating: 0, count: ProgramPcmFrame.framesPerSlot * channels - (frame?.samples.count ?? 0)) + (frame?.samples ?? [])
    samples.withUnsafeBytes { data.append(contentsOf: $0) }
}
