package com.appx.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.appx.core.BridgeRouter
import org.json.JSONException
import org.json.JSONObject

/**
 * Configures a WebView to show the bundled web UI and answer its bridge calls. See `docs/BRIDGE.md`.
 *
 * The page is served by [WebViewAssetLoader] from `https://appassets.androidplatform.net/assets/www/`.
 * The bridge object `AppXNative` is injected only for that origin, and navigation elsewhere is blocked.
 */
class WebAppHost(private val context: Context) {
    private val router = BridgeRouter(platform = "android", appVersion = appVersion(context))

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
            "This Android System WebView is too old for the AppX bridge; update it from the Play Store."
        }
        WebViewCompat.addWebMessageListener(webView, BRIDGE_OBJECT, setOf(ORIGIN)) { _, message, _, isMainFrame, replyProxy ->
            if (!isMainFrame) return@addWebMessageListener
            val reply = handle(message.data ?: return@addWebMessageListener)
            replyProxy.postMessage(reply)
        }
    }

    /** Decodes one request, routes it, and encodes the envelope, echoing the request `id`. */
    private fun handle(json: String): String {
        val request = try {
            JSONObject(json)
        } catch (error: JSONException) {
            Log.w(TAG, "Dropping unparseable bridge request", error)
            return JSONObject(mapOf("ok" to false, "error" to mapOf("code" to "bad_request", "message" to "invalid JSON"))).toString()
        }
        val envelope = router.handle(JsonMaps.toMap(request)).toEnvelope().toMutableMap()
        envelope["id"] = request.opt("id")
        return JsonMaps.toJson(envelope).toString()
    }

    private inner class AssetClient : WebViewClientCompat() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            assetLoader.shouldInterceptRequest(request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            request.url.host != WebViewAssetLoader.DEFAULT_DOMAIN
    }

    companion object {
        const val BRIDGE_OBJECT = "AppXNative"
        const val ORIGIN = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}"
        const val START_URL = "$ORIGIN/assets/www/index.html"
        private const val TAG = "WebAppHost"

        private fun appVersion(context: Context): String =
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
    }
}

