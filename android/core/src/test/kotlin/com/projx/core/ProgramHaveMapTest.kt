package com.projx.core

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProgramHaveMapTest {
    @Test
    fun sharedProgramHaveMapVectors() {
        val availability = mapOf("held" to true, "missing" to false)
        for (line in File("../../docs/program-have-map-vectors.tsv").readLines().drop(1)) {
            val (name, hex, epoch, firstSequence, queries) = line.split('\t')
            val bytes = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val parsed = ProgramHaveMap.parse(bytes)
            if (epoch == "-") {
                assertNull(name, parsed)
                continue
            }
            val map = requireNotNull(parsed)
            assertEquals(name, epoch.toLong(), map.epoch)
            assertEquals(name, firstSequence.toLong(), map.firstSequence)
            assertArrayEquals(name, bytes, map.encode())
            for (entry in queries.split(',')) {
                val (sequence, expected) = entry.split(':')
                assertEquals(name, availability[expected], map.has(sequence.toLong()))
            }
        }
    }
}
