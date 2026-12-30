package com.projx.core

/**
 * One speaker's live connection to a party (`docs/PROTOCOL.md` §10.8): it joins the control session, the datagram
 * path, nearby speakers (§10.9) and the delivery report into one decision-maker. The shell owns the sockets, the
 * Bluetooth links, the playback worker and the clock. It passes in what arrives, calls [tick] every few milliseconds, and carries out the effects in order.
 * Not thread-safe.
 */
class PartyLink(
    val session: SpeakerSession,
    /**
     * Propagation time from the PA, given only by a development launch (`docs/BRIDGE.md` §6). Without calibration (§7)
     * nothing else places this speaker, and the planner keeps it waiting.
     */
    private val stageNanos: Long? = null,
    /** Random for each connection (§10.9). */
    rank: Long = NeighbourExchange.randomRank(),
) {
    sealed interface Effect {
        /** Send as a JSON text frame on the control connection. */
        data class Control(val message: Map<String, Any?>) : Effect

        /** Open a UDP socket to the helper's address at this port. */
        class OpenDatagrams(val offer: DatagramOffer) : Effect

        class Datagram(val bytes: ByteArray) : Effect

        /** Send to a neighbour, whole and in order. */
        class Neighbour(val id: String, val message: ByteArray) : Effect

        /** Give the frame to the worker of its stream. The first one of a stream starts its worker at its sequence. */
        class Play(val arrival: ProgramArrival, val stream: ProgramStream, val clock: ClockEstimate) : Effect
    }

    private class Reported(val minimum: Long, val atNanos: Long)
    private class Delivery(val framesPerDatagram: Int, val half: Long?)
    private class OwnMinimum(val nanos: Long, val untilNanos: Long)

    private var transport: ProgramTransport? = null
    private var lastControlProbe: Long? = null
    private var reported: Reported? = null
    private var measuredMinimum: Long? = null
    private val exchange = NeighbourExchange(rank)
    private var takesBundles = false

    /** How the helper sends the program now, as last asked for. */
    private var delivery = Delivery(1, null)
    private var couldGrowSince: Long? = null

    /** The minimum before sharing. Frames arrive later while a neighbour brings half, but only by choice. */
    private var ownMinimum: OwnMinimum? = null
    private var lateSlots = 0
    private var lateSince = 0L

    /** First copies of recent frames. */
    private var fromHelper = 0
    private var fromNeighbours = 0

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
            takesBundles = offer.bundles
            effects += Effect.OpenDatagrams(offer)
        }
        transport?.follow(session.programStream)
        exchange.follow(session.programStream)
        return effects
    }

    /** Handles a binary frame, which carries the program while no datagram path is open. */
    fun receiveFrame(frame: ByteArray, atNanos: Long): List<Effect> {
        transport?.let { return play(it.receiveProgram(frame, atNanos), atNanos) }
        val packet = ProgramDatagram.parse(frame) ?: return emptyList()
        return play(listOf(ProgramArrival(frame, packet.sequence, atNanos)), atNanos)
    }

    fun receiveDatagram(datagram: ByteArray, atNanos: Long): List<Effect> =
        when (val event = transport?.receive(datagram, atNanos)) {
            is ProgramTransport.Event.Clock -> {
                session.addClockSample(event.sample)
                emptyList()
            }
            is ProgramTransport.Event.Program -> play(event.arrivals, atNanos)
            null -> emptyList()
        }

    /** A Bluetooth link to a speaker of the same party opened. False when there are enough. */
    fun connectNeighbour(id: String): Boolean = exchange.connect(id)

    fun disconnectNeighbour(id: String) = exchange.disconnect(id)

    fun receiveNeighbour(message: ByteArray, from: String, atNanos: Long): List<Effect> {
        val arrivals = exchange.receive(message, from, atNanos).mapNotNull { frame ->
            ProgramDatagram.parse(frame)?.let { packet ->
                transport?.receiveFromNeighbour(packet, atNanos)
                ProgramArrival(frame, packet.sequence, atNanos)
            }
        }
        return play(arrivals, atNanos, fromNeighbour = true)
    }

    /**
     * Probes, repairs, neighbours' messages and reports that are due. [minimumDelayNanos] is the worker's window
     * minimum, once it has one. [neighbourRoom] is how many bytes the link to a neighbour takes now.
     */
    fun tick(atNanos: Long, minimumDelayNanos: Long?, neighbourRoom: (String) -> Int = { Int.MAX_VALUE }): List<Effect> {
        if (session.phase != SpeakerSession.Phase.JOINED) return emptyList()
        val effects = mutableListOf<Effect>()
        transport?.probe(atNanos)?.let { effects += Effect.Datagram(it) }
        transport?.fallBack(atNanos)?.let { effects += Effect.Control(session.programFallback(it.from)) }
        effects += share(atNanos, minimumDelayNanos, neighbourRoom)
        val half = delivery.half
        val fromNeighbour = { sequence: Long -> half != null && NeighbourExchange.half(sequence) != half }
        while (true) effects += Effect.Datagram(transport?.repairRequest(atNanos, fromNeighbour) ?: break)
        if (transport?.isActive(atNanos) != true && lastControlProbe?.let { atNanos - it < ProgramTransport.PROBE_NANOS } != true) {
            session.clockProbe(atNanos)?.let {
                lastControlProbe = atNanos
                effects += Effect.Control(it)
            }
        }
        measuredMinimum = minimumDelayNanos
        if (minimumDelayNanos != null) report(reportable(minimumDelayNanos, atNanos), atNanos)?.let { effects += Effect.Control(it) }
        return effects
    }

    /**
     * Settles how the helper sends the program: as much in a datagram as the plan leaves time for, and half of it
     * while a neighbour brings the rest.
     */
    private fun share(now: Long, minimumDelayNanos: Long?, neighbourRoom: (String) -> Int): List<Effect> {
        val isActive = transport?.isActive(now) == true
        val gapSlots = delivery.framesPerDatagram + if (delivery.half == null) 0 else NeighbourExchange.HALF_SLOTS
        val isCutOff = transport?.isStalled(now, gapSlots * DeliveryWindowEstimator.FRAME_DURATION_NANOS) == true
        val slack = minimumDelayNanos?.let { minimum -> session.playablePlan?.let { it.delayNanos - minimum } }

        val wasSharing = exchange.isSharing
        if (wasSharing && now - lateSince >= LATE_WINDOW_NANOS) {
            val slots = transport?.lateNeighbourSlots ?: 0
            if (slots - lateSlots > LATE_SLOTS) exchange.rest(now)
            lateSlots = slots
            lateSince = now
        }
        val canShare = takesBundles && isActive && slack != null && slack >= if (wasSharing) SHARED_SLACK_NANOS else SHARING_SLACK_NANOS
        val effects = exchange.tick(now, canShare, isCutOff, neighbourRoom).map { Effect.Neighbour(it.id, it.message) }.toMutableList<Effect>()
        if (exchange.isSharing) {
            if (!wasSharing) {
                lateSlots = transport?.lateNeighbourSlots ?: 0
                lateSince = now
            }
            val nanos = if (wasSharing) ownMinimum?.nanos else minimumDelayNanos
            ownMinimum = nanos?.let { OwnMinimum(it, now + WINDOW_NANOS) }
        }

        var frames = listOf(8, 4, 2).firstOrNull { (slack ?: 0) >= slackNanos(it) } ?: 1
        // While sharing, the slack measures the neighbour's trip, not the helper's.
        if (exchange.isSharing) frames = maxOf(frames, delivery.framesPerDatagram).coerceAtMost(MAX_SHARED_FRAMES)
        if (frames <= delivery.framesPerDatagram) {
            couldGrowSince = null
        } else {
            val since = couldGrowSince ?: now
            if (now - since < GROW_AFTER_NANOS) {
                couldGrowSince = since
                frames = delivery.framesPerDatagram
            }
        }
        if (!takesBundles || (frames == delivery.framesPerDatagram && exchange.half == delivery.half)) return effects
        delivery = Delivery(frames, exchange.half)
        effects += Effect.Control(session.programDelivery(frames, delivery.half))
        return effects
    }

    /** What a neighbour's trip adds is this speaker's choice, so the planner hears of it only if the plan cannot hold. */
    private fun reportable(measured: Long, now: Long): Long {
        val own = ownMinimum?.takeIf { now < it.untilNanos } ?: return measured
        val plan = session.playablePlan ?: return measured
        return if (measured <= plan.delayNanos) minOf(measured, own.nanos) else measured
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
            val share = 100.0 * fromNeighbours / maxOf(1, fromHelper + fromNeighbours)
            if (share > 10) {
                received["route"] = if (share >= 90) "bluetooth" else "both"
                received["bluetoothPercent"] = share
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
    private fun play(arrivals: List<ProgramArrival>, now: Long, fromNeighbour: Boolean = false): List<Effect> {
        val stream = session.programStream ?: return emptyList()
        val clock = clock(now) ?: return emptyList()
        return arrivals.mapNotNull { arrival ->
            if (arrival.sequence < stream.firstSequence || ProgramDatagram.parse(arrival.frame)?.epoch != stream.epoch) return@mapNotNull null
            if (exchange.hold(arrival.frame, arrival.sequence, now)) count(fromNeighbour)
            Effect.Play(arrival, stream, clock)
        }
    }

    private fun count(fromNeighbour: Boolean) {
        if (fromNeighbour) fromNeighbours++ else fromHelper++
        // Halving forgets the past within half a minute.
        if (fromHelper + fromNeighbours >= 2_000) {
            fromHelper /= 2
            fromNeighbours /= 2
        }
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

        /**
         * The time to spare, between the window minimum and the planned delay, that lets a bundle fill, get lost and
         * come again.
         */
        internal fun slackNanos(framesPerDatagram: Int): Long = if (framesPerDatagram == 1) 0 else 40_000_000L + 20_000_000L * framesPerDatagram
        internal const val GROW_AFTER_NANOS = 2_000_000_000L

        /** To begin sharing with a neighbour, and to go on: frames then take a second trip. */
        internal const val SHARING_SLACK_NANOS = 150_000_000L
        internal const val SHARED_SLACK_NANOS = 50_000_000L
        internal const val MAX_SHARED_FRAMES = 4

        /** A neighbour that is late with 40 % of its half costs more than it saves. */
        internal const val LATE_SLOTS = 40
        internal const val LATE_WINDOW_NANOS = 2_000_000_000L

        /** How long frames that took the second trip stay in the delivery window, and a little more. */
        private const val WINDOW_NANOS = 31_000_000_000L
    }
}
