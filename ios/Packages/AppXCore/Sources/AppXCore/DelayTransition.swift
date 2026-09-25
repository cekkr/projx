import Foundation

/// How fast a speaker may realign its common delay. See `docs/PROTOCOL.md` §9.6.
public struct TransitionLimits: Sendable, Equatable {
    /// Design values to validate, not perceptual thresholds.
    public static let `default` = TransitionLimits(maxRateDeviation: 0.001, maxRateAccelerationPerSecond: 0.0005)

    /// Largest |r − 1| while realigning (dimensionless).
    public let maxRateDeviation: Double
    /// Largest |dr/dt|, per second.
    public let maxRateAccelerationPerSecond: Double

    public init(maxRateDeviation: Double, maxRateAccelerationPerSecond: Double) {
        precondition(maxRateDeviation > 0 && maxRateDeviation < 1, "rate deviation must be in (0, 1)")
        precondition(maxRateAccelerationPerSecond > 0, "rate acceleration must be positive")
        self.maxRateDeviation = maxRateDeviation
        self.maxRateAccelerationPerSecond = maxRateAccelerationPerSecond
    }
}

/// One rest-to-rest quintic change of the common delay: `d(t) = d₀ + (d₁ − d₀)·P(v)`,
/// `P(v) = 10v³ − 15v⁴ + 6v⁵`. The delay, its rate, and its acceleration are continuous at both ends.
/// Instants and delays are nanoseconds on one monotonic timeline. See `docs/PROTOCOL.md` §9.6.
public struct DelayTransition: Sendable, Equatable {
    public let startNanos: Int64
    public let durationNanos: Int64
    public let fromDelayNanos: Int64
    public let toDelayNanos: Int64

    public init(startNanos: Int64, durationNanos: Int64, fromDelayNanos: Int64, toDelayNanos: Int64) {
        precondition(durationNanos >= 0, "duration must not be negative")
        self.startNanos = startNanos
        self.durationNanos = durationNanos
        self.fromDelayNanos = fromDelayNanos
        self.toDelayNanos = toDelayNanos
    }

    public var endNanos: Int64 {
        startNanos + durationNanos
    }

    /// Shortest ramp for a delay change of `deltaNanos` within `limits`, rounded up to a nanosecond.
    public static func minimumDurationNanos(deltaNanos: Int64, limits: TransitionLimits = .default) -> Int64 {
        guard deltaNanos != 0 else { return 0 }
        let magnitude = Double(deltaNanos.magnitude)
        let byRate = (15 * magnitude) / (8 * limits.maxRateDeviation)
        let byAcceleration = ((10 * 3.0.squareRoot() * (magnitude / 1e9)) / (3 * limits.maxRateAccelerationPerSecond))
            .squareRoot() * 1e9
        return Int64(max(byRate, byAcceleration).rounded(.up))
    }

    public func delayNanos(atNanos time: Int64) -> Int64 {
        if durationNanos == 0 || time >= endNanos { return toDelayNanos }
        if time <= startNanos { return fromDelayNanos }
        let v = Double(time - startNanos) / Double(durationNanos)
        let p = v * v * v * (10 + v * (-15 + 6 * v))
        return fromDelayNanos + Int64((Double(toDelayNanos - fromDelayNanos) * p).rounded())
    }

    /// Content played per unit of emission time, `1 − ḋ`: above 1 while the delay shrinks.
    public func contentRate(atNanos time: Int64) -> Double {
        if durationNanos == 0 || time <= startNanos || time >= endNanos { return 1 }
        let v = Double(time - startNanos) / Double(durationNanos)
        let slope = 30 * v * v * (1 - v) * (1 - v)
        return 1 - (Double(toDelayNanos - fromDelayNanos) / Double(durationNanos)) * slope
    }
}

/// The common delay a speaker executes: the current transition plus at most one queued target. A target
/// that arrives mid-ramp starts when the ramp ends, so the content cursor never jumps. See
/// `docs/PROTOCOL.md` §9.6.
public struct DelayTrajectory: Sendable, Equatable {
    public private(set) var current: DelayTransition
    public private(set) var queued: DelayTransition?

    /// Steady at `delayNanos`: a device that is not playing yet starts directly at its target.
    public init(delayNanos: Int64, atNanos time: Int64) {
        current = DelayTransition(startNanos: time, durationNanos: 0, fromDelayNanos: delayNanos, toDelayNanos: delayNanos)
    }

    /// Where the delay settles once every planned transition has run.
    public var targetDelayNanos: Int64 {
        (queued ?? current).toDelayNanos
    }

    public mutating func retarget(toDelayNanos target: Int64, atNanos time: Int64, limits: TransitionLimits = .default) {
        if let next = queued, time >= next.startNanos {
            current = next
            queued = nil
        }
        let from = current.toDelayNanos
        let inRamp = time < current.endNanos
        if target == from {
            if !inRamp {
                current = DelayTransition(startNanos: time, durationNanos: 0, fromDelayNanos: from, toDelayNanos: from)
            }
            queued = nil
            return
        }
        let next = DelayTransition(
            startNanos: inRamp ? current.endNanos : time,
            durationNanos: DelayTransition.minimumDurationNanos(deltaNanos: target - from, limits: limits),
            fromDelayNanos: from,
            toDelayNanos: target
        )
        if inRamp {
            queued = next
        } else {
            current = next
            queued = nil
        }
    }

    public func delayNanos(atNanos time: Int64) -> Int64 {
        segment(atNanos: time).delayNanos(atNanos: time)
    }

    public func contentRate(atNanos time: Int64) -> Double {
        segment(atNanos: time).contentRate(atNanos: time)
    }

    private func segment(atNanos time: Int64) -> DelayTransition {
        if let next = queued, time >= next.startNanos { return next }
        return current
    }
}

/// Output resampling that combines DAC drift with a delay transition. See `docs/PROTOCOL.md` §9.6.
public enum ResamplingRatio {
    /// Source frames read per output frame: `(f_src / f_out) · r / (1 + ρ)`.
    public static func sourceFramesPerOutputFrame(
        sourceSampleRate: Double,
        outputSampleRate: Double,
        contentRate: Double,
        dacDrift: Double
    ) -> Double {
        (sourceSampleRate / outputSampleRate) * contentRate / (1 + dacDrift)
    }

    /// DAC drift ρ: frames actually played over `elapsedNanos`, relative to the nominal sample rate.
    public static func dacDrift(outputFrames: Int64, nominalSampleRate: Double, elapsedNanos: Int64) -> Double {
        precondition(nominalSampleRate > 0 && elapsedNanos > 0, "rate and elapsed time must be positive")
        return Double(outputFrames) * 1e9 / (nominalSampleRate * Double(elapsedNanos)) - 1
    }

    /// Pitch change of plain resampling at `contentRate`, in cents.
    public static func pitchShiftCents(contentRate: Double) -> Double {
        1200 * log2(contentRate)
    }
}
