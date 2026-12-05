package com.projx.core

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SimulatorLinkTest {
    @Test
    fun auditionPCMChecksCanonicalWaveAndConvertsSignedSamples() {
        val header = "5249464624dc050057415645666d7420100000000100010080bb000000770100020010006461746100dc0500"
        val wave = ByteArray(SimulatorLink.AUDITION_WAVE_BYTES)
        header.chunked(2).forEachIndexed { index, hex -> wave[index] = hex.toInt(16).toByte() }
        byteArrayOf(0x00, 0x80.toByte(), 0x34, 0x12, -1, -1).copyInto(wave, destinationOffset = 44)
        byteArrayOf(-1, 0x7f).copyInto(wave, destinationOffset = wave.size - 2)
        val encoder = Base64.getEncoder()
        val encoded = encoder.encodeToString(wave)
        val pcm = requireNotNull(SimulatorLink.auditionPCM(encoded))
        assertEquals(192_000, pcm.size)
        assertArrayEquals(shortArrayOf(Short.MIN_VALUE, 0x1234, -1, 0), pcm.copyOfRange(0, 4))
        assertEquals(Short.MAX_VALUE, pcm.last())
        for (field in listOf(0, 4, 16, 20, 22, 24, 28, 32, 34, 36, 40)) {
            val malformed = wave.copyOf()
            malformed[field] = (malformed[field].toInt() xor 1).toByte()
            assertNull("header byte $field", SimulatorLink.auditionPCM(encoder.encodeToString(malformed)))
        }
        assertNull(SimulatorLink.auditionPCM("!" + encoded.drop(1)))
        assertNull(SimulatorLink.auditionPCM(encoder.encodeToString(wave.copyOf(wave.size - 1))))
    }

    @Test
    fun acceptsTheSimulatorOnThisMachineOnly() {
        assertEquals("http://127.0.0.1:8790/api/bridge?device=f40", SimulatorLink.parse("http://127.0.0.1:8790", "f40")?.endpoint)
        assertEquals("http://10.0.2.2:8790/api/bridge?device=p_1-a", SimulatorLink.parse("http://10.0.2.2:8790/", "p_1-a")?.endpoint)
        assertNotNull(SimulatorLink.parse("http://localhost:8790", "p1"))
        for (url in listOf(
            "https://127.0.0.1:8790", "http://example.com:8790", "http://127.0.0.1", "http://127.0.0.1:8790/api",
            "http://user@127.0.0.1:8790", "http://127.0.0.1:8790?x=1", "not a url",
        )) {
            assertNull(url, SimulatorLink.parse(url, "p1"))
        }
        for (device in listOf("", "p1&device=p2", "p 1", "é", "a".repeat(33))) {
            assertNull(device, SimulatorLink.parse("http://127.0.0.1:8790", device))
        }
        assertNull(SimulatorLink.parse(null, "p1"))
        assertNull(SimulatorLink.parse("http://127.0.0.1:8790", null))
    }

    @Test
    fun forwardsOnlySimulatorMethods() {
        assertTrue(SimulatorLink.forwards("party.nearby"))
        assertTrue(SimulatorLink.forwards("party.join"))
        assertTrue(SimulatorLink.forwards("party.leave"))
        assertTrue(SimulatorLink.forwards("simulator.listen"))
        assertFalse(SimulatorLink.forwards("simulator.stopListening"))
        assertFalse(SimulatorLink.forwards("app.info"))
        assertFalse(SimulatorLink.forwards("alignment.compute"))
    }

    @Test
    fun repliesAreCheckedEnvelopes() {
        val success = SimulatorLink.response(mapOf("id" to 3, "ok" to true, "result" to mapOf("sets" to emptyList<Any>())))
        assertEquals(setOf("sets"), (success as BridgeResponse.Success).result.keys)
        val failure = SimulatorLink.response(mapOf("ok" to false, "error" to mapOf("code" to "session_not_found", "message" to "gone")))
        assertEquals(BridgeResponse.Failure("session_not_found", "gone"), failure)
        for (reply in listOf(null, "text", mapOf("ok" to true), mapOf("ok" to true, "result" to 1),
            mapOf("ok" to false, "error" to mapOf("code" to "Bad Code", "message" to "")))) {
            assertEquals(reply.toString(), "invalid_response", (SimulatorLink.response(reply) as BridgeResponse.Failure).code)
        }
        assertEquals("simulator_unreachable", (SimulatorLink.unreachable("timed out") as BridgeResponse.Failure).code)
    }
}
