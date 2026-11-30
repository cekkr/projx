/// One NTP-style request/reply exchange between a speaker and the host. All values are nanoseconds.
///
/// `clientSend` and `clientReceive` are read from the speaker's local clock; `hostReceive` and `hostSend`
/// from the host clock. See `docs/PROTOCOL.md` §2.
public struct ClockSample: Sendable, Equatable {
    public let clientSend: Int64
    public let hostReceive: Int64
    public let hostSend: Int64
    public let clientReceive: Int64

    public init(clientSend: Int64, hostReceive: Int64, hostSend: Int64, clientReceive: Int64) {
        self.clientSend = clientSend
        self.hostReceive = hostReceive
        self.hostSend = hostSend
        self.clientReceive = clientReceive
    }

    /// Host clock minus local clock, assuming symmetric network paths.
    public var offsetNanos: Int64 {
        let outbound = hostReceive - clientSend
        let inbound = hostSend - clientReceive
        if (outbound < 0) != (inbound < 0) {
            return (outbound + inbound) / 2
        }
        return outbound / 2 + inbound / 2 + (outbound % 2 + inbound % 2) / 2
    }

    /// Network time spent in flight, excluding the host's processing time.
    public var roundTripNanos: Int64 {
        (clientReceive - clientSend) - (hostSend - hostReceive)
    }

    fileprivate var isValid: Bool {
        guard clientReceive >= clientSend, hostSend >= hostReceive else { return false }
        let (elapsed, elapsedOverflow) = clientReceive.subtractingReportingOverflow(clientSend)
        let (processing, processingOverflow) = hostSend.subtractingReportingOverflow(hostReceive)
        return !elapsedOverflow && !processingOverflow && elapsed >= processing
            && !hostReceive.subtractingReportingOverflow(clientSend).overflow
            && !hostSend.subtractingReportingOverflow(clientReceive).overflow
    }
}

/// Offset between the host clock and the local clock, with its error bound.
public struct ClockEstimate: Sendable, Equatable {
    /// Host clock minus local clock.
    public let offsetNanos: Int64
    /// Upper bound of the offset error: half of the round trip of the sample that produced it.
    public let uncertaintyNanos: Int64

    public init(offsetNanos: Int64, uncertaintyNanos: Int64) {
        self.offsetNanos = offsetNanos
        self.uncertaintyNanos = uncertaintyNanos
    }

    public func hostToLocal(_ hostNanos: Int64) -> Int64 {
        hostNanos - offsetNanos
    }

    public func localToHost(_ localNanos: Int64) -> Int64 {
        localNanos + offsetNanos
    }
}

/// Computes (a + b) − (c + d) exactly, including cancellation across signed 64-bit boundaries.
func differenceOfSums(_ a: Int64, _ b: Int64, minus c: Int64, _ d: Int64 = 0) -> Int64? {
    // Split into two 32-bit parts so all intermediate sums fit.
    let mask: Int64 = 0xffff_ffff
    let low = (a & mask) + (b & mask) - (c & mask) - (d & mask)
    let high = (a >> 32) + (b >> 32) - (c >> 32) - (d >> 32) + (low >> 32)
    guard Int32(exactly: high) != nil else { return nil }
    return (high << 32) | (low & mask)
}

/// Keeps a sliding window of clock samples and estimates the host offset from the least-delayed one.
///
/// The sample with the smallest round trip has the least queuing delay and therefore the smallest possible
/// asymmetry error, so it is preferred over an average.
public struct ClockSyncEstimator: Sendable {
    public static let defaultWindowSize = 32

    public let windowSize: Int
    public private(set) var samples: [ClockSample] = []

    public init(windowSize: Int = ClockSyncEstimator.defaultWindowSize) {
        precondition(windowSize > 0, "windowSize must be positive")
        self.windowSize = windowSize
    }

    /// Adds a sample to the window. Returns `false` and discards the sample when its timestamps are
    /// physically impossible.
    @discardableResult
    public mutating func add(_ sample: ClockSample) -> Bool {
        guard sample.isValid else { return false }

        samples.append(sample)
        if samples.count > windowSize {
            samples.removeFirst(samples.count - windowSize)
        }
        return true
    }

    /// The accepted sample with the smallest round trip; the earliest one wins ties.
    public var bestSample: ClockSample? {
        samples.min { $0.roundTripNanos < $1.roundTripNanos }
    }

    public var estimate: ClockEstimate? {
        bestSample.map { ClockEstimate(offsetNanos: $0.offsetNanos, uncertaintyNanos: $0.roundTripNanos / 2) }
    }
}
