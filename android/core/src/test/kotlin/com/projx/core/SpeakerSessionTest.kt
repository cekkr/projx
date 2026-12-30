package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeakerSessionTest {
    private val welcome = mapOf("type" to "welcome", "v" to 0, "protocolVersion" to 0, "peerId" to "speaker")
    private val joined = mapOf(
        "type" to "session.joined", "v" to 0, "sessionCode" to "ABC234", "peerId" to "speaker", "hostPeerId" to "host",
    )
    private val localOrigin = 9_007_199_254_740_993L
    private val fullBand = List(FrequencyBands.COUNT) { true }

    @Test
    fun validatesJoinAndClearsStateOnLeave() {
        assertNull(SpeakerSession.start("ABC104", usesLanReference = true))
        val session = checkNotNull(SpeakerSession.start("  abc234\n", usesLanReference = true))
        session.receive(joined, atNanos = 0)
        assertEquals(SpeakerSession.Phase.AWAITING_WELCOME, session.phase)
        assertNull(session.receive(welcome + ("v" to false), atNanos = 0))
        val join = session.receive(welcome, atNanos = 0)
        assertEquals(mapOf("type" to "session.join", "v" to 0L, "sessionCode" to "ABC234"), join)
        assertNull(session.receive(welcome, atNanos = 0))
        session.receive(joined + ("sessionCode" to "ABC235"), atNanos = 0)
        session.receive(joined + ("peerId" to "someone-else"), atNanos = 0)
        session.receive(joined + ("hostPeerId" to "speaker"), atNanos = 0)
        assertEquals(SpeakerSession.Phase.JOINING, session.phase)
        assertNull(session.clockProbe(atNanos = 0))
        session.receive(joined, atNanos = 0)
        assertEquals("speaker", session.peerId)
        assertEquals("host", session.hostPeerId)
        assertEquals(SpeakerSession.Phase.JOINED, session.phase)

        assertEquals(mapOf("type" to "session.leave", "v" to 0L), session.leave())
        assertEquals(SpeakerSession.Phase.CLOSED, session.phase)
        assertNull(session.peerId)
        assertNull(session.hostPeerId)
        session.receive(joined, atNanos = 1)
        assertEquals(SpeakerSession.Phase.CLOSED, session.phase)
    }

    @Test
    fun incompatibleAndFailedJoinsAreTerminal() {
        val session = checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true))
        session.receive(welcome + ("protocolVersion" to 1), atNanos = 0)
        assertEquals(SpeakerSession.Phase.CLOSED, session.phase)
        assertEquals("unsupported_version", session.joinErrorCode)
        val missing = checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true))
        missing.receive(welcome, atNanos = 0)
        missing.receive(mapOf("v" to 0, "type" to "error", "code" to "session_not_found"), atNanos = 1)
        assertEquals(SpeakerSession.Phase.CLOSED, missing.phase)
        assertEquals("session_not_found", missing.joinErrorCode)
        assertNull(missing.leave())
    }

    @Test
    fun probesPreserveAbsoluteClockAndRejectInvalidReplies() {
        val session = joinedSession()
        val first = session.clockProbe(atNanos = localOrigin)
        assertEquals(mapOf("type" to "clock.probe", "v" to 0L, "t0" to 0L), first)
        assertNull(session.clockProbe(atNanos = localOrigin + 50))

        val reply = clockReply(t0 = 0, t1 = 1_100, t2 = 1_150)
        for (invalid in listOf(
            reply + ("v" to 1), reply + ("t0" to 1),
            reply + ("t1" to false), reply + ("t1" to 1.5),
            reply + ("t1" to Long.MIN_VALUE), reply + ("t1" to 9_007_199_254_740_992L),
            reply + ("t2" to 1_351),
        )) {
            session.receive(invalid, atNanos = localOrigin + 250)
            assertNull(session.clockEstimate(atNanos = localOrigin + 250))
        }
        session.receive(reply, atNanos = localOrigin - 1)
        assertNull(session.clockEstimate(atNanos = localOrigin + 250))
        session.receive(reply, atNanos = localOrigin + 250)
        val estimate = checkNotNull(session.clockEstimate(atNanos = localOrigin + 250))
        assertEquals(ClockEstimate(offsetNanos = 1_000 - localOrigin, uncertaintyNanos = 100), estimate)
        assertEquals(localOrigin + 250, estimate.hostToLocal(1_250))
        session.receive(clockReply(t0 = 0, t1 = 2_100, t2 = 2_200), atNanos = localOrigin + 251)
        assertEquals(estimate, session.clockEstimate(atNanos = localOrigin + 251))
        assertNull(session.clockProbe(atNanos = localOrigin))

        assertEquals(1_000L, session.clockProbe(atNanos = localOrigin + 1_000)?.get("t0"))
        session.receive(clockReply(t0 = 1_000, t1 = 2_500, t2 = 2_550), atNanos = localOrigin + 2_050)
        assertEquals(200L, session.helperRoundTripNanos(atNanos = localOrigin + 2_050))
        assertEquals(estimate, session.clockEstimate(atNanos = localOrigin + 2_050))
    }

    @Test
    fun expiresRepliesAndMeasurementsAndResetsAfterWake() {
        val session = joinedSession()
        val timeout = SpeakerSession.PROBE_TIMEOUT_NANOS
        val maxAge = SpeakerSession.MEASUREMENT_MAX_AGE_NANOS
        session.clockProbe(atNanos = 0)
        session.receive(clockReply(t0 = 0, t1 = 1_100, t2 = 1_150), atNanos = timeout)
        assertNull(session.helperRoundTripNanos(atNanos = timeout))
        assertEquals(timeout, session.clockProbe(atNanos = timeout)?.get("t0"))
        session.receive(clockReply(t0 = timeout, t1 = timeout + 1_100, t2 = timeout + 1_150), atNanos = timeout + 250)
        val staleAt = timeout + 250 + maxAge
        assertEquals(200L, session.helperRoundTripNanos(atNanos = staleAt - 1))
        assertNull(session.helperRoundTripNanos(atNanos = staleAt))
        session.clockProbe(atNanos = staleAt)
        session.receive(clockReply(t0 = staleAt, t1 = staleAt + 1_500, t2 = staleAt + 1_550), atNanos = staleAt + 1_050)
        assertEquals(1_000L, session.helperRoundTripNanos(atNanos = staleAt + 1_050))

        val sent = staleAt + 2_000
        session.clockProbe(atNanos = sent)
        session.resetClock()
        session.receive(clockReply(t0 = sent, t1 = sent + 1_100, t2 = sent + 1_150), atNanos = sent + 250)
        assertNull(session.clockEstimate(atNanos = sent + 250))
        assertNull(session.clockProbe(atNanos = sent))
        assertEquals(sent + 251, session.clockProbe(atNanos = sent + 251)?.get("t0"))
    }

    @Test
    fun remoteHelperProvidesRttWithoutReferenceClock() {
        val session = joinedSession(usesLanReference = false)
        session.clockProbe(atNanos = 0)
        session.receive(clockReply(t0 = 0, t1 = 1_100, t2 = 1_150), atNanos = 250)
        assertEquals(200L, session.helperRoundTripNanos(atNanos = 250))
        assertNull(session.clockEstimate(atNanos = 250))
        session.disconnect()
        assertNull(session.helperRoundTripNanos(atNanos = 250))
    }

    @Test
    fun reportsAndAcknowledgesPlansAgainstCurrentCapabilities() {
        val session = joinedSession()
        val plan = mapOf(
            "type" to "acoustic.plan", "v" to 0, "version" to 1, "delayNanos" to 100,
            "bandGainDb" to List(FrequencyBands.COUNT) { 0 },
            "bandDelayNanos" to List(FrequencyBands.COUNT) { 0 },
        )
        assertNull(session.receive(plan, atNanos = 0))
        val report = session.report(acousticReport(minDelayNanos = 50))
        assertEquals("acoustic.report", report?.get("type"))
        assertEquals(0L, report?.get("v"))
        assertNull(session.receive(plan + ("version" to true), atNanos = 0))
        val malformed = session.receive(plan + ("delayNanos" to Long.MIN_VALUE), atNanos = 0)
        assertEquals("bad_plan", malformed?.get("reason"))
        val unsafe = session.receive(plan + ("bandGainDb" to listOf(1, 0, 0, 0, 0, 0)), atNanos = 0)
        assertEquals("unsafe_gain", unsafe?.get("reason"))
        assertNull(session.acceptedPlan)
        val accepted = session.receive(plan, atNanos = 0)
        assertEquals(mapOf("type" to "acoustic.ack", "v" to 0L, "version" to 1L, "accepted" to true), accepted)
        assertEquals(100L, session.acceptedPlan?.delayNanos)
        assertEquals(session.acceptedPlan, session.playablePlan)
        assertEquals("stale_version", session.receive(plan, atNanos = 0)?.get("reason"))
        session.report(acousticReport(minDelayNanos = 150))
        val outside = session.receive(plan + ("version" to 2), atNanos = 0)
        assertEquals("out_of_window", outside?.get("reason"))
        assertEquals(1L, session.acceptedPlan?.version)

        val ended = mapOf("v" to 0, "type" to "session.closed", "reason" to "host_left", "sessionCode" to "ABC234")
        session.receive(ended + ("sessionCode" to "ABC235"), atNanos = 0)
        assertEquals(SpeakerSession.Phase.JOINED, session.phase)
        session.receive(ended, atNanos = 0)
        assertEquals(SpeakerSession.Phase.CLOSED, session.phase)
        assertNull(session.acceptedPlan)
        val reconnect = joinedSession()
        reconnect.report(acousticReport(minDelayNanos = 50))
        assertEquals(true, reconnect.receive(plan, atNanos = 0)?.get("accepted"))
    }

    @Test
    fun plannerStateGatesAnAcceptedPlanAndCanResumeTheSameVersion() {
        val session = joinedSession()
        session.report(acousticReport(minDelayNanos = 50))
        val plan = mapOf(
            "type" to "acoustic.plan", "v" to 0, "version" to 1, "delayNanos" to 100,
            "bandGainDb" to List(FrequencyBands.COUNT) { 0 },
            "bandDelayNanos" to List(FrequencyBands.COUNT) { 0 },
        )
        session.receive(planningState("waiting", 0), atNanos = 0)
        session.receive(plan, atNanos = 0)
        assertEquals(1L, session.acceptedPlan?.version)
        assertNull(session.playablePlan)
        session.receive(planningState("aligned", 1), atNanos = 0)
        assertEquals(1L, session.playablePlan?.version)
        session.receive(planningState("late", 1), atNanos = 0)
        assertEquals(SpeakerPlanningState.State.LATE, session.plannerState?.state)
        assertEquals(1L, session.acceptedPlan?.version)
        assertNull(session.playablePlan)
        session.receive(planningState("aligned", 0), atNanos = 0)
        assertNull(session.playablePlan)
        session.receive(planningState("wavefront", 1), atNanos = 0)
        assertEquals(1L, session.playablePlan?.version)
        session.receive(planningState("relay", 2), atNanos = 0)
        assertNull(session.playablePlan)
        session.disconnect()
        assertNull(session.plannerState)
        assertNull(session.playablePlan)
    }

    @Test
    fun plannerStateRejectsMalformedOrOutOfSessionMessages() {
        val state = planningState("wavefront", 1) + ("bandLimited" to true)
        val session = checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true))
        session.receive(state, atNanos = 0)
        assertNull(session.plannerState)
        session.receive(welcome, atNanos = 0)
        session.receive(joined, atNanos = 0)
        for (invalid in listOf(
            state + ("v" to 1), state + ("state" to "unknown"),
            state + ("planVersion" to -1), state + ("planVersion" to true),
            state + ("bandLimited" to 1), state + ("bandLimited" to false),
            state + ("state" to "late"),
        )) {
            session.receive(invalid, atNanos = 0)
            assertNull(session.plannerState)
        }
        session.receive(state, atNanos = 0)
        assertEquals(SpeakerPlanningState(SpeakerPlanningState.State.WAVEFRONT, 1, true), session.plannerState)
        assertNull(session.playablePlan)
    }

    @Test
    fun acceptsOnlyNewProgramEpochsWhileJoined() {
        val stream = mapOf(
            "v" to 0, "type" to "program.stream", "epoch" to 7, "firstSequence" to "99",
            "opusHead" to "4f707573486561640101380180bb0000000000",
        )
        val session = requireNotNull(SpeakerSession.start("ABC234", usesLanReference = true))
        session.receive(welcome, atNanos = 0)
        session.receive(stream, atNanos = 0)
        assertNull(session.programStream)
        session.receive(joined, atNanos = 0)
        session.receive(stream + ("epoch" to true), atNanos = 0)
        session.receive(stream + ("firstSequence" to 99), atNanos = 0)
        assertNull(session.programStream)
        session.receive(stream, atNanos = 0)
        val initial = requireNotNull(session.programStream)
        assertEquals(7L, initial.epoch)
        assertNull(initial.makeBuffer(startingAt = 98))
        assertEquals(800L, initial.makeBuffer(startingAt = 800)?.nextSequence)
        session.receive(stream + ("firstSequence" to "1"), atNanos = 0)
        session.receive(stream + ("epoch" to 6), atNanos = 0)
        assertEquals(initial, session.programStream)

        session.receive(stream + ("epoch" to 8), atNanos = 0)
        assertEquals(8L, session.programStream?.makeBuffer(startingAt = 99)?.epoch)
        session.resetClock()
        assertEquals(8L, session.programStream?.epoch)
        session.receive(mapOf("v" to 0, "type" to "session.closed", "sessionCode" to "ABC234", "reason" to "host_left"), atNanos = 0)
        assertNull(session.programStream)
    }

    @Test
    fun takesTheDatagramPathItsClockAndTheSpeakerCount() {
        val session = checkNotNull(SpeakerSession.start("ABC234", usesLanReference = true))
        val sample = ClockSample(clientSend = 0, hostReceive = 1_100, hostSend = 1_150, clientReceive = 250)
        session.receive(welcome, atNanos = 0)
        assertFalse(session.addClockSample(sample))
        session.receive(joined + ("datagrams" to mapOf("port" to 9_000, "token" to "0a".repeat(16))), atNanos = 0)
        assertEquals(9_000, session.datagramOffer?.port)
        val peers = listOf("host" to "host", "speaker" to "speaker", "b" to "speaker").map { (id, role) -> mapOf("peerId" to id, "role" to role) }
        session.receive(mapOf("type" to "session.peers", "v" to 0, "sessionCode" to "ABC234", "peers" to peers), atNanos = 0)
        assertEquals(2, session.speakerCount)
        assertTrue(session.addClockSample(sample))
        assertEquals(ClockEstimate(offsetNanos = 1_000, uncertaintyNanos = 100), session.clockEstimate(300))
        assertEquals(200L, session.helperRoundTripNanos(300))
        session.disconnect()
        assertNull(session.datagramOffer)
        assertEquals(0, session.speakerCount)
        assertFalse(session.addClockSample(sample))
        assertNull(joinedSession().datagramOffer)
    }

    private fun planningState(state: String, version: Long) =
        mapOf("type" to "acoustic.state", "v" to 0, "state" to state, "planVersion" to version)

    private fun joinedSession(usesLanReference: Boolean = true): SpeakerSession {
        val session = checkNotNull(SpeakerSession.start("ABC234", usesLanReference))
        session.receive(welcome, atNanos = 0)
        session.receive(joined, atNanos = 0)
        check(session.phase == SpeakerSession.Phase.JOINED)
        return session
    }

    private fun clockReply(t0: Long, t1: Long, t2: Long) =
        mapOf("type" to "clock.reply", "v" to 0, "t0" to t0, "t1" to t1, "t2" to t2)

    private fun acousticReport(minDelayNanos: Long) = AcousticReport(
        capabilities = SpeakerCapabilities(minDelayNanos, maxDelayNanos = 1_000, supportedBands = fullBand),
        observations = emptyList(),
    )
}
