package app.shadowassistant.android

import android.os.Handler
import android.webkit.JavascriptInterface
import org.json.JSONArray

/**
 * `window.ShadowAndroid` (docs/03-platform-adapter.md §4, bridgeVersion 1).
 *
 * Methods run on the WebView's JavaBridge thread. Anything stateful is posted
 * to the main thread (where all audio state machines live); only field reads
 * and storage answer directly. Arguments are nullable because JavaScript can
 * pass `null`/`undefined`; bad input is ignored quietly as the contract asks.
 *
 * [trusted] is false whenever the main frame is not the bundled UI: then every
 * method does nothing (getInfo returns `{}`, so the page would not even accept
 * the bridge). Navigation away from the bundle is blocked anyway; this is the
 * second line of defence.
 */
class ShadowBridge(
    private val main: Handler,
    private val trusted: () -> Boolean,
    private val info: String,
    private val capture: CaptureController,
    private val player: AudioPlayer,
    private val speaker: Speaker,
    private val storage: BridgeStorage,
    private val vibrate: (LongArray) -> Unit,
    // Not named like the @JavascriptInterface methods below: inside the class a call such as
    // `notify(t, b)` resolves to the member function before a property's invoke, so a
    // same-named property is never called (the post would loop on the main thread instead).
    private val postNotify: (String, String) -> Unit,
    private val postNotifyItem: (String, String, String, Boolean) -> Unit,
    private val onStorageChanged: (String) -> Unit,
    private val geminiAvailable: () -> Boolean,
    private val launchGemini: () -> Unit,
    private val launchUpdates: () -> Unit,
    // T65.2, the Core's home address changed; named unlike the bridge methods (see postNotify above).
    private val onHomeCoreUrlChanged: () -> Unit,
    // T64.6, the page's Core screen; named unlike the bridge methods (see postNotify above).
    private val retryCoreCheck: () -> Unit,
    private val showAppSettings: () -> Unit,
    // T64.6, the page's update screen; named unlike the bridge methods (see postNotify above).
    private val checkUpdate: () -> Unit,
    private val installUpdate: () -> Unit,
    private val openInstallAccess: () -> Unit,
    private val closeUpdate: () -> Unit,
    // T64.7, Back; named unlike the bridge methods (see postNotify above). [pageGeneration] is read
    // on the calling (JavaBridge) thread, [onBackLayers] gets it back on the main thread.
    private val pageGeneration: () -> Int,
    private val onBackLayers: (Boolean, Int) -> Unit,
    // T88, both read on the calling (JavaBridge) thread; named unlike the bridge methods.
    private val pageStart: () -> String,
    private val openedItem: () -> String,
    private val onOpenedItemShown: (String) -> Unit,
    // T60, called on the JavaBridge thread; named unlike the bridge method.
    private val takeItem: (String, Int) -> Boolean,
    // T97.2, the first called on the JavaBridge thread; named unlike the bridge methods.
    private val notifiedItems: () -> List<String>,
    private val cancelItem: (String) -> Unit,
    // T97.1, called on the JavaBridge thread; named unlike the bridge method.
    private val hasOnDeviceSpeech: () -> Boolean,
    // T101, the first called on the JavaBridge thread; named unlike the bridge methods.
    private val healthInfo: () -> String,
    private val askHealth: () -> Unit,
    private val showHealthSettings: () -> Unit,
    private val startHealthSync: () -> Unit,
    // T104; named unlike the bridge method.
    private val proveAddress: (String, String?) -> Unit,
) {
    @JavascriptInterface
    fun getInfo(): String = if (trusted()) info else "{}"

    @JavascriptInterface
    fun startCapture(requestId: String?) = onMain(requestId) { capture.startCapture(it) }

    /**
     * Whether this phone can recognize Turkish speech without the audio leaving it (T97.1; optional for the page, with
     * [startListening]). Says nothing about the language pack: without one [startListening] fails.
     */
    @JavascriptInterface
    fun canListenOnDevice(): Boolean = trusted() && hasOnDeviceSpeech()

    /** As [startCapture], with the on-device recognizer; [stopCapture] then answers with the text, [cancelCapture] cancels. */
    @JavascriptInterface
    fun startListening(requestId: String?) = onMain(requestId) { capture.startListening(it) }

    @JavascriptInterface
    fun stopCapture(requestId: String?) = onMain(requestId) { capture.stopCapture(it) }

    @JavascriptInterface
    fun cancelCapture() {
        if (trusted()) main.post { capture.cancelCapture() }
    }

    @JavascriptInterface
    fun getInputLevel(): Float = if (trusted()) capture.level() else 0f

    @JavascriptInterface
    fun playAudio(requestId: String?, mime: String?, base64: String?) = onMain(requestId) {
        player.play(it, mime.orEmpty(), base64.orEmpty())
    }

    @JavascriptInterface
    fun stopAudio() {
        if (trusted()) main.post { player.stop() }
    }

    @JavascriptInterface
    fun getOutputLevel(): Float = if (trusted()) maxOf(player.level(), speaker.level()) else 0f

    @JavascriptInterface
    fun speak(requestId: String?, text: String?) = onMain(requestId) { speaker.speak(it, text.orEmpty()) }

    @JavascriptInterface
    fun stopSpeaking() {
        if (trusted()) main.post { speaker.stop() }
    }

    @JavascriptInterface
    fun vibrate(patternJson: String?) {
        if (!trusted()) return
        Vibration.toWaveform(patternJson)?.let { timings -> main.post { vibrate(timings) } }
    }

    @JavascriptInterface
    fun notify(title: String?, body: String?) {
        if (!trusted()) return
        val t = title.orEmpty().take(MAX_TITLE)
        val b = body.orEmpty().take(MAX_BODY)
        if (t.isNotBlank() || b.isNotBlank()) main.post { postNotify(t, b) }
    }

    /**
     * An inbox item as its own system notification (T7.w.5d; optional for the
     * page, which falls back to [notify] on older shells). A bad id is ignored.
     */
    @JavascriptInterface
    fun notifyItem(id: String?, title: String?, body: String?, urgent: Boolean) {
        if (!trusted()) return
        val itemId = Notifier.validItemId(id) ?: return
        val t = title.orEmpty().take(MAX_TITLE)
        val b = body.orEmpty().take(MAX_BODY)
        if (t.isNotBlank() || b.isNotBlank()) main.post { postNotifyItem(itemId, t, b, urgent) }
    }

    /**
     * The page has raise [raise] of item [id] (T60; optional for the page). False = this phone had it
     * already, e.g. as a push notification, so the page does not call [notifyItem] for it. Said for an item
     * the page shows in front too: a push of it is then not shown.
     */
    @JavascriptInterface
    fun claimItem(id: String?, raise: Int): Boolean {
        if (!trusted()) return true
        return takeItem(Notifier.validItemId(id) ?: return true, raise)
    }

    /** The ids ([notifyItem]) whose system notification is there now, as a JSON array (T97.2; optional for the page). */
    @JavascriptInterface
    fun shownItems(): String = if (trusted()) JSONArray(notifiedItems()).toString() else "[]"

    /** Item [id] is no longer in the inbox: its system notification goes (T97.2; optional for the page). */
    @JavascriptInterface
    fun dismissItem(id: String?) {
        if (!trusted()) return
        val itemId = Notifier.validItemId(id) ?: return
        main.post { cancelItem(itemId) }
    }

    /**
     * Gemini hand-off (T15; optional for the page). Only a fixed target the shell
     * picks ([GeminiLauncher]); the page passes nothing, so it cannot start an
     * arbitrary intent.
     */
    @JavascriptInterface
    fun canOpenGemini(): Boolean = trusted() && geminiAvailable()

    @JavascriptInterface
    fun openGemini() {
        if (trusted()) main.post { launchGemini() }
    }

    /**
     * "Güncellemeleri denetle" from the UI's version page (T16.2; optional for the page).
     * Opens the update screen, the same one as the launcher shortcut (T64.6: drawn by the page
     * from the `updateState` event; a new check unless one runs). The page passes nothing.
     */
    @JavascriptInterface
    fun openUpdates() {
        if (trusted()) main.post { launchUpdates() }
    }

    /**
     * The Core's home address (T65.2; optional for the page, the three methods together), on the
     * page's connect screen next to the stored (away) address. "" when none is stored.
     */
    @JavascriptInterface
    fun getHomeCoreUrl(): String = if (trusted()) storage.homeCoreUrl().orEmpty() else ""

    /**
     * The Core's stored away address (T64.1; optional for the page): the connect screen shows it
     * under its own heading instead of the address in use. "" when none is stored.
     */
    @JavascriptInterface
    fun getAwayCoreUrl(): String = if (trusted()) storage.awayCoreUrl().orEmpty() else ""

    /** Checks a home address without storing it: "" = it would be stored ("" too: none), else [homeAnswer]'s problem. */
    @JavascriptInterface
    fun checkHomeCoreUrl(url: String?): String {
        if (!trusted() || url == null) return INVALID
        return homeAnswer(CoreAddress.checkHome(url))
    }

    /**
     * Stores the home address ("" removes it) after the same check; a changed one makes the
     * shell check the Core again ([onHomeCoreUrlChanged]), which picks home or away and reloads
     * the page if its policy changed. Answers as [checkHomeCoreUrl]; nothing is stored on a problem.
     */
    @JavascriptInterface
    fun setHomeCoreUrl(url: String?): String {
        if (!trusted() || url == null) return INVALID
        val check = CoreAddress.checkHome(url)
        if (check !is CoreAddress.HomeCheck.Ok) return homeAnswer(check)
        if (storage.setHomeCoreUrl(check.url)) main.post { onHomeCoreUrlChanged() }
        return ""
    }

    /**
     * "Tekrar dene" on the page's Core screen (T64.6, event `coreStatus`; optional for the
     * page, with [openAppSettings]). The shell decides what it means: ask for the local network permission again
     * while it is missing, else check the Core again. The page passes nothing; the answer
     * comes as the next `coreStatus` event.
     */
    @JavascriptInterface
    fun retryConnection() {
        if (trusted()) main.post { retryCoreCheck() }
    }

    /**
     * "Ayarları aç" on the page's local network screen (T64.6): opens this app's own system
     * settings page (a fixed target; the page passes nothing).
     */
    @JavascriptInterface
    fun openAppSettings() {
        if (trusted()) main.post { showAppSettings() }
    }

    /**
     * The update screen's buttons (T64.6, event `updateState`; optional for the page, offered
     * together). The page passes nothing: the shell keeps the release it found, verifies and
     * installs it itself ([UpdateController]), and ignores a button its current state does not
     * have. `updateCheck`: "Tekrar dene" after a failed check (a new check).
     */
    @JavascriptInterface
    fun updateCheck() {
        if (trusted()) main.post { checkUpdate() }
    }

    /** "Güncelle", or "Tekrar dene" after a failed download/install. */
    @JavascriptInterface
    fun updateInstall() {
        if (trusted()) main.post { installUpdate() }
    }

    /** "Ayarları aç": Android's "install unknown apps" page for this app (a fixed target). */
    @JavascriptInterface
    fun updateOpenInstallSettings() {
        if (trusted()) main.post { openInstallAccess() }
    }

    /** "Vazgeç" / "Kapat": closes the update screen (not while a step runs). */
    @JavascriptInterface
    fun updateCancel() {
        if (trusted()) main.post { closeUpdate() }
    }

    /**
     * Whether the page has an open layer (menu, panel, message, screen; T64.7). Only a boolean:
     * while it is true the shell's Back goes to the page as the event `back` ([BridgeJs.BACK]),
     * otherwise Android's own Back stays (with its predictive animation). Sent on each change, and
     * once when the page starts (so a value left from an earlier page is replaced).
     *
     * Tagged with the shell's load ([PageLoad.generation]) at the call: a report from the previous
     * page that is still in the main queue when `loadUi` reset the state is dropped there
     * ([BackRoute.currentReport]), not applied to the new page.
     */
    @JavascriptInterface
    fun setBackLayers(hasLayers: Boolean) {
        if (!trusted()) return
        val generation = pageGeneration()
        main.post { onBackLayers(hasLayers, generation) }
    }

    /** Why this page was loaded, one of [PageStart]'s words (T88.2; optional for the page). */
    @JavascriptInterface
    fun getPageStart(): String = if (trusted()) pageStart() else ""

    /**
     * The inbox item whose notification was tapped (T88.4, event `notificationOpened`; optional for
     * the page, with [clearOpenedNotification]); "" when none. Kept until the page clears it, so a
     * page that is only loading, or is loaded again, still finds it.
     */
    @JavascriptInterface
    fun getOpenedNotification(): String = if (trusted()) openedItem() else ""

    /** The page has shown item [id]; another one tapped meanwhile stays. */
    @JavascriptInterface
    fun clearOpenedNotification(id: String?) {
        if (!trusted()) return
        val itemId = Notifier.validItemId(id) ?: return
        main.post { onOpenedItemShown(itemId) }
    }

    /**
     * What this phone can read from Health Connect (T101, docs/21 D7; the four methods together are optional for the
     * page): type ids and states as JSON, never a health value. `{"supported":false}` below Android 14.
     */
    @JavascriptInterface
    fun healthStatus(): String = if (trusted()) healthInfo() else "{\"supported\":false}"

    /** "İzin ver": Android's permission screens for what is missing. The only place that asks for them. */
    @JavascriptInterface
    fun healthRequest() {
        if (trusted()) main.post { askHealth() }
    }

    /** Health Connect's own page for this app (a fixed target; the page passes nothing). */
    @JavascriptInterface
    fun healthOpenSettings() {
        if (trusted()) main.post { showHealthSettings() }
    }

    /** "Şimdi eşitle". The event `healthChanged` says when it begins and ends. */
    @JavascriptInterface
    fun healthSync() {
        if (trusted()) main.post { startHealthSync() }
    }

    /**
     * Whether the Core at [url] proved that it knows the device token (T104, docs/22; optional for the page, which
     * asks before every plain `ws://` connection). Only a stored address is asked, with the stored token
     * ([CoreProbe.proofOf]). The answer is [BridgeJs.proven].
     */
    @JavascriptInterface
    fun proveCore(requestId: String?, url: String?) = onMain(requestId) { proveAddress(it, url) }

    @JavascriptInterface
    fun getItem(key: String?): String? = if (trusted() && key != null) storage.get(key) else null

    @JavascriptInterface
    fun setItem(key: String?, value: String?) {
        if (!trusted() || key == null || value == null) return
        storage.set(key, value)
        main.post { onStorageChanged(key) }
    }

    @JavascriptInterface
    fun removeItem(key: String?) {
        if (!trusted() || key == null) return
        storage.remove(key)
        main.post { onStorageChanged(key) }
    }

    private inline fun onMain(requestId: String?, crossinline action: (String) -> Unit) {
        if (!trusted() || requestId == null) return
        main.post { action(requestId) }
    }

    companion object {
        private const val MAX_TITLE = 120
        private const val MAX_BODY = 1_000
        private const val INVALID = "invalid"

        /** The page's answer for a home address check: "" (fine), `invalid` or `cleartext` (docs/03 §4). */
        fun homeAnswer(check: CoreAddress.HomeCheck): String = when (check) {
            is CoreAddress.HomeCheck.Ok -> ""
            CoreAddress.HomeCheck.Invalid -> INVALID
            CoreAddress.HomeCheck.Cleartext -> "cleartext"
        }
    }
}
