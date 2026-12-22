package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Mirrors `AcousticPlanTests.swift`; the acceptance order matches `node/test/spatial.test.ts`. */
class AcousticPlanTest {
    private val ms = 1_000_000L
    private val capabilities = SpeakerCapabilities(
        minDelayNanos = 0,
        maxDelayNanos = 100_000_000,
        supportedBands = listOf(false, true, true, true, true, true),
    )

    /** Plain values as `JsonMaps` delivers them: Int/Long/Double and null. */
    private fun message(vararg overrides: Pair<String, Any?>): Map<String, Any?> = mapOf(
        "v" to 0,
        "type" to "acoustic.plan",
        "version" to 2,
        "delayNanos" to 10_000_000,
        "bandGainDb" to listOf(null, 0, 0, -3.5, 0, 0),
        "bandDelayNanos" to listOf(0, 0, 0, 0, 0, 0),
    ) + overrides

    @Test
    fun parsesAWellFormedPlan() {
        val plan = SpeakerPlan.parse(message())!!
        assertEquals(2L, plan.version)
        assertEquals(10 * ms, plan.delayNanos)
        assertEquals(BandControls(listOf(null, 0.0, 0.0, -3.5, 0.0, 0.0), listOf(0, 0, 0, 0, 0, 0)), plan.bands)
    }

    @Test
    fun rejectsMalformedPlans() {
        val malformed = listOf(
            "version" to 0,
            "version" to true,
            "delayNanos" to 0.5,
            "delayNanos" to 61_000_000_000L,
            "delayNanos" to true,
            "bandGainDb" to listOf(0, 0, 0, 0, 0, "0"),
            "bandGainDb" to listOf(0, 0, 0, 0, 0),
            "bandDelayNanos" to listOf(0, 0, 0, 0, 0, 1.5),
        )
        for (override in malformed) {
            assertNull("$override", SpeakerPlan.parse(message(override)))
        }
        assertNull(SpeakerPlan.parse(null))
        assertNull(SpeakerPlan.parse(mapOf("version" to 2)))
    }

    @Test
    fun acceptanceChecksVersionWindowThenBandControls() {
        val plan = SpeakerPlan.parse(message())!!
        assertNull(PlanAcceptance.evaluate(plan, 1, capabilities))
        assertEquals(PlanRejection.STALE_VERSION, PlanAcceptance.evaluate(plan, 2, capabilities))
        val cases = listOf(
            ("delayNanos" to 101_000_000) to PlanRejection.OUT_OF_WINDOW,
            ("bandGainDb" to listOf(0, 0, 0, 0, 0, 0)) to PlanRejection.UNSUPPORTED_BAND,
            ("bandGainDb" to listOf(null, 1, 0, 0, 0, 0)) to PlanRejection.UNSAFE_GAIN,
            ("bandDelayNanos" to listOf(0, 1, 0, 0, 0, 0)) to PlanRejection.BAND_DELAY,
        )
        for ((override, rejection) in cases) {
            assertEquals(rejection, PlanAcceptance.evaluate(SpeakerPlan.parse(message(override))!!, 1, capabilities))
        }
    }

    @Test
    fun decideAcknowledgesEveryReadableVersion() {
        val accepted = PlanAcceptance.decide(message(), 1, capabilities)
        assertEquals(2L, accepted.accepted?.version)
        assertEquals(PlanAck(2, null), accepted.ack)

        assertEquals(PlanDecision(null, PlanAck(2, PlanRejection.STALE_VERSION)), PlanAcceptance.decide(message(), 5, capabilities))
        assertEquals(
            PlanDecision(null, PlanAck(2, PlanRejection.BAD_PLAN)),
            PlanAcceptance.decide(message("bandGainDb" to "loud"), 1, capabilities),
        )
        assertEquals(PlanDecision(null, null), PlanAcceptance.decide(mapOf("type" to "acoustic.plan"), 1, capabilities))
    }

    @Test
    fun ackMessagesMatchTheWireFormat() {
        assertEquals(mapOf("type" to "acoustic.ack", "version" to 3L, "accepted" to true), PlanAck(3, null).message)
        assertEquals(
            mapOf("type" to "acoustic.ack", "version" to 3L, "accepted" to false, "reason" to "out_of_window"),
            PlanAck(3, PlanRejection.OUT_OF_WINDOW).message,
        )
    }

    @Test
    fun reportMessageMatchesTheWireFormat() {
        val report = AcousticReport(
            capabilities = SpeakerCapabilities(0, 1_000_000_000, listOf(false, true, true, true, true, true)),
            observations = listOf(ArrivalObservation("p1", 2, 29_714_566, 40_000, 1_000, 0.5)),
        )
        // The same report as `node/test/protocol.test.ts`, which the helper accepts.
        val expected = mapOf(
            "type" to "acoustic.report",
            "delayWindow" to mapOf("minNanos" to 0L, "maxNanos" to 1_000_000_000L),
            "bands" to listOf(false, true, true, true, true, true),
            "maxBandSpreadNanos" to 0L,
            "observations" to listOf(
                mapOf(
                    "peerId" to "p1",
                    "band" to 2,
                    "propagationNanos" to 29_714_566L,
                    "sigmaNanos" to 40_000L,
                    "ageNanos" to 1_000L,
                    "relevance" to 0.5,
                ),
            ),
        )
        assertEquals(expected, report.message)
    }

