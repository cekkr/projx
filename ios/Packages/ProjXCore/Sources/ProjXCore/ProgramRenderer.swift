import Foundation

/// Plays consecutive 480-frame slots on a hardware timeline without a seam (`docs/PROTOCOL.md` §4.1). Each slot
/// brings the output frame it is due at. One fractional cursor reads the content, and its rate follows those
/// appointments through clock drift and delay changes. Drive it from the serialized decode worker.
public struct ProgramRenderer: Sendable {
    /// Content after the cursor that a read needs: a slot is finished this many frames after its last sample is due.
    public static let reachFrames = 32
    public static let reachNanos: Int64 = 666_667

    /// Design values to validate: the loop's natural frequency (rad/s), its largest correction and integral, how
    /// fast its rate moves (per second), and the error beyond which it fades and starts over.
    static let trackingFrequency = 0.8
    static let maxCorrection = 0.001
    static let maxDrift = 0.002
    static let maxRateSlewPerSecond = 0.01
    static let maxErrorFrames = 240.0

    private static let slot = ProgramPcmFrame.framesPerSlot
    private static let rate = Double(ProgramPcmFrame.sampleRate)
    private static let past = 2 * reachFrames

    /// The last reads' reach, then the newest slot.
    private var content = [Float](repeating: 0, count: past + slot)
    private var running = false
    /// Content position of the next output frame, relative to the newest slot.
    private var cursor = 0.0
    private var contentPerFrame = 1.0
    private var drift = 0.0
    private var fadeInFrames = 0
    /// The first output frame not rendered yet.
    public private(set) var nextOutputFrame: Int64 = 0
    /// Content frames the cursor was ahead of the last appointment.
    public private(set) var errorFrames = 0.0

    public init() {}

    public var isRunning: Bool { running }

    /// Renders what the newest slot completes. `startFrame` is the first output frame at or after the slot's
    /// appointment, or nil when it is unknown; `contentRate` the content per unit of time the appointments ask for.
    mutating func render(
        _ slot: [Float], startFrame: Int64?, contentRate: Double, earliestWritableFrame: Int64
    ) -> ProgramPcmWrite? {
        precondition(slot.count == Self.slot, "one slot")
        content.removeFirst(Self.slot)
        content.append(contentsOf: slot)
        cursor -= Double(Self.slot)
        // The hardware passed the next frame: whatever follows starts over.
        if nextOutputFrame < earliestWritableFrame { running = false }

        var target = contentRate * (1 + drift)
        var fadesOut = false
        if running, let startFrame {
            // Appointments are rounded up to a frame, so on average they fall half a frame earlier.
            errorFrames = cursor - (Double(nextOutputFrame - startFrame) + 0.5) * target
            if abs(errorFrames) >= 1, content.allSatisfy({ $0 == 0 }) {
                running = false
            } else if abs(errorFrames) > Self.maxErrorFrames {
                fadesOut = true
            } else {
                let error = errorFrames / Self.rate
                let correction = -2 * Self.trackingFrequency * error
                if abs(correction) < Self.maxCorrection {
                    let slotSeconds = Double(Self.slot) / Self.rate
                    drift -= Self.trackingFrequency * Self.trackingFrequency * error * slotSeconds
                    drift = max(-Self.maxDrift, min(Self.maxDrift, drift))
                }
                target = contentRate * (1 + drift) + max(-Self.maxCorrection, min(Self.maxCorrection, correction))
            }
        }
        if !running {
            guard let startFrame else { return nil }
            let first = max(startFrame, nextOutputFrame, earliestWritableFrame)
            let position = (Double(first - startFrame) + 0.5) * target
            guard position < Double(Self.slot - Self.reachFrames) else { return nil }
            running = true
            nextOutputFrame = first
            cursor = position
            contentPerFrame = target
            fadeInFrames = 0
            errorFrames = 0
        }
        return read(towards: target, fadingOut: fadesOut)
    }

    /// Reads up to the newest content a whole kernel fits in.
    private mutating func read(towards target: Double, fadingOut: Bool) -> ProgramPcmWrite? {
        let end = Double(Self.slot - Self.reachFrames)
        let fadeOutFrames = max(1, Int(((end - cursor) / contentPerFrame).rounded(.up)))
        let slew = Self.maxRateSlewPerSecond / Self.rate
        var samples: [Int16] = []
        samples.reserveCapacity(Self.slot + 2)
        while cursor < end, nextOutputFrame + Int64(samples.count) < .max {
            var gain = 1.0
            if fadeInFrames < Self.slot {
                gain = Double(fadeInFrames) / Double(Self.slot)
                fadeInFrames += 1
            }
            if fadingOut { gain *= Double(max(0, fadeOutFrames - 1 - samples.count)) / Double(fadeOutFrames) }
            let value = Double(SincReader.shared.read(content, at: cursor + Double(Self.past))) * gain
            samples.append(Int16(max(-32_768, min(32_767, value.rounded(.toNearestOrAwayFromZero)))))
            contentPerFrame += max(-slew, min(slew, target - contentPerFrame))
            cursor += contentPerFrame
        }
        guard !samples.isEmpty else { return nil }
        let write = ProgramPcmWrite(startFrame: nextOutputFrame, samples: samples)
        nextOutputFrame += Int64(samples.count)
        if fadingOut { running = false }
        return write
    }
}

/// Band-limited reads at fractional positions: the `dsp` kernel `resample`'s Kaiser-windowed sinc, 64 taps
/// tabulated at 128 phases with linear interpolation between them.
private struct SincReader: Sendable {
    static let shared = SincReader()
    private static let taps = 2 * ProgramRenderer.reachFrames
    private static let phases = 128
    private let table: [Float]

    private init() {
        let beta = 8.6
        func besselI0(_ x: Double) -> Double {
            var term = 1.0, sum = 1.0
            for k in 1..<64 {
                let factor = x / 2 / Double(k)
                term *= factor * factor
                sum += term
                if term < 1e-17 * sum { break }
            }
            return sum
        }
        func kernel(_ u: Double) -> Double {
            let ratio = u / Double(ProgramRenderer.reachFrames)
            if ratio <= -1 || ratio >= 1 { return 0 }
            let window = besselI0(beta * (1 - ratio * ratio).squareRoot()) / besselI0(beta)
            if abs(u) < 1e-12 { return window }
            return sin(Double.pi * u) / (Double.pi * u) * window
        }
        // Tap k weighs content frame floor(position) + k − 31.
        table = (0...Self.phases).flatMap { phase in
            (0..<Self.taps).map { Float(kernel(Double($0 - ProgramRenderer.reachFrames + 1) - Double(phase) / Double(Self.phases))) }
        }
    }

    func read(_ content: [Float], at position: Double) -> Float {
        let base = position.rounded(.down)
        let scaled = (position - base) * Double(Self.phases)
        let phase = min(Self.phases - 1, Int(scaled))
        let blend = Float(scaled - Double(phase))
        let first = Int(base) - ProgramRenderer.reachFrames + 1
        let low = phase * Self.taps, high = low + Self.taps
        return content.withUnsafeBufferPointer { content in
            table.withUnsafeBufferPointer { table in
                var sum: Float = 0, tap = 0
                while tap < Self.taps {
                    let weight = table[low + tap]
                    sum += (weight + (table[high + tap] - weight) * blend) * content[first + tap]
                    tap += 1
                }
                return sum
            }
        }
    }
}
