package com.projx.core

/**
 * One speaker's live connection to a party (`docs/PROTOCOL.md` §10.8): it joins the control session, the datagram
 * path and the delivery report into one decision-maker. The shell owns the sockets, the playback worker and the
 * clock. It passes in what arrives, calls [tick] every few milliseconds, and carries out the effects in order.
 * Not thread-safe.
 */
class PartyLink(
    val session: SpeakerSession,
    /**
     * Propagation time from the PA, given only by a development launch (`docs/BRIDGE.md` §6). Without calibration (§7)
     * nothing else places this speaker, and the planner keeps it waiting.
     */
    private val stageNanos: Long? = null,
) {
    sealed interface Effect {
        /** Send as a JSON text frame on the control connection. */
        data class Control(val message: Map<String, Any?>) : Effect

        /** Open a UDP socket to the helper's address at this port. */
        class OpenDatagrams(val offer: DatagramOffer) : Effect

        class Datagram(val bytes: ByteArray) : Effect

        /** Give the frame to the worker of its stream. The first one of a stream starts its worker at [sequence]. */
        class Play(val frame: ByteArray, val sequence: Long, val stream: ProgramStream, val clock: ClockEstimate) : Effect
    }

    private class Reported(val minimum: Long, val atNanos: Long)

    private var transport: ProgramTransport? = null
    private var lastControlProbe: Long? = null
    private var reported: Reported? = null
    private var measuredMinimum: Long? = null

    init {
        require((stageNanos ?: 0) in 0..AcousticLimits.MAX_PROPAGATION_NANOS) { "propagation range" }
    }

    fun clock(atNanos: Long): ClockEstimate? = session.clockEstimate(atNanos)

    /** Handles a decoded text frame. */
    fun receiveControl(message: Any?, atNanos: Long): List<Effect> {
        val joinedBefore = session.phase == SpeakerSession.Phase.JOINED
        val effects = mutableListOf<Effect>()
        session.receive(message, atNanos)?.let { effects += Effect.Control(it) }
        val offer = session.datagramOffer
        if (session.phase == SpeakerSession.Phase.JOINED && !joinedBefore && offer != null) {
            transport = ProgramTransport(offer.token)
            effects += Effect.OpenDatagrams(offer)
        }
        transport?.follow(session.programStream)
        return effects
    }

    /** Handles a binary frame, which carries the program while no datagram path is open. */
    fun receiveFrame(frame: ByteArray, atNanos: Long): List<Effect> {
        transport?.receiveProgram(frame, atNanos)
        return play(frame, atNanos)
    }

    fun receiveDatagram(datagram: ByteArray, atNanos: Long): List<Effect> =
        when (val event = transport?.receive(datagram, atNanos)) {
            is ProgramTransport.Event.Clock -> {
                session.addClockSample(event.sample)
                emptyList()
            }
            is ProgramTransport.Event.Program -> play(event.datagram, atNanos)
            null -> emptyList()
        }

    /** Probes, repairs and reports that are due. [minimumDelayNanos] is the worker's window minimum, once it has one. */
    fun tick(atNanos: Long, minimumDelayNanos: Long?): List<Effect> {
        if (session.phase != SpeakerSession.Phase.JOINED) return emptyList()
        val effects = mutableListOf<Effect>()
        transport?.probe(atNanos)?.let { effects += Effect.Datagram(it) }
        transport?.fallBack(atNanos)?.let { effects += Effect.Control(session.programFallback(it.from)) }
        while (true) effects += Effect.Datagram(transport?.repairRequest(atNanos) ?: break)
        if (transport?.isActive(atNanos) != true && lastControlProbe?.let { atNanos - it < ProgramTransport.PROBE_NANOS } != true) {
            session.clockProbe(atNanos)?.let {
                lastControlProbe = atNanos
                effects += Effect.Control(it)
            }
        }
        measuredMinimum = minimumDelayNanos
        if (minimumDelayNanos != null) report(minimumDelayNanos, atNanos)?.let { effects += Effect.Control(it) }
        return effects
    }

    /** When a slot's delivery is judged, on the local clock (§10.2). The answer can be used on another thread. */
    fun repairDeadlines(clock: ClockEstimate?): (Long) -> Long? = transport?.repairDeadlines(clock) ?: { null }

    /** The `joined` part of `party.nearby` (`docs/BRIDGE.md` §4). */
    fun snapshot(isPlaying: Boolean, delivery: DeliveryBound? = null): Map<String, Any?> {
        val details = mutableMapOf<String, Any?>()
        val plan = session.playablePlan
        val state = session.plannerState
        if (isPlaying && plan != null && state != null) {
            details["playback"] = mapOf(
                "afterStageMs" to maxOf(0, plan.delayNanos) / 1e6,
                "timing" to if (state.state == SpeakerPlanningState.State.ALIGNED) "stage" else state.state.wireName,
                "softerDb" to 0.0 - (plan.bands.gainsDb.filterNotNull().maxOrNull() ?: 0.0),
            ) + if (state.bandLimited) mapOf("bandLimited" to true) else emptyMap()
        }
        if (session.programStream != null) {
            val received = mutableMapOf<String, Any?>("codec" to "Opus")
            if (delivery != null) {
                received["lossPercent"] = 100.0 * delivery.missingFrameCount / maxOf(1, delivery.frameCount)
                delivery.availabilityNanos?.let { received["latencyMs"] = it / 1e6 }
            }
            details["delivery"] = received
        }
        val set = mapOf(
            "sessionCode" to session.sessionCode, "name" to (session.hostName ?: "projX party"), "speakerCount" to session.speakerCount,
            "distanceMeters" to null, "reachable" to true, "sync" to sync(isPlaying),
        )
        return if (details.isEmpty()) set else set + ("details" to details)
    }

    private fun sync(isPlaying: Boolean): String {
        if (session.phase != SpeakerSession.Phase.JOINED) return "joining"
        if ((measuredMinimum ?: 0) >= DeliveryWindowEstimator.MAX_DELAY_NANOS) return "no_signal"
        return when (session.plannerState?.state) {
            SpeakerPlanningState.State.LATE -> "covered"
            SpeakerPlanningState.State.EXCLUDED, SpeakerPlanningState.State.INCOHERENT, SpeakerPlanningState.State.INFEASIBLE -> "standby"
            else -> if (isPlaying && session.playablePlan != null) "in_sync" else "calibrating"
        }
    }

    /** Frames without a clock can be neither played nor measured, so they are not kept. */
    private fun play(frame: ByteArray, now: Long): List<Effect> {
        val stream = session.programStream ?: return emptyList()
        val packet = ProgramDatagram.parse(frame) ?: return emptyList()
        if (packet.epoch != stream.epoch || packet.sequence < stream.firstSequence) return emptyList()
        val clock = clock(now) ?: return emptyList()
        return listOf(Effect.Play(frame, packet.sequence, stream, clock))
    }

    private fun report(measured: Long, now: Long): Map<String, Any?>? {
        val latest = DeliveryWindowEstimator.MAX_DELAY_NANOS
        reported?.let {
            val change = minOf(measured, latest) - it.minimum
            val moved = change > LATER_NANOS || change < -EARLIER_NANOS || (change > 0 && measured >= latest)
            if (now - it.atNanos < if (moved) REPORT_INTERVAL_NANOS else REPORT_REFRESH_NANOS) return null
        }
        val host = session.hostPeerId ?: return null
        val own = session.peerId ?: return null
        val minimum = measured.coerceIn(0, latest)
        reported = Reported(minimum, now)
        val observations = stageNanos?.let { stage ->
            listOf(host to stage, own to 0L).map { (peer, propagation) ->
                ArrivalObservation(peer, band = 3, propagationNanos = propagation, sigmaNanos = 50_000, ageNanos = 0, relevance = 1.0)
            }
        }
        return session.report(
            AcousticReport(
                capabilities = SpeakerCapabilities(minimum, latest, supportedBands = List(FrequencyBands.COUNT) { true }),
                observations = observations.orEmpty(),
            ),
        )
    }

    companion object {
        /** A minimum this far over or under the reported one is worth a new plan. The 20 ms of §10.2 cover the first. */
        internal const val LATER_NANOS = 10_000_000L
        internal const val EARLIER_NANOS = 50_000_000L
        internal const val REPORT_INTERVAL_NANOS = 2_000_000_000L
        internal const val REPORT_REFRESH_NANOS = 30_000_000_000L
    }
}
