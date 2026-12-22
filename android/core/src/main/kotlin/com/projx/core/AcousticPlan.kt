package com.projx.core

import kotlin.math.abs
import kotlin.math.floor

/** Why a device refuses a plan entry. Serialize [wireName], the code of `docs/PROTOCOL.md` §9.5. */
enum class PlanRejection(val wireName: String) {
    BAD_PLAN("bad_plan"),
    STALE_VERSION("stale_version"),
    OUT_OF_WINDOW("out_of_window"),
    UNSUPPORTED_BAND("unsupported_band"),
    UNSAFE_GAIN("unsafe_gain"),
    BAND_DELAY("band_delay"),
    CHANNEL_MIX("channel_mix"),
}

/** Ranges of spatial-alignment message fields. See `docs/PROTOCOL.md` §9.3 and §9.5. */
object AcousticLimits {
    const val MAX_OBSERVATIONS = 32
    const val MAX_DELAY_MAGNITUDE_NANOS = 60_000_000_000L
    const val MAX_PROPAGATION_NANOS = 10_000_000_000L
    const val MAX_SIGMA_NANOS = 1_000_000_000L
    const val MAX_AGE_NANOS = 3_600_000_000_000L
    const val MAX_PEER_ID_LENGTH = 64

    /** Range of a report's band levels, dB SPL (`docs/PROTOCOL.md` §9.3). */
    const val MIN_BAND_LEVEL_DB = 0.0
    const val MAX_BAND_LEVEL_DB = 160.0

    /** Largest integer a JSON number carries exactly (2^53 − 1). */
    internal const val MAX_EXACT_INTEGER = 9_007_199_254_740_991L
}

/**
 * A lighter program a device can take instead of the full one (`docs/PROTOCOL.md` §10.7): with only
 * [bands] delivered, its delivery bound is shorter and its window starts at [minDelayNanos].
 */
data class BandLimitedWindow(
    val bands: List<Boolean>,
    val minDelayNanos: Long,
) {
    init {
        require(bands.size == FrequencyBands.COUNT) { "one flag per band" }
        require(bands.any { it }) { "at least one band" }
        require(minDelayNanos >= -AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS) { "delay within the wire range" }
    }
}

/** What a device can execute: its common-delay window, its bands, and its band-delay limit. */
data class SpeakerCapabilities(
    /** Common delays the device can execute, relative to the content epoch (causality and buffer). */
    val minDelayNanos: Long,
    val maxDelayNanos: Long,
    val supportedBands: List<Boolean>,
    val maxBandSpreadNanos: Long = 0,
    /** Its band-limited program, if it offers one: a subset of [supportedBands] and an earlier minimum. */
    val bandLimited: BandLimitedWindow? = null,
) {
    init {
        require(
            -AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS <= minDelayNanos && minDelayNanos <= maxDelayNanos &&
                maxDelayNanos <= AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS,
        ) { "delay window must be ordered and within the wire range" }
        require(supportedBands.size == FrequencyBands.COUNT) { "one flag per band" }
        require(maxBandSpreadNanos in 0..BandControls.MAXIMUM_SPREAD_NANOS) { "band spread out of range" }
        if (bandLimited != null) {
            require(bandLimited.minDelayNanos < minDelayNanos) { "a band-limited window starts earlier" }
            require(bandLimited.bands.zip(supportedBands).all { (limited, supported) -> !limited || supported }) {
                "band-limited bands are supported bands"
            }
        }
    }
}

