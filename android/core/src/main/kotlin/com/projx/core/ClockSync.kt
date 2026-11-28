package com.projx.core

/**
 * One NTP-style request/reply exchange between a speaker and the host. All values are nanoseconds.
 *
 * [clientSend] and [clientReceive] are read from the speaker's local clock; [hostReceive] and [hostSend]
 * from the host clock. See `docs/PROTOCOL.md` §2.
 */
data class ClockSample(
    val clientSend: Long,
    val hostReceive: Long,
    val hostSend: Long,
    val clientReceive: Long,
) {
    /** Host clock minus local clock, assuming symmetric network paths. */
    val offsetNanos: Long
        get() {
            val outbound = hostReceive - clientSend
            val inbound = hostSend - clientReceive
            if ((outbound < 0) != (inbound < 0)) return (outbound + inbound) / 2
            return outbound / 2 + inbound / 2 + (outbound % 2 + inbound % 2) / 2
        }

    /** Network time spent in flight, excluding the host's processing time. */
    val roundTripNanos: Long
        get() = (clientReceive - clientSend) - (hostSend - hostReceive)

    internal fun isValid(): Boolean {
        if (clientReceive < clientSend || hostSend < hostReceive) return false
        return try {
            val elapsed = Math.subtractExact(clientReceive, clientSend)
            val processing = Math.subtractExact(hostSend, hostReceive)
            Math.subtractExact(hostReceive, clientSend)
            Math.subtractExact(hostSend, clientReceive)
            elapsed >= processing
        } catch (_: ArithmeticException) {
            false
        }
    }
}

/** Offset between the host clock and the local clock, with its error bound. */
data class ClockEstimate(
    /** Host clock minus local clock. */
    val offsetNanos: Long,
    /** Upper bound of the offset error: half of the round trip of the sample that produced it. */
    val uncertaintyNanos: Long,
) {
    fun hostToLocal(hostNanos: Long): Long = hostNanos - offsetNanos

    fun localToHost(localNanos: Long): Long = localNanos + offsetNanos
}

/**
 * Keeps a sliding window of clock samples and estimates the host offset from the least-delayed one.
 *
 * The sample with the smallest round trip has the least queuing delay and therefore the smallest possible
 * asymmetry error, so it is preferred over an average. Not thread-safe; confine each instance to one thread
 * or coroutine.
 */
class ClockSyncEstimator(val windowSize: Int = DEFAULT_WINDOW_SIZE) {
    init {
        require(windowSize > 0) { "windowSize must be positive" }
    }

    private val window = ArrayDeque<ClockSample>(windowSize)

    val samples: List<ClockSample>
        get() = window.toList()

    /**
     * Adds a sample to the window. Returns `false` and discards the sample when its timestamps are
     * physically impossible.
     */
    fun add(sample: ClockSample): Boolean {
        if (!sample.isValid()) return false
        window.addLast(sample)
        while (window.size > windowSize) {
            window.removeFirst()
        }
        return true
    }

    /** The accepted sample with the smallest round trip; the earliest one wins ties. */
    val bestSample: ClockSample?
        get() = window.minByOrNull { it.roundTripNanos }

    val estimate: ClockEstimate?
        get() = bestSample?.let { ClockEstimate(it.offsetNanos, it.roundTripNanos / 2) }

    companion object {
        const val DEFAULT_WINDOW_SIZE = 32
    }
}
