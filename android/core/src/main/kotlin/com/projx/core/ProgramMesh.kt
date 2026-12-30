package com.projx.core

/**
 * Phone-side repair policy for one announced stream. The transport serializes calls
 * and supplies a distinct link identifier for each authenticated connection.
 */
class ProgramMesh private constructor(private val relay: ProgramRelayBuffer, private var firstSequence: Long) {
    private class Snapshot(val map: ProgramHaveMap, val receivedLocalNanos: Long)
    private class Link(val attempts: ProgramFrameBuffer<Boolean>) {
        var snapshot: Snapshot? = null
    }

    private val links = mutableMapOf<String, Link>()
    val stream get() = relay.stream

    /** Link IDs are local to the transport. A second registration leaves the live link intact. */
    fun connect(linkId: String): Boolean {
        if (links.size >= MAX_NEIGHBOURS || linkId in links) return false
        val attempts = ProgramFrameBuffer.start<Boolean>(firstSequence) ?: return false
        links[linkId] = Link(attempts)
        return true
    }

    fun disconnect(linkId: String) {
        links.remove(linkId)
    }

    /** Pass program datagrams from either route with their original local receipt time. */
    fun offer(datagram: ByteArray, arrivalLocalNanos: Long): Boolean = relay.offer(datagram, arrivalLocalNanos)

    fun haveMap(): ByteArray? = relay.haveMap()?.encode()

    fun advanceWindow(startingAt: Long): Boolean {
        if (!relay.advanceWindow(startingAt)) return false
        firstSequence = startingAt
        for (link in links.values) link.attempts.advance(to = startingAt)
        return true
    }

    fun receiveHaveMap(message: ByteArray, from: String, receivedLocalNanos: Long): Boolean {
        val link = links[from] ?: return false
        val map = ProgramHaveMap.parse(message) ?: return false
        if (map.epoch != stream.epoch || map.firstSequence < stream.firstSequence) return false
        val snapshot = link.snapshot
        if (snapshot != null &&
            (receivedLocalNanos < snapshot.receivedLocalNanos || !map.isUpdate(snapshot.map))
        ) return false
        link.snapshot = Snapshot(map, receivedLocalNanos)
        return true
    }

    /**
     * Returns true only if the synchronous, non-reentrant send callback admits the repair.
     * The caller includes link time in the latest useful send instant.
     */
    fun sendRepair(
        sequence: Long,
        to: String,
        nowLocalNanos: Long,
        sendBeforeLocalNanos: Long,
        afterNanos: Long = ProgramRelayBuffer.REPAIR_AFTER_NANOS,
        enqueue: (ByteArray) -> Boolean,
    ): Boolean {
        val link = links[to] ?: return false
        val snapshot = link.snapshot ?: return false
        if (link.attempts.packet(at = sequence) != null || snapshot.map.has(sequence) != false) return false
        if (nowLocalNanos < snapshot.receivedLocalNanos ||
            nowLocalNanos - snapshot.receivedLocalNanos !in 0..MAX_HAVE_MAP_AGE_NANOS
        ) return false
        val packet = relay.repairDatagram(sequence, nowLocalNanos, sendBeforeLocalNanos, afterNanos) ?: return false
        if (!enqueue(packet)) return false
        link.attempts.offer(sequence, true)
        return true
    }

    companion object {
        const val MAX_NEIGHBOURS = 4
        const val MAX_HAVE_MAP_AGE_NANOS = 100_000_000L

        fun start(stream: ProgramStream, firstSequence: Long): ProgramMesh? =
            ProgramRelayBuffer.start(stream, firstSequence)?.let { ProgramMesh(it, firstSequence) }
    }
}