/** One device's entry of a session plan. See `docs/PROTOCOL.md` §9.5. */
data class SpeakerPlan(
    val version: Long,
    val delayNanos: Long,
    val bands: BandControls,
    /** What to play of a stereo or surround program (§11.3); `null` plays the downmix. */
    val channelMix: ChannelMix? = null,
) {
    companion object {
        /** Decodes an untrusted `acoustic.plan` message; `null` when it is malformed (`bad_plan`). */
        fun parse(message: Any?): SpeakerPlan? {
            val fields = message as? Map<*, *> ?: return null
            val version = versionOf(fields) ?: return null
            val delay = jsonInteger(fields["delayNanos"]) ?: return null
            if (abs(delay) > AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS) return null
            val gainValues = fields["bandGainDb"] as? List<*> ?: return null
            val delayValues = fields["bandDelayNanos"] as? List<*> ?: return null
            if (gainValues.size != FrequencyBands.COUNT || delayValues.size != FrequencyBands.COUNT) return null

            val gains = gainValues.map { value -> if (value == null) null else jsonNumber(value) ?: return null }
            val delays = delayValues.map { value ->
                jsonInteger(value)?.takeIf { abs(it) <= AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS } ?: return null
            }
            val mix = if (fields.containsKey("channelGain") || fields.containsKey("channelDelayNanos")) {
                parseChannelMix(fields["channelGain"], fields["channelDelayNanos"]) ?: return null
            } else {
                null
            }
            return SpeakerPlan(version, delay, BandControls(gains, delays), mix)
        }

        private fun parseChannelMix(gains: Any?, delays: Any?): ChannelMix? {
            if (gains !is List<*> || delays !is List<*> || gains.size != delays.size) return null
            if (gains.size != ProgramLayout.STEREO.channelCount && gains.size != ProgramLayout.SURROUND.channelCount) return null
            return ChannelMix(
                gains.map { jsonNumber(it) ?: return null },
                delays.map { value ->
                    jsonInteger(value)?.takeIf { abs(it) <= AcousticLimits.MAX_DELAY_MAGNITUDE_NANOS } ?: return null
                },
            )
        }

        /** The plan version of a message, if readable, so even a malformed plan can be acknowledged. */
        internal fun versionOf(fields: Map<*, *>): Long? = jsonInteger(fields["version"])?.takeIf { it >= 1 }

        /** A JSON integer that a double represents exactly. Booleans are not numbers. */
        internal fun jsonInteger(value: Any?): Long? = when (value) {
            is Long, is Int, is Short, is Byte ->
                (value as Number).toLong().takeIf { it in -AcousticLimits.MAX_EXACT_INTEGER..AcousticLimits.MAX_EXACT_INTEGER }
            is Double, is Float -> {
                val double = value.toDouble()
                if (double.isFinite() && double == floor(double) && abs(double) <= AcousticLimits.MAX_EXACT_INTEGER.toDouble()) {
                    double.toLong()
                } else {
                    null
                }
            }
            else -> null
        }

        internal fun jsonNumber(value: Any?): Double? = (value as? Number)?.toDouble()?.takeIf { it.isFinite() }
    }
}

/** A device's answer to a plan entry; [rejection] is `null` when the plan was accepted. */
data class PlanAck(val version: Long, val rejection: PlanRejection?) {
    val accepted: Boolean
        get() = rejection == null

    /** The `acoustic.ack` message, without `v`, which [SpeakerSession] adds. */
    val message: Map<String, Any?>
        get() = buildMap {
            put("type", "acoustic.ack")
            put("version", version)
            put("accepted", accepted)
            rejection?.let { put("reason", it.wireName) }
        }
}

/** The plan to execute when accepted, and the acknowledgement to send (`null` when not even its version is readable). */
data class PlanDecision(val accepted: SpeakerPlan?, val ack: PlanAck?)

/** The device side of `docs/PROTOCOL.md` §9.5: a plan proposes, the device verifies before executing. */
object PlanAcceptance {
    /** The first check a well-formed plan fails on this device, or `null` to accept it. */
    fun evaluate(plan: SpeakerPlan, currentVersion: Long, capabilities: SpeakerCapabilities): PlanRejection? {
        if (plan.version <= currentVersion) return PlanRejection.STALE_VERSION
        if (plan.delayNanos > capabilities.maxDelayNanos ||
            (plan.delayNanos < capabilities.minDelayNanos && !fitsBandLimited(plan, capabilities))
        ) {
            return PlanRejection.OUT_OF_WINDOW
        }
        plan.bands.violation(capabilities.supportedBands, capabilities.maxBandSpreadNanos)?.let { return it }
        return if (plan.channelMix?.isSafe == false) PlanRejection.CHANNEL_MIX else null
    }

    /**
     * A plan earlier than the full window fits the band-limited one: at or after its minimum, with every
     * band outside its bands muted (that program does not carry them).
     */
    internal fun fitsBandLimited(plan: SpeakerPlan, capabilities: SpeakerCapabilities): Boolean {
        val limited = capabilities.bandLimited ?: return false
        if (plan.delayNanos < limited.minDelayNanos) return false
        return limited.bands.zip(plan.bands.gainsDb).all { (band, gain) -> band || gain == null }
    }

    /** Handles an untrusted `acoustic.plan` message. */
    fun decide(message: Any?, currentVersion: Long, capabilities: SpeakerCapabilities): PlanDecision {
        val plan = SpeakerPlan.parse(message)
        if (plan == null) {
            val version = (message as? Map<*, *>)?.let { SpeakerPlan.versionOf(it) }
            return PlanDecision(null, version?.let { PlanAck(it, PlanRejection.BAD_PLAN) })
        }
        val rejection = evaluate(plan, currentVersion, capabilities)
        return PlanDecision(if (rejection == null) plan else null, PlanAck(plan.version, rejection))
    }
}

