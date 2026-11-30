package com.projx.core

import kotlin.math.abs
import kotlin.math.floor

/** On-device estimators for probe detections (PROTOCOL §7). */
object AcousticRanging {
    const val MINIMUM_LOCATION_GATE_METERS = 15.0
    const val LOCATION_SIGMA_MULTIPLIER = 4.0
    const val SELF_LATENCY_AGREEMENT_NANOS = 20_000_000L

    /**
     * Each pair of receive timestamps uses its own device's monotonic clock.
     * Use for reciprocal paths with each microphone at its own loudspeaker.
     */
    fun twoWayPropagationNanos(
        aHearsANanos: Long,
        aHearsBNanos: Long,
        bHearsBNanos: Long,
        bHearsANanos: Long,
        selfAMeters: Double,
        selfBMeters: Double,
        speedOfSound: Double,
    ): Long? {
        if (!isDistance(selfAMeters) || !isDistance(selfBMeters) || !isSpeed(speedOfSound)) return null
        val roundTrip = differenceOfSums(aHearsBNanos, bHearsANanos, aHearsANanos, bHearsBNanos) ?: return null
        val correction = (selfAMeters / speedOfSound) * 500_000_000 + (selfBMeters / speedOfSound) * 500_000_000
        return roundedNonnegativeNanos(roundTrip / 2, correction + (roundTrip % 2) / 2.0)
    }

    /** Uses the reference clock for the PA or another route whose microphone is remote. */
    fun oneWayPropagationNanos(arrivalLocalNanos: Long, emissionReferenceNanos: Long, clock: ClockEstimate?): Long? {
        if (clock == null) return null
        return differenceOfSums(arrivalLocalNanos, clock.offsetNanos, emissionReferenceNanos)?.takeIf { it >= 0 }
    }

    fun selfLatencyNanos(arrivalLocalNanos: Long, commandLocalNanos: Long, selfMeters: Double, speedOfSound: Double): Long? {
        if (!isDistance(selfMeters) || !isSpeed(speedOfSound)) return null
        val elapsed = differenceOfSums(arrivalLocalNanos, 0, commandLocalNanos) ?: return null
        if (elapsed < 0) return null
        return roundedNonnegativeNanos(elapsed, -(selfMeters / speedOfSound) * 1_000_000_000)
    }

    fun distanceMeters(propagationNanos: Long, speedOfSound: Double): Double? {
        if (propagationNanos < 0 || !isSpeed(speedOfSound)) return null
        return (propagationNanos.toDouble() / 1_000_000_000 * speedOfSound).takeIf { it.isFinite() }
    }

    fun passesLocationGate(acousticDistanceMeters: Double, coarseDistanceMeters: Double, combinedSigmaMeters: Double): Boolean {
        if (!isDistance(acousticDistanceMeters) || !isDistance(coarseDistanceMeters) || !isDistance(combinedSigmaMeters)) return false
        val tolerance = maxOf(MINIMUM_LOCATION_GATE_METERS, LOCATION_SIGMA_MULTIPLIER * combinedSigmaMeters)
        return abs(acousticDistanceMeters - coarseDistanceMeters) <= tolerance
    }

    fun selectOutputLatencyNanos(announceNanos: Long?, outputCheckNanos: Long?): Long? {
        val announce = announceNanos?.takeIf { it >= 0 }
        val checked = outputCheckNanos?.takeIf { it >= 0 }
        if (announce == null || checked == null) return announce ?: checked
        return if (abs(announce - checked) > SELF_LATENCY_AGREEMENT_NANOS) checked else announce
    }

    private fun isDistance(value: Double): Boolean = value.isFinite() && value >= 0
    private fun isSpeed(value: Double): Boolean = value.isFinite() && value > 0

    /** Keep the timestamp arithmetic in integers so even a large elapsed instant retains its low bits. */
    private fun roundedNonnegativeNanos(integer: Long, adjustment: Double): Long? {
        val whole = floor(adjustment)
        val lowerBound = Long.MIN_VALUE.toDouble()
        if (!whole.isFinite() || whole < lowerBound || whole >= -lowerBound) return null
        val base = differenceOfSums(integer, whole.toLong(), 0) ?: return null
        if (base < 0) return null
        val roundUp = if (adjustment - whole >= 0.5) 1L else 0L
        return differenceOfSums(base, roundUp, 0)
    }
}
