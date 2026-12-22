package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramReceiverTest {
    private val clock = ClockEstimate(offsetNanos = 1_000_000_000, uncertaintyNanos = 0)
    /** The shared trace uses a zero pre-skip; `codecDelayMovesTheDeadlineAndTheWindow` covers Chromium's 312. */
    private val opusHead = "4f707573486561640101000080bb0000000000"

    @Test
    fun sharedProgramReceiverTrace() {
        val receiptClocks = mapOf(
            "clock" to clock, "bad_clock" to ClockEstimate(offsetNanos = 900_000_000, uncertaintyNanos = 0),
        )
        val receiver = requireNotNull(ProgramReceiver.start(stream(epoch = 7), firstSequence = 100))
        for (line in File("../../docs/program-receiver-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val (operation, sequenceText, epoch, time, input) = fields
            val sequence = sequenceText.toLong()
            when (operation) {
                "offer" -> assertEquals(line, fields[5] == "accepted", receiver.offer(
                    datagram(epoch.toInt(), sequence), arrivalLocalNanos = time.toLong(), clockAtReceipt = receiptClocks[input],
                ))
                "decode" -> {
                    val slot = requireNotNull(receiver.beginDecode())
                    assertEquals(line, sequence, slot.sequence)
                    val decision = requireNotNull(receiver.finishDecode(
                        slot, decoded = input != "decoder_error", clock = clock.takeUnless { input == "no_clock" },
                        playableDelayNanos = 20_000_000L.takeUnless { input == "no_plan" },
                        outputLatencyNanos = 10_000_000, earliestSubmitNanos = time.toLong(),
                    ))
                    assertEquals(line, PlaybackGapAction.valueOf(fields[5].uppercase()), decision.action)
                    assertEquals(line, fields[6].toLongOrNull(), decision.submitTimeNanos)
                }
                "finalize" -> {
                    assertEquals(line, sequence, receiver.nextDeliverySequence)
                    assertEquals(line, fields[5] == "finalized", receiver.finalizeDeliverySlot(sequence))
                }
                "bound" -> {
                    assertEquals(line, sequence, receiver.nextDeliverySequence)
                    val bound = receiver.deliveryBound()
                    assertEquals(line, input, "${bound.frameCount}/${bound.missingFrameCount}")
                    assertEquals(line, time.toLongOrNull(), bound.availabilityNanos)
                }
                else -> error("Unknown receiver operation: $line")
            }
        }
    }

    @Test
    fun finalizesDueSlotsInOrderUsingReceiptTimes() {
        val receiver = requireNotNull(ProgramReceiver.start(stream(epoch = 7), firstSequence = 100))
        val deadline = 2_100_000_000L
        val deadlines = mapOf(100L to deadline, 101L to deadline + 10, 102L to deadline + 20)
        assertEquals(0, receiver.finalizeDueDeliverySlots(deadline - 1, deadlines::get))
        assertTrue(receiver.offer(datagram(7, 100), deadline, clock))
        assertEquals(1, receiver.finalizeDueDeliverySlots(deadline, deadlines::get))
        assertEquals(100_000_000L, receiver.deliveryBound().availabilityNanos)

        assertTrue(receiver.offer(datagram(7, 102), deadline + 21, clock))
        assertEquals(2, receiver.finalizeDueDeliverySlots(deadline + 100, deadlines::get))
        assertEquals(0, receiver.finalizeDueDeliverySlots(deadline + 100, deadlines::get))
        assertEquals(103L, receiver.nextDeliverySequence)
        assertEquals(3, receiver.deliveryBound().frameCount)
        assertEquals(2, receiver.deliveryBound().missingFrameCount)
    }

    @Test
    fun holdsUnmeasurableSlotsAndBoundsCatchup() {
        val receiver = requireNotNull(ProgramReceiver.start(stream(epoch = 7), firstSequence = 100))
        val deadline = 2_100_000_000L
        assertTrue(receiver.offer(datagram(7, 100), deadline - 1, clockAtReceipt = null))
        assertTrue(receiver.offer(datagram(7, 100), deadline + 1, clock))
        assertEquals(0, receiver.finalizeDueDeliverySlots(deadline + 1) { deadline })
        assertEquals(100L, receiver.nextDeliverySequence)

        assertTrue(receiver.restartDelivery(startingAt = 101))
        assertEquals(300, receiver.finalizeDueDeliverySlots(deadline + 1) { deadline })
        assertEquals(401L, receiver.nextDeliverySequence)
        assertEquals(300, receiver.deliveryBound().missingFrameCount)
        assertEquals(100L, receiver.beginDecode()?.packet?.sequence)
    }

    @Test
    fun restartsDeliveryWithoutRewindingPlayback() {
        val receiver = requireNotNull(ProgramReceiver.start(stream(epoch = 7), firstSequence = 100))
        assertTrue(receiver.offer(datagram(7, 100, payload = 0x11), 2_030_000_000, clock))
        assertFalse(receiver.offer(datagram(7, 100, payload = 0x22), 2_031_000_000, clock))
        assertFalse(receiver.finalizeDeliverySlot(sequence = 101))
        assertTrue(receiver.finalizeDeliverySlot(sequence = 100))
        assertFalse(receiver.finalizeDeliverySlot(sequence = 100))
        assertEquals(30_000_000L, receiver.deliveryBound().availabilityNanos)
        assertTrue(receiver.offer(datagram(7, 101), 2_040_000_000, clock))
        assertFalse(receiver.restartDelivery(startingAt = 100))
        assertTrue(receiver.restartDelivery(startingAt = 101))
        assertEquals(0, receiver.deliveryBound().frameCount)
        assertTrue(receiver.offer(datagram(7, 101), 2_050_000_000, ClockEstimate(1_012_000_000, 0)))
        assertTrue(receiver.finalizeDeliverySlot(sequence = 101))
        assertEquals(52_000_000L, receiver.deliveryBound().availabilityNanos)

        val slot = requireNotNull(receiver.beginDecode())
        assertEquals(100L, slot.sequence)
        assertArrayEquals(byteArrayOf(0x11), slot.packet?.payload)
        assertNull(receiver.beginDecode())
    }

    @Test
    fun rejectsStaleDecodeCompletionsAndEndsAtSequenceLimit() {
        val stream = stream(epoch = 7, firstSequence = Long.MAX_VALUE)
        assertNull(ProgramReceiver.start(stream, firstSequence = Long.MAX_VALUE - 1))
        val previous = requireNotNull(ProgramReceiver.start(stream, firstSequence = Long.MAX_VALUE))
        val receiver = requireNotNull(ProgramReceiver.start(stream, firstSequence = Long.MAX_VALUE))
        val oldSlot = requireNotNull(previous.beginDecode())
        assertTrue(receiver.offer(datagram(7, Long.MAX_VALUE, capture = 3_000_000_000), 2_030_000_000, clock))
        val slot = requireNotNull(receiver.beginDecode())
        assertNull(finish(receiver, oldSlot))
        assertEquals(PlaybackGapAction.FADE_IN, finish(receiver, slot)?.action)
        assertNull(finish(receiver, slot))
        assertNull(receiver.beginDecode())
        assertEquals(1, receiver.finalizeDueDeliverySlots(Long.MAX_VALUE) { Long.MAX_VALUE })
        assertEquals(0, receiver.finalizeDueDeliverySlots(Long.MAX_VALUE) { Long.MAX_VALUE })
        assertNull(receiver.nextDeliverySequence)
    }

    @Test
    fun theChannelMixerHoldMovesTheDeadlineAndTheWindow() {
        val stereo = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "98", "opusHead" to "4f707573486561640102380180bb0000000000",
        )))
        val receiver = requireNotNull(ProgramReceiver.start(stereo, firstSequence = 100))
        assertTrue(receiver.offer(datagram(7, 100), 2_030_000_000, clock))
        // As in mono with the same header, 20 ms earlier (§11.4).
        val onTime = requireNotNull(receiver.finishDecode(
            requireNotNull(receiver.beginDecode()), decoded = true, clock = clock, playableDelayNanos = 20_000_000,
            outputLatencyNanos = 10_000_000, earliestSubmitNanos = 2_083_500_000,
        ))
        assertEquals(PlaybackGapAction.FADE_IN, onTime.action)
        assertEquals(2_083_500_000L, onTime.submitTimeNanos)
        assertTrue(receiver.finalizeDeliverySlot(100))
        assertEquals(83_500_000L, receiver.minimumDelayNanos(
            outputLatencyNanos = 10_000_000, decodeNanos = 2_000_000, paOutputLatencyNanos = 5_000_000,
        ))
    }

    @Test
    fun codecDelayMovesTheDeadlineAndTheWindow() {
        val delayed = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "98", "opusHead" to "4f707573486561640101380180bb0000000000",
        )))
        assertEquals(6_500_000L, delayed.codecDelayNanos)
        val receiver = requireNotNull(ProgramReceiver.start(delayed, firstSequence = 100))
        for (sequence in 100L..101L) {
            assertTrue(receiver.offer(datagram(7, sequence), 2_030_000_000 + (sequence - 100) * 10_000_000, clock))
        }
        // Without a codec delay slot 100 would be due at 2.11 s; its decoded audio starts 6.5 ms earlier.
        val onTime = requireNotNull(receiver.finishDecode(
            requireNotNull(receiver.beginDecode()), decoded = true, clock = clock, playableDelayNanos = 20_000_000,
            outputLatencyNanos = 10_000_000, earliestSubmitNanos = 2_103_500_000,
        ))
        assertEquals(PlaybackGapAction.FADE_IN, onTime.action)
        assertEquals(2_103_500_000L, onTime.submitTimeNanos)
        val late = requireNotNull(receiver.finishDecode(
            requireNotNull(receiver.beginDecode()), decoded = true, clock = clock, playableDelayNanos = 20_000_000,
            outputLatencyNanos = 10_000_000, earliestSubmitNanos = 2_113_500_001,
        ))
        assertEquals(PlaybackGapAction.CONCEAL, late.action)
        assertNull(late.submitTimeNanos)

        assertTrue(receiver.finalizeDeliverySlot(100))
        assertTrue(receiver.finalizeDeliverySlot(101))
        assertEquals(30_000_000L, receiver.deliveryBound().availabilityNanos)
        // 30 ms availability + 20 ms margin + 10 ms output + (2 ms decode + 6.5 ms codec) − 5 ms PA.
        assertEquals(63_500_000L, receiver.minimumDelayNanos(10_000_000, 2_000_000, 5_000_000))
        assertEquals(DeliveryWindowEstimator.MAX_DELAY_NANOS, receiver.minimumDelayNanos(10_000_000, -1, 5_000_000))
        assertEquals(DeliveryWindowEstimator.MAX_DELAY_NANOS, receiver.minimumDelayNanos(10_000_000, Long.MAX_VALUE, 5_000_000))
    }

    @Test
    fun codecDelayNeverWrapsAnEarlyPresentation() {
        val delayed = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "0", "opusHead" to "4f707573486561640101380180bb0000000000",
        )))
        val receiver = requireNotNull(ProgramReceiver.start(delayed, firstSequence = 0))
        assertTrue(receiver.offer(datagram(7, 0, capture = Long.MIN_VALUE, presentation = Long.MIN_VALUE), 0, clock))
        val decision = requireNotNull(receiver.finishDecode(
            requireNotNull(receiver.beginDecode()), decoded = true, clock = clock, playableDelayNanos = 0,
            outputLatencyNanos = 0, earliestSubmitNanos = Long.MIN_VALUE,
        ))
        assertEquals(PlaybackGapAction.SILENCE, decision.action)
        assertNull(decision.submitTimeNanos)
    }

    @Test
    fun sharedProgramOutputTrace() {
        val delayed = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "100", "opusHead" to "4f707573486561640101380180bb0000000000",
        )))
        val receiver = requireNotNull(ProgramReceiver.start(delayed, firstSequence = 100))
        val output = outputClock()
        for (line in File("../../docs/program-output-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val sequence = fields[0].toLong()
            val status = fields[1]
            val arrival = 2_030_000_000 + (sequence - 100) * 10_000_000
            assertTrue(line, receiver.offer(datagram(7, sequence), arrival, clock))
            val slot = requireNotNull(receiver.beginDecode())
            assertEquals(line, sequence, slot.sequence)
            val decision = requireNotNull(receiver.finishDecodeForOutput(
                slot, decoded = status != "decoder_error", clock = clock,
                playableDelayNanos = 20_000_000L.takeUnless { status == "no_plan" },
                acousticLatencyNanos = 10_000_000, localNowNanos = fields[2].toLong(),
                outputClock = output.takeUnless { status == "no_output" }, earliestWritableFrame = fields[3].toLong(),
            ))
            assertEquals(line, PlaybackGapAction.valueOf(fields[4].uppercase()), decision.action)
            assertEquals(line, fields[5].toLongOrNull(), decision.outputFramePosition)
            assertTrue(line, receiver.finalizeDeliverySlot(sequence))
        }
        assertEquals(12, receiver.deliveryBound().frameCount)
        assertEquals(0, receiver.deliveryBound().missingFrameCount)
    }

    @Test
    fun resetPlaybackRetiresPendingDecodeAndPreservesDelivery() {
        val receiver = requireNotNull(ProgramReceiver.start(stream(epoch = 7), firstSequence = 100))
        val output = outputClock()
        for (sequence in 100L..102L) {
            assertTrue(receiver.offer(datagram(7, sequence), 2_030_000_000 + (sequence - 100) * 10_000_000, clock))
        }
        val initial = requireNotNull(receiver.finishDecodeForOutput(
            requireNotNull(receiver.beginDecode()), decoded = true, clock = clock, playableDelayNanos = 20_000_000,
            acousticLatencyNanos = 10_000_000, localNowNanos = 2_100_000_000, outputClock = output, earliestWritableFrame = 4_800,
        ))
        assertEquals(PlaybackGapAction.FADE_IN, initial.action)
        assertEquals(5_280L, initial.outputFramePosition)
        assertTrue(receiver.finalizeDeliverySlot(100))
        val retired = requireNotNull(receiver.beginDecode())
        receiver.resetPlayback()
        val current = requireNotNull(receiver.beginDecode())
        assertEquals(102L, current.sequence)
        assertTrue(current.packet != null)
        assertNull(finish(receiver, retired))
        val resumed = requireNotNull(receiver.finishDecodeForOutput(
            current, decoded = true, clock = clock, playableDelayNanos = 20_000_000,
            acousticLatencyNanos = 10_000_000, localNowNanos = 2_120_000_000, outputClock = output, earliestWritableFrame = 6_240,
        ))
        assertEquals(PlaybackGapAction.FADE_IN, resumed.action)
        assertEquals(6_240L, resumed.outputFramePosition)
        val remaining = receiver.finalizeDueDeliverySlots(nowLocalNanos = 2_200_000_000) { sequence ->
            2_200_000_000L.takeIf { sequence <= 102 }
        }
        assertEquals(2, remaining)
        assertEquals(3, receiver.deliveryBound().frameCount)
        assertEquals(30_000_000L, receiver.deliveryBound().availabilityNanos)
    }

    @Test
    fun sharedProgramPcmOutputTrace() {
        val delayed = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "100", "opusHead" to "4f707573486561640101380180bb0000000000",
        )))
        val receiver = requireNotNull(ProgramReceiver.start(delayed, firstSequence = 100))
        val output = outputClock(horizon = 250_000_000)
        val full = requireNotNull(ProgramPcmFrame.create(ShortArray(480) { -24_000 }))
        val trimmed = requireNotNull(ProgramPcmFrame.create(ShortArray(168) { -24_000 }, leadingTrimFrames = 312))
        for (line in File("../../docs/program-pcm-output-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val sequence = fields[0].toLong()
            val status = fields[1]
            val elapsed = (sequence - 100) * 10_000_000
            val missing = status == "missing" || status == "missing_appointed"
            if (!missing) assertTrue(line, receiver.offer(datagram(7, sequence), 2_030_000_000 + elapsed, clock))
            val slot = requireNotNull(receiver.beginDecode())
            assertEquals(line, sequence, slot.sequence)
            val appointment = when (status) {
                "missing_appointed" -> 3_100_000_000 + elapsed
                // A packet's own appointment has priority over the fallback for an absent packet.
                "decode_error", "late" -> 3_101_000_000 + elapsed
                else -> null
            }
            val decoded = when {
                missing || status == "decode_error" -> null
                status == "trimmed" -> trimmed
                else -> full
            }
            val resolved = requireNotNull(receiver.finishDecodeForPcmOutput(
                slot, decoded, concealment = full, gapPresentationReferenceNanos = appointment,
                clock = clock.takeUnless { status == "no_clock" }, playableDelayNanos = 20_000_000L.takeUnless { status == "no_plan" },
                acousticLatencyNanos = 10_000_000, localNowNanos = if (status == "expired") 2_350_000_001 else 2_100_000_000 + elapsed,
                outputClock = output, earliestWritableFrame = if (status == "late") 7_849 else 4_800,
                outputSampleRate = if (status == "wrong_rate") 44_100 else 48_000,
            ))
            assertEquals(line, fields[2].toLongOrNull(), resolved.write?.startFrame)
            assertEquals(line, fields[3].toInt(), resolved.write?.samples?.size ?: 0)
            assertEquals(line, fields[4].toShortOrNull(), resolved.write?.samples?.first())
            assertEquals(line, fields[5].toShortOrNull(), resolved.write?.samples?.last())
            assertEquals(line, fields[6].toBooleanStrict(), resolved.clearQueuedAudio)
        }
    }

    @Test
    fun pcmOutputSkipsWholeSlotsAndRejectsRetiredDecode() {
        val delayed = requireNotNull(ProgramStream.parse(mapOf(
            "epoch" to 7, "firstSequence" to "100", "opusHead" to "4f707573486561640101580280bb0000000000",
        )))
        val receiver = requireNotNull(ProgramReceiver.start(delayed, firstSequence = 101))
        for (sequence in 101L..104L) assertTrue(receiver.offer(datagram(7, sequence), 2_030_000_000, clock))
        assertNull(ProgramPcmFrame.create(shortArrayOf(), leadingTrimFrames = 481))
        assertNull(ProgramPcmFrame.create(shortArrayOf(1), leadingTrimFrames = 478))
        val skipped = requireNotNull(ProgramPcmFrame.create(shortArrayOf(), leadingTrimFrames = 480))
        val remaining = requireNotNull(ProgramPcmFrame.create(ShortArray(360) { 12_000 }, leadingTrimFrames = 120))
        val full = requireNotNull(ProgramPcmFrame.create(ShortArray(480) { 12_000 }))
        val output = outputClock()
        val discarded = requireNotNull(finishPcm(receiver, requireNotNull(receiver.beginDecode()), skipped, output))
        assertNull(discarded.write)
        assertFalse(discarded.clearQueuedAudio)
        val trimmed = requireNotNull(finishPcm(receiver, requireNotNull(receiver.beginDecode()), remaining, output)?.write)
        assertEquals(5_760L, trimmed.startFrame)
        assertEquals(360, trimmed.samples.size)
        assertEquals(0, trimmed.samples.first().toInt())
        assertEquals(12_000, trimmed.samples.last().toInt())
        val retired = requireNotNull(receiver.beginDecode())
        receiver.resetPlayback()
        val current = requireNotNull(receiver.beginDecode())
        assertNull(finishPcm(receiver, retired, full, output))
        val resumed = requireNotNull(finishPcm(receiver, current, full, output)?.write)
        assertEquals(6_600L, resumed.startFrame)
        assertEquals(480, resumed.samples.size)
        assertEquals(0, resumed.samples.first().toInt())
        assertEquals(12_000, resumed.samples.last().toInt())
    }

    private fun outputClock(horizon: Long = 100_000_000): OutputClock = requireNotNull(OutputClock.create(
        earlier = OutputClockAnchor(0, 2_000_000_000), latest = OutputClockAnchor(4_800, 2_100_000_000),
        maxExtrapolationNanos = horizon,
    ))

    private fun finishPcm(
        receiver: ProgramReceiver, slot: ProgramDecodeSlot, decoded: ProgramPcmFrame, output: OutputClock,
    ): ProgramPcmDecision? = receiver.finishDecodeForPcmOutput(
        slot, decoded, clock = clock, playableDelayNanos = 20_000_000, acousticLatencyNanos = 10_000_000,
        localNowNanos = 2_100_000_000, outputClock = output, earliestWritableFrame = 4_800, outputSampleRate = 48_000,
    )

    private fun finish(receiver: ProgramReceiver, slot: ProgramDecodeSlot): ProgramPlaybackDecision? = receiver.finishDecode(
        slot, decoded = true, clock = clock, playableDelayNanos = 20_000_000,
        outputLatencyNanos = 10_000_000, earliestSubmitNanos = 2_110_000_000,
    )

    private fun stream(epoch: Int, firstSequence: Long = 98): ProgramStream = requireNotNull(ProgramStream.parse(mapOf(
        "epoch" to epoch, "firstSequence" to firstSequence.toString(), "opusHead" to opusHead,
    )))

    private fun datagram(
        epoch: Int, sequence: Long, capture: Long? = null, presentation: Long? = null, payload: Int = 0xfb,
    ): ByteArray {
        val captured = capture ?: (3_000_000_000 + (sequence - 100) * DeliveryWindowEstimator.FRAME_DURATION_NANOS)
        return ByteBuffer.allocate(33).putInt(0x50584101).putInt(epoch).putLong(sequence).putLong(captured)
            .putLong(presentation ?: (captured + 100_000_000)).put(payload.toByte()).array()
    }
}
