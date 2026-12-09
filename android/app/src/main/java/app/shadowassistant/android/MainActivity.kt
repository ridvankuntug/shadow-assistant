package app.shadowassistant.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.util.Log
import android.view.View
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Button
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.core.view.ViewCompat
import androidx.core.view.isVisible
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebResourceErrorCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * Hosts the UI bundle (`ui/dist`, copied into the APK assets under `ui/`) in a
 * WebView and exposes the `ShadowAndroid` bridge (docs/03-platform-adapter.md §4).
 *
 * WebView hardening:
 * - The bundle is served by [WebViewAssetLoader] from
 *   https://appassets.androidplatform.net/assets/ui/ (a secure origin); file
 *   and content access are off.
 * - Every other request the page makes (subresources, navigations, popups) is
 *   refused, so no foreign page can ever run next to the bridge, and the
 *   bridge itself answers only while the main frame is the bundle.
 * - Every bundle response carries a strict Content-Security-Policy
 *   ([UiOrigin.pagePolicy], fixed per page load): scripts only from the bundle
 *   (no inline/eval, so no injected or `srcdoc` script can reach the bridge),
 *   no frames, and `connect-src` limited to the bundle, `wss:` and plain
 *   `ws://` only to the exact `host:port` of a configured Core address that
 *   passes the cleartext gate (a private IPv4 address, T21.3.3; plus a
 *   development build's Core host, [CoreAddress.CLEARTEXT_HOST]). WebSocket
 *   handshakes bypass shouldInterceptRequest, so the CSP is what actually keeps
 *   a plain `ws://` (and the token in `hello`) from going to any other host.
 * - Mixed content: forbidden (MIXED_CONTENT_NEVER_ALLOW) unless a Core address
 *   is a plain `ws://` one that passes the gate; only then
 *   MIXED_CONTENT_ALWAYS_ALLOW, because Chromium lets an https page open
 *   `ws://` only with it. All non-asset HTTP(S) requests are refused above, so
 *   in practice it admits only WebSockets, which the CSP limits as described.
 * - Home / away (T21.3.3): [checkCore] asks the Core's home address first
 *   ([CoreProbe]) and records the choice ([BridgeStorage.selectHome]); the page
 *   reads the address in use once, at load, so a different address or policy
 *   reloads it ([reloadIfStale]).
 */
class MainActivity : Activity() {
    private lateinit var main: Handler
    private lateinit var webView: WebView
    private lateinit var errorPanel: View
    private lateinit var errorTitle: TextView
    private lateinit var errorMessage: TextView
    private lateinit var retryButton: Button
    private lateinit var secondaryButton: Button
    private lateinit var wakeSettingsButton: Button

    private lateinit var storage: BridgeStorage
    private lateinit var focus: AudioFocus
    private lateinit var recorder: AudioRecordRecorder
    private lateinit var capture: CaptureController
    private lateinit var player: AudioPlayer
    private lateinit var speaker: Speaker
    private lateinit var notifier: Notifier
    private lateinit var probe: CoreProbe
    private lateinit var gemini: GeminiLauncher
    private lateinit var wakeStore: WakeStore
    private lateinit var wakeScheduler: ExecutorWakeScheduler
    private lateinit var wake: WakeFlow
    private lateinit var wakeDialog: WakeDialog
    private lateinit var update: UpdateController

    /**
     * The last "Core unreachable" result while the page shows its screen (event `coreStatus`,
     * T64.6). Its wake button ([ShadowBridge.wakeCore]) is the manual path when the page cannot
     * reach the Core at all (before the move to the Pi: the PC is off; after it: the Pi or the
     * network is down).
     */
    private var unreachable: CoreStatus.Unreachable? = null

    /**
     * The PC state the page last reported from the Core's `pc` frame (T22.2, [PcStatus]);
     * null = not known (no connection, a Core without `pc_status`).
     */
    private var pcState: String? = null

    /** A wake started from the page (the PC band or the menu, T22.2) has its panel up ([ErrorKind.WAKE]). */
    private var pcWakePanel = false
    private val wakeTicker = Runnable { renderCorePanel() }

    @Volatile
    private var trustedPage = false

    /**
     * The page reported an open layer (T64.7, [ShadowBridge.setBackLayers]): Back goes to it
     * ([BackRoute]). A new page starts without one and reports its own state when it starts.
     */
    private var pageBackLayers = false
    private var destroyed = false
    /** The current load's page can draw (no main frame error, [PageLoad]). */
    private val pageLoad = PageLoad()
    private var shownError: ErrorKind? = null

    /** What the current page load was given: the Core address it reads and its policy. */
    private var loadedCoreUrl: String? = null
    private var loadedPolicy: UiOrigin.PagePolicy? = null

    /** The CSP sent with bundle responses (read on WebView threads). */
    @Volatile
    private var pageCsp: String = UiOrigin.CONTENT_SECURITY_POLICY

    /**
     * The page was loaded without the local network permission (API 37+): its connections to
     * home addresses fail, so it is reloaded once the permission is granted.
     */
    private var uiDeferred = false

    /** The permission request was answered without it: the page shows its local network screen. */
    private var localNetworkExplained = false

    /**
     * The native panel (T64.6: only what the page cannot draw, plus the wake panels that T65.2
     * removes). MISSING_UI / LOAD_FAILED: there is no page. CORE: a wake started from the page's
     * "Çekirdeğe ulaşılamıyor" screen, drawn over it. WAKE: a wake started from the page (T22.2),
     * over a page that is connected.
     */
    private enum class ErrorKind { MISSING_UI, LOAD_FAILED, CORE, WAKE }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        main = Handler(Looper.getMainLooper())
        webView = findViewById(R.id.web)
        errorPanel = findViewById(R.id.error_panel)
        errorTitle = findViewById(R.id.error_title)
        errorMessage = findViewById(R.id.error_message)
        retryButton = findViewById(R.id.error_retry)
        secondaryButton = findViewById(R.id.error_secondary)
        wakeSettingsButton = findViewById(R.id.error_wake_settings)
        applyInsets()

        storage = AppStorage.bridge(this) { Log.w(TAG, it) }
        val flags = AppStorage.flags(this)
        // No built-in Core address (T21.3.3); a plain ws:// one the gate refuses is dropped so the UI asks again.
        storage.forgetUnusableCoreUrl()

        focus = AudioFocus(getSystemService(AudioManager::class.java), main)
        recorder = AudioRecordRecorder(main, focus)
        capture = CaptureController(
            recorder = recorder,
            permission = object : MicPermission {
                override fun granted() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                override fun request() = requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
            },
            hasMicrophone = { packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE) },
            reply = ::reply,
        )
        player = AudioPlayer(this, main, focus, ::reply)
        speaker = Speaker(this, main, focus, ::reply)
        notifier = Notifier(this)
        probe = CoreProbe(main)
        gemini = GeminiLauncher(this)
        wakeStore = AppStorage.wake(this) { Log.w(TAG, it) }
        wakeStore.migrate()
        wakeScheduler = ExecutorWakeScheduler()
        // States arrive on the wake thread; the panel always renders the flow's current state.
        wake = WakeFlow(UrlConnectionWakeHttp(), wakeScheduler, SystemClock::elapsedRealtime) {
            main.post { if (!destroyed) onWakeState() }
        }
        // Changed addresses: a running wake waits for the old ones, so it stops (the first-press
        // flow starts its wake only after this); then check and pick again.
        wakeDialog = WakeDialog(this, wakeStore, storage) {
            wake.cancel()
            checkCore()
        }

        // The update screen (T64.6): drawn by the page; its state waits until the page has loaded.
        update = UpdateController(this, main) { sendUpdateState() }

        configureWebView()

        val askNotify = flags.get(FLAG_NOTIFY_ASKED) == null
        if (askNotify) flags.put(FLAG_NOTIFY_ASKED, "1")
        // Buds case battery (T11): asked once, only if Buds Case Widget is installed; a refusal turns off only this feature.
        val askCase = CaseBattery.shouldAsk(
            installed = CaseBatterySync.installed(this),
            granted = CaseBatterySync.granted(this),
            askedBefore = flags.get(FLAG_CASE_BATTERY_ASKED) != null,
        )
        if (askCase) flags.put(FLAG_CASE_BATTERY_ASKED, "1")
        val startup = LocalNetworkPermission.startupRequest(Build.VERSION.SDK_INT, localNetworkGranted(), askNotify, askCase)
        // Without the local network permission the page's connections to home addresses fail:
        // it still loads (it draws the explanation, T64.6) and is reloaded once the permission is
        // granted; until the request is answered the shell does not check the Core.
        uiDeferred = localNetworkMissing()
        if (startup.isNotEmpty()) requestPermissions(startup.toTypedArray(), REQ_STARTUP)
        loadUi()
        startUpdateScreen(savedInstanceState)
    }

    /**
     * The update screen at start (T64.6): the shortcut's request or an install result that came
     * with the launch (also after process death), or, after recreation, the screen as it was.
     */
    private fun startUpdateScreen(saved: Bundle?) {
        val savedStatus = saved?.let(::savedUpdateStatus)
        val launch = UpdateIntents.launch(
            restored = saved != null,
            savedStatus = savedStatus != null,
            savedOpen = saved?.getBoolean(KEY_UPDATE_OPEN) == true,
            fromHistory = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0,
            route = UpdateIntents.route(intent?.action, intent?.component?.className),
            savedHidden = saved?.getBoolean(KEY_UPDATE_HIDDEN) == true,
        )
        when (launch) {
            UpdateIntents.Launch.REDRAW_STATUS -> savedStatus?.let { update.handleStatus(it, redraw = true) }
            UpdateIntents.Launch.SHOW -> update.open()
            UpdateIntents.Launch.REOPEN -> update.reopen(hidden = false)
            UpdateIntents.Launch.REOPEN_HIDDEN -> update.reopen(hidden = true)
            UpdateIntents.Launch.STATUS -> update.handleStatus(intent)
            UpdateIntents.Launch.NONE -> Unit
        }
    }

    private fun savedUpdateStatus(state: Bundle): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            state.getParcelable(KEY_UPDATE_STATUS, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            state.getParcelable(KEY_UPDATE_STATUS)
        }

    /** The shortcut (through [UpdateShortcutActivity]) or an install result while this runs (T64.6). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        when (UpdateIntents.route(intent.action, intent.component?.className)) {
            UpdateIntents.Route.SHOW -> update.open()
            UpdateIntents.Route.STATUS -> update.handleStatus(intent)
            UpdateIntents.Route.NONE -> Unit
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val status = update.lastStatus
        if (status != null) {
            outState.putParcelable(KEY_UPDATE_STATUS, status)
        } else {
            when (update.saved) {
                UpdateFlow.Saved.OPEN -> outState.putBoolean(KEY_UPDATE_OPEN, true)
                // Hidden over a running step (T64.7): the new instance takes the step over (or,
                // after process death, checks again), still hidden; its result opens the screen.
                UpdateFlow.Saved.HIDDEN -> outState.putBoolean(KEY_UPDATE_HIDDEN, true)
                UpdateFlow.Saved.NONE -> Unit
            }
        }
    }

    /**
     * Back (T64.7, [BackRoute]): a native wake panel closes first, then the page's top layer (the
     * event `back`), else Android's own Back. Where the platform still calls this (below API 33,
     * or 33-35 without the manifest's predictive Back opt-in) through here; with predictive Back
     * (targetSdk 36+ on API 36+, where this is never called) through an [OnBackInvokedCallback]
     * registered only while Back is the shell's ([syncBackCallback]), so on the main screen
     * Android's Back (and its animation) stays.
     */
    // Lint: the gesture on API 36+ is handled by syncBackCallback's OnBackInvokedCallback; this
    // covers only where the platform still calls it (no androidx.activity in this shell).
    @SuppressLint("GestureBackNavigation")
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (!handleBack()) systemBack()
    }

    /** Android's own Back (the task to the background on API 31+, finish on API 29/30). */
    @Suppress("DEPRECATION")
    private fun systemBack() = super.onBackPressed()

    private fun backPanel(): BackRoute.Panel = when {
        !errorPanel.isVisible -> BackRoute.Panel.NONE
        shownError == ErrorKind.CORE || shownError == ErrorKind.WAKE -> BackRoute.Panel.WAKE
        else -> BackRoute.Panel.FALLBACK
    }

    /** Acts on Back if it is the shell's; false = Android's own Back. */
    private fun handleBack(): Boolean {
        if (destroyed) return false
        return when (BackRoute.target(backPanel(), pageLoad.loaded, trustedPage, pageBackLayers)) {
            BackRoute.Target.WAKE_PANEL -> {
                closeWakePanel()
                true
            }
            BackRoute.Target.PAGE -> {
                sendEvent(BridgeJs.BACK, JSONObject())
                true
            }
            BackRoute.Target.SYSTEM -> false
        }
    }

    /** The registered [OnBackInvokedCallback] (API 33+), or null; `Any?` so older APIs never load the class. */
    private var backCallback: Any? = null

    /** Called on every change [BackRoute] reads: the page's layers and load, the native panel. */
    private fun syncBackCallback() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) syncBackCallback33()
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private fun syncBackCallback33() {
        val want = !destroyed && BackRoute.intercepts(backPanel(), pageLoad.loaded, trustedPage, pageBackLayers)
        val registered = backCallback as OnBackInvokedCallback?
        if (want && registered == null) {
            val callback = OnBackInvokedCallback {
                // Still registered while the state just changed (e.g. the page's last layer closed
                // and its report is on the way): Android's Back all the same.
                if (!handleBack()) systemBack()
            }
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
            backCallback = callback
        } else if (!want && registered != null) {
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(registered)
            backCallback = null
        }
    }

    /** The update screen's state to the page, once it can draw (again on each new page). */
    private fun sendUpdateState() {
        if (pageLoad.loaded) sendEvent(BridgeJs.UPDATE_STATE, BridgeJs.updateState(update.screen))
    }

    private fun localNetworkGranted(): Boolean =
        checkSelfPermission(LocalNetworkPermission.PERMISSION) == PackageManager.PERMISSION_GRANTED

    private fun localNetworkMissing(): Boolean =
        LocalNetworkPermission.missing(Build.VERSION.SDK_INT, localNetworkGranted())

    /**
     * After a request or a return from Settings: reload the page once the permission is there,
     * or let the page explain why it cannot connect ([checkCore] sends `localNetwork`).
     */
    private fun resumeDeferredUi(explain: Boolean) {
        if (!uiDeferred || destroyed) return
        if (!localNetworkMissing()) {
            uiDeferred = false
            localNetworkExplained = false
            loadUi()
        } else if (explain) {
            localNetworkExplained = true
            checkCore()
        }
    }

    /**
     * "Tekrar dene" on the page's Core screen ([ShadowBridge.retryConnection]): ask for the
     * local network permission again while it is missing (once permanently denied Android
     * answers at once without a dialog), else check the Core again.
     */
    private fun retryCore() {
        if (destroyed) return
        when {
            uiDeferred && localNetworkMissing() ->
                requestPermissions(arrayOf(LocalNetworkPermission.PERMISSION), REQ_LOCAL_NETWORK)
            uiDeferred -> resumeDeferredUi(explain = true)
            else -> checkCore()
        }
    }

    private fun openAppSettings() {
        try {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "No app settings screen", e)
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false // storage goes through the bridge
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = false
            // Set per load in loadUi (see class comment); forbidden until then.
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        val assets = WebViewAssetLoader.Builder()
            .setDomain(UiOrigin.HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        webView.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val url = request.url
                if (UiOrigin.isTrusted(url.scheme, url.host)) {
                    assets.shouldInterceptRequest(url)?.let { return withCsp(it) }
                    return blocked(404, "Not Found")
                }
                return blocked(403, "Forbidden")
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !UiOrigin.isTrusted(request.url.scheme, request.url.host)

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                trustedPage = UiOrigin.isTrustedUrl(url)
                pageLoad.started()
                // A new page has no layer yet (it reports its own when it starts).
                pageBackLayers = false
                syncBackCallback()
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                trustedPage = UiOrigin.isTrustedUrl(url)
                syncBackCallback()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                // After a main frame error the native panel stays (no page to draw the Core screens),
                // whatever order the WebView reported the error in ([PageLoad]).
                val usable = pageLoad.finished(UiOrigin.isTrustedUrl(url))
                syncBackCallback()
                if (usable && shownError != ErrorKind.MISSING_UI && shownError != ErrorKind.LOAD_FAILED) {
                    // A new page knows no update screen: an open one (also a request that came
                    // before the page loaded, e.g. the shortcut on a cold start) is sent again.
                    if (update.screen != UpdateView.Idle) sendUpdateState()
                    checkCore()
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceErrorCompat) {
                if (request.isForMainFrame) {
                    pageLoad.mainFrameFailed()
                    showError(ErrorKind.LOAD_FAILED)
                }
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                if (request.isForMainFrame) {
                    pageLoad.mainFrameFailed()
                    showError(ErrorKind.MISSING_UI)
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The WebView is unusable now; start over with a fresh activity.
                Log.w(TAG, "WebView renderer gone (crash=${detail.didCrash()})")
                trustedPage = false
                recreate()
                return true
            }
        }
        val info = BridgeJs.info(
            appVersion = BuildConfig.VERSION_NAME,
            appVersionCode = BuildConfig.VERSION_CODE,
            deviceClass = BridgeJs.deviceClass(resources.configuration.smallestScreenWidthDp),
            reducedMotion = if (animationsOff()) true else null,
        )
        val bridge = ShadowBridge(
            main = main,
            trusted = { trustedPage },
            info = info,
            capture = capture,
            player = player,
            speaker = speaker,
            storage = storage,
            vibrate = ::vibrate,
            postNotify = notifier::notify,
            postNotifyItem = notifier::notifyItem,
            onStorageChanged = { key ->
                if (key == BridgeStorage.CORE_URL_KEY) {
                    val url = storage.get(BridgeStorage.CORE_URL_KEY)
                    // The page already uses the address it just saved: no reload just for that.
                    loadedCoreUrl = url
                    // A waking flow waits for one Core; another address stops it (docs/12 D2).
                    wake.coreAddressChanged(url)
                }
                if (key == BridgeStorage.CORE_URL_KEY || key == BridgeStorage.TOKEN_KEY) checkCore()
                // Connecting: the UI writes the address first and the token last, so trigger on the
                // token only (the job then finds a matching address/token pair).
                if (key == BridgeStorage.TOKEN_KEY) CaseBatterySync.syncIfAllowed(this)
            },
            geminiAvailable = gemini::available,
            // Leaving pauses this activity: onPause stops playback/speech and cuts a running recording.
            // Nothing started (T16.3): tell the page, which shows a short hint.
            launchGemini = { if (!destroyed && !gemini.open()) sendEvent(BridgeJs.GEMINI_FAILED, JSONObject()) },
            launchUpdates = { if (!destroyed) update.open() },
            showAddresses = { if (!destroyed) wakeDialog.show() },
            onPcState = { state ->
                pcState = state
                wake.pcStateChanged(PcStatus.up(state))
            },
            startWakePc = { if (!destroyed) onWakePc() },
            retryCoreCheck = ::retryCore,
            // Settings → Permissions; onResume re-checks when the user comes back.
            showAppSettings = { if (!destroyed) openAppSettings() },
            startWakeCore = ::onWakePressed,
            checkUpdate = { if (!destroyed) update.open() },
            installUpdate = { if (!destroyed) update.install() },
            openInstallAccess = { if (!destroyed) update.openInstallSettings() },
            closeUpdate = { if (!destroyed) update.cancel() },
            pageGeneration = { pageLoad.generation },
            onBackLayers = { hasLayers, generation ->
                if (BackRoute.currentReport(generation, pageLoad.generation)) {
                    pageBackLayers = hasLayers
                    syncBackCallback()
                }
            },
        )
        // Injected before the first load so selectAdapter() finds it (docs/03 §2).
        webView.addJavascriptInterface(bridge, "ShadowAndroid")
    }

    /** Adds the current load's CSP ([pageCsp]) to a bundle response (see class comment). */
    private fun withCsp(response: WebResourceResponse): WebResourceResponse {
        response.responseHeaders = (response.responseHeaders.orEmpty()) + ("Content-Security-Policy" to pageCsp)
        return response
    }

    /** The policy for the stored Core addresses (home and away). */
    private fun currentPolicy() = UiOrigin.pagePolicy(listOf(storage.homeCoreUrl(), storage.awayCoreUrl()))

    private fun blocked(status: Int, reason: String) =
        WebResourceResponse("text/plain", "utf-8", status, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun uiBundlePresent(): Boolean = try {
        assets.open(UiOrigin.ASSET_INDEX).close()
        true
    } catch (_: Exception) {
        false
    }

    private fun loadUi() {
        // A wake started from the page keeps its panel: the new page reports the PC state again.
        if (shownError != ErrorKind.WAKE) hideError()
        pageLoad.reset()
        pageBackLayers = false
        syncBackCallback()
        if (!uiBundlePresent()) {
            showError(ErrorKind.MISSING_UI)
            return
        }
        val policy = currentPolicy()
        loadedPolicy = policy
        loadedCoreUrl = storage.get(BridgeStorage.CORE_URL_KEY)
        pageCsp = policy.csp
        webView.settings.mixedContentMode =
            if (policy.mixedContent) WebSettings.MIXED_CONTENT_ALWAYS_ALLOW else WebSettings.MIXED_CONTENT_NEVER_ALLOW
        webView.loadUrl(UiOrigin.START_URL)
    }

    /**
     * Reloads the page if the Core address it uses or its policy is out of date
     * (another address was selected, or the addresses changed). Not while a wake
     * that waits for `/health` runs (a wake from the page needs the page: T22.2)
     * is running: its Done state checks again and reloads then. True if reloaded.
     */
    private fun reloadIfStale(): Boolean {
        // A wake from the page waits for the page's `pc` report, so the page must follow the
        // address in use (it reloads under the panel); a wake for /health asks both addresses itself.
        if (wake.active && !pcWakePanel) return false
        if (storage.get(BridgeStorage.CORE_URL_KEY) == loadedCoreUrl && currentPolicy() == loadedPolicy) return false
        loadUi()
        return true
    }

    /**
     * Checks the configured Core (only once a token is set) and tells the page, which draws the
     * "Çekirdeğe ulaşılamıyor" / cleartext / local network screen itself (event `coreStatus`,
     * T64.6). The decision stays here: [CoreProbe], the cleartext gate and the permission.
     */
    private fun checkCore() {
        if (!pageLoad.loaded || destroyed) return
        if (uiDeferred) {
            // No probe without the permission (a home address would fail anyway); the page
            // explains the permission once the request was answered, and says nothing before.
            if (localNetworkExplained) showCoreScreen(BridgeJs.coreLocalNetwork())
            return
        }
        if (!storage.hasToken()) {
            if (shownError == ErrorKind.CORE) hideError()
            unreachable = null
            sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreOk())
            return
        }
        val generation = pageLoad.generation
        probe.check(storage.homeCoreUrl(), storage.awayCoreUrl()) { selection ->
            // A load started meanwhile (or failed): the result is for a page that is gone, and
            // would close the native LOAD_FAILED / MISSING_UI panel ([PageLoad.generation]).
            if (destroyed || !pageLoad.loaded || generation != pageLoad.generation) return@check
            selection.useHome?.let(storage::selectHome)
            if (reloadIfStale()) return@check // onPageFinished checks again with the new page
            when (val status = selection.status) {
                // While waking, only the flow's /health poll decides (docs/12 D2: an open TCP port is not
                // a usable Core yet); the flow closes the panel itself once the Core answers.
                CoreStatus.Fine -> if (!wake.active) {
                    if (shownError == ErrorKind.CORE) hideError()
                    unreachable = null
                    sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreOk())
                }
                is CoreStatus.Unreachable -> {
                    // A wake from the page waits for the `pc` frame, which cannot arrive now: it ends,
                    // and the Core-unreachable screen (with its own wake button) takes over.
                    if (pcWakePanel) {
                        pcWakePanel = false
                        wake.cancel()
                    }
                    // A finished wake result is replaced by the fresh check; a running one keeps its panel.
                    if (wake.state is WakeState.Stopped) wake.cancel()
                    unreachable = status
                    sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreUnreachable(status.endpoint.toString()))
                    renderCorePanel()
                }
                is CoreStatus.CleartextBlocked -> showCoreScreen(BridgeJs.coreCleartext(status.endpoint.host))
            }
        }
    }

    /**
     * The page's Core screen for a state without a wake (cleartext, local network): it replaces
     * the native wake panel, and a running wake flow ends with it.
     */
    private fun showCoreScreen(payload: JSONObject) {
        hideError()
        sendEvent(BridgeJs.CORE_STATUS, payload)
    }

    /** The native panel for a page that is not there (T64.6: the page draws every other screen). */
    private fun showError(kind: ErrorKind) {
        val (title, message) = when (kind) {
            ErrorKind.MISSING_UI -> R.string.error_ui_title to R.string.error_ui_message
            ErrorKind.LOAD_FAILED -> R.string.error_load_title to R.string.error_load_message
            ErrorKind.CORE, ErrorKind.WAKE -> return
        }
        // Another panel replaces a wake panel: a running wake flow ends with it.
        unreachable = null
        pcWakePanel = false
        main.removeCallbacks(wakeTicker)
        wake.cancel()
        setPanel(kind, getString(title), getString(message), primary = getString(R.string.error_retry) to ::loadUi, secondary = null)
    }

    /** Fills the panel; [wakeSettings] shows the "Adresler" button (wake panels only). */
    private fun setPanel(
        kind: ErrorKind,
        title: String,
        message: String,
        primary: Pair<String, () -> Unit>,
        secondary: Pair<String, () -> Unit>?,
        wakeSettings: Boolean = false,
    ) {
        val wasShown = errorPanel.isVisible && shownError == kind
        shownError = kind
        errorTitle.text = title
        errorMessage.text = message
        retryButton.text = primary.first
        retryButton.setOnClickListener { primary.second() }
        secondaryButton.visibility = if (secondary != null) View.VISIBLE else View.GONE
        secondaryButton.text = secondary?.first.orEmpty()
        secondaryButton.setOnClickListener { secondary?.second?.invoke() }
        wakeSettingsButton.visibility = if (wakeSettings) View.VISIBLE else View.GONE
        wakeSettingsButton.setOnClickListener { wakeDialog.show() }
        errorPanel.visibility = View.VISIBLE
        syncBackCallback()
        // Not on every tick of the waking timer: focus only moves when a panel first appears.
        if (!wasShown) retryButton.requestFocus()
    }

    /** Hides the native panel only; the wake state and [unreachable] stay. */
    private fun hidePanel() {
        shownError = null
        errorPanel.visibility = View.GONE
        syncBackCallback()
    }

    private fun hideError() {
        shownError = null
        unreachable = null
        pcWakePanel = false
        errorPanel.visibility = View.GONE
        syncBackCallback()
        main.removeCallbacks(wakeTicker)
        // Closing the panel ends a running wake flow (docs/12 D2).
        wake.cancel()
    }

    // --- waking the PC (docs/12 D2; T22.2) ---------------------------------------------

    /**
     * The wake panel in its current wake state, for one of two origins:
     *
     * - the "Çekirdeğe ulaşılamıyor" panel ([unreachable] set; [ErrorKind.CORE]): the page
     *   cannot reach the Core, the wake button is the manual path (not for a blocked cleartext
     *   address, not on the local network permission panel);
     * - a wake started from the page ([pcWakePanel]; [ErrorKind.WAKE], T22.2): the PC band's
     *   button while the Core reports the PC `off`, or the menu entry. Idle / Done close it.
     */
    private fun renderCorePanel() {
        main.removeCallbacks(wakeTicker)
        // Set only while a panel is meant to be up (cleared by showError / hideError).
        val status = unreachable
        if (destroyed || (status == null && !pcWakePanel)) return
        val kind = if (status != null) ErrorKind.CORE else ErrorKind.WAKE
        val title = getString(if (status != null) R.string.error_core_title else R.string.wake_button)
        val backToCore: () -> Unit = ::closeWakePanel
        val close = getString(R.string.wake_close) to backToCore
        when (val state = wake.state) {
            // From the page's "Çekirdeğe ulaşılamıyor" screen: only the native panel goes, the
            // screen under it (and [unreachable], for its wake button) stays.
            WakeState.Idle, WakeState.Done -> if (status == null) hideError() else hidePanel()
            WakeState.Sending -> setPanel(
                kind,
                getString(R.string.wake_title),
                getString(R.string.wake_sending),
                primary = getString(R.string.wake_cancel) to backToCore,
                secondary = null,
            )
            is WakeState.Waking -> {
                setPanel(
                    kind,
                    getString(R.string.wake_title),
                    getString(R.string.wake_waking, WakeTime.elapsed(SystemClock.elapsedRealtime() - state.sinceMs)),
                    primary = getString(R.string.wake_cancel) to backToCore,
                    secondary = null,
                    wakeSettings = true,
                )
                main.postDelayed(wakeTicker, 1_000)
            }
            is WakeState.Stopped -> renderWakeStop(state.reason, kind, title, close)
        }
    }

    /**
     * The wake panel's cancel / close button, and Back over it (T64.7): the wake ends; a wake from
     * the page closes its panel, one from the Core screen goes back to that screen.
     */
    private fun closeWakePanel() {
        wake.cancel()
        renderCorePanel()
    }

    private fun renderWakeStop(reason: WakeStop, kind: ErrorKind, title: String, close: Pair<String, () -> Unit>) {
        val fromPage = kind == ErrorKind.WAKE
        val wakeAgain: () -> Unit = { startWake(fromPage) }
        when (reason) {
            WakeStop.Unauthorized, is WakeStop.AuthLocked -> setPanel(
                kind,
                title,
                getString(if (reason == WakeStop.Unauthorized) R.string.wake_unauthorized else R.string.wake_auth_locked),
                primary = getString(R.string.wake_settings_button) to { wakeDialog.show() },
                secondary = close,
            )
            // A new press would only be limited again: the primary button checks whether the Core is up
            // (from the page: the page is connected and shows the PC state itself, so it just closes).
            is WakeStop.RateLimited -> setPanel(
                kind,
                title,
                reason.retryAfterS?.let { getString(R.string.wake_rate_limited_wait, waitText(it)) }
                    ?: getString(R.string.wake_rate_limited),
                primary = if (fromPage) close else getString(R.string.error_retry) to { checkCore() },
                secondary = if (fromPage) null else close,
                wakeSettings = true,
            )
            WakeStop.SendFailed, WakeStop.Unreachable, is WakeStop.Unexpected -> setPanel(
                kind,
                title,
                when (reason) {
                    WakeStop.SendFailed -> getString(R.string.wake_send_failed)
                    is WakeStop.Unexpected -> getString(R.string.wake_unexpected, reason.status)
                    else -> getString(R.string.wake_unreachable)
                },
                primary = getString(R.string.error_retry) to wakeAgain,
                secondary = close,
                wakeSettings = true,
            )
            WakeStop.TimedOut -> setPanel(
                kind,
                title,
                // From the page the wait was for the PC's link to the Core, not for the Core itself.
                getString(if (fromPage && pcState != null) R.string.wake_timed_out_pc else R.string.wake_timed_out),
                primary = getString(R.string.wake_again) to wakeAgain,
                secondary = close,
                wakeSettings = true,
            )
        }
    }

    private fun waitText(seconds: Int): String {
        val (value, minutes) = WakeTime.waitParts(seconds)
        return getString(if (minutes) R.string.wake_wait_minutes else R.string.wake_wait_seconds, value)
    }

    /**
     * The wake button of the page's Core-unreachable screen ([ShadowBridge.wakeCore]; the manual
     * path while the page cannot connect). Ignored unless the last check found the Core
     * unreachable, or while a native panel is up (it has its own buttons).
     */
    private fun onWakePressed() {
        if (destroyed || unreachable == null || errorPanel.isVisible) return
        startWake(fromPage = false)
    }

    /**
     * "Bilgisayarı uyandır" from the page (T22.2): offered by the PC band while the Core reports
     * `off` (not in `dev`), and always by the menu (manual). Ignored while any native panel is up:
     * the page is hidden then, and that panel has its own buttons.
     */
    private fun onWakePc() {
        if (destroyed || errorPanel.isVisible) return
        pcWakePanel = true
        startWake(fromPage = true)
    }

    /**
     * Starts a wake with the stored settings; the first press without settings opens the
     * dialog, which sends right after saving. [fromPage] with a known PC state waits for the
     * `pc` frame (the Core on the Pi answers `/health` while the PC is off); otherwise for the
     * Core's `/health` at either address, as before T22.2.
     */
    private fun startWake(fromPage: Boolean) {
        if (destroyed) return
        if (fromPage && !pcWakePanel) return // the panel was closed meanwhile (e.g. while the dialog was open)
        if (!fromPage && unreachable == null) return
        val config = wakeStore.config()
        // Home first, then away; only addresses the gate allows.
        val wakeUrls = config?.let { c ->
            listOf(c.home, c.away).mapNotNull { (WakeAddress.check(it) as? WakeAddress.Check.Ok)?.endpoint?.wakeUrl }
        }.orEmpty()
        // No settings, an unreadable token, or no address this build allows: ask (again).
        if (config == null || wakeUrls.isEmpty()) {
            if (fromPage) {
                // Nothing is sent: no panel over the page while the dialog is open (also when
                // "Tekrar dene" found the settings deleted); saving starts again from the page's path.
                hideError()
                wakeDialog.show(onSaved = ::onWakePc)
            } else {
                wakeDialog.show(onSaved = ::onWakePressed)
            }
            return
        }
        val waitForPc = fromPage && pcState != null
        // Wait for the Core at either address: the network may change while the PC boots.
        val health = if (waitForPc) {
            emptyList()
        } else {
            listOf(storage.homeCoreUrl(), storage.awayCoreUrl())
                .filter { CoreAddress.usable(it) }
                .mapNotNull { WakeAddress.coreHealthUrl(it) }
                .distinct()
        }
        if (!waitForPc && health.isEmpty()) {
            if (fromPage) hideError()
            return
        }
        wake.start(WakeTarget(wakeUrls, config.token, health, waitForPc))
        renderCorePanel()
    }

    private fun onWakeState() {
        // A reload held back while the wake ran (reloadIfStale) happens as soon as it ends.
        if (wake.state != WakeState.Done && !wake.active && reloadIfStale()) return
        if (wake.state == WakeState.Done) {
            // The Core answers /health: do what a return to the foreground does, so the UI reconnects now.
            hideError()
            sendEvent("visibility", BridgeJs.visibility(true))
            checkCore()
            return
        }
        renderCorePanel()
    }

    /** Answers a bridge request exactly as docs/03 §4.2 shows. */
    private fun reply(requestId: String, payload: JSONObject) {
        if (destroyed) return
        val js = BridgeJs.callbackScript(requestId, payload)
        main.post { if (!destroyed) webView.evaluateJavascript(js, null) }
    }

    private fun sendEvent(name: String, payload: JSONObject) {
        if (destroyed) return
        webView.evaluateJavascript(BridgeJs.eventScript(name, payload), null)
    }

    private fun vibrate(timings: LongArray) {
        val vibrator = if (Build.VERSION.SDK_INT >= 31) {
            getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Vibrator::class.java)
        }
        if (vibrator?.hasVibrator() == true) vibrator.vibrate(VibrationEffect.createWaveform(timings, -1))
    }

    private fun animationsOff(): Boolean =
        Settings.Global.getFloat(contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

    private fun applyInsets() {
        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_MIC) {
            // Read the actual state: an interrupted request (e.g. another permission dialog
            // was open) returns empty results even though nothing was denied.
            capture.onPermissionResult(
                checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
            )
        }
        // Same here: decide from checkSelfPermission, not grantResults.
        if (requestCode == REQ_STARTUP || requestCode == REQ_LOCAL_NETWORK) resumeDeferredUi(explain = true)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        capture.onResume()
        sendEvent("visibility", BridgeJs.visibility(true))
        // Back from Settings with "Yerel ağ" allowed: load without restarting the app. Silent
        // otherwise, so the resume after the permission dialog cannot ask again in a loop.
        resumeDeferredUi(explain = false)
        checkCore()
        // Back from "install unknown apps" with access granted: the update continues.
        update.onResume()
        // Opening the app (also a return from Settings or a permission dialog): send the provider's
        // current value, catching up on a missed broadcast. No-op without the permission; REPLACE keeps one job.
        CaseBatterySync.syncIfAllowed(this)
    }

    override fun onPause() {
        sendEvent("visibility", BridgeJs.visibility(false))
        // docs/03 §4.5: stop playback/speech (answering them), cut a running recording.
        player.stop()
        speaker.stop()
        capture.onPause()
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        destroyed = true
        trustedPage = false
        capture.release()
        player.release()
        speaker.shutdown()
        recorder.shutdown()
        probe.shutdown()
        main.removeCallbacks(wakeTicker)
        wake.cancel()
        wakeScheduler.shutdown()
        wakeDialog.dismiss()
        update.release()
        syncBackCallback()
        focus.releaseAll()
        webView.removeJavascriptInterface("ShadowAndroid")
        webView.destroy()
        super.onDestroy()
    }

    private companion object {
        const val TAG = "Shadow"
        const val REQ_MIC = 1
        const val REQ_STARTUP = 2 // local network (API 37+) and/or the one-time notification prompt
        const val REQ_LOCAL_NETWORK = 3
        const val FLAG_NOTIFY_ASKED = "notifyPermissionAsked"
        const val FLAG_CASE_BATTERY_ASKED = "caseBatteryPermissionAsked"
        const val KEY_UPDATE_STATUS = "updateStatus"
        const val KEY_UPDATE_OPEN = "updateOpen"
        const val KEY_UPDATE_HIDDEN = "updateHidden"
    }
}
