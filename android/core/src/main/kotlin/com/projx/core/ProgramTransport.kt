package com.projx.core

import java.nio.ByteBuffer

/** Where the helper takes this speaker's datagrams, and the secret that names the speaker there (`session.joined`). */
class DatagramOffer private constructor(
    val port: Int,
    val token: ByteArray,
    /** Whether the helper takes `program.delivery`. */
    val bundles: Boolean,
) {
    companion object {
        const val TOKEN_BYTES = 16
        private val TOKEN = Regex("[0-9a-f]{32}")

        internal fun parse(value: Any?): DatagramOffer? {
            val fields = value as? Map<*, *> ?: return null
            val port = SpeakerPlan.jsonInteger(fields["port"])?.takeIf { it in 1..65_535 } ?: return null
            val hex = (fields["token"] as? String)?.takeIf(TOKEN::matches) ?: return null
            val token = ByteArray(TOKEN_BYTES) { hex.substring(2 * it, 2 * it + 2).toInt(16).toByte() }
            return DatagramOffer(port.toInt(), token, bundles = fields["bundles"] == true)
        }
    }
}

/**
 * A program frame, and when it was here. A frame that waited at the helper for its bundle to fill is dated as if it
 * had been sent at once, because the speaker can have that at any time (§10.8).
 */
class ProgramArrival(val frame: ByteArray, val sequence: Long, val atNanos: Long)

/**
 * The speaker's end of the program's datagram path (`docs/PROTOCOL.md` §10.8): probes that keep the path open and
 * measure the clock, program frames, and requests for missing ones. The caller owns the socket and the clock,
 * polls [probe] and [repairRequest] every few milliseconds, and sends what they return. Not thread-safe.
 */
class ProgramTransport(token: ByteArray) {
    /** [from] is the first slot still wanted, once any was received. */
    data class Fallback(val from: Long?)

    sealed interface Event {
        data class Clock(val sample: ClockSample) : Event
        class Program(val arrivals: List<ProgramArrival>) : Event
    }

    private class Probe(val wireTimestamp: Long, val sent: Long, val cookie: Long)

    init {
        require(token.size == DatagramOffer.TOKEN_BYTES)
    }

    private val token = token.copyOf()
    private var cookie = 0L
    private var origin: Long? = null
    private var lastProbe: Long? = null
    private val pending = ArrayDeque<Probe>()
    private var lastConfirmed: Long? = null
    private var lastHeard = 0L
    private var lastFromHelper: Long? = null
    private var roundTripNanos = 0L
    private var epoch: Long? = null
    private var repair = ProgramRepair()

    /** Tracks the epoch announced on the control connection. Frames of any other are ignored. */
    fun follow(stream: ProgramStream?) {
        if (stream?.epoch == epoch) return
        epoch = stream?.epoch
        repair = ProgramRepair()
    }

    /** Whether the helper sends the program here. Otherwise it comes over the control connection. */
    fun isActive(atNanos: Long): Boolean = lastConfirmed?.let { atNanos - it < PATH_TIMEOUT_NANOS } ?: false

    /** The probe to send now, if one is due. */
    fun probe(atNanos: Long): ByteArray? {
        val start = origin ?: atNanos
        val due = lastProbe?.let { atNanos > it && atNanos - it >= PROBE_NANOS } ?: pending.lastOrNull()?.let { atNanos > it.sent } ?: true
        if (!due) return null
        val probe = Probe(atNanos - start, atNanos, cookie)
        origin = start
        lastProbe = atNanos
        pending.addLast(probe)
        if (pending.size > MAX_PENDING_PROBES) pending.removeFirst()
        return encodeProbe(token, probe.wireTimestamp, cookie)
    }

    /** Takes a datagram from the helper. Anything else is ignored. */
    fun receive(datagram: ByteArray, atNanos: Long): Event? {
        parseReply(datagram)?.let { return receiveReply(it, atNanos) }
        val arrivals = receiveProgram(datagram, atNanos)
        if (arrivals.isEmpty()) return null
        lastHeard = atNanos
        return Event.Program(arrivals)
    }

    /**
     * Gives up on an open path that went silent. The caller then asks for the program over the control connection,
     * from [Fallback.from] on. Probes start again without the cookie, so the path reopens only once it works both ways.
     */
    fun fallBack(atNanos: Long): Fallback? {
        if (!isActive(atNanos) || atNanos - lastHeard < SILENCE_NANOS) return null
        lastConfirmed = null
        cookie = 0
        return Fallback(repair.firstWanted)
    }

    /** Whether the helper has been quiet, on both connections, for as long as two lost datagrams would explain. */
    internal fun isStalled(atNanos: Long, datagramNanos: Long): Boolean =
        lastFromHelper?.let { atNanos - it > maxOf(MIN_STALL_NANOS, 2 * datagramNanos + STALL_MARGIN_NANOS) } ?: false

