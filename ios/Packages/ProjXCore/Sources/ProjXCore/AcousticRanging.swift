import Foundation

/// On-device estimators for probe detections (PROTOCOL §7).
public enum AcousticRanging {
    public static let minimumLocationGateMeters = 15.0
    public static let locationSigmaMultiplier = 4.0
    public static let selfLatencyAgreementNanos: Int64 = 20_000_000

    /// Each pair of receive timestamps uses its own device's monotonic clock.
    /// Use for reciprocal paths with each microphone at its own loudspeaker.
    public static func twoWayPropagationNanos(
        aHearsANanos: Int64,
        aHearsBNanos: Int64,
        bHearsBNanos: Int64,
        bHearsANanos: Int64,
        selfAMeters: Double,
        selfBMeters: Double,
        speedOfSound: Double
    ) -> Int64? {
        guard isDistance(selfAMeters), isDistance(selfBMeters), isSpeed(speedOfSound),
              let roundTrip = differenceOfSums(aHearsBNanos, bHearsANanos, minus: aHearsANanos, bHearsBNanos)
        else { return nil }
        let correction = (selfAMeters / speedOfSound) * 500_000_000 + (selfBMeters / speedOfSound) * 500_000_000
        return roundedNonnegativeNanos(integer: roundTrip / 2, adjustment: correction + Double(roundTrip % 2) / 2)
    }

    /// Uses the reference clock for the PA or another route whose microphone is remote.
    public static func oneWayPropagationNanos(
        arrivalLocalNanos: Int64,
        emissionReferenceNanos: Int64,
        clock: ClockEstimate?
    ) -> Int64? {
        guard let clock,
              let delay = differenceOfSums(arrivalLocalNanos, clock.offsetNanos, minus: emissionReferenceNanos),
              delay >= 0
        else { return nil }
        return delay
    }

    public static func selfLatencyNanos(
        arrivalLocalNanos: Int64,
        commandLocalNanos: Int64,
        selfMeters: Double,
        speedOfSound: Double
    ) -> Int64? {
        let (elapsed, overflow) = arrivalLocalNanos.subtractingReportingOverflow(commandLocalNanos)
        guard !overflow, elapsed >= 0, isDistance(selfMeters), isSpeed(speedOfSound) else { return nil }
        return roundedNonnegativeNanos(integer: elapsed, adjustment: -(selfMeters / speedOfSound) * 1_000_000_000)
    }

    public static func distanceMeters(propagationNanos: Int64, speedOfSound: Double) -> Double? {
        guard propagationNanos >= 0, isSpeed(speedOfSound) else { return nil }
        let distance = Double(propagationNanos) / 1_000_000_000 * speedOfSound
        return distance.isFinite ? distance : nil
    }

    public static func passesLocationGate(
        acousticDistanceMeters: Double,
        coarseDistanceMeters: Double,
        combinedSigmaMeters: Double
    ) -> Bool {
        guard isDistance(acousticDistanceMeters), isDistance(coarseDistanceMeters),
              isDistance(combinedSigmaMeters) else { return false }
        let tolerance = max(minimumLocationGateMeters, locationSigmaMultiplier * combinedSigmaMeters)
        return abs(acousticDistanceMeters - coarseDistanceMeters) <= tolerance
    }

    public static func selectOutputLatencyNanos(announceNanos: Int64?, outputCheckNanos: Int64?) -> Int64? {
        let announce = announceNanos.flatMap { $0 >= 0 ? $0 : nil }
        let checked = outputCheckNanos.flatMap { $0 >= 0 ? $0 : nil }
        guard let announce, let checked else { return announce ?? checked }
        return abs(announce - checked) > selfLatencyAgreementNanos ? checked : announce
    }

    private static func isDistance(_ value: Double) -> Bool {
        value.isFinite && value >= 0
    }

    private static func isSpeed(_ value: Double) -> Bool {
        value.isFinite && value > 0
    }

    /// Keep the timestamp arithmetic in integers so even a large elapsed instant retains its low bits.
    private static func roundedNonnegativeNanos(integer: Int64, adjustment: Double) -> Int64? {
        let floor = adjustment.rounded(.down)
        guard let whole = Int64(exactly: floor) else { return nil }
        let (base, overflow) = integer.addingReportingOverflow(whole)
        guard !overflow, base >= 0 else { return nil }
        let (rounded, roundingOverflow) = base.addingReportingOverflow(adjustment - floor >= 0.5 ? 1 : 0)
        return roundingOverflow ? nil : rounded
    }
}