    @Test
    fun reportCarriesHostInaudibleOnlyWhenTrue() {
        val capabilities = SpeakerCapabilities(0, 1_000_000_000, listOf(false, true, true, true, true, true))
        assertEquals(true, AcousticReport(capabilities, emptyList(), hostInaudible = true).message["hostInaudible"])
        assertEquals(false, AcousticReport(capabilities, emptyList()).message.containsKey("hostInaudible"))
    }

    @Test
    fun reportCarriesBandLevelsOnlyWhenGiven() {
        val capabilities = SpeakerCapabilities(0, 1_000_000_000, listOf(false, true, true, true, true, true))
        // The same levels as `node/test/spatial.test.ts`, which the helper accepts.
        val levels = listOf(null, 71.5, 80.0, 82.25, 79.0, 0.0)
        assertEquals(levels, AcousticReport(capabilities, emptyList(), bandLevelDb = levels).message["bandLevelDb"])
        assertEquals(false, AcousticReport(capabilities, emptyList()).message.containsKey("bandLevelDb"))
    }

    @Test
    fun anEarlierPlanFitsTheBandLimitedProgramWhenItMutesTheRest() {
        // The same case as `node/test/spatial.test.ts` (§10.7).
        val mids = listOf(false, true, true, true, false, false)
        val supported = listOf(false, true, true, true, true, true)
        val limited = SpeakerCapabilities(400 * ms, 3_000 * ms, supported, bandLimited = BandLimitedWindow(mids, 40 * ms))
        val early = SpeakerPlan.parse(message("delayNanos" to 50_000_000, "bandGainDb" to listOf(null, 0, -3, 0, null, null)))!!
        assertNull(PlanAcceptance.evaluate(early, 1, limited))
        val unmuted = SpeakerPlan.parse(message("delayNanos" to 50_000_000, "bandGainDb" to listOf(null, 0, -3, 0, 0, null)))!!
        assertEquals(PlanRejection.OUT_OF_WINDOW, PlanAcceptance.evaluate(unmuted, 1, limited))
        val tooEarly = SpeakerPlan.parse(message("delayNanos" to 39_000_000, "bandGainDb" to listOf(null, 0, -3, 0, null, null)))!!
        assertEquals(PlanRejection.OUT_OF_WINDOW, PlanAcceptance.evaluate(tooEarly, 1, limited))
        assertEquals(PlanRejection.OUT_OF_WINDOW, PlanAcceptance.evaluate(early, 1, SpeakerCapabilities(400 * ms, 3_000 * ms, supported)))
    }

    @Test
    fun reportCarriesTheHostSidesOnlyWhenMeasured() {
        val capabilities = SpeakerCapabilities(0, 1, List(6) { true })
        assertEquals(false, AcousticReport(capabilities, emptyList()).message.containsKey("hostSides"))
        val sides = HostSides(leftNanos = 291 * ms, rightNanos = 294 * ms, sigmaNanos = 40_000)
        assertEquals(
            mapOf("leftNanos" to 291 * ms, "rightNanos" to 294 * ms, "sigmaNanos" to 40_000L),
            AcousticReport(capabilities, emptyList(), hostSides = sides).message["hostSides"],
        )
    }

    @Test
    fun reportCarriesTheBandLimitedProgramOnlyWhenOffered() {
        val capabilities = SpeakerCapabilities(
            400 * ms, 2_000 * ms, List(6) { true },
            bandLimited = BandLimitedWindow(listOf(false, true, true, true, false, false), 40 * ms),
        )
        // The same option as `node/test/spatial.test.ts`, which the helper accepts.
        assertEquals(
            mapOf("bands" to listOf(false, true, true, true, false, false), "minNanos" to 40 * ms),
            AcousticReport(capabilities, emptyList()).message["bandLimited"],
        )
        val plain = SpeakerCapabilities(0, 1_000_000_000, List(6) { true })
        assertEquals(false, AcousticReport(plain, emptyList()).message.containsKey("bandLimited"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun capabilitiesRejectABandLimitedWindowThatIsNotEarlier() {
        SpeakerCapabilities(400 * ms, 2_000 * ms, List(6) { true }, bandLimited = BandLimitedWindow(List(6) { true }, 400 * ms))
    }

    @Test(expected = IllegalArgumentException::class)
    fun reportsRejectBandLevelsOutOfRange() {
        AcousticReport(SpeakerCapabilities(0, 0, List(6) { true }), emptyList(), bandLevelDb = listOf(80.0, 80.0, 80.0, 80.0, 80.0, 161.0))
    }

    @Test(expected = IllegalArgumentException::class)
    fun reportsRejectDuplicateObservations() {
        val observation = ArrivalObservation("p1", 2, 1, 1, 0, 1.0)
        AcousticReport(SpeakerCapabilities(0, 0, List(6) { true }), listOf(observation, observation))
    }
}
