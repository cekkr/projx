package com.projx.core

import java.nio.ByteBuffer
import java.security.SecureRandom

/**
 * Trades program frames with nearby speakers over Bluetooth, beside the helper's (`docs/PROTOCOL.md` §10.9). Two
 * neighbours with time to spare each take half the program from the helper and swap. A speaker whose network went
 * silent gets everything from one neighbour. The transport owns the links and carries messages whole and in order.
 * Not thread-safe.
 */
class NeighbourExchange(
    /** 32 bits, random for each connection. It decides who takes which half, and who pairs with whom. */
    private val rank: Long = randomRank(),
) {
    class Outgoing(val id: String, val message: ByteArray)

    /** What a speaker tells one neighbour about itself. */
    internal enum class Standing {
        BUSY,
        WILLING,

        /** It picked this neighbour to share the program with. Two that picked each other share. */
        CHOSEN,

        /** Its network is silent and it wants everything from this neighbour. */
        CUT_OFF,
    }

    internal data class Status(val epoch: Long, val rank: Long, val standing: Standing)

    private class Neighbour {
        var standing = Standing.BUSY
        var rank = 0L
        var heard: Long? = null
    }

    private var stream: ProgramStream? = null
    private var mesh: ProgramMesh? = null
    private var firstHeld = 0L
    private var newest = 0L
    private val neighbours = sortedMapOf<String, Neighbour>()
    private var partner: String? = null
    private var restsUntil: Long? = null
    private var lastStatus: Long? = null
    private var hasNews = false
    var isSharing = false
        private set

    /** The half to take from the helper while a neighbour brings the other. */
    val half: Long?
        get() = if (isSharing) partnerNow?.let { if (rank < it.rank) 0L else 1L } else null

    /** A sorted map takes no null key. */
    private val partnerNow get() = partner?.let { neighbours[it] }

    fun follow(next: ProgramStream?) {
        if (next === stream) return
        stream = next
        mesh = null
    }

    fun connect(id: String): Boolean {
        if (neighbours.size >= ProgramMesh.MAX_NEIGHBOURS || id in neighbours) return false
        neighbours[id] = Neighbour()
        mesh?.connect(id)
        return true
    }

    fun disconnect(id: String) {
        neighbours.remove(id)
        mesh?.disconnect(id)
    }

    /** Keeps a frame of the followed stream for the neighbours, whichever way it came. False when it was already held. */
    fun hold(frame: ByteArray, sequence: Long, atNanos: Long): Boolean {
        val stream = stream ?: return false
        if (mesh == null) {
            mesh = ProgramMesh.start(stream, sequence)
            firstHeld = sequence
            newest = sequence
            for (id in neighbours.keys) mesh?.connect(id)
        }
        newest = maxOf(newest, sequence)
        if (newest - firstHeld >= WINDOW_SLOTS) {
            firstHeld = newest - WINDOW_SLOTS + 1
            mesh?.advanceWindow(startingAt = firstHeld)
        }
        if (mesh?.offer(frame, atNanos) != true) return false
        hasNews = true
        return true
    }

    /** Takes a neighbour's message. Returns the program frames in it, which the caller gives back through [hold]. */
    fun receive(message: ByteArray, from: String, atNanos: Long): List<ByteArray> {
        val neighbour = neighbours[from] ?: return emptyList()
        if (mesh?.receiveHaveMap(message, from, atNanos) == true) {
            hasNews = true
            return emptyList()
        }
        val status = parse(message) ?: return ProgramBundle.unpack(message)
        if (status.epoch == stream?.epoch) {
            neighbour.standing = status.standing
            neighbour.rank = status.rank
            neighbour.heard = atNanos
        }
        return emptyList()
    }

    /** Ends sharing and does not start again for a while. */
    fun rest(atNanos: Long) {
        partner = null
        isSharing = false
        restsUntil = atNanos + REST_NANOS
    }

    /**
     * Decides whom to share with and returns the messages due, each with its neighbour. [room] is how many bytes a
     * link takes now: frames that find none stay for the next call.
     */
    fun tick(atNanos: Long, canShare: Boolean, isCutOff: Boolean, room: (String) -> Int): List<Outgoing> {
        val stream = stream ?: return emptyList()
        choose(canShare && !isCutOff && !isResting(atNanos), atNanos)
        val messages = mutableListOf<Outgoing>()
        val map = if (lastStatus?.let { atNanos - it < STATUS_NANOS } == true) null else mesh?.haveMap()
        if (map != null) {
            lastStatus = atNanos
            val source = if (isCutOff) {
                neighbours.entries.firstOrNull { isHeard(it.value, atNanos) && it.value.standing != Standing.CUT_OFF }?.key
            } else null
            for (id in neighbours.keys) {
                val standing = when {
                    isCutOff -> if (id == source) Standing.CUT_OFF else Standing.BUSY
                    id == partner -> Standing.CHOSEN
                    isSharing || !canShare || isResting(atNanos) -> Standing.BUSY
                    else -> Standing.WILLING
                }
                messages += Outgoing(id, encode(Status(stream.epoch, rank, standing)))
                messages += Outgoing(id, map)
            }
        }
        if (hasNews) {
            hasNews = false
            for ((id, neighbour) in neighbours) {
                if (isHeard(neighbour, atNanos)) for (message in frames(id, neighbour, atNanos, room(id))) messages += Outgoing(id, message)
            }
        }
        return messages
    }

    /**
     * Every speaker takes the neighbour with the smallest combination of the two ranks. Both ends of a link see the
     * same number, so the smallest of all pairs up, then the next.
     */
    private fun choose(canShare: Boolean, now: Long) {
        if (isSharing) {
            val other = partnerNow
            if (canShare && other != null && isHeard(other, now) && other.standing == Standing.CHOSEN) return
            return rest(now)
        }
        partner = if (canShare) {
            neighbours.entries.filter { (_, other) ->
                isHeard(other, now) && other.rank != rank && (other.standing == Standing.WILLING || other.standing == Standing.CHOSEN)
            }.minByOrNull { it.value.rank xor rank }?.key
        } else null
        isSharing = partnerNow?.standing == Standing.CHOSEN
    }

    private fun isResting(now: Long) = restsUntil?.let { now < it } ?: false

    private fun isHeard(neighbour: Neighbour, now: Long) = neighbour.heard?.let { now - it <= SILENCE_NANOS } ?: false

    /** What this neighbour misses: my half as soon as it is here, everything if it is cut off, the rest once it is late. */
    private fun frames(id: String, neighbour: Neighbour, now: Long, room: Int): List<ByteArray> {
        val mesh = mesh ?: return emptyList()
        val standing = neighbour.standing
        val mine = if (id == partner && standing == Standing.CHOSEN) (if (rank < neighbour.rank) 0L else 1L) else null
        val due = mutableListOf<ByteArray>()
        var bytes = 0
        for (sequence in maxOf(firstHeld, newest - ProgramRepair.HORIZON_SLOTS + 1)..newest) {
            val wait = if (standing == Standing.CUT_OFF || mine == half(sequence)) 0L else SPARE_AFTER_NANOS
            mesh.sendRepair(sequence, to = id, nowLocalNanos = now, sendBeforeLocalNanos = Long.MAX_VALUE, afterNanos = wait) { frame ->
                val fits = bytes + frame.size <= room
                if (fits) {
                    bytes += frame.size
                    due += frame
                } else {
                    hasNews = true
                }
                fits
            }
        }
        return ProgramBundle.pack(due)
    }

    companion object {
        private const val FORMAT = 0x50585301
        private const val MESSAGE_BYTES = 13
        internal const val STATUS_NANOS = 50_000_000L

        /** Six messages that did not come. */
        internal const val SILENCE_NANOS = 300_000_000L

        /** After sharing ended, for whatever reason. */
        internal const val REST_NANOS = 10_000_000_000L

        /** A lost frame is first the helper's to repair, and a bundle may still be bringing it. */
        internal const val SPARE_AFTER_NANOS = 160_000_000L

        /** Blocks of this many slots go to one half or the other in turn. */
        internal const val HALF_SLOTS = 8L
        private const val WINDOW_SLOTS = 200L
        private const val MAX_RANK = 0xffff_ffffL

        internal fun randomRank(): Long = SecureRandom().nextInt().toLong() and MAX_RANK

        internal fun half(sequence: Long): Long = sequence / HALF_SLOTS % 2

        internal fun encode(status: Status): ByteArray =
            ByteBuffer.allocate(MESSAGE_BYTES).putInt(FORMAT).putInt(status.epoch.toInt()).putInt(status.rank.toInt())
                .put(status.standing.ordinal.toByte()).array()

        internal fun parse(message: ByteArray): Status? {
            if (message.size != MESSAGE_BYTES) return null
            val bytes = ByteBuffer.wrap(message)
            if (bytes.int != FORMAT) return null
            val epoch = bytes.int.toLong() and MAX_RANK
            val rank = bytes.int.toLong() and MAX_RANK
            val standing = Standing.entries.getOrNull(bytes.get().toInt()) ?: return null
            return if (epoch > 0) Status(epoch, rank, standing) else null
        }
    }
}
