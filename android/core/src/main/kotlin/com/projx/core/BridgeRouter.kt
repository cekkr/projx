package com.projx.core

/** Result of one web UI bridge call. See `docs/BRIDGE.md` §2. */
sealed interface BridgeResponse {
    data class Success(val result: Map<String, Any?>) : BridgeResponse

    data class Failure(val code: String, val message: String) : BridgeResponse

    /** The JSON-ready response envelope. */
    fun toEnvelope(): Map<String, Any?> = when (this) {
        is Success -> mapOf("ok" to true, "result" to result)
        is Failure -> mapOf("ok" to false, "error" to mapOf("code" to code, "message" to message))
    }
}

/**
 * Dispatches web UI bridge requests to the core. See `docs/BRIDGE.md` §3.
 *
 * Requests are untrusted: every parameter is validated here, so no request can reach a `require` in
 * [AcousticModel] or [SpeakerAlignment].
 */
class BridgeRouter(private val platform: String, private val appVersion: String) {

    /** Handles a decoded request envelope (`{ method, params }`; any extra keys such as `id` are ignored). */
    fun handle(request: Any?): BridgeResponse {
        val envelope = request as? Map<*, *> ?: return badRequest("request must be an object")
        val method = envelope["method"] as? String ?: return badRequest("method must be a string")
        val params = when (val value = envelope["params"]) {
            null -> emptyMap<Any?, Any?>()
            is Map<*, *> -> value
            else -> return badRequest("params must be an object")
        }
        return try {
            when (method) {
                "app.info" -> appInfo()
                "acoustics.preview" -> acousticsPreview(params)
                "alignment.compute" -> alignmentCompute(params)
                else -> BridgeResponse.Failure("unknown_method", "Unknown method: $method")
            }
        } catch (error: InvalidParamsException) {
            BridgeResponse.Failure("invalid_params", error.message.orEmpty())
        }
    }

    private fun appInfo() = BridgeResponse.Success(
        mapOf("platform" to platform, "appVersion" to appVersion, "bridgeVersion" to BRIDGE_VERSION),
    )

    private fun acousticsPreview(params: Map<*, *>): BridgeResponse {
        val distance = distance(params["distanceMeters"], "distanceMeters")
        val temperature = temperature(params["temperatureCelsius"])
        return BridgeResponse.Success(
            mapOf(
                "speedOfSoundMetersPerSecond" to AcousticModel.speedOfSound(temperature),
                "propagationDelayMilliseconds" to AcousticModel.propagationDelaySeconds(distance, temperature) * 1_000,
            ),
        )
    }

    private fun alignmentCompute(params: Map<*, *>): BridgeResponse {
        val speakers = params["speakers"] as? List<*> ?: throw InvalidParamsException("speakers must be an array")
        if (speakers.isEmpty() || speakers.size > MAX_SPEAKERS) {
            throw InvalidParamsException("speakers must contain 1 to $MAX_SPEAKERS items")
        }
        val placements = speakers.mapIndexed { index, item ->
            val speaker = item as? Map<*, *> ?: throw InvalidParamsException("speakers[$index] must be an object")
            val id = speaker["id"] as? String
            if (id.isNullOrEmpty()) throw InvalidParamsException("speakers[$index].id must be a non-empty string")
            SpeakerPlacement(id, distance(speaker["distanceMeters"], "speakers[$index].distanceMeters"))
        }
        val temperature = temperature(params["temperatureCelsius"])
        val compensations = SpeakerAlignment.compensate(placements, temperature).map {
            mapOf("id" to it.id, "delayNanos" to it.delayNanos, "gainDb" to it.gainDb, "linearGain" to it.linearGain)
        }
        return BridgeResponse.Success(mapOf("speakers" to compensations))
    }

    private fun distance(value: Any?, name: String): Double {
        val number = number(value) ?: throw InvalidParamsException("$name must be a number")
        if (number !in 0.0..MAX_DISTANCE_METERS) {
            throw InvalidParamsException("$name must be between 0 and $MAX_DISTANCE_METERS")
        }
        return number
    }

    private fun temperature(value: Any?): Double {
        if (value == null) return AcousticModel.REFERENCE_TEMPERATURE_CELSIUS
        val number = number(value) ?: throw InvalidParamsException("temperatureCelsius must be a number")
        if (number !in MIN_TEMPERATURE_CELSIUS..MAX_TEMPERATURE_CELSIUS) {
            throw InvalidParamsException(
                "temperatureCelsius must be between $MIN_TEMPERATURE_CELSIUS and $MAX_TEMPERATURE_CELSIUS",
            )
        }
        return number
    }

    /** A finite JSON number. Booleans are not numbers. */
    private fun number(value: Any?): Double? = (value as? Number)?.toDouble()?.takeIf { it.isFinite() }

    private fun badRequest(message: String) = BridgeResponse.Failure("bad_request", message)

    private class InvalidParamsException(message: String) : Exception(message)

    companion object {
        const val BRIDGE_VERSION = 1
        const val MAX_DISTANCE_METERS = 1_000.0
        const val MIN_TEMPERATURE_CELSIUS = -50.0
        const val MAX_TEMPERATURE_CELSIUS = 60.0
        const val MAX_SPEAKERS = 64
    }
}
