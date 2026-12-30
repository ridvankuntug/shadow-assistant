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
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.util.Log
import android.view.View
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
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

    private lateinit var storage: BridgeStorage
    private lateinit var focus: AudioFocus
    private lateinit var recorder: AudioRecordRecorder
    private lateinit var capture: CaptureController
    private lateinit var player: AudioPlayer
    private lateinit var speaker: Speaker
    private lateinit var notifier: Notifier
    private lateinit var probe: CoreProbe
    private lateinit var gemini: GeminiLauncher
    private lateinit var update: UpdateController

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

    /** Why the current page was loaded ([PageStart], T88.2); read on the bridge thread. */
    @Volatile
    private var pageStart: String = PageStart.COLD

    /** The tapped inbox notification's item the page has not shown yet (T88.4), "" = none; read on the bridge thread. */
    @Volatile
    private var openedItem: String = ""

    /** The page's open file chooser ("Ses dosyası yükle", T42). */
    private var fileAsk: ValueCallback<Array<Uri>>? = null

    /** The open health permission screen ([HealthTypes.BATCHES], T101), -1 = none. */
    private var healthBatch = -1

    /** A health sync began or ended (called on its thread). A page still loading asks by itself when it starts. */
    private val healthChanged: () -> Unit = {
        main.post { if (pageLoad.loaded) sendEvent(BridgeJs.HEALTH_CHANGED, JSONObject()) }
    }

    /** Health Connect's settings were opened: a type may be allowed on the return. */
    private var healthSettingsOpen = false

    /** The permission request was answered without it: the page shows its local network screen. */
    private var localNetworkExplained = false

    /**
     * The native panel (T64.6): only what the page cannot draw, MISSING_UI / LOAD_FAILED (there is
     * no page). The wake panels went with T65.2: the Core wakes the PC (`pc_wake`), the page shows it.
     */
    private enum class ErrorKind { MISSING_UI, LOAD_FAILED }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        main = Handler(Looper.getMainLooper())
        webView = findViewById(R.id.web)
        errorPanel = findViewById(R.id.error_panel)
        errorTitle = findViewById(R.id.error_title)
        errorMessage = findViewById(R.id.error_message)
        retryButton = findViewById(R.id.error_retry)
        applyInsets()

        storage = AppStorage.bridge(this) { Log.w(TAG, it) }
        val flags = AppStorage.flags(this)
        // No built-in Core address (T21.3.3); a plain ws:// one the gate refuses is dropped so the UI asks again.
        storage.forgetUnusableCoreUrl()
        // T65.2: the phone's own wake settings (wake-svc addresses, wake token) are gone for good.
        AppStorage.forgetLegacyWake(this) { Log.w(TAG, it) }

        focus = AudioFocus(getSystemService(AudioManager::class.java), main)
        recorder = AudioRecordRecorder(main, focus)
        capture = CaptureController(
            recorder = recorder,
            speech = OnDeviceRecorder(
                engine = { AndroidOnDeviceEngine.create(this) },
                focus = AndroidOnDeviceEngine.focusHold(focus),
                after = AndroidOnDeviceEngine.delayed(main),
                onEnded = { capture.onSpeechEnded() },
            ),
            permission = object : MicPermission {
                override fun granted() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                override fun request() = requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
            },
            hasMicrophone = { packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE) },
            reply = ::reply,
            speechEnded = { sendEvent(BridgeJs.SPEECH_ENDED, BridgeJs.speechEnded(it)) },
        )
        player = AudioPlayer(this, main, focus, ::reply)
        speaker = Speaker(this, main, focus, ::reply)
        notifier = Notifier(this)
        probe = CoreProbe(main)
        gemini = GeminiLauncher(this)
        HealthWorker.onChange = healthChanged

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
        healthBatch = savedInstanceState?.getInt(KEY_HEALTH_BATCH, -1) ?: -1
        // Before the page loads: it asks for the tapped item when it starts.
        openedItem = savedInstanceState?.getString(KEY_OPENED_ITEM)
            ?: tappedItem(
                intent,
                handled = savedInstanceState != null || (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0,
            ).orEmpty()
        loadUi(PageStart.created(restored = savedInstanceState != null, rendererGone = rendererGone))
        rendererGone = false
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

    private fun tappedItem(intent: Intent?, handled: Boolean = false): String? =
        NotificationIntents.itemId(intent?.action, intent?.component?.className, intent?.data?.schemeSpecificPart, handled)

    /** Tells the page about a tapped notification it has not shown yet (T88.4). */
    private fun sendOpenedItem() {
        if (pageLoad.loaded && openedItem.isNotEmpty()) sendEvent(BridgeJs.NOTIFICATION_OPENED, JSONObject())
    }

    /**
     * The shortcut (through [UpdateShortcutActivity]), an install result (T64.6) or a tapped inbox
     * notification (T88.4) while this runs.
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        tappedItem(intent)?.let {
            openedItem = it
            sendOpenedItem()
        }
        when (UpdateIntents.route(intent.action, intent.component?.className)) {
            UpdateIntents.Route.SHOW -> update.open()
            UpdateIntents.Route.STATUS -> update.handleStatus(intent)
            UpdateIntents.Route.NONE -> Unit
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (openedItem.isNotEmpty()) outState.putString(KEY_OPENED_ITEM, openedItem)
        if (healthBatch >= 0) outState.putInt(KEY_HEALTH_BATCH, healthBatch)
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
     * Back (T64.7, [BackRoute]): the page's top layer (the event `back`), else Android's own Back.
     * Where the platform still calls this (below API 33, or 33-35 without the manifest's predictive
     * Back opt-in) through here; with predictive Back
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

    private fun backPanel(): BackRoute.Panel = if (errorPanel.isVisible) BackRoute.Panel.FALLBACK else BackRoute.Panel.NONE

    /** Acts on Back if it is the shell's; false = Android's own Back. */
    private fun handleBack(): Boolean {
        if (destroyed) return false
        return when (BackRoute.target(backPanel(), pageLoad.loaded, trustedPage, pageBackLayers)) {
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
            loadUi(PageStart.PERMISSION)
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

    private fun healthStatus(): String = HealthPermissions.status(
        extension = HealthPermissions.extension(),
        known = HealthPermissions.known(this),
        granted = HealthPermissions.granted(this),
        syncing = HealthWorker.running,
        lastOk = AppStorage.health(this).lastOk,
        error = AppStorage.health(this).error,
    ).toString()

    /**
     * The next health permission screen after batch [after] (T101); the answers come one by one in
     * [onRequestPermissionsResult]. Whatever was refused, the next one follows; none is asked again without the button.
     */
    private fun askHealth(after: Int) {
        val next = HealthPermissions.nextBatch(after, HealthPermissions.known(this), HealthPermissions.granted(this))
        healthBatch = next?.first ?: -1
        if (next != null) requestPermissions(next.second.toTypedArray(), REQ_HEALTH) else healthAccessChanged()
    }

    /** Types may be readable that were not before. */
    private fun healthAccessChanged() {
        HealthWorker.syncNow(this, again = true)
        sendEvent(BridgeJs.HEALTH_CHANGED, JSONObject())
    }

    private fun openHealthSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        healthSettingsOpen = true
        try {
            startActivity(Intent(HEALTH_HOME_SETTINGS))
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "No Health Connect settings screen", e)
            openAppSettings()
        } catch (e: SecurityException) {
            Log.w(TAG, "Health Connect settings screen refused", e)
            openAppSettings()
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        // Dark from the first frame: the default white WebView background flashes before the UI paints.
        webView.setBackgroundColor(getColor(R.color.shadow_background))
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
                    // Tapped after the page had started and before it listened.
                    sendOpenedItem()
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
                rendererGone = true
                recreate()
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                val granted = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                if (AppFront.resumed && WebAsk.mayListen(request.origin?.toString(), request.resources.toList(), granted)) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    request.deny()
                }
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileAsk?.onReceiveValue(null)
                fileAsk = callback
                val pick = Intent(Intent.ACTION_GET_CONTENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("audio/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                return try {
                    startActivityForResult(pick, REQ_FILES)
                    true
                } catch (e: ActivityNotFoundException) {
                    Log.w(TAG, "No file chooser", e)
                    fileAsk = null
                    false
                }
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
            postNotifyItem = { id, title, body, urgent ->
                AppStorage.shownItems(this).show(id) { notifier.notifyItem(id, title, body, urgent) }
            },
            onStorageChanged = { key ->
                if (key == BridgeStorage.CORE_URL_KEY) {
                    val url = storage.get(BridgeStorage.CORE_URL_KEY)
                    // The page already uses the address it just saved: no reload just for that.
                    loadedCoreUrl = url
                }
                // Connecting: the UI writes the address first and the token last, so trigger on the
                // token only (the check and the jobs then find a matching address/token pair).
                if (key == BridgeStorage.TOKEN_KEY) {
                    checkCore()
                    CaseBatterySync.syncIfAllowed(this)
                    PushWorker.enqueue(this)
                }
            },
            geminiAvailable = gemini::available,
            // Leaving pauses this activity: onPause stops playback/speech and cuts a running recording.
            // Nothing started (T16.3): tell the page, which shows a short hint.
            launchGemini = { if (!destroyed && !gemini.open()) sendEvent(BridgeJs.GEMINI_FAILED, JSONObject()) },
            launchUpdates = { if (!destroyed) update.open() },
            // T65.2: a new home address: check and pick again (a changed policy reloads the page).
            onHomeCoreUrlChanged = { if (!destroyed) checkCore() },
            retryCoreCheck = ::retryCore,
            // Settings → Permissions; onResume re-checks when the user comes back.
            showAppSettings = { if (!destroyed) openAppSettings() },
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
            pageStart = { pageStart },
            openedItem = { openedItem },
            onOpenedItemShown = { id -> if (openedItem == id) openedItem = "" },
            takeItem = { id, raise -> AppStorage.shownItems(this).take(id, raise, System.currentTimeMillis()) },
            notifiedItems = notifier::shownItemIds,
            cancelItem = notifier::cancelItem,
            hasOnDeviceSpeech = { AndroidOnDeviceEngine.available(this) },
            healthInfo = ::healthStatus,
            askHealth = { if (!destroyed && healthBatch < 0) askHealth(after = -1) },
            showHealthSettings = { if (!destroyed) openHealthSettings() },
            startHealthSync = { if (!destroyed) HealthWorker.syncNow(this) },
            proveAddress = { id, url -> if (!destroyed) probe.prove(storage, url) { reply(id, BridgeJs.proven(it)) } },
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

    /** [why]: one of [PageStart]'s words. */
    private fun loadUi(why: String) {
        pageStart = why
        Log.i(TAG, "page load: $why")
        hideError()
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
     * (another address was selected, or the addresses changed). True if reloaded.
     */
    private fun reloadIfStale(): Boolean {
        val active = storage.get(BridgeStorage.CORE_URL_KEY)
        if (active == loadedCoreUrl && currentPolicy() == loadedPolicy) return false
        loadUi(PageStart.reload(active = active, loaded = loadedCoreUrl, home = storage.homeCoreUrl()))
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
            sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreOk())
            return
        }
        val generation = pageLoad.generation
        probe.check(storage) { selection ->
            // A load started meanwhile (or failed): the result is for a page that is gone, and
            // would close the native LOAD_FAILED / MISSING_UI panel ([PageLoad.generation]).
            if (destroyed || !pageLoad.loaded || generation != pageLoad.generation) return@check
            selection.useHome?.let(storage::selectHome)
            if (reloadIfStale()) return@check // onPageFinished checks again with the new page
            when (val status = selection.status) {
                // A wrong token is not the network's fault: the page asks for it on its connect screen.
                CoreStatus.Fine, CoreStatus.WrongToken -> sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreOk())
                is CoreStatus.Unreachable -> sendEvent(BridgeJs.CORE_STATUS, BridgeJs.coreUnreachable(status.endpoint.toString()))
                is CoreStatus.CleartextBlocked -> showCoreScreen(BridgeJs.coreCleartext(status.endpoint.host))
            }
        }
    }

    /** The page's Core screen for a cleartext address or the missing local network permission. */
    private fun showCoreScreen(payload: JSONObject) {
        sendEvent(BridgeJs.CORE_STATUS, payload)
    }

    /** The native panel for a page that is not there (T64.6: the page draws every other screen). */
    private fun showError(kind: ErrorKind) {
        val (title, message) = when (kind) {
            ErrorKind.MISSING_UI -> R.string.error_ui_title to R.string.error_ui_message
            ErrorKind.LOAD_FAILED -> R.string.error_load_title to R.string.error_load_message
        }
        val wasShown = errorPanel.isVisible && shownError == kind
        shownError = kind
        errorTitle.text = getString(title)
        errorMessage.text = getString(message)
        retryButton.setOnClickListener { loadUi(PageStart.RETRY) }
        errorPanel.visibility = View.VISIBLE
        syncBackCallback()
        // Focus only moves when a panel first appears.
        if (!wasShown) retryButton.requestFocus()
    }

    private fun hideError() {
        shownError = null
        errorPanel.visibility = View.GONE
        syncBackCallback()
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
        if (requestCode == REQ_HEALTH) askHealth(after = healthBatch)
    }

    @Deprecated("The framework Activity has no other result API")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_FILES) return
        val clip = data?.clipData
        val files = if (resultCode != RESULT_OK) emptyList() else {
            WebAsk.chosenFiles((0 until (clip?.itemCount ?: 0)).map { clip?.getItemAt(it)?.uri }, data?.data)
        }
        // Null = cancelled; without an answer the page's file field would never open again.
        fileAsk?.onReceiveValue(files.takeIf { it.isNotEmpty() }?.toTypedArray())
        fileAsk = null
    }

    override fun onResume() {
        super.onResume()
        AppFront.resumed = true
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
        // T60: registers for push notifications if the Core offers them and does not have this phone's key.
        PushWorker.enqueue(this)
        if (healthSettingsOpen) {
            healthSettingsOpen = false
            healthAccessChanged()
        } else if (healthBatch < 0) {
            HealthWorker.onAppOpen(this)
        }
    }

    override fun onPause() {
        AppFront.resumed = false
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
        // A new activity may have taken it over already.
        if (HealthWorker.onChange === healthChanged) HealthWorker.onChange = null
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
        const val REQ_FILES = 4
        const val REQ_HEALTH = 5

        /**
         * Health Connect's home screen; not a public constant. Its page for one app (ACTION_MANAGE_HEALTH_PERMISSIONS)
         * is open to system apps only on newer Android versions.
         */
        const val HEALTH_HOME_SETTINGS = "android.health.connect.action.HEALTH_HOME_SETTINGS"
        const val FLAG_NOTIFY_ASKED = "notifyPermissionAsked"
        const val FLAG_CASE_BATTERY_ASKED = "caseBatteryPermissionAsked"
        const val KEY_UPDATE_STATUS = "updateStatus"
        const val KEY_UPDATE_OPEN = "updateOpen"
        const val KEY_UPDATE_HIDDEN = "updateHidden"
        const val KEY_OPENED_ITEM = "openedItem"
        const val KEY_HEALTH_BATCH = "healthBatch"

        /** The WebView's renderer is gone and this process builds the activity again (T88.2). */
        var rendererGone = false
    }
}
