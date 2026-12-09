package app.shadowassistant.android

/**
 * The PC state as the page reports it from the Core's `pc` frame (T22.2,
 * docs/13 §2.4, docs/02 *PC state*), without Android so it can be unit-tested.
 * The WebSocket lives in the page; the shell only hears the state through the
 * bridge (`setPcState`) and never talks to the Core about it.
 */
object PcStatus {
    const val OFF = "off"
    const val NO_SESSION = "no_session"
    const val FULL = "full"
    const val DEV = "dev"

    private val KNOWN = setOf(OFF, NO_SESSION, FULL, DEV)

    /**
     * A known state, or null: "not known" (no connection, a Core without
     * `pc_status`, nothing reported yet). The page already maps an unknown
     * protocol value to `off`; anything else that reaches the bridge is dropped.
     */
    fun parse(state: String?): String? = state?.takeIf { it in KNOWN }

    /** The PC answers (a wake waiting for it is done): `full` or `no_session`. */
    fun up(state: String?): Boolean = state == FULL || state == NO_SESSION
}
