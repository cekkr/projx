package com.projx.core

/** Which slots of one epoch are missing, and when to ask the helper for them again (`docs/PROTOCOL.md` §10.8). */
class ProgramRepair {
    data class Request(val firstSequence: Long, val missing: Long)

    private class Gap(val noticed: Long) {
        var asked: Long? = null
        var requests = 0
    }

    private val missing = sortedMapOf<Long, Gap>()
    var newestSequence: Long? = null
        private set
    private var newestCapture = 0L

    /** How often a neighbour did not bring a slot in time and the helper was asked for it. */
    internal var lateNeighbourSlots = 0
        private set

    fun receive(sequence: Long, captureReferenceNanos: Long, atNanos: Long) {
        val last = newestSequence
        if (last != null && sequence <= last) {
            missing.remove(sequence)
            return
        }
        if (last != null) {
            for (slot in maxOf(last + 1, sequence - HORIZON_SLOTS + 1) until sequence) missing[slot] = Gap(atNanos)
        }
        newestSequence = sequence
        newestCapture = captureReferenceNanos
        missing.keys.removeAll { sequence - it >= HORIZON_SLOTS }
    }

    /** The first slot worth sending again, or the next one to come. */
    val firstWanted: Long?
        get() = missing.keys.firstOrNull() ?: newestSequence?.takeIf { it != Long.MAX_VALUE }?.plus(1)

    internal fun isMissing(sequence: Long): Boolean = sequence in missing

    /**
     * The next request due, as its first slot and a bitmap from it. Ask again until it returns null. [fromNeighbour]
     * tells which slots a neighbour is bringing.
     */
    fun request(atNanos: Long, roundTripNanos: Long, fromNeighbour: (Long) -> Boolean = { false }): Request? {
        val retry = maxOf(MIN_RETRY_NANOS, roundTripNanos + roundTripNanos / 2)
        val due = missing.filter { (slot, gap) ->
            val asked = gap.asked
            if (asked == null) atNanos - gap.noticed >= (if (fromNeighbour(slot)) NEIGHBOUR_NANOS else REORDER_NANOS)
            else gap.requests < MAX_REQUESTS && atNanos - asked >= retry
        }
        val first = due.keys.minOrNull() ?: return null
        var bitmap = 0L
        for ((slot, gap) in due) {
            if (slot - first >= REQUEST_SLOTS) continue
            bitmap = bitmap or (1L shl (slot - first).toInt())
            if (gap.asked == null && fromNeighbour(slot)) lateNeighbourSlots++
            gap.asked = atNanos
            gap.requests++
        }
        return Request(first, bitmap)
    }

    /**
     * When a slot's delivery is judged: the horizon after its capture, slots being 10 ms apart. The answer holds
     * what is known now, so another thread may use it.
     */
    fun deadlines(clock: ClockEstimate?): (Long) -> Long? {
        val newest = newestSequence
        val capture = newestCapture
        if (newest == null || clock == null) return { null }
        return { sequence ->
            try {
                val after = Math.addExact(Math.multiplyExact(sequence - newest, DeliveryWindowEstimator.FRAME_DURATION_NANOS), HORIZON_NANOS)
                differenceOfSums(capture, after, clock.offsetNanos)
            } catch (_: ArithmeticException) {
                null
            }
        }
    }

    companion object {
        /** A slot is asked for during the second after its capture. Delivery is judged then (§10.2). */
        const val HORIZON_SLOTS = 100L
        const val HORIZON_NANOS = HORIZON_SLOTS * DeliveryWindowEstimator.FRAME_DURATION_NANOS

        /** Slots in one request. */
        internal const val REQUEST_SLOTS = 64L

        /** Packets overtake each other by less than this. */
        internal const val REORDER_NANOS = 5_000_000L

        /** A slot a neighbour brings has this much longer (§10.9). */
        internal const val NEIGHBOUR_NANOS = 100_000_000L
        internal const val MIN_RETRY_NANOS = 20_000_000L
        internal const val MAX_REQUESTS = 4
    }
}
