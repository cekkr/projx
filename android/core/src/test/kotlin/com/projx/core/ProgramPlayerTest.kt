package com.projx.core

import java.nio.ByteBuffer
import kotlin.math.E
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.sqrt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The whole path from datagrams to hardware frames (`docs/PROTOCOL.md` §4.1), on a simulated output whose
 * clock drifts. Mirrors `ProgramPlayerTests.swift`.
 */
class ProgramPlayerTest {
    @Test
    fun meetsTheAppointmentsThroughClockDriftWithoutASeam() {
        for (drift in listOf(-150e-6, 90e-6)) {
            val rig = Rig(drift)
            rig.player.follow(plan(delay = 80_000_000))
            rig.run(slots = 1_000)
            assertTrue(rig.writes.size > 980 && rig.seams == 0)
            // An unknown drift moves a critically damped loop by drift / (0.8 e) before it is learned.
            assertTrue(rig.worstErrorMicros(from = 0.3, to = 3.0) { 80.0 } < abs(drift) * 1e6 / (0.8 * E) + 5)
            assertTrue(rig.worstErrorMicros(from = 8.0, to = 9.8) { 80.0 } < 5)
        }
    }

    /** 1,294 ppm is a Mac's converter. A clock step used to hold the loop at its limit, below the rate it needed. */
    @Test
    fun staysInStepOnAFarOffConverterWhenTheClockMoves() {
        for (drift in listOf(-1_900e-6, 1_294e-6)) {
            val rig = Rig(drift)
            rig.player.follow(plan(delay = 80_000_000))
            rig.run(slots = 50)
            rig.clockErrorNanos = if (drift < 0) 800_000 else -800_000
            rig.run(slots = 1_150)
            assertEquals(0, rig.seams)
            assertTrue(rig.worstErrorMicros(from = 9.0, to = 11.5) { if (drift < 0) 80.8 else 79.2 } < 20)
        }
    }

    @Test
    fun movesToANewDelayAlongTheRamp() {
        val rig = Rig(drift = 40e-6)
        rig.player.follow(plan(delay = 80_000_000))
        rig.run(slots = 500)
        rig.player.follow(plan(version = 2, delay = 83_000_000))
        val start = rig.lastSlot / 100.0 - BandEqualizer.LATENCY_NANOS / 1e9
        rig.run(slots = 800)
        assertEquals(0, rig.seams)
        assertTrue(rig.worstErrorMicros(from = 11.8, to = 12.8) { 83.0 } < 5)
        assertTrue(
            rig.worstErrorMicros(from = 4.5, to = 12.8) { time ->
                // The ramp runs on the PA's timeline, one delay earlier than it is heard, and takes 5.886 s for 3 ms.
                val v = min(1.0, max(0.0, (time - 0.0815 - start) / 5.886))
                80 + 3 * v * v * v * (10 + v * (-15 + 6 * v))
            } < 12,
        )
    }

    @Test
    fun correctsAClockStepSmoothlyAndAWrongClockInSilence() {
        val rig = Rig(drift = 0.0)
        rig.player.follow(plan(delay = 80_000_000))
        rig.run(slots = 400)
        rig.clockErrorNanos = 1_000_000
        rig.run(slots = 800)
        assertEquals(0, rig.seams)
        assertTrue(rig.worstErrorMicros(from = 10.0, to = 11.5) { 81.0 } < 45)
        rig.clockErrorNanos = 9_000_000
        rig.run(slots = 100)
        assertTrue(rig.worstErrorMicros(from = 12.3, to = 12.8) { 89.0 } < 60)
        assertTrue("fades hide the jump", rig.largestStep < 0.2)
        assertEquals("8 ms of silence", 1, rig.seams)
    }

    @Test
    fun concealsShortGapsAndFadesLongOnesOnTheSameTimeline() {
        val rig = Rig(drift = 60e-6)
        rig.player.follow(plan(delay = 80_000_000))
        rig.lost = setOf(300, 301, 500, 501, 502, 503, 504, 505)
        rig.run(slots = 900)
        assertEquals(0, rig.seams)
        assertTrue("two concealed slots", rig.level(at = 3.09) > 0.6)
        assertTrue("silent after the fade", rig.level(at = 5.125) < 0.01)
        assertTrue(rig.worstErrorMicros(from = 5.4, to = 8.5) { 80.0 } < 25)
        assertTrue(rig.largestStep < 0.2)
    }

