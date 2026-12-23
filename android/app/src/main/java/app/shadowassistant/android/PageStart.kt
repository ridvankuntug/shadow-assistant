package app.shadowassistant.android

/**
 * Why the page was loaded (T88.2, docs/03 `getPageStart`). The page sends it with its first `hello`
 * and the Core writes it to its connect line, so a reload in the middle of a conversation can be
 * explained afterwards. Fixed words only: no address, no text.
 */
object PageStart {
    const val COLD = "cold"
    /** The activity was built again (Android, or [RENDERER_GONE]). */
    const val RECREATED = "recreated"
    const val RENDERER_GONE = "renderer_gone"
    /** The Core address in use changed to the home / the away one. */
    const val ADDRESS_HOME = "address_home"
    const val ADDRESS_AWAY = "address_away"
    /** Same address, but the page's policy (CSP, mixed content) changed. */
    const val POLICY = "policy"
    /** The local network permission was granted. */
    const val PERMISSION = "permission"
    /** "Tekrar dene" on the native panel (the page could not be loaded). */
    const val RETRY = "retry"

    fun created(restored: Boolean, rendererGone: Boolean): String = when {
        rendererGone -> RENDERER_GONE
        restored -> RECREATED
        else -> COLD
    }

    /** A stale page is reloaded: [active] is the address now in use, [loaded] the page's, [home] the stored home address. */
    fun reload(active: String?, loaded: String?, home: String?): String = when {
        active == loaded -> POLICY
        active != null && active == home -> ADDRESS_HOME
        else -> ADDRESS_AWAY
    }
}
