import Foundation

/// Source of monotonic time in nanoseconds on the local device.
///
/// Scheduling code depends on this protocol instead of reading the system clock directly so tests can
/// inject deterministic time.
public protocol MonotonicClock: Sendable {
    func nowNanos() -> Int64
}

/// Monotonic clock with the same time base as `mach_absolute_time` and `AVAudioTime.hostTime`.
///
/// It does not advance while the device sleeps, so clock synchronization must be repeated after a wake.
public struct HostTimeClock: MonotonicClock {
    public init() {}

    public func nowNanos() -> Int64 {
        Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))
    }
}
