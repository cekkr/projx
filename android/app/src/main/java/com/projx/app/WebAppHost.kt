package com.projx.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ApplicationInfo
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.projx.core.BridgeResponse
import com.projx.core.BridgeRouter
import com.projx.core.SimulatorLink
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Configures a WebView to show the bundled web UI and answer its bridge calls. See `docs/BRIDGE.md`.
 *
 * The page is served by [WebViewAssetLoader] from `https://appassets.androidplatform.net/assets/www/`.
 * The bridge object `ProjXNative` is injected only for that origin, and navigation elsewhere is blocked.
 */
class WebAppHost(
    private val context: Context,
    /** Debug builds only: answers `party.*` from the venue simulator (`docs/BRIDGE.md` §5). */
    private val simulator: SimulatorLink? = null,
) {
    private val router = BridgeRouter(platform = "android", appVersion = appVersion(context))

    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var audition: MediaPlayer? = null
    private var auditionRequest = 0L
    private var closed = false

    private val assetLoader = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
        .build()

    @SuppressLint("SetJavaScriptEnabled")
    fun attach(webView: WebView) {
        webView.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
        }
        WebView.setWebContentsDebuggingEnabled(context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        webView.webViewClient = AssetClient()

        check(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            "This Android System WebView is too old for the projX bridge; update it from the Play Store."
        }
        WebViewCompat.addWebMessageListener(webView, BRIDGE_OBJECT, setOf(ORIGIN)) { _, message, _, isMainFrame, replyProxy ->
            if (!isMainFrame) return@addWebMessageListener
            handle(message.data ?: return@addWebMessageListener) { reply -> replyProxy.postMessage(reply) }
        }
    }

    /** Decodes one request, routes it, and replies with the envelope (on the main thread), echoing `id`. */
    private fun handle(json: String, reply: (String) -> Unit) {
        val request = try {
            JSONObject(json)
        } catch (error: JSONException) {
            Log.w(TAG, "Dropping unparseable bridge request", error)
            reply(JSONObject(mapOf("ok" to false, "error" to mapOf("code" to "bad_request", "message" to "invalid JSON"))).toString())
            return
        }
        val encode = { response: BridgeResponse ->
            val envelope = response.toEnvelope().toMutableMap()
            envelope["id"] = request.opt("id")
            JsonMaps.toJson(envelope).toString()
        }
        val method = request.opt("method") as? String
        val link = simulator
        if (link != null && method == "simulator.stopListening") {
            stopSimulatorAudio()
            reply(encode(BridgeResponse.Success(emptyMap())))
            return
        }
        if (link == null || method == null || !SimulatorLink.forwards(method)) {
            reply(encode(router.handle(JsonMaps.toMap(request))))
            return
        }
        // The simulator link does network I/O: off the main thread, and back to it to reply.
        val body = JSONObject().put("method", method).put("params", request.optJSONObject("params") ?: JSONObject()).toString()
        if (method == "simulator.listen" || method == "party.join" || method == "party.leave") stopSimulatorAudio()
        val ticket = auditionRequest
        io.execute {
            val response = forward(link, body)
            if (method == "simulator.listen" && response is BridgeResponse.Success) {
                val player = prepareAudition(response.result["waveBase64"] as? String)
                main.post {
                    if (closed) player?.release()
                    else reply(encode(startAudition(player, ticket)))
                }
            } else {
                main.post { if (!closed) reply(encode(response)) }
            }
        }
    }

    fun stopSimulatorAudio() {
        auditionRequest++
        audition?.release()
        audition = null
    }

    fun close() {
        closed = true
        stopSimulatorAudio()
        io.shutdownNow()
    }

    private fun prepareAudition(encoded: String?): MediaPlayer? {
        if (encoded?.length != SimulatorLink.AUDITION_BASE64_LENGTH) return null
        val wave = try {
            Base64.decode(encoded, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (wave.size != SimulatorLink.AUDITION_WAVE_BYTES) return null
        val player = MediaPlayer()
        return try {
            player.setDataSource(object : MediaDataSource() {
                override fun getSize() = wave.size.toLong()
                override fun close() {}
                override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
                    if (position !in 0L until wave.size.toLong()) return -1
                    val start = position.toInt()
                    val count = minOf(size, wave.size - start)
                    wave.copyInto(buffer, offset, start, start + count)
                    return count
                }
            })
            player.prepare()
            if (player.duration == 4_000) {
                player
            } else {
                player.release()
                null
            }
        } catch (_: IOException) {
            player.release()
            null
        } catch (_: RuntimeException) {
            player.release()
            null
        }
    }

    private fun startAudition(player: MediaPlayer?, ticket: Long): BridgeResponse {
        if (ticket != auditionRequest) {
            player?.release()
            return BridgeResponse.Failure("simulator_audio_cancelled", "Venue audio was stopped.")
        }
        if (player != null) {
            try {
                player.setOnCompletionListener { if (audition === player) stopSimulatorAudio() }
                player.setOnErrorListener { _, _, _ ->
                    if (audition === player) stopSimulatorAudio()
                    true
                }
                player.start()
                audition = player
                Log.i(TAG, "Started simulator venue audio (4000 ms)")
                return BridgeResponse.Success(emptyMap())
            } catch (_: IllegalStateException) {
                player.release()
            }
        }
        return BridgeResponse.Failure("invalid_response", "Could not play the venue recording.")
    }

    private fun forward(link: SimulatorLink, body: String): BridgeResponse = try {
        val connection = URL(link.endpoint).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = SIMULATOR_TIMEOUT_MS
            connection.readTimeout = SIMULATOR_TIMEOUT_MS
            connection.doOutput = true
            connection.setRequestProperty("content-type", "application/json")
            connection.outputStream.use { it.write(body.toByteArray()) }
            val text = connection.inputStream.bufferedReader().use { it.readText() }
            SimulatorLink.response(JsonMaps.toMap(JSONObject(text)))
        } finally {
            connection.disconnect()
        }
    } catch (error: IOException) {
        SimulatorLink.unreachable(error.message ?: error.javaClass.simpleName)
    } catch (error: JSONException) {
        SimulatorLink.response(null)
    }

    private inner class AssetClient : WebViewClientCompat() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            assetLoader.shouldInterceptRequest(request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            request.url.host != WebViewAssetLoader.DEFAULT_DOMAIN
    }

    companion object {
        const val BRIDGE_OBJECT = "ProjXNative"
        const val ORIGIN = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}"
        const val START_URL = "$ORIGIN/assets/www/index.html"
        private const val TAG = "WebAppHost"
        private const val SIMULATOR_TIMEOUT_MS = 5_000

        /** Intent extras that point a debug build at the venue simulator (`docs/BRIDGE.md` §5). */
        const val EXTRA_SIMULATOR_URL = "projx.simulator.url"
        const val EXTRA_SIMULATOR_DEVICE = "projx.simulator.device"

        private fun appVersion(context: Context): String =
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
    }
}

