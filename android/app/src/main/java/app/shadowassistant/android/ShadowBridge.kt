package app.shadowassistant.android

import android.os.Handler
import android.webkit.JavascriptInterface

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
    private val showAddresses: () -> Unit,
    // T22.2; named unlike the bridge methods (see postNotify above).
    private val onPcState: (String?) -> Unit,
    private val startWakePc: () -> Unit,
    // T64.6, the page's Core screen; named unlike the bridge methods (see postNotify above).
    private val retryCoreCheck: () -> Unit,
    private val showAppSettings: () -> Unit,
    private val startWakeCore: () -> Unit,
    // T64.6, the page's update screen; named unlike the bridge methods (see postNotify above).
    private val checkUpdate: () -> Unit,
    private val installUpdate: () -> Unit,
    private val openInstallAccess: () -> Unit,
    private val closeUpdate: () -> Unit,
    // T64.7, Back; named unlike the bridge methods (see postNotify above). [pageGeneration] is read
    // on the calling (JavaBridge) thread, [onBackLayers] gets it back on the main thread.
    private val pageGeneration: () -> Int,
    private val onBackLayers: (Boolean, Int) -> Unit,
) {
    @JavascriptInterface
    fun getInfo(): String = if (trusted()) info else "{}"

    @JavascriptInterface
    fun startCapture(requestId: String?) = onMain(requestId) { capture.startCapture(it) }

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
     * "Adresler" from the UI's menu (optional for the page): opens the shell's own address
     * dialog ([WakeDialog]), the same one as the "Çekirdeğe ulaşılamıyor" panel. The page
     * passes nothing and gets nothing back; the addresses and the wake token stay native.
     */
    @JavascriptInterface
    fun openAddresses() {
        if (trusted()) main.post { showAddresses() }
    }

    /**
     * The PC state from the Core's `pc` frame (T22.2, docs/13 §2.4; optional for the page):
     * `off`, `no_session`, `full`, `dev`, or null/"" when not known (no connection, a Core
     * without `pc_status`). A wake waiting for the PC ends when it reports `full` or `no_session`.
     */
    @JavascriptInterface
    fun setPcState(state: String?) {
        if (!trusted()) return
        val known = PcStatus.parse(state)
        main.post { onPcState(known) }
    }

    /**
     * "Bilgisayarı uyandır" from the page (T22.2; optional): the PC band's button while the
     * PC is off, or the menu entry (manual, always offered). Starts the shell's own wake flow
     * with the stored wake settings; the page passes nothing and gets nothing back.
     */
    @JavascriptInterface
    fun wakePc() {
        if (trusted()) main.post { startWakePc() }
    }

    /**
     * "Tekrar dene" on the page's Core screen (T64.6, event `coreStatus`; optional for the
     * page). The shell decides what it means: ask for the local network permission again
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
     * "Bilgisayarı uyandır" on the page's "Çekirdeğe ulaşılamıyor" screen (T64.6): the shell's
     * wake flow that waits for the Core's `/health` (docs/12 D2), as the native panel's button
     * did. Ignored unless the shell's last check found the Core unreachable. The page passes
     * nothing and gets nothing back; the wake panel stays native.
     */
    @JavascriptInterface
    fun wakeCore() {
        if (trusted()) main.post { startWakeCore() }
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

    private companion object {
        const val MAX_TITLE = 120
        const val MAX_BODY = 1_000
    }
}
