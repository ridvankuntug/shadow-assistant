package app.shadowassistant.android

/**
 * Whether the current page load produced a page that can draw (T64.6). A main frame error
 * (MISSING_UI / LOAD_FAILED) still ends with `onPageFinished`, but there is no React page to
 * draw the Core screens then: the native panel must stay, so the shell must not check the Core
 * (its result would close that panel and leave an empty WebView).
 *
 * Independent of the WebView callback order: Chromium may report a main frame error
 * (`onReceivedError`, or `onReceivedHttpError` for the asset loader's 404) before
 * `onPageStarted`. So only the shell's own load ([reset], from `loadUi`) clears an error;
 * `onPageStarted` ([started]) only marks the page as not usable yet. Pure state;
 * MainActivity forwards the callbacks.
 */
class PageLoad {
    private var failed = false

    /** True once a trusted page finished without a main frame error. */
    var loaded = false
        private set

    /**
     * Counts the shell's loads ([reset]): a Core check started for an earlier load compares it
     * and drops its result (the page it was for is gone).
     */
    // Volatile: the bridge reads it on its own thread to tag the page's Back report (T64.7).
    @Volatile
    var generation = 0
        private set

    /** The shell starts a new load (`loadUi`): the previous error and page are gone. */
    fun reset() {
        failed = false
        loaded = false
        generation++
    }

    /** `onPageStarted`: nothing is usable until the load finishes; an error already reported stays. */
    fun started() {
        loaded = false
    }

    /** The main frame of the current load failed (before or after `onPageStarted`). */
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
