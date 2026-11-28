package com.projx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeRouterTest {
    private val router = BridgeRouter(platform = "android", appVersion = "0.1.0")

    private fun success(request: Any?): Map<String, Any?> {
        val response = router.handle(request)
        assertTrue("expected success, got $response", response is BridgeResponse.Success)
        return (response as BridgeResponse.Success).result
    }

    private fun failureCode(request: Any?): String {
        val response = router.handle(request)
        assertTrue("expected failure, got $response", response is BridgeResponse.Failure)
        return (response as BridgeResponse.Failure).code
    }

    private fun preview(params: Map<String, Any?>) = mapOf("method" to "acoustics.preview", "params" to params)

    private fun align(speakers: Any?) = mapOf("method" to "alignment.compute", "params" to mapOf("speakers" to speakers))

    @Test
    fun appInfoReportsPlatformVersionAndBridgeVersion() {
        assertEquals(
            mapOf("platform" to "android", "appVersion" to "0.1.0", "bridgeVersion" to 1),
            success(mapOf("method" to "app.info")),
        )
    }

    @Test
    fun acousticsPreviewMatchesAcousticModel() {
        val result = success(preview(mapOf("distanceMeters" to 34.3, "temperatureCelsius" to 10)))
        assertEquals(AcousticModel.speedOfSound(10.0), result["speedOfSoundMetersPerSecond"] as Double, 1e-12)
        assertEquals(
            AcousticModel.propagationDelaySeconds(34.3, 10.0) * 1_000,
            result["propagationDelayMilliseconds"] as Double,
            1e-12,
        )
    }

    @Test
    fun acousticsPreviewDefaultsTemperature() {
        val result = success(preview(mapOf("distanceMeters" to 1)))
        assertEquals(AcousticModel.speedOfSound(20.0), result["speedOfSoundMetersPerSecond"] as Double, 1e-12)
    }

    @Test
    fun acousticsPreviewRejectsInvalidDistance() {
        for (distance in listOf(null, -1, 1_000.5, "10", Double.NaN)) {
            assertEquals("distance $distance", "invalid_params", failureCode(preview(mapOf("distanceMeters" to distance))))
        }
    }

    @Test
    fun acousticsPreviewRejectsOutOfRangeTemperature() {
        for (temperature in listOf(-50.5, 60.5, "20")) {
            assertEquals(
                "temperature $temperature",
                "invalid_params",
                failureCode(preview(mapOf("distanceMeters" to 1, "temperatureCelsius" to temperature))),
            )
        }
    }

    @Test
    fun booleansAreNotNumbers() {
        assertEquals("invalid_params", failureCode(preview(mapOf("distanceMeters" to true))))
    }

    @Test
    fun alignmentComputeReturnsCompensationInInputOrder() {
        val result = success(
            align(listOf(mapOf("id" to "near", "distanceMeters" to 10), mapOf("id" to "far", "distanceMeters" to 20))),
        )
        val expected = SpeakerAlignment.compensate(
            listOf(SpeakerPlacement("near", 10.0), SpeakerPlacement("far", 20.0)),
        )
        val speakers = result["speakers"] as List<*>
        assertEquals(expected.size, speakers.size)
        expected.zip(speakers).forEach { (compensation, item) ->
            val speaker = item as Map<*, *>
            assertEquals(compensation.id, speaker["id"])
            assertEquals(compensation.delayNanos, speaker["delayNanos"])
            assertEquals(compensation.gainDb, speaker["gainDb"] as Double, 0.0)
            assertEquals(compensation.linearGain, speaker["linearGain"] as Double, 0.0)
        }
    }

    @Test
    fun alignmentComputeRejectsInvalidSpeakers() {
        val tooMany = List(BridgeRouter.MAX_SPEAKERS + 1) { mapOf("id" to "s$it", "distanceMeters" to 1) }
        val invalid = listOf(
            null,
            "speakers",
            emptyList<Any>(),
            tooMany,
            listOf("s1"),
            listOf(mapOf("id" to "", "distanceMeters" to 1)),
            listOf(mapOf("distanceMeters" to 1)),
            listOf(mapOf("id" to "s1", "distanceMeters" to -1)),
        )
        for (speakers in invalid) {
            assertEquals("speakers $speakers", "invalid_params", failureCode(align(speakers)))
        }
    }

    @Test
    fun unknownMethodIsReported() {
        assertEquals("unknown_method", failureCode(mapOf("method" to "nope")))
    }

    @Test
    fun malformedRequestsAreBadRequests() {
        for (request in listOf(null, "app.info", mapOf("method" to 1), mapOf("method" to "app.info", "params" to listOf(1)))) {
            assertEquals("request $request", "bad_request", failureCode(request))
        }
    }

    @Test
    fun envelopesMatchTheBridgeContract() {
        assertEquals(mapOf("ok" to true, "result" to mapOf("a" to 1)), BridgeResponse.Success(mapOf("a" to 1)).toEnvelope())
        assertEquals(
            mapOf("ok" to false, "error" to mapOf("code" to "x", "message" to "y")),
            BridgeResponse.Failure("x", "y").toEnvelope(),
        )
    }
}
