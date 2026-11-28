package com.projx.core

import kotlin.math.sqrt

/** Physical model of sound propagation in air. See `docs/PROTOCOL.md` §3. */
object AcousticModel {
    /** Temperature assumed when the user has not provided one. */
    const val REFERENCE_TEMPERATURE_CELSIUS = 20.0

    internal const val SPEED_AT_ZERO_CELSIUS = 331.3
    internal const val ZERO_CELSIUS_IN_KELVIN = 273.15

    /** Speed of sound in dry air, in metres per second. */
    fun speedOfSound(temperatureCelsius: Double): Double {
        require(temperatureCelsius > -ZERO_CELSIUS_IN_KELVIN) { "temperature must be above absolute zero" }
        return SPEED_AT_ZERO_CELSIUS * sqrt(1 + temperatureCelsius / ZERO_CELSIUS_IN_KELVIN)
    }

    /** Time for sound to travel [distanceMeters], in seconds. */
    fun propagationDelaySeconds(
        distanceMeters: Double,
        temperatureCelsius: Double = REFERENCE_TEMPERATURE_CELSIUS,
    ): Double {
        require(distanceMeters.isFinite() && distanceMeters >= 0) { "distance must be finite and non-negative" }
        return distanceMeters / speedOfSound(temperatureCelsius)
    }
}
