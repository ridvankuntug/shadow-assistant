package app.shadowassistant.android

import org.json.JSONObject

/** Error codes of the platform adapter contract (docs/03-platform-adapter.md §1). */
object ErrorCode {
    const val PERMISSION_DENIED = "permission_denied"
    const val NOT_SUPPORTED = "not_supported"
    const val BUSY = "busy"
    const val NOT_RECORDING = "not_recording"
    const val CAPTURE_ABORTED = "capture_aborted"
    const val PLAYBACK_FAILED = "playback_failed"
    const val CANCELLED = "cancelled"
    const val UNKNOWN = "unknown"

    // Only answers to a capture begun with startListening (T97.1).
    const val LANGUAGE_UNAVAILABLE = "language_unavailable"
    const val NO_SPEECH = "no_speech"
    const val RECOGNIZER_FAILED = "recognizer_failed"
}

/**
 * Builds the payloads and JavaScript snippets of the `ShadowAndroid` bridge
 * (docs/03-platform-adapter.md §4.2 callbacks, §4.3 events).
 *
 * Both arguments are passed through [JSONObject.quote], which yields a valid JS
 * string literal, so neither a request id nor any payload text can break out
 * of the call expression. The `&&` guard keeps a missing handler (e.g. the
 * page fell back to the web adapter) from throwing.
 */
object BridgeJs {
    const val BRIDGE_VERSION = 1

    fun callbackScript(requestId: String, payload: JSONObject): String =
        "window.__shadowAndroidCallback&&window.__shadowAndroidCallback(" +
            "${JSONObject.quote(requestId)},${JSONObject.quote(payload.toString())})"

    fun eventScript(name: String, payload: JSONObject): String =
        "window.__shadowAndroidEvent&&window.__shadowAndroidEvent(" +
            "${JSONObject.quote(name)},${JSONObject.quote(payload.toString())})"

    fun ok(): JSONObject = JSONObject().put("ok", true)

    fun error(code: String, message: String? = null): JSONObject {
        val err = JSONObject().put("code", code)
        if (message != null) err.put("message", message)
        return JSONObject().put("ok", false).put("error", err)
    }

    /** The answer to `stopCapture`; null: nothing was recorded. */
    fun captured(result: Captured?): JSONObject = when (result) {
        null -> error(ErrorCode.NOT_RECORDING, "no audio was recorded")
        is EncodedAudio -> ok().put("mime", result.mime).put("data", result.base64).put("durationMs", result.durationMs)
        is RecognizedText -> ok().put("text", result.text)
        is CaptureFailed -> error(result.code)
    }

    /** The answer to `proveCore` (T104): only `proven` may be connected to. */
    fun proven(status: CoreStatus?): JSONObject = ok().put(
        "state",
        when (status) {
            CoreStatus.Fine -> "proven"
            CoreStatus.WrongToken -> "unauthorized"
            else -> "unreachable"
        },
    )

    /** Event `speechEnded` (T97.1): the recognizer of the capture `id` has finished by itself; `stopCapture` answers at once. */
    const val SPEECH_ENDED = "speechEnded"

    fun speechEnded(id: String): JSONObject = JSONObject().put("id", id)

    fun visibility(visible: Boolean): JSONObject = JSONObject().put("visible", visible)

    /** Event `geminiFailed` (T16.3): the shell could not start any Gemini target. No details. */
    const val GEMINI_FAILED = "geminiFailed"

    /**
     * Event `coreStatus` (T64.6): the shell's Core check, drawn by the page's own screen
     * (it replaced the native error panel). `state` is `ok` (no screen), `unreachable` or
     * `cleartext` (with the `address` the shell tried: `host:port` / the host), or
     * `localNetwork` (Android's local network permission is missing). Only what the page
     * needs to show; the decision (probe, cleartext gate, permission) stays in the shell.
     */
    const val CORE_STATUS = "coreStatus"

    fun coreOk(): JSONObject = JSONObject().put("state", "ok")

    fun coreUnreachable(address: String): JSONObject = JSONObject().put("state", "unreachable").put("address", address)

