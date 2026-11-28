package com.projx.core

/**
 * Source of monotonic time in nanoseconds on the local device.
 *
 * Scheduling code depends on this interface instead of reading the system clock directly so tests can
 * inject deterministic time.
 */
fun interface MonotonicClock {
    fun nowNanos(): Long
}

/**
 * `CLOCK_MONOTONIC` on Android, the same time base as `android.media.AudioTimestamp.nanoTime`.
 *
 * On a desktop JVM (unit tests) the origin is arbitrary; only differences are meaningful there.
 */
object SystemMonotonicClock : MonotonicClock {
    override fun nowNanos(): Long = System.nanoTime()
}
