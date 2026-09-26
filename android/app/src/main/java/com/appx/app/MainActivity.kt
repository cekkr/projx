package com.appx.app

import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.util.Log
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.appx.core.SimulatorLink

/** Single activity: a full-screen WebView showing the shared web UI. */
class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        WebAppHost(this, simulatorLink()).attach(webView)
        setContentView(webView)

        // targetSdk 35+ is edge-to-edge: keep web content out of the system bars and display cutout.
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        // System back walks the web UI's hash history before leaving the app.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (savedInstanceState == null) {
            webView.loadUrl(WebAppHost.START_URL)
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    /**
     * Debug builds only: `adb shell am start -n com.appx.app/.MainActivity --es appx.simulator.url
     * http://10.0.2.2:8790 --es appx.simulator.device f40` makes this app drive simulated phone f40.
     */
    private fun simulatorLink(): SimulatorLink? {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
        val url = intent.getStringExtra(WebAppHost.EXTRA_SIMULATOR_URL) ?: return null
        val link = SimulatorLink.parse(url, intent.getStringExtra(WebAppHost.EXTRA_SIMULATOR_DEVICE))
        if (link == null) Log.w("MainActivity", "Ignoring an invalid venue simulator link")
        return link
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }
}
