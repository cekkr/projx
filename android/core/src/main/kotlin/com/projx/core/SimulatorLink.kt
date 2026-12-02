package com.projx.core

import java.net.URI
import java.net.URISyntaxException

/**
 * A debug build's link to the venue simulator (`docs/BRIDGE.md` §5): the app drives one simulated phone,
 * so the planned `party.*` methods answer from the simulator instead of `unknown_method`. Development
 * only: the shells create one only in debug builds, from launch settings, and only for the simulator on
 * this machine. Pure: the shell does the HTTP request.
 */
data class SimulatorLink(
    /** Where to send a forwarded request: `<base>/api/bridge?device=<id>`. */
    val endpoint: String,
) {
    companion object {
        /** Methods the link answers; every other method stays with [BridgeRouter]. */
        val FORWARDED_METHODS = setOf("party.nearby", "party.join", "party.leave", "simulator.listen")
        /** A four-second, 48 kHz mono PCM16 clip with a 44-byte WAV header. */
        const val AUDITION_WAVE_BYTES = 44 + 4 * 48_000 * 2
        const val AUDITION_BASE64_LENGTH = ((AUDITION_WAVE_BYTES + 2) / 3) * 4

        /** The development machine as seen from the iOS Simulator (itself) and the Android emulator. */
        val ALLOWED_HOSTS = setOf("127.0.0.1", "localhost", "10.0.2.2")
        const val MAX_DEVICE_ID_LENGTH = 32

        private val DEVICE_ID = Regex("^[A-Za-z0-9_-]{1,$MAX_DEVICE_ID_LENGTH}$")
        private val ERROR_CODE = Regex("^[a-z_]{1,64}$")

        /** Validates the launch settings; `null` unless both are present and acceptable. */
        fun parse(url: String?, device: String?): SimulatorLink? {
            if (url == null || device == null || !DEVICE_ID.matches(device)) return null
            val uri = try {
                URI(url)
            } catch (error: URISyntaxException) {
                return null
            }
            val host = uri.host ?: return null
            val path = uri.rawPath.orEmpty()
            if (uri.scheme != "http" || host !in ALLOWED_HOSTS || uri.port !in 1..65_535 || uri.rawUserInfo != null ||
                uri.rawQuery != null || uri.rawFragment != null || (path.isNotEmpty() && path != "/")
            ) {
                return null
            }
            return SimulatorLink("http://$host:${uri.port}/api/bridge?device=$device")
        }

        fun forwards(method: String): Boolean = method in FORWARDED_METHODS

        /** The simulator's reply as a bridge response; anything but a well-formed envelope is `invalid_response`. */
        fun response(reply: Any?): BridgeResponse {
            val envelope = reply as? Map<*, *>
            val ok = envelope?.get("ok") as? Boolean ?: return invalidResponse()
            if (ok) {
                val result = envelope["result"] as? Map<*, *> ?: return invalidResponse()
                return BridgeResponse.Success(result.entries.associate { (key, value) -> key.toString() to value })
            }
            val error = envelope["error"] as? Map<*, *> ?: return invalidResponse()
            val code = error["code"] as? String ?: return invalidResponse()
            val message = error["message"] as? String ?: return invalidResponse()
            if (!ERROR_CODE.matches(code)) return invalidResponse()
            return BridgeResponse.Failure(code, message)
        }

        /** Why a forwarded call could not reach the simulator. */
        fun unreachable(reason: String): BridgeResponse =
            BridgeResponse.Failure("simulator_unreachable", "Venue simulator unreachable: $reason")

        private fun invalidResponse() =
            BridgeResponse.Failure("invalid_response", "The simulator's reply is not a bridge envelope")
    }
}
