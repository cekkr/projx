package com.projx.core

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgramPcmQueueTest {
    @Test
    fun sharedProgramPcmQueueTrace() {
        val queue = requireNotNull(ProgramPcmQueue.create(startingAt = 100, capacityFrames = 8))
        val scratch = ShortArray(8)
        for (line in File("../../docs/program-pcm-queue-vectors.tsv").readLines().drop(1)) {
            val fields = line.split('\t')
            val frame = fields[1].toLong()
            when (fields[0]) {
                "offer" -> assertEquals(line, fields[3].toBooleanStrict(), queue.offer(ProgramPcmWrite(frame, parseSamples(fields[2]))))
                "transfer" -> {
                    val start = queue.nextOutputFrame
                    val result = queue.transfer(untilFrame = frame, scratch) { actualStart, samples, count ->
                        assertEquals(line, start, actualStart)
                        assertArrayEquals(line, parseSamples(fields[4]), samples.copyOf(count))
                        fields[2].toInt()
                    }
                    assertEquals(line, fields[3].toIntOrNull(), result)
                }
                "discard" -> queue.discard(beforeFrame = frame)
                else -> error("Unknown queue operation: $line")
            }
            assertEquals(line, fields[5].toLong(), queue.nextOutputFrame)
            assertEquals(line, fields[6].toLong(), queue.firstWritableFrame)
        }
    }

    @Test
    fun queueRejectsUnrepresentableRanges() {
        assertNull(ProgramPcmQueue.create(startingAt = -1, capacityFrames = 8))
        assertNull(ProgramPcmQueue.create(startingAt = 0, capacityFrames = 0))
        val queue = requireNotNull(ProgramPcmQueue.create(startingAt = Long.MAX_VALUE - 2, capacityFrames = 4))
        assertFalse(queue.offer(ProgramPcmWrite(Long.MAX_VALUE - 1, shortArrayOf(1, 2))))
        assertTrue(queue.offer(ProgramPcmWrite(Long.MAX_VALUE - 1, shortArrayOf(7))))
        val scratch = ShortArray(4)
        assertNull(queue.transfer(untilFrame = Long.MAX_VALUE, scratch) { _, _, _ -> 3 })
        assertEquals(Long.MAX_VALUE - 2, queue.nextOutputFrame)
        assertEquals(2, queue.transfer(untilFrame = Long.MAX_VALUE, scratch) { _, samples, count ->
            assertArrayEquals(shortArrayOf(0, 7), samples.copyOf(count))
            count
        })
        assertEquals(Long.MAX_VALUE, queue.nextOutputFrame)
    }

    private fun parseSamples(csv: String): ShortArray = csv.split(',').map(String::toShort).toShortArray()
}
