package com.projx.app

import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.graphics.toColorInt
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.projx.core.HelperLink
import com.projx.core.SimulatorLink

/** Single activity: a full-screen WebView showing the shared web UI. */
class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var host: WebAppHost

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        val helper = helperLink()
        // A speaker is left alone on its stand.
        if (helper != null) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        host = WebAppHost(this, simulatorLink(), helper)
        host.attach(webView)
        // The page's own background (`--bg` in mobile-ui/www/css/app.css) fills the system bars' area.
        val dark = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val background = (if (dark) "#0f0e14" else "#f6f5fb").toColorInt()
        webView.setBackgroundColor(background)
        val container = FrameLayout(this).apply {
            setBackgroundColor(background)
            addView(webView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        }
        setContentView(container)
        WindowCompat.getInsetsController(window, container).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }

        // targetSdk 35+ is edge-to-edge: keep web content out of the system bars and display cutout. The
        // padding goes on the container: a WebView draws its page under its own padding.
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            // The keyboard shrinks the page too, so a focused field (the party code) stays above it.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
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
     * Debug builds only: `adb shell am start -n com.projx.app/.MainActivity --es projx.simulator.url
     * http://10.0.2.2:8790 --es projx.simulator.device f40` makes this app drive simulated phone f40.
     */
    private fun simulatorLink(): SimulatorLink? {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
        val url = intent.getStringExtra(WebAppHost.EXTRA_SIMULATOR_URL) ?: return null
        val link = SimulatorLink.parse(url, intent.getStringExtra(WebAppHost.EXTRA_SIMULATOR_DEVICE))
        if (link == null) Log.w("MainActivity", "Ignoring an invalid venue simulator link")
        return link
    }

    /**
     * Debug builds only: `--es projx.helper.url ws://192.168.1.20:8787/ws --es projx.helper.code ABC234
     * --es projx.helper.stageMs 35` joins a DJ app's party directly (`docs/BRIDGE.md` §6). The last two are optional.
     */
    private fun helperLink(): HelperLink? {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
        val url = intent.getStringExtra(WebAppHost.EXTRA_HELPER_URL) ?: return null
        val link = HelperLink.parse(url, intent.getStringExtra(WebAppHost.EXTRA_HELPER_CODE), intent.getStringExtra(WebAppHost.EXTRA_HELPER_STAGE_MS))
        if (link == null) Log.w("MainActivity", "Ignoring an invalid helper link")
        return link
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onPause() {
        host.stopSimulatorAudio()
        super.onPause()
    }

    override fun onDestroy() {
        host.close()
        webView.destroy()
        super.onDestroy()
    }
}
