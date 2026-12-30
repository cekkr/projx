/// Availability measured over finalized frames, before output and decoder latency.
public struct DeliveryBound: Sendable, Equatable {
    public let frameCount: Int
    public let missingFrameCount: Int
    public let availabilityNanos: Int64?

    /// Minimum delay to advertise. A value equal to the 3 s maximum leaves no playable window.
    public func minimumDelayNanos(
        outputLatencyNanos: Int64,
        decodeNanos: Int64,
        paOutputLatencyNanos: Int64
    ) -> Int64 {
        let maximum = DeliveryWindowEstimator.maxDelayNanos
        guard let availabilityNanos, outputLatencyNanos >= 0, decodeNanos >= 0, paOutputLatencyNanos >= 0 else {
            return maximum
        }

        // Apply the PA's latency credit first. The remaining terms can only increase the minimum.
        var delay = availabilityNanos - paOutputLatencyNanos
        for latency in [DeliveryWindowEstimator.marginNanos, outputLatencyNanos, decodeNanos] {
            if delay >= maximum - latency { return maximum }
            delay += latency
        }
        return max(0, delay)
    }
}

/// A rolling 30 s measurement for a stream of 10 ms frames. Use from the receiver's control path.
public struct DeliveryWindowEstimator: Sendable {
    public static let frameDurationNanos: Int64 = 10_000_000
    public static let windowFrameCount = Int(30_000_000_000 / frameDurationNanos)
    public static let marginNanos: Int64 = 20_000_000
    public static let maxDelayNanos: Int64 = 3_000_000_000

    private var frames = [Int64](repeating: -1, count: windowFrameCount)
    private var lastSequence: Int64?
    private var nextIndex = 0
    private var frameCount = 0
    private var missingFrameCount = 0

    public init() {}

    /// Finalizes the next expected sequence slot. Supply nil for a confirmed missing frame.
    /// Invalid samples, duplicate slots and gaps leave the window unchanged.
    @discardableResult
    public mutating func finalizeFrame(sequence: Int64, availabilityNanos: Int64?) -> Bool {
        guard sequence >= 0, availabilityNanos.map({ $0 >= 0 }) ?? true else { return false }
        if let lastSequence, (lastSequence == .max || sequence != lastSequence + 1) { return false }

        if frameCount < Self.windowFrameCount {
            frameCount += 1
        } else if frames[nextIndex] < 0 {
            missingFrameCount -= 1
        }
        frames[nextIndex] = availabilityNanos ?? -1
        if availabilityNanos == nil { missingFrameCount += 1 }
        nextIndex = (nextIndex + 1) % Self.windowFrameCount
        lastSequence = sequence
        return true
    }

    /// Finalizes a received slot using the first arrival and the clock estimate valid at receipt.
    /// Invalid timing leaves the slot open for a valid observation or explicit loss.
    @discardableResult
    public mutating func finalizeReceivedFrame(
        sequence: Int64,
        captureReferenceNanos: Int64,
        arrivalLocalNanos: Int64,
        clock: ClockEstimate?
    ) -> Bool {
        guard let availability = Self.availabilityNanos(
            captureReferenceNanos: captureReferenceNanos, arrivalLocalNanos: arrivalLocalNanos, clock: clock
        ) else { return false }
        return finalizeFrame(sequence: sequence, availabilityNanos: availability)
    }

    static func availabilityNanos(captureReferenceNanos: Int64, arrivalLocalNanos: Int64, clock: ClockEstimate?) -> Int64? {
        guard let clock, let availability = differenceOfSums(arrivalLocalNanos, clock.offsetNanos, minus: captureReferenceNanos),
              availability >= 0 else { return nil }
        return availability
    }

    /// Whether at most 5 % of the window's frames were missing or came later than this.
    public func isReliable(withinNanos limit: Int64) -> Bool {
        frameCount > 0 && frames.prefix(frameCount).count { $0 < 0 || $0 > limit } * 20 <= frameCount
    }

    /// Queries the current window. Call when preparing reports, outside the audio callback.
    public func estimate() -> DeliveryBound {
        var availabilityNanos: Int64?
        if frameCount > 0 && missingFrameCount * 20 <= frameCount {
            let arrived = frameCount - missingFrameCount
            let rank = min(arrived - 1, arrived * 995 / 1_000)
            availabilityNanos = frames.prefix(frameCount).sorted()[missingFrameCount + rank]
        }
        return DeliveryBound(frameCount: frameCount, missingFrameCount: missingFrameCount, availabilityNanos: availabilityNanos)
    }
}
