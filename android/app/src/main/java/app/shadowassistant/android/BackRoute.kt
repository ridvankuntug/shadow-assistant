package app.shadowassistant.android

/**
 * Where Android's Back goes (T64.7). Pure; MainActivity supplies the state and acts on the answer.
 *
 * - A native wake panel (over the page) closes first, as its close / cancel button.
 * - Else a page that reported an open layer (`setBackLayers(true)`) gets the event `back` and
 *   closes its top layer (menu, panel, message, Core / update screen). Only the bundled page
 *   ([trusted]) that finished loading counts.
 * - Else Android's own Back: the task goes to the background (API 31+; finish on API 29/30). Also
 *   with the fallback panel (MISSING_UI / LOAD_FAILED), where there is no page.
 *
 * The page's report comes ahead of Back, so the shell decides at once: no question to the page,
 * no timeout. On API 36+ the shell registers its Back callback only while the answer is not
 * [Target.SYSTEM] ([intercepts]), so Android's predictive Back animation stays on the main screen.
 */
object BackRoute {
    enum class Panel { NONE, WAKE, FALLBACK }

    enum class Target { WAKE_PANEL, PAGE, SYSTEM }

    fun target(panel: Panel, pageLoaded: Boolean, trusted: Boolean, pageLayers: Boolean): Target = when {
        panel == Panel.WAKE -> Target.WAKE_PANEL
        panel == Panel.FALLBACK -> Target.SYSTEM
        pageLoaded && trusted && pageLayers -> Target.PAGE
        else -> Target.SYSTEM
    }

    /**
     * Whether a page's `setBackLayers` report, tagged with the shell's load ([PageLoad.generation])
     * when the page sent it, still belongs to the current load. A report from the previous page
     * that reaches the main thread after `loadUi` reset the state is dropped: it would otherwise
     * leave a stale `true` and send Back to a page that has no layer.
     */
    fun currentReport(reportGeneration: Int, currentGeneration: Int): Boolean = reportGeneration == currentGeneration

    fun intercepts(panel: Panel, pageLoaded: Boolean, trusted: Boolean, pageLayers: Boolean): Boolean =
        target(panel, pageLoaded, trusted, pageLayers) != Target.SYSTEM
}