    @Test
    fun startsLateJoinersAndSpeakersWithoutAPlanAtTheNewestSlots() {
        val rig = Rig(drift = 0.0)
        rig.run(slots = 700)
        assertTrue(rig.writes.isEmpty())
        rig.player.follow(plan(delay = 400_000_000))
        rig.run(slots = 300)
        assertTrue(rig.seams == 0 && rig.writes.isNotEmpty())
        assertTrue(rig.worstErrorMicros(from = 7.5, to = 9.5) { 400.0 } < 60)
        // Losing the plan clears the output, and the next one starts at its own delay at once.
        rig.player.follow(null)
        rig.restartOutput()
        rig.run(slots = 50)
        rig.player.follow(plan(version = 3, delay = 100_000_000))
        rig.run(slots = 300)
        assertTrue(rig.worstErrorMicros(from = 11.5, to = 13.0) { 100.0 } < 60)
    }

    @Test
    fun recoversFromAnOutputThatRanAhead() {
        val rig = Rig(drift = 0.0)
        rig.player.follow(plan(delay = 80_000_000))
        rig.run(slots = 300)
        rig.stallNanos = 200_000_000
        rig.run(slots = 300)
        assertEquals(1, rig.seams)
        assertTrue(rig.worstErrorMicros(from = 3.8, to = 5.8) { 80.0 } < 60)
    }

    @Test
    fun appliesTheBandGainsAndNeverExceedsTheProgram() {
        val rig = Rig(drift = 0.0)
        rig.player.follow(plan(delay = 80_000_000, gains = listOf(0.0, 0.0, 0.0, -12.0, 0.0, null)))
        rig.run(slots = 300)
        assertTrue(abs(rig.level(at = 2.0) - 0.255) < 0.02)
        rig.player.follow(plan(version = 2, delay = 80_000_000))
        rig.run(slots = 300)
        assertTrue(abs(rig.level(at = 5.5) - 0.98) < 0.02)
        assertTrue(rig.writes.all { write -> write.samples.all { abs(it.toInt()) <= 16_500 } })
    }

    @Test
    fun reportsItsLatencyAndIgnoresImpossibleInstants() {
        val rig = Rig(drift = 0.0)
        for (presentation in listOf(Long.MAX_VALUE, Long.MIN_VALUE, 1L shl 62)) {
            assertFalse(rig.player.offer(Rig.datagram(0, presentation), arrivalLocalNanos = 0, clockAtReceipt = null))
        }
        rig.run(slots = 100)
        rig.player.finalizeDueDeliverySlots(nowLocalNanos = Long.MAX_VALUE) { 0 }
        val own = rig.player.minimumDelayNanos(outputLatencyNanos = 10_000_000, decodeNanos = 1_000_000, paOutputLatencyNanos = 0)
        val receiver = rig.player.receiver.deliveryBound()
            .minimumDelayNanos(outputLatencyNanos = 10_000_000, decodeNanos = 1_000_000, paOutputLatencyNanos = 0)
        assertEquals(
            min(DeliveryWindowEstimator.MAX_DELAY_NANOS, receiver + BandEqualizer.LATENCY_NANOS + ProgramRenderer.REACH_NANOS), own,
        )
        assertEquals(3_000_000_000L, rig.player.minimumDelayNanos(outputLatencyNanos = 0, decodeNanos = Long.MAX_VALUE, paOutputLatencyNanos = 0))
    }

    @Test
    fun keepsAPlanThatNearlyAllFramesStillMeet() {
        val rig = Rig(drift = 0.0)
        rig.run(slots = 100)
        rig.player.finalizeDueDeliverySlots(nowLocalNanos = Long.MAX_VALUE) { if (it < 90) Long.MAX_VALUE else null }
        val minimum = rig.player.minimumDelayNanos(outputLatencyNanos = 10_000_000, decodeNanos = 1_000_000, paOutputLatencyNanos = 0)
        // The minimum holds 20 ms of margin, so a plan just under it is still met. One far under it is not.
        for ((delay, reported) in listOf(minimum - 15_000_000 to minimum - 15_000_000, 0L to minimum, minimum + 5_000_000 to minimum)) {
            rig.player.follow(plan(delay = delay))
            assertEquals(reported, rig.player.minimumDelayNanos(outputLatencyNanos = 10_000_000, decodeNanos = 1_000_000, paOutputLatencyNanos = 0))
        }
    }

