package com.projx.core

/**
 * A debug build's direct link to a DJ app's LAN helper (`docs/BRIDGE.md` §6), from launch settings. Until parties are
 * discovered (§8) and speakers calibrated (§7), it names the helper and where this speaker stands. Development only.
 */
data class HelperLink(
    val host: String,
    val port: Int,
    /** The party to join at once. */
    val sessionCode: String?,
    /** How long the PA's sound takes to reach this speaker, in place of a calibration. */
    val stageNanos: Long?,
) {
    companion object {
        /** At 3 s the PA is a kilometre away, the end of the delay budget (`docs/PROTOCOL.md` §10.1). */
        const val MAX_STAGE_MS = 3_000.0
        private val URL = Regex("ws://([0-9.]{7,15}):([0-9]{1,5})/ws")

        /** Accepts `ws://<this machine or a private IPv4 address>:<port>/ws`; `null` when any setting is unacceptable. */
        fun parse(url: String?, sessionCode: String?, stageMs: String?): HelperLink? {
            val (host, digits) = url?.let(URL::matchEntire)?.destructured ?: return null
            val port = digits.toInt()
            if (!isLocal(host) || port !in 1..65_535) return null
            val code = sessionCode?.let { SpeakerSession.start(it, usesLanReference = true)?.sessionCode ?: return null }
            val stage = stageMs?.let { text ->
                val value = text.toDoubleOrNull()?.takeIf { it in 0.0..MAX_STAGE_MS } ?: return null
                Math.round(value * 1e6)
            }
            return HelperLink(host, port, code, stage)
        }

        private fun isLocal(host: String): Boolean {
            val parts = host.split('.').map { part -> part.toIntOrNull()?.takeIf { part.length <= 3 && it <= 255 } }
            if (parts.size != 4 || null in parts) return false
            val (a, b) = parts.map { it ?: 0 }
            return a == 127 || a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
        }
    }
}
