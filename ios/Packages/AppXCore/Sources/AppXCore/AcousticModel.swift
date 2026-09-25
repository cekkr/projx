import Foundation

/// Physical model of sound propagation in air. See `docs/PROTOCOL.md` §3.
public enum AcousticModel {
    /// Temperature assumed when the user has not provided one.
    public static let referenceTemperatureCelsius = 20.0

    static let speedAtZeroCelsius = 331.3
    static let zeroCelsiusInKelvin = 273.15

    /// Speed of sound in dry air, in metres per second.
    public static func speedOfSound(temperatureCelsius: Double) -> Double {
        precondition(temperatureCelsius > -zeroCelsiusInKelvin, "temperature must be above absolute zero")
        return speedAtZeroCelsius * (1 + temperatureCelsius / zeroCelsiusInKelvin).squareRoot()
    }

    /// Time for sound to travel `distanceMeters`, in seconds.
    public static func propagationDelaySeconds(
        distanceMeters: Double,
        temperatureCelsius: Double = referenceTemperatureCelsius
    ) -> Double {
        precondition(distanceMeters.isFinite && distanceMeters >= 0, "distance must be finite and non-negative")
        return distanceMeters / speedOfSound(temperatureCelsius: temperatureCelsius)
    }
}
