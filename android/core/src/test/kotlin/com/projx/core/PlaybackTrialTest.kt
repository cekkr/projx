package com.projx.core

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * Replays the simulator's playback experiment (`npm run experiment:playback -w projx-simulator`) through this core,
 * with the slots the experiment decoded. Skipped unless that experiment runs it.
 */
class PlaybackTrialTest {
    @Test
    fun replaysTheExperimentsTrace() {
        val path = System.getenv("PROJX_PLAYBACK_TRIAL")
        assumeTrue(path != null)
        for (trace in File(path).listFiles { file -> file.extension == "trace" }!!.sorted()) replay(trace)
    }

    private fun replay(trace: File) {
        val lines = trace.readLines().map { it.split("\t") }
        val (_, epoch, first, opusHead) = lines[0]
        val stream = requireNotNull(ProgramStream.parse(mapOf("epoch" to epoch.toInt(), "firstSequence" to first, "opusHead" to opusHead)))
        val player = requireNotNull(ProgramPlayer.start(stream, stream.firstSequence))
        val tracker = OutputClockTracker()
        val slots = readSlots(File(trace.path.removeSuffix("trace") + "slots"), stream.layout.channelCount)
        var clock: ClockEstimate? = null
        val writes = mutableListOf<ProgramPcmWrite>()
        for (fields in lines.drop(1)) {
            val now = fields[1].toLong()
            when (fields[0]) {
                "packet" -> player.offer(fields[3].chunked(2).map { it.toInt(16).toByte() }.toByteArray(), now, estimate(fields[2]))
                "clock" -> clock = estimate(fields[2])
                "plan" -> player.follow(
                    SpeakerPlan(
                        version = fields[2].toLong(), delayNanos = fields[3].toLong(),
                        bands = BandControls(fields[4].split(",").map { it.toDoubleOrNull() }, fields[5].split(",").map { it.toLong() }),
                        channelMix = ChannelMix(fields[6].split(",").map { it.toDouble() }, fields[7].split(",").map { it.toLong() }),
                    ),
                )
                else -> {
                    check(tracker.observe(OutputClockAnchor(fields[2].toLong(), fields[3].toLong())))
                    val estimate = clock ?: continue
                    val output = ProgramOutputState(tracker.clock ?: continue, fields[4].toLong(), fields[5].toLong())
                    while (true) {
                        val slot = player.nextSlot(estimate, output, now) ?: break
                        player.finish(slot, slots.getValue(slot.sequence), estimate, output, now)?.write?.let(writes::add)
                    }
                }
            }
        }
        val audio = ByteBuffer.allocate(2 * writes.last().let { it.startFrame.toInt() + it.samples.size }).order(ByteOrder.LITTLE_ENDIAN)
        for (write in writes) write.samples.forEachIndexed { index, sample -> audio.putShort(2 * (write.startFrame.toInt() + index), sample) }
        File(trace.path.removeSuffix("trace") + "kotlin.s16").writeBytes(audio.array())
    }

    private fun estimate(offset: String) = offset.toLongOrNull()?.let { ClockEstimate(offsetNanos = it, uncertaintyNanos = 0) }

    private fun readSlots(file: File, channels: Int): Map<Long, ProgramOpusDecode> {
        val bytes = ByteBuffer.wrap(file.readBytes()).order(ByteOrder.LITTLE_ENDIAN)
        val slots = mutableMapOf<Long, ProgramOpusDecode>()
        while (bytes.hasRemaining()) {
            val sequence = bytes.long
            val kind = bytes.int
            val trim = bytes.int
            val samples = ShortArray(ProgramPcmFrame.FRAMES_PER_SLOT * channels) { bytes.short }
            val frame = if (kind == 0) null else ProgramPcmFrame.create(samples.copyOfRange(trim * channels, samples.size), trim, channels)
            slots[sequence] = ProgramOpusDecode(frame.takeIf { kind == 1 }, frame.takeIf { kind == 2 })
        }
        return slots
    }
}
