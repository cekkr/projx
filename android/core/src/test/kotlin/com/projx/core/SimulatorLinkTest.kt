package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SimulatorLinkTest {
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
