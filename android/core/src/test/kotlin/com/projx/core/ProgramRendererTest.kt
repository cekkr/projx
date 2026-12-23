package com.projx.core

import java.io.File
import kotlin.math.abs
import kotlin.math.ceil
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The `docs/PROTOCOL.md` §9.7 equalizer and §4.1 renderer. Mirrors `ProgramRendererTests.swift`. */
class ProgramRendererTest {
    private val neutral = BandControls.neutral(List(FrequencyBands.COUNT) { true })

    @Test
    fun equalizerMatchesTheReferenceKernel() {
        val equalizer = BandEqualizer(neutral)
        val noise = Noise()
        for (fields in vectors("band-equalizer-vectors.tsv")) {
            when (fields[1]) {
                "controls" -> equalizer.retarget(
                    BandControls(fields[2].split(",").map { it.toDoubleOrNull() }, fields[3].split(",").map { it.toLong() }),
                )
                "reset" -> equalizer.reset()
                else -> {
                    var output = FloatArray(0)
                    repeat(fields[4].toInt()) { output = equalizer.process(noise.slot()) }
                    fields[5].split(",").map { it.toFloat() }.zip(listOf(0, 119, 240, 479)).forEach { (value, index) ->
                        assertTrue("step ${fields[0]}", abs(output[index] - value) < 0.01)
                    }
                }
            }
        }
    }

    @Test
    fun neutralControlsOnlyDelayTheProgram() {
        val equalizer = BandEqualizer(neutral)
        val noise = Noise()
        val slots = List(4) { noise.slot() }
        val input = slots.flatMap { it.toList() }
        val output = slots.flatMap { equalizer.process(it).toList() }
        assertTrue(output.take(784).all { abs(it) < 0.01 })
        assertTrue(output.drop(784).zip(input).all { (a, b) -> abs(a - b) < 0.01 })
        assertEquals(BandEqualizer.LATENCY_NANOS, roundHalfAwayFromZero(784.0 / 48_000 * 1e9))
        assertEquals(ProgramRenderer.REACH_NANOS, roundHalfAwayFromZero(32.0 / 48_000 * 1e9))
    }

    @Test
    fun sharedRendererTrace() {
        val renderer = ProgramRenderer()
        val noise = Noise()
        for (fields in vectors("program-renderer-vectors.tsv")) {
            val context = "step ${fields[0]}"
            val first = fields[3].toDoubleOrNull()
            var write: ProgramPcmWrite? = null
            var frames = 0
            for (slot in 0 until fields[2].toInt()) {
                write = renderer.render(
                    if (fields[1] == "silence") FloatArray(480) else noise.slot(),
                    startFrame = first?.let { ceil(it + slot * fields[4].toDouble()).toLong() },
                    contentRate = fields[5].toDouble(), earliestWritableFrame = fields[6].toLong(),
                )
                frames += write?.samples?.size ?: 0
            }
            assertEquals(context, fields[7], write?.startFrame?.toString() ?: "-")
            assertEquals(context, fields[8], frames.toString())
            assertEquals(context, fields[9].toDouble(), renderer.errorFrames, 1e-5)
            if (write == null) {
                assertEquals(context, "-", fields[10])
                continue
            }
            fields[10].split(",").map { it.toInt() }.forEachIndexed { index, value ->
                assertTrue(context, abs(write.samples[index * (write.samples.size - 1) / 3] - value) <= 1)
            }
        }
    }

    @Test
    fun outputClockTrackerMeasuresTheRateOfOneRoute() {
        val tracker = OutputClockTracker()
        assertNull(tracker.clock)
        // 48,004.8 frames a second, with timestamps up to 40 µs late.
        fun anchor(millis: Long, late: Long = 0) =
            OutputClockAnchor(framePosition = millis * 480_048 / 10_000, localNanos = 1_000_000_000 + millis * 1_000_000 + late)
        assertTrue(tracker.observe(anchor(0)) && tracker.clock == null)
        assertTrue(tracker.observe(anchor(90)) && tracker.clock == null)
        assertTrue(tracker.observe(anchor(100)))
        assertEquals(9_600L, tracker.clock?.framePosition(1_200_000_000))
        for (millis in 200L..20_000 step 100) assertTrue(tracker.observe(anchor(millis, if (millis % 300 == 0L) 40_000 else 0)))
        val clock = requireNotNull(tracker.clock)
        assertEquals(960_096L, clock.latest.framePosition)
        assertTrue(requireNotNull(clock.framePosition(22_000_000_000)) in 1_008_100L..1_008_102L)
        assertNull(clock.framePosition(23_000_000_001))
        // A repeated timestamp, or one whose counter stood still, changes nothing.
        assertTrue(tracker.observe(anchor(20_000)))
        assertTrue(tracker.observe(OutputClockAnchor(framePosition = 960_096, localNanos = 21_500_000_000)))
        assertEquals(21_000_000_000L, tracker.clock?.latest?.localNanos)
        // Core Audio revises the time of a frame it already reported by some microseconds.
        assertTrue(tracker.observe(anchor(20_000, late = -15_000)))
        assertEquals(21_000_000_000L, tracker.clock?.latest?.localNanos)
        assertFalse(tracker.observe(anchor(19_000)))
        assertFalse(tracker.observe(OutputClockAnchor(framePosition = 5, localNanos = 22_000_000_000)))
    }

    @Test
    fun outputClockTrackerDropsImpossibleTimestamps() {
        val tracker = OutputClockTracker()
        // A route whose first timestamp is 20 ms early, then right.
        assertTrue(tracker.observe(OutputClockAnchor(framePosition = 0, localNanos = 0)))
        for (millis in 50L..150 step 50) {
            assertTrue(tracker.observe(OutputClockAnchor(framePosition = millis * 48, localNanos = 20_000_000 + millis * 1_000_000)))
            assertNull(tracker.clock)
        }
        assertTrue(tracker.observe(OutputClockAnchor(framePosition = 9_600, localNanos = 220_000_000)))
        assertEquals(48_000L, tracker.clock?.framePosition(1_020_000_000))
    }

    @Test
    fun keepsWhatTheHardwareHasNotPassed() {
        val write = ProgramPcmWrite(startFrame = 100, samples = shortArrayOf(1, 2, 3))
        assertEquals(100L, write.remaining(Long.MIN_VALUE)?.startFrame)
        assertArrayEquals(shortArrayOf(1, 2, 3), write.remaining(100)?.samples)
        val rest = requireNotNull(write.remaining(102))
        assertEquals(102L, rest.startFrame)
        assertArrayEquals(shortArrayOf(3), rest.samples)
        assertNull(write.remaining(103))
        assertNull(write.remaining(Long.MAX_VALUE))
        assertNull(ProgramPcmWrite(startFrame = Long.MIN_VALUE, samples = shortArrayOf(1)).remaining(Long.MAX_VALUE))
    }

    private fun vectors(name: String): List<List<String>> =
        File("../../docs/$name").readLines().drop(1).filter { it.isNotEmpty() }.map { it.split("\t") }
}

/** The traces' input: 15 random bits a sample. */
private class Noise {
    private var state = 1

    fun slot() = FloatArray(480) {
        state = state * 1_664_525 + 1_013_904_223
        ((state ushr 17) - 16_384).toFloat()
    }
}
