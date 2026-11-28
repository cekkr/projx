package com.projx.core

/** The six frequency bands of spatial alignment. See `docs/PROTOCOL.md` §9.2. */
object FrequencyBands {
    const val COUNT = 6

    /** Band `b` covers `[EDGES_HZ[b], EDGES_HZ[b + 1])`; the last band includes its upper edge. */
    val EDGES_HZ: List<Double> = listOf(40.0, 120.0, 300.0, 800.0, 2_000.0, 5_000.0, 16_000.0)

    /** The band containing [frequencyHz], or `null` outside 40 Hz to 16 kHz. */
    fun bandIndex(frequencyHz: Double): Int? {
        if (!(frequencyHz >= EDGES_HZ[0]) || frequencyHz > EDGES_HZ[COUNT]) return null
        return (0 until COUNT).firstOrNull { frequencyHz < EDGES_HZ[it + 1] } ?: (COUNT - 1)
    }
}

/**
 * Per-band level and timing controls of one speaker. See `docs/PROTOCOL.md` §9.2.
 *
 * A band is active when the device supports it and its gain is not `null`.
 */
data class BandControls(
    /** Gain per band in dB; `null` mutes the band. */
    val gainsDb: List<Double?>,
    /** Band corrections ε in nanoseconds; zero for inactive bands. */
    val delaysNanos: List<Long>,
) {
    init {
        require(gainsDb.size == FrequencyBands.COUNT && delaysNanos.size == FrequencyBands.COUNT) {
            "one gain and one delay per band"
        }
    }

    /**
     * Largest difference of `residual + correction` between any two active bands (0 with fewer than two).
     *
     * @param chainResidualNanos The device's calibrated residual delay per band.
     */
    fun spreadNanos(supportedBands: List<Boolean>, chainResidualNanos: List<Long> = ZERO_RESIDUALS): Long {
        require(supportedBands.size == FrequencyBands.COUNT) { "one flag per band" }
        val effective = (0 until FrequencyBands.COUNT)
            .filter { supportedBands[it] && gainsDb[it] != null }
            .map { chainResidualNanos[it] + delaysNanos[it] }
        val min = effective.minOrNull() ?: return 0
        return effective.max() - min
    }

    /**
     * The first §9.2 rule these controls break on a device with these capabilities, or `null`.
     * Checks, in order: [PlanRejection.UNSUPPORTED_BAND], [PlanRejection.UNSAFE_GAIN], [PlanRejection.BAND_DELAY].
     */
    fun violation(
        supportedBands: List<Boolean>,
        maxSpreadNanos: Long,
        chainResidualNanos: List<Long> = ZERO_RESIDUALS,
    ): PlanRejection? {
        require(supportedBands.size == FrequencyBands.COUNT) { "one flag per band" }
        for (band in 0 until FrequencyBands.COUNT) {
            if (!supportedBands[band] && gainsDb[band] != null) return PlanRejection.UNSUPPORTED_BAND
        }
        for (gain in gainsDb) {
            if (gain != null && !(gain >= MINIMUM_GAIN_DB && gain <= MAXIMUM_GAIN_DB)) return PlanRejection.UNSAFE_GAIN
        }
        var minActiveDelay: Long? = null
        for (band in 0 until FrequencyBands.COUNT) {
            val active = supportedBands[band] && gainsDb[band] != null
            val delay = delaysNanos[band]
            if (if (active) delay < 0 else delay != 0L) return PlanRejection.BAND_DELAY
            if (active) minActiveDelay = minOf(minActiveDelay ?: delay, delay)
        }
        if (minActiveDelay != null && minActiveDelay != 0L) return PlanRejection.BAND_DELAY
        val limit = minOf(maxSpreadNanos, MAXIMUM_SPREAD_NANOS)
        return if (spreadNanos(supportedBands, chainResidualNanos) > limit) PlanRejection.BAND_DELAY else null
    }

    companion object {
        /** Gains never rise above the level the user set (hearing safety). */
        const val MAXIMUM_GAIN_DB = 0.0
        const val MINIMUM_GAIN_DB = -24.0

        /** Trial cap on the spread of band delays; not a validated perceptual threshold. */
        const val MAXIMUM_SPREAD_NANOS = 3_000_000L

        val ZERO_RESIDUALS: List<Long> = List(FrequencyBands.COUNT) { 0L }

        /** 0 dB on supported bands, muted elsewhere, no band corrections. */
        fun neutral(supportedBands: List<Boolean>): BandControls {
            require(supportedBands.size == FrequencyBands.COUNT) { "one flag per band" }
            return BandControls(supportedBands.map { if (it) 0.0 else null }, List(FrequencyBands.COUNT) { 0L })
        }
    }
}
