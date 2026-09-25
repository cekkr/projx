import Foundation

/// Where a speaker is, relative to the listening reference point.
public struct SpeakerPlacement: Sendable, Equatable, Identifiable {
    public let id: String
    /// Distance from the speaker to the listening reference point, in metres.
    public let distanceMeters: Double

    public init(id: String, distanceMeters: Double) {
        self.id = id
        self.distanceMeters = distanceMeters
    }
}

/// Delay and level a speaker applies so every speaker arrives aligned at the listening reference point.
public struct SpeakerCompensation: Sendable, Equatable, Identifiable {
    public let id: String
    /// Extra delay added before rendering, in nanoseconds. Zero for the farthest speaker.
    public let delayNanos: Int64
    /// Level adjustment in decibels. Never positive; zero for the farthest speaker.
    public let gainDb: Double

    public init(id: String, delayNanos: Int64, gainDb: Double) {
        self.id = id
        self.delayNanos = delayNanos
        self.gainDb = gainDb
    }

    public var linearGain: Double {
        pow(10, gainDb / 20)
    }
}

/// Computes per-speaker delay and gain from speaker distances. See `docs/PROTOCOL.md` §3.
public enum SpeakerAlignment {
    /// Distances below this are treated as this value for level calculation, avoiding infinite attenuation.
    public static let minimumDistanceMeters = 0.5
    /// Lowest gain applied to a near speaker.
    public static let minimumGainDb = -24.0

    public static func compensate(
        _ placements: [SpeakerPlacement],
        temperatureCelsius: Double = AcousticModel.referenceTemperatureCelsius
    ) -> [SpeakerCompensation] {
        for placement in placements {
            precondition(
                placement.distanceMeters.isFinite && placement.distanceMeters >= 0,
                "distance must be finite and non-negative"
            )
        }
        guard let farthest = placements.map(\.distanceMeters).max() else { return [] }

        let speed = AcousticModel.speedOfSound(temperatureCelsius: temperatureCelsius)
        let levelReference = max(farthest, minimumDistanceMeters)

        return placements.map { placement in
            let delaySeconds = (farthest - placement.distanceMeters) / speed
            let levelDistance = max(placement.distanceMeters, minimumDistanceMeters)
            let gainDb = max(20 * log10(levelDistance / levelReference), minimumGainDb)
            return SpeakerCompensation(
                id: placement.id,
                delayNanos: Int64((delaySeconds * 1_000_000_000).rounded()),
                gainDb: gainDb
            )
        }
    }
}
