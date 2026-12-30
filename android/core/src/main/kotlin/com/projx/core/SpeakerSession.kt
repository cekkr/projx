package com.projx.core

/**
 * The speaker's control messages on one helper connection (PROTOCOL §2, §6, §9 and §10).
 * The transport serializes calls, decodes complete text frames and supplies monotonic timestamps.
 */
class SpeakerSession private constructor(
    val sessionCode: String,
    private val usesLanReference: Boolean,
) {
    enum class Phase { AWAITING_WELCOME, JOINING, JOINED, CLOSED }

    var phase = Phase.AWAITING_WELCOME
        private set
    var peerId: String? = null
        private set
    var hostPeerId: String? = null
        private set
    var joinErrorCode: String? = null
        private set
    var acceptedPlan: SpeakerPlan? = null
        private set
    var plannerState: SpeakerPlanningState? = null
        private set
    var programStream: ProgramStream? = null
        private set

    /** The helper's datagram path, when it has one (§10.8). */
    var datagramOffer: DatagramOffer? = null
        private set

    /** Speakers in the party, this one included. */
    var speakerCount = 0
        private set

    /** What the DJ called this party's host, at most 40 characters. */
    var hostName: String? = null
        private set
    private var capabilities: SpeakerCapabilities? = null

    /** The accepted plan can be used only while the latest planner snapshot permits it. */
    val playablePlan: SpeakerPlan?
        get() {
            val state = plannerState ?: return acceptedPlan
            return acceptedPlan?.takeIf { state.state.isPlaying && state.planVersion == it.version }
        }

    private data class PendingProbe(val wireTimestamp: Long, val sent: Long)

    private var estimator = ClockDriftEstimator()
    private var probeOrigin: Long? = null
    private var lastProbeSent: Long? = null
    private var pendingProbe: PendingProbe? = null
    private var lastMeasurement: Long? = null

    /** Handles a decoded helper frame and returns a follow-up message when one is required. */
    fun receive(message: Any?, atNanos: Long): Map<String, Any?>? {
        if (phase == Phase.CLOSED) return null
        val fields = message as? Map<*, *> ?: return null
        val type = fields["type"] as? String ?: return null
        val version = SpeakerPlan.jsonInteger(fields["v"]) ?: return null

        if (type == "welcome" && phase == Phase.AWAITING_WELCOME) {
            val protocolVersion = SpeakerPlan.jsonInteger(fields["protocolVersion"]) ?: return null
            if (version != PROTOCOL_VERSION || protocolVersion != PROTOCOL_VERSION) {
                joinErrorCode = "unsupported_version"
                disconnect()
                return null
            }
            peerId = readPeerId(fields["peerId"]) ?: return null
            phase = Phase.JOINING
            return mapOf("v" to PROTOCOL_VERSION, "type" to "session.join", "sessionCode" to sessionCode)
        }

        if (version != PROTOCOL_VERSION) return null
        when (type) {
            "session.joined" -> {
                if (phase != Phase.JOINING || fields["sessionCode"] != sessionCode) return null
                val id = readPeerId(fields["peerId"]) ?: return null
                val host = readPeerId(fields["hostPeerId"]) ?: return null
                if (id == peerId && host != id) {
                    hostPeerId = host
                    datagramOffer = DatagramOffer.parse(fields["datagrams"])
                    phase = Phase.JOINED
                }
            }
            "session.peers" -> {
                val peers = fields["peers"] as? List<*> ?: return null
                if (phase != Phase.JOINED) return null
                val members = peers.filterIsInstance<Map<*, *>>()
                speakerCount = members.count { it["role"] == DeviceRole.SPEAKER.wireName }
                hostName = (members.firstOrNull { it["peerId"] == hostPeerId }?.get("name") as? String)?.take(40)
            }
            "session.closed" -> {
                if (phase == Phase.JOINED && fields["sessionCode"] == sessionCode && fields["reason"] == "host_left") {
                    disconnect()
                }
            }
            "error" -> {
                if (phase != Phase.JOINED) {
                    val code = (fields["code"] as? String)?.takeIf { it.isNotEmpty() && it.length <= 64 } ?: return null
                    joinErrorCode = code
                    disconnect()
                }
            }
            "clock.reply" -> receiveProbe(fields, atNanos)
            "acoustic.plan" -> return receivePlan(fields)
            "acoustic.state" -> {
                if (phase != Phase.JOINED) return null
                val state = SpeakerPlanningState.parse(fields) ?: return null
                if (state.planVersion >= maxOf(plannerState?.planVersion ?: 0, acceptedPlan?.version ?: 0)) {
                    plannerState = state
                }
            }
            "program.stream" -> {
                if (phase != Phase.JOINED) return null
                val stream = ProgramStream.parse(fields) ?: return null
                if (stream.epoch > (programStream?.epoch ?: 0)) programStream = stream
            }
        }
        return null
    }

    /** Records the capabilities advertised in the report the transport is about to send. */
    fun report(report: AcousticReport): Map<String, Any?>? {
        if (phase != Phase.JOINED) return null
        capabilities = report.capabilities
        return report.message + ("v" to PROTOCOL_VERSION)
    }

    /** Discards local state immediately. Send the returned message before closing the connection. */
    /** Asks for the program over this connection, because its datagrams stopped arriving (§10.8). */
    internal fun programFallback(from: Long?): Map<String, Any?> =
        mapOf("v" to PROTOCOL_VERSION, "type" to "program.fallback") + if (from != null) mapOf("from" to from.toString()) else emptyMap()

    internal fun programDelivery(framesPerDatagram: Int, half: Long?): Map<String, Any?> =
        mapOf("v" to PROTOCOL_VERSION, "type" to "program.delivery", "framesPerDatagram" to framesPerDatagram) +
            if (half != null) mapOf("half" to half) else emptyMap()

    fun leave(): Map<String, Any?>? {
        val joined = phase == Phase.JOINED
        disconnect()
        return if (joined) mapOf("v" to PROTOCOL_VERSION, "type" to "session.leave") else null
    }

    fun disconnect() {
        phase = Phase.CLOSED
        peerId = null
        hostPeerId = null
        acceptedPlan = null
        plannerState = null
        programStream = null
        datagramOffer = null
        speakerCount = 0
        hostName = null
        capabilities = null
        resetClock()
    }

    /** Discards timing after wake while keeping the wire origin and retired probe timestamps. */
    fun resetClock() {
        estimator = ClockDriftEstimator()
        pendingProbe = null
        lastMeasurement = null
    }

    /** Call at send time. A pending exchange can be replaced once its deadline has passed. */
    fun clockProbe(atNanos: Long): Map<String, Any?>? {
        if (phase != Phase.JOINED || lastProbeSent?.let { atNanos <= it } == true) return null
        if (pendingProbe?.let { isRecent(it.sent, atNanos, PROBE_TIMEOUT_NANOS) } == true) return null
        val origin = probeOrigin ?: atNanos
        val wireTimestamp = elapsed(origin, atNanos) ?: return null
        if (wireTimestamp > AcousticLimits.MAX_EXACT_INTEGER) return null
        probeOrigin = origin
        lastProbeSent = atNanos
        pendingProbe = PendingProbe(wireTimestamp, atNanos)
        return mapOf("v" to PROTOCOL_VERSION, "type" to "clock.probe", "t0" to wireTimestamp)
    }

    fun clockEstimate(atNanos: Long): ClockEstimate? =
        if (usesLanReference && hasFreshMeasurement(atNanos)) estimator.estimate(atNanos) else null

    fun helperRoundTripNanos(atNanos: Long): Long? =
        if (hasFreshMeasurement(atNanos)) estimator.minRoundTripNanos else null

    private fun receiveProbe(fields: Map<*, *>, received: Long) {
        val pending = pendingProbe ?: return
        if (SpeakerPlan.jsonInteger(fields["t0"]) != pending.wireTimestamp ||
            !isRecent(pending.sent, received, PROBE_TIMEOUT_NANOS)
        ) return
        val t1 = SpeakerPlan.jsonInteger(fields["t1"]) ?: return
        val t2 = SpeakerPlan.jsonInteger(fields["t2"]) ?: return
        if (addClockSample(ClockSample(pending.sent, t1, t2, received))) pendingProbe = null
    }

    /** Takes an exchange with the same helper over its datagram path (§10.8). */
    fun addClockSample(sample: ClockSample): Boolean {
        if (phase != Phase.JOINED) return false
        if (!hasFreshMeasurement(sample.clientReceive)) estimator = ClockDriftEstimator()
        if (!estimator.add(sample)) return false
        lastMeasurement = sample.clientReceive
        return true
    }

    private fun receivePlan(fields: Map<*, *>): Map<String, Any?>? {
        if (phase != Phase.JOINED) return null
        val advertised = capabilities ?: return null
        val decision = PlanAcceptance.decide(fields, acceptedPlan?.version ?: 0, advertised)
        decision.accepted?.let { acceptedPlan = it }
        return decision.ack?.message?.plus("v" to PROTOCOL_VERSION)
    }

    private fun hasFreshMeasurement(now: Long): Boolean =
        lastMeasurement?.let { isRecent(it, now, MEASUREMENT_MAX_AGE_NANOS) } ?: false

    companion object {
        private const val PROTOCOL_VERSION = 0L
        private const val SESSION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        const val PROBE_TIMEOUT_NANOS = 2_000_000_000L
        const val MEASUREMENT_MAX_AGE_NANOS = 3 * PROBE_TIMEOUT_NANOS

        /** Set [usesLanReference] only for an endpoint known to be the DJ's embedded helper. */
        fun start(sessionCode: String, usesLanReference: Boolean): SpeakerSession? {
            val code = sessionCode.trim().uppercase()
            if (code.length != 6 || code.any { it !in SESSION_CODE_ALPHABET }) return null
            return SpeakerSession(code, usesLanReference)
        }

        private fun elapsed(from: Long, to: Long): Long? = try {
            Math.subtractExact(to, from)
        } catch (_: ArithmeticException) {
            null
        }

        private fun isRecent(timestamp: Long, now: Long, limit: Long): Boolean =
            elapsed(timestamp, now)?.let { it in 0 until limit } ?: false

        private fun readPeerId(value: Any?): String? =
            (value as? String)?.takeIf { it.isNotEmpty() && it.length <= AcousticLimits.MAX_PEER_ID_LENGTH }
    }
}
