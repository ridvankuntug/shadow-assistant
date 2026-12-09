package app.shadowassistant.android

/**
 * Whether the current page load produced a page that can draw (T64.6). A main frame error
 * (MISSING_UI / LOAD_FAILED) still ends with `onPageFinished`, but there is no React page to
 * draw the Core screens then: the native panel must stay, so the shell must not check the Core
 * (its result would close that panel and leave an empty WebView).
 *
 * WebView order per load: `onPageStarted` → (`onReceivedError` / `onReceivedHttpError`) →
 * `onPageFinished`. Pure state; MainActivity forwards the callbacks.
 */
class PageLoad {
    private var failed = false

    /** True once a trusted page finished without a main frame error. */
    var loaded = false
        private set

    /** A new load begins (loadUrl or onPageStarted): nothing is usable until it finishes. */
    fun started() {
        failed = false
        loaded = false
    }

    /** The main frame of the current load failed. */
    fun mainFrameFailed() {
        failed = true
        loaded = false
    }

    /** The load finished; returns whether the page is usable (and the Core should be checked). */
    fun finished(trusted: Boolean): Boolean {
        loaded = trusted && !failed
        return loaded
    }
}