    @Test
    fun leavesTheFirstSecondOutOfTheDeliveryWindow() {
        val rig = Rig(drift = 0.0)
        // An app that is still starting reads its first frames late.
        rig.stallNanos = 300_000_000
        rig.run(slots = 250)
        for (judged in listOf(60L, 120L, 180L)) {
            rig.player.finalizeDueDeliverySlots(nowLocalNanos = Long.MAX_VALUE) { if (it < judged) Long.MAX_VALUE else null }
            assertEquals(null, rig.player.measuredDelivery)
        }
        rig.player.finalizeDueDeliverySlots(nowLocalNanos = Long.MAX_VALUE) { if (it < 240) Long.MAX_VALUE else null }
        val delivery = requireNotNull(rig.player.measuredDelivery)
        assertEquals(0, delivery.missingFrameCount)
        assertTrue(requireNotNull(delivery.availabilityNanos) <= 30_000_000)
    }

    @Test
    fun measuresTheOutputLatencyFromTheWritableFrame() {
        val clock = requireNotNull(
            OutputClock.create(OutputClockAnchor(0, 0), OutputClockAnchor(48_000, 1_000_000_000), maxExtrapolationNanos = 1_000_000_000),
        )
        val output = ProgramOutputState(clock, earliestWritableFrame = 52_800, acousticLatencyNanos = 7_000_000)
        assertEquals(97_000_000L, output.latencyNanos(atLocalNanos = 1_010_000_000))
        assertEquals("never negative", 7_000_000L, output.latencyNanos(atLocalNanos = 1_500_000_000))
        assertEquals(null, output.latencyNanos(atLocalNanos = 2_000_000_001))
    }

    private fun plan(version: Long = 1, delay: Long, gains: List<Double?> = List(6) { 0.0 }) =
        SpeakerPlan(version, delay, BandControls(gains, BandControls.ZERO_RESIDUALS))
}

/**
 * A 1,260 Hz program, a network that delivers each slot 25 ms after capture, and an output whose converter runs
 * [drift] fast. Times are seconds of program on the reference clock; the local clock is 1 s behind it.
 */
private class Rig(private val drift: Double) {
    val player: ProgramPlayer
    var lost: Set<Long> = emptySet()
    var clockErrorNanos = 0L
    var stallNanos = 0L
    var writes = mutableListOf<ProgramPcmWrite>()
        private set
    var lastSlot = 0L
        private set
    private var tracker = OutputClockTracker()
    private var queue = requireNotNull(ProgramPcmQueue.create(startingAt = 0, capacityFrames = ProgramPcmQueue.MAX_FRAMES))
    private var sent = 0L
    private var now = ORIGIN - OFFSET
    private var timelineStart = now - 300_000_000

    init {
        val opusHead = "4f707573486561640101000080bb0000000000"
        val stream = requireNotNull(ProgramStream.parse(mapOf("epoch" to 7, "firstSequence" to "0", "opusHead" to opusHead)))
        player = requireNotNull(ProgramPlayer.start(stream, firstSequence = 0))
    }

    private fun frame(atLocal: Long): Long = floor((atLocal - timelineStart) * 48 / 1e6 * (1 + drift)).toLong()

    fun restartOutput() {
        player.resetOutput()
        tracker = OutputClockTracker()
        timelineStart = now
        writes = mutableListOf()
        queue = requireNotNull(ProgramPcmQueue.create(startingAt = 0, capacityFrames = ProgramPcmQueue.MAX_FRAMES))
    }