    /**
     * Takes the program frames of a datagram or bundle that came from the helper, over either connection. Those of
     * another epoch than the announced one are left out.
     */
    fun receiveProgram(datagram: ByteArray, atNanos: Long): List<ProgramArrival> {
        val packets = ProgramBundle.unpack(datagram).mapNotNull { data -> ProgramDatagram.parse(data)?.let { data to it } }
        val last = packets.lastOrNull()?.second ?: return emptyList()
        if (last.epoch != epoch) return emptyList()
        lastFromHelper = atNanos
        return packets.map { (data, packet) ->
            // A repaired frame did not wait.
            val waited = if (repair.isMissing(packet.sequence)) 0 else (last.sequence - packet.sequence) * DeliveryWindowEstimator.FRAME_DURATION_NANOS
            repair.receive(packet.sequence, packet.captureReferenceNanos, atNanos)
            ProgramArrival(data, packet.sequence, atNanos - waited)
        }
    }

    /** Takes a frame a neighbour brought (§10.9). */
    internal fun receiveFromNeighbour(packet: ProgramDatagram, atNanos: Long) {
        if (packet.epoch == epoch) repair.receive(packet.sequence, packet.captureReferenceNanos, atNanos)
    }

    internal val lateNeighbourSlots get() = repair.lateNeighbourSlots

    /** The next request for missing frames, while the path is open. Call again until it returns null. */
    fun repairRequest(atNanos: Long, fromNeighbour: (Long) -> Boolean = { false }): ByteArray? {
        val epoch = epoch
        if (!isActive(atNanos) || epoch == null) return null
        val request = repair.request(atNanos, roundTripNanos, fromNeighbour) ?: return null
        return encodeRepair(token, epoch, request.firstSequence, request.missing)
    }

    /** When a slot's delivery is judged, on the local clock (§10.2). The answer can be used on another thread. */
    fun repairDeadlines(clock: ClockEstimate?): (Long) -> Long? = repair.deadlines(clock)

    private fun receiveReply(reply: Reply, now: Long): Event? {
        val probe = pending.firstOrNull { it.wireTimestamp == reply.t0 } ?: return null
        pending.remove(probe)
        if (now < probe.sent || now - probe.sent >= SpeakerSession.PROBE_TIMEOUT_NANOS) return null
        val sample = ClockSample(probe.sent, reply.t1, reply.t2, now)
        if (!sample.isValid()) return null
        if (reply.cookie == probe.cookie) {
            lastConfirmed = now
        } else if (reply.cookie != cookie) {
            // The helper sees a new address. It sends there once the cookie comes back.
            cookie = reply.cookie
            lastProbe = null
        }
        roundTripNanos = sample.roundTripNanos
        lastHeard = now
        lastFromHelper = now
        return Event.Clock(sample)
    }

    internal data class Reply(val t0: Long, val t1: Long, val t2: Long, val cookie: Long)

    companion object {
        private const val PROBE_FORMAT = 0x50585001
        private const val REPLY_FORMAT = 0x50585101
        private const val REPAIR_FORMAT = 0x50584E01
        internal const val PROBE_BYTES = 36
        internal const val REPAIR_BYTES = 40

        /** The helper stops sending datagrams this long after the last valid probe. */
        const val PATH_TIMEOUT_NANOS = 5_000_000_000L

        /** The clock needs the fastest of many trips, and an open path a sign of life. */
        internal const val PROBE_NANOS = 250_000_000L

        /** Two probes go unanswered and no frame comes for this long: the path is gone. */
        internal const val SILENCE_NANOS = 500_000_000L
        private const val MIN_STALL_NANOS = 100_000_000L
        private const val STALL_MARGIN_NANOS = 40_000_000L
        private const val MAX_PENDING_PROBES = 8

        internal fun encodeProbe(token: ByteArray, t0: Long, cookie: Long): ByteArray =
            ByteBuffer.allocate(PROBE_BYTES).putInt(PROBE_FORMAT).put(token).putLong(t0).putLong(cookie).array()

        internal fun encodeRepair(token: ByteArray, epoch: Long, firstSequence: Long, missing: Long): ByteArray =
            ByteBuffer.allocate(REPAIR_BYTES).putInt(REPAIR_FORMAT).put(token).putInt(epoch.toInt()).putLong(firstSequence).putLong(missing).array()

        internal fun parseReply(datagram: ByteArray): Reply? {
            if (datagram.size != PROBE_BYTES) return null
            val bytes = ByteBuffer.wrap(datagram)
            if (bytes.int != REPLY_FORMAT) return null
            return Reply(bytes.long, bytes.long, bytes.long, bytes.long)
        }
    }
}