/**
 * The first reliable arrival of [peerId]'s probe at this device's microphone, in one band, as a
 * propagation time after clock and latency compensation. See `docs/PROTOCOL.md` §9.3.
 */
data class ArrivalObservation(
    val peerId: String,
    val band: Int,
    val propagationNanos: Long,
    /** One standard deviation. */
    val sigmaNanos: Long,
    /** Time since the measurement, on this device's clock. */
    val ageNanos: Long,
    /** Acoustic relevance and listening priority, 0 to 1. */
    val relevance: Double,
) {
    init {
        require(peerId.isNotEmpty() && peerId.length <= AcousticLimits.MAX_PEER_ID_LENGTH) { "peer id length" }
        require(band in 0 until FrequencyBands.COUNT) { "band index" }
        require(propagationNanos in 0..AcousticLimits.MAX_PROPAGATION_NANOS) { "propagation range" }
        require(sigmaNanos in 0..AcousticLimits.MAX_SIGMA_NANOS) { "sigma range" }
        require(ageNanos in 0..AcousticLimits.MAX_AGE_NANOS) { "age range" }
        require(relevance >= 0 && relevance <= 1) { "relevance range" }
    }
}

/**
 * A device's derived timing measurements and capabilities for the planner. Carries no audio,
 * coordinates, or maps. See `docs/PROTOCOL.md` §9.3.
 */
data class AcousticReport(
    val capabilities: SpeakerCapabilities,
    val observations: List<ArrivalObservation>,
    /**
     * The device listened for the host's program at its microphone and found it under its noise: the host
     * is inaudible here, not merely unmeasured, so the planner may relay it (P2P §57.2). Sent only when true.
     */
    val hostInaudible: Boolean = false,
    /**
     * Per band, the level (dB SPL) at this device's listening point of the loudest contributor it observed
     * there (the level its observations' relevance is relative to), for the program at an equal level in
     * every band, at the members' set volumes and neutral band gains; null where it observed nothing. Lets
     * the planner regulate levels per band (`docs/PROTOCOL.md` §9.4 step 10). Sent only when given.
     */
    val bandLevelDb: List<Double?>? = null,
    /**
     * Arrivals from the two sides of the stage (§11.2). Sent only when given; it says this device can play a
     * channel mix.
     */
    val hostSides: HostSides? = null,
) {
    init {
        require(observations.size <= AcousticLimits.MAX_OBSERVATIONS) { "too many observations" }
        require(observations.map { it.band to it.peerId }.toSet().size == observations.size) {
            "at most one observation per peer and band"
        }
        if (bandLevelDb != null) {
            require(bandLevelDb.size == FrequencyBands.COUNT) { "one level per band" }
            require(bandLevelDb.all { it == null || it in AcousticLimits.MIN_BAND_LEVEL_DB..AcousticLimits.MAX_BAND_LEVEL_DB }) { "band level range" }
        }
    }

    /** The `acoustic.report` message, without `v`, which [SpeakerSession] adds. */
    val message: Map<String, Any?>
        get() = mapOf(
            "type" to "acoustic.report",
            "delayWindow" to mapOf("minNanos" to capabilities.minDelayNanos, "maxNanos" to capabilities.maxDelayNanos),
            "bands" to capabilities.supportedBands,
            "maxBandSpreadNanos" to capabilities.maxBandSpreadNanos,
            "observations" to observations.map {
                mapOf(
                    "peerId" to it.peerId,
                    "band" to it.band,
                    "propagationNanos" to it.propagationNanos,
                    "sigmaNanos" to it.sigmaNanos,
                    "ageNanos" to it.ageNanos,
                    "relevance" to it.relevance,
                )
            },
        ) + (if (hostInaudible) mapOf("hostInaudible" to true) else emptyMap()) +
            (if (bandLevelDb != null) mapOf("bandLevelDb" to bandLevelDb) else emptyMap()) +
            (
                hostSides?.let {
                    mapOf(
                        "hostSides" to mapOf(
                            "leftNanos" to it.leftNanos, "rightNanos" to it.rightNanos, "sigmaNanos" to it.sigmaNanos,
                        ),
                    )
                } ?: emptyMap()
            ) +
            (
                capabilities.bandLimited?.let {
                    mapOf("bandLimited" to mapOf("bands" to it.bands, "minNanos" to it.minDelayNanos))
                } ?: emptyMap()
            )
}