    fun coreCleartext(host: String): JSONObject = JSONObject().put("state", "cleartext").put("address", host)

    fun coreLocalNetwork(): JSONObject = JSONObject().put("state", "localNetwork")

    /**
     * Event `updateState` (T64.6): the update screen the page draws (it replaced UpdateActivity).
     * `state` is `idle` (no screen), `checking`, `upToDate` (`installed`), `available`
     * (`version`, `installed`), `needInstallAccess`, `needInstallAccessManual`, `downloading`
     * (`percent`), `installing`, `waiting`, `done`, `aborted`, `busy` or `failed` (`error`, and
     * `retry` = `check` / `install` when "Tekrar dene" applies, `status` for the installer's
     * code). Only what the screen shows: never a URL, digest or file path.
     */
    const val UPDATE_STATE = "updateState"

    /**
     * Event `notificationOpened` (T88.4), payload `{}`: an inbox notification was tapped; the page
     * reads which one with `getOpenedNotification()`.
     */
    const val NOTIFICATION_OPENED = "notificationOpened"

    /**
     * Event `back` (T64.7), payload `{}`: Android's Back while the page reported an open layer
     * (`setBackLayers(true)`); the page closes its top layer. Carries nothing.
     */
    const val BACK = "back"

    /**
     * Event `healthChanged` (T101), payload `{}`: a permission screen closed, or a health sync began or ended; the page
     * asks `healthStatus()` again. No value ever goes over the bridge.
     */
    const val HEALTH_CHANGED = "healthChanged"

    fun updateState(view: UpdateView): JSONObject {
        val o = JSONObject()
        when (view) {
            UpdateView.Idle -> o.put("state", "idle")
            UpdateView.Checking -> o.put("state", "checking")
            is UpdateView.UpToDate -> o.put("state", "upToDate").put("installed", view.installed)
            is UpdateView.Available -> o.put("state", "available").put("version", view.version).put("installed", view.installed)
            UpdateView.NeedInstallAccess -> o.put("state", "needInstallAccess")
            UpdateView.NeedInstallAccessManual -> o.put("state", "needInstallAccessManual")
            is UpdateView.Downloading -> o.put("state", "downloading").put("percent", view.percent)
            UpdateView.Installing -> o.put("state", "installing")
            UpdateView.Waiting -> o.put("state", "waiting")
            UpdateView.Done -> o.put("state", "done")
            UpdateView.Aborted -> o.put("state", "aborted")
            UpdateView.Busy -> o.put("state", "busy")
            is UpdateView.Failed -> {
                o.put("state", "failed").put("error", view.error.wire)
                view.retry?.let { o.put("retry", it.wire) }
                view.status?.let { o.put("status", it) }
            }
        }
        return o
    }

    /**
     * `getInfo()` result; `reducedMotion` is omitted when unknown (the UI then asks the WebView).
     * `appVersionCode` (T16.2) is the installed versionCode, shown on the UI's version page.
     */
    fun info(appVersion: String, appVersionCode: Int, deviceClass: String, reducedMotion: Boolean?): String {
        val o = JSONObject()
            .put("bridgeVersion", BRIDGE_VERSION)
            .put("appVersion", appVersion)
            .put("appVersionCode", appVersionCode)
            .put("deviceClass", deviceClass)
        if (reducedMotion != null) o.put("reducedMotion", reducedMotion)
        return o.toString()
    }

    /** `phone` below 600 dp smallest width, `tablet` from there (docs/03 §1 device class). */
    fun deviceClass(smallestScreenWidthDp: Int): String = if (smallestScreenWidthDp >= 600) "tablet" else "phone"
}

/** What a capture ended with (`stopCapture`). */
sealed interface Captured

/** One encoded utterance. */
data class EncodedAudio(val mime: String, val base64: String, val durationMs: Long) : Captured

/** What the on-device recognizer understood (T97.1). */
data class RecognizedText(val text: String) : Captured

/** An [ErrorCode] instead of a result. */
data class CaptureFailed(val code: String) : Captured
