package com.projx.core

import kotlin.math.floor

/**
 * Follows the reference clock through the drift between two devices' oscillators (`docs/PROTOCOL.md` §2).
 *
 * [ClockSyncEstimator] keeps the least-delayed sample, which ages by up to 50 µs a second and errs by half of what
 * its two trips differ. This one takes the fastest trip each way in every 5 s, whichever samples they are from, fits
 * a line through what they say, and projects it to the asked instant.
 */
class ClockDriftEstimator {
    private class Origin(val local: Long, val offset: Long)

    /** Trip times to the reference and back, off by the clocks' difference since the origin in opposite ways. */
    private class Point(val local: Long, val forward: Long, val back: Long, val roundTrip: Long)
    private class Bin {
        var forward = Double.POSITIVE_INFINITY
        var back = Double.POSITIVE_INFINITY
        var time = 0.0
        var count = 0
    }
    private class Fit(val w: Double, val x: Double, val y: Double)

    private var origin: Origin? = null
    private val points = ArrayDeque<Point>()

    /** Returns `false` and discards the sample when its timestamps are physically impossible. */
    fun add(sample: ClockSample): Boolean {
        if (!sample.isValid()) return false
        val local = sample.clientSend + (sample.clientReceive - sample.clientSend) / 2
        val offset = sample.offsetNanos
        var reference = origin
        val moved = reference?.let { exactDifference(offset, it.offset) }
        if (reference == null || moved == null || moved !in -RESTART_NANOS..RESTART_NANOS) {
            reference = Origin(local, offset)
            origin = reference
            points.clear()
        }
        val point = Point(
            local, sample.hostReceive - sample.clientSend - reference.offset, sample.clientReceive - sample.hostSend + reference.offset,
            sample.roundTripNanos,
        )
        points.addLast(point)
        val newest = points.maxOf { it.local }
        points.removeAll { newest - it.local > WINDOW_NANOS }
        while (points.size > MAX_SAMPLES) points.removeFirst()
        return true
    }

    val minRoundTripNanos: Long?
        get() = points.minOfOrNull { it.roundTrip }

    fun estimate(atNanos: Long): ClockEstimate? {
        val origin = origin ?: return null
        val least = minRoundTripNanos ?: return null
        var rate = 0.0
        var x = 0.0
        var y = 0.0
        // The clocks drift apart within a bin too, so each pass compares its trips along the rate found so far.
        repeat(PASSES) {
            val bins = sortedMapOf<Long, Bin>()
            for (point in points) {
                val elapsed = point.local - origin.local
                val at = elapsed.toDouble() / 1e9
                bins.getOrPut(Math.floorDiv(elapsed, BIN_NANOS)) { Bin() }.run {
                    forward = minOf(forward, point.forward - rate * at)
                    back = minOf(back, point.back + rate * at)
                    time += at
                    count++
                }
            }
            val fastest = bins.values.minOf { it.forward + it.back }
            // Delay beyond the least seen may all lie on one leg. The least itself is close to symmetric.
            val fit = bins.values.map { bin ->
                val error = fastest / 64 + (bin.forward + bin.back - fastest) / 2 + 5_000
                val time = bin.time / bin.count
                Fit(1 / (error * error), time, (bin.forward - bin.back) / 2 + rate * time)
            }
            val weight = fit.sumOf { it.w }
            x = fit.sumOf { it.w * it.x } / weight
            y = fit.sumOf { it.w * it.y } / weight
            val xx = fit.sumOf { it.w * (it.x - x) * (it.x - x) }
            val xy = fit.sumOf { it.w * (it.x - x) * (it.y - y) }
            rate = (xy / (xx + 1 / (EXPECTED_RATE * EXPECTED_RATE))).coerceIn(-MAX_RATE, MAX_RATE)
        }
        val elapsed = exactDifference(atNanos, origin.local) ?: return null
        val moved = y + rate * (elapsed.toDouble() / 1e9 - x)
        val rounded = if (moved < 0) -floor(-moved + 0.5) else floor(moved + 0.5)
        return try {
            ClockEstimate(Math.addExact(origin.offset, rounded.toLong()), least / 2)
        } catch (_: ArithmeticException) {
            null
        }
    }

    companion object {
        const val WINDOW_NANOS = 60_000_000_000L
        const val MAX_SAMPLES = 256
        internal const val BIN_NANOS = 5_000_000_000L
        private const val PASSES = 3

        /** Two device clocks drift apart by tens of ppm. The fit leans towards none until its samples say otherwise. */
        internal const val EXPECTED_RATE = 50_000.0
        internal const val MAX_RATE = 200_000.0

        /** A reference that moved this far was restarted. */
        internal const val RESTART_NANOS = 1_000_000_000L

        private fun exactDifference(a: Long, b: Long): Long? = try {
            Math.subtractExact(a, b)
        } catch (_: ArithmeticException) {
            null
        }
    }
}
