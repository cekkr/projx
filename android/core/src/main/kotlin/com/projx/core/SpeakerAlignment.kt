package com.projx.core

import kotlin.math.log10
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToLong

/** Where a speaker is, relative to the listening reference point. */
data class SpeakerPlacement(
    val id: String,
    /** Distance from the speaker to the listening reference point, in metres. */
    val distanceMeters: Double,
)

/** Delay and level a speaker applies so every speaker arrives aligned at the listening reference point. */
data class SpeakerCompensation(
    val id: String,
    /** Extra delay added before rendering, in nanoseconds. Zero for the farthest speaker. */
    val delayNanos: Long,
    /** Level adjustment in decibels. Never positive; zero for the farthest speaker. */
    val gainDb: Double,
) {
    val linearGain: Double
        get() = 10.0.pow(gainDb / 20)
}

/** Computes per-speaker delay and gain from speaker distances. See `docs/PROTOCOL.md` §3. */
object SpeakerAlignment {
    /** Distances below this are treated as this value for level calculation, avoiding infinite attenuation. */
    const val MINIMUM_DISTANCE_METERS = 0.5

    /** Lowest gain applied to a near speaker. */
    const val MINIMUM_GAIN_DB = -24.0

    fun compensate(
        placements: List<SpeakerPlacement>,
        temperatureCelsius: Double = AcousticModel.REFERENCE_TEMPERATURE_CELSIUS,
    ): List<SpeakerCompensation> {
        for (placement in placements) {
            require(placement.distanceMeters.isFinite() && placement.distanceMeters >= 0) {
                "distance must be finite and non-negative"
            }
        }
        val farthest = placements.maxOfOrNull { it.distanceMeters } ?: return emptyList()

        val speed = AcousticModel.speedOfSound(temperatureCelsius)
        val levelReference = max(farthest, MINIMUM_DISTANCE_METERS)

        return placements.map { placement ->
            val delaySeconds = (farthest - placement.distanceMeters) / speed
            val levelDistance = max(placement.distanceMeters, MINIMUM_DISTANCE_METERS)
            val gainDb = max(20 * log10(levelDistance / levelReference), MINIMUM_GAIN_DB)
            SpeakerCompensation(
                id = placement.id,
                delayNanos = (delaySeconds * 1_000_000_000).roundToLong(),
                gainDb = gainDb,
            )
        }
    }
}