    fun run(slots: Long) {
        val end = sent + slots
        while (sent < end) {
            now += WAKE + stallNanos
            stallNanos = 0
            // The PA presents a slot 5 ms after its capture; its datagram arrives 20 ms later.
            while (ORIGIN + sent * 10_000_000 + 20_000_000 <= now + OFFSET && sent < end) {
                if (sent !in lost) player.offer(datagram(sent, ORIGIN + sent * 10_000_000), arrivalLocalNanos = now, clockAtReceipt = clock)
                sent++
            }
            val presented = frame(now)
            assertTrue(tracker.observe(OutputClockAnchor(presented, local(presented).roundToLong())))
            val mapping = tracker.clock ?: continue
            queue.discard(beforeFrame = presented + 480)
            val output = ProgramOutputState(mapping, earliestWritableFrame = presented + 480, acousticLatencyNanos = ACOUSTIC)
            while (true) {
                val slot = player.nextSlot(clock, output, localNowNanos = now) ?: break
                lastSlot = slot.sequence
                val pcm = ProgramPcmFrame.create(ShortArray(480) { sample((slot.sequence * 480 + it).toDouble()) })
                val decode = if (slot.packet == null) ProgramOpusDecode(null, pcm) else ProgramOpusDecode(pcm, null)
                val decision = requireNotNull(player.finish(slot, decode, clock, output, localNowNanos = now))
                assertFalse(decision.clearQueuedAudio)
                decision.write?.let {
                    assertTrue(queue.offer(it))
                    writes.add(it)
                }
            }
        }
    }

    private val clock get() = ClockEstimate(offsetNanos = OFFSET - clockErrorNanos, uncertaintyNanos = 0)

    /** Writes that do not continue the one before. */
    val seams get() = writes.zipWithNext().count { (a, b) -> a.startFrame + a.samples.size != b.startFrame }

    /** Program seconds heard at an output frame, without any compensation delay. */
    private fun heard(frame: Long): Double = (local(frame) + (OFFSET + ACOUSTIC - ORIGIN).toDouble()) / 1e9

    private fun local(frame: Long): Double = timelineStart + frame / (0.048 * (1 + drift)) * 1_000

    /** Worst time of the tone against its appointment, over 50 ms windows. [delay] is in milliseconds. */
    fun worstErrorMicros(from: Double, to: Double, delay: (Double) -> Double): Double {
        val sums = mutableMapOf<Int, DoubleArray>()
        for (write in writes) {
            val start = heard(write.startFrame)
            if (start <= from || start >= to) continue
            val sum = sums.getOrPut((start * 20).toInt()) { DoubleArray(3) }
            write.samples.forEachIndexed { index, sample ->
                val time = heard(write.startFrame + index)
                val angle = 2 * PI * TONE * (time - delay(time) / 1_000)
                sum[0] += sample * sin(angle)
                sum[1] += sample * cos(angle)
                sum[2]++
            }
        }
        val measured = sums.values.filter { it[2] > 2_000 }
        assertTrue(measured.size > 5)
        return measured.maxOf { abs(atan2(it[1], it[0])) / (2 * PI * TONE) * 1e6 }
    }

    /** RMS around a program time, relative to the program's own. */
    fun level(at: Double): Double {
        val near = writes.flatMap { write ->
            write.samples.filterIndexed { index, _ -> abs(heard(write.startFrame + index) - at) < 0.005 }
        }
        return if (near.isEmpty()) 0.0 else sqrt(2 * near.sumOf { it.toDouble() * it } / near.size) / 16_384
    }

    /** The largest step between neighbouring output frames, relative to full program amplitude. */
    val largestStep: Double
        get() {
            var worst = 0
            var last: Int? = null
            for ((write, next) in writes.zipWithNext()) {
                for (sample in write.samples) {
                    last?.let { worst = max(worst, abs(sample - it)) }
                    last = sample.toInt()
                }
                if (write.startFrame + write.samples.size != next.startFrame) last = 0
            }
            return worst / 16_384.0
        }

    companion object {
        private const val TONE = 1_260.0
        private const val OFFSET = 1_000_000_000L
        private const val ORIGIN = 5_000_000_000L
        private const val ACOUSTIC = 4_000_000L
        private const val WAKE = 5_000_000L

        fun datagram(sequence: Long, presentation: Long): ByteArray =
            ByteBuffer.allocate(34).putInt(0x50584101).putInt(7).putLong(sequence).putLong(presentation - 5_000_000)
                .putLong(presentation).put(0xf0.toByte()).put(1).array()

        private fun sample(frame: Double): Short = roundHalfAwayFromZero(16_384 * sin(2 * PI * TONE * frame / 48_000)).toInt().toShort()
    }
}
