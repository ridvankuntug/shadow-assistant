package app.shadowassistant.android

import android.os.Handler
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** What the native error screen should say about the Core. */
sealed interface CoreStatus {
    /** Nothing configured yet, or reachable: no native error. */
    data object Fine : CoreStatus
    data class CleartextBlocked(val endpoint: CoreAddress.Endpoint) : CoreStatus
    data class Unreachable(val endpoint: CoreAddress.Endpoint) : CoreStatus
}

/**
 * The result of one check (T21.3.3): [useHome] null keeps the current choice
 * (nothing answered, so switching would not help); true/false: the home / away
 * address answered and should be used.
 */
data class CoreSelection(val useHome: Boolean?, val status: CoreStatus)

/**
 * Checks whether the Core can be reached so the shell can show a clear native
 * error instead of a page that silently keeps reconnecting, and picks between
 * the Core's home and away address (T21.3.3): the home address is asked first
 * with a short timeout ([HOME_TIMEOUT_MS], [homeHttp]); if it does not answer,
 * the away address is asked. It asks the Core's own `GET /health` (same host and
 * port as the WebSocket, ws→http, wss→https; no token, no other data; the app
 * still talks to nothing but the Core). The WebSocket itself is made by the UI.
 *
 * Not a bare TCP connect: the away address is the always-on box's Tailscale
 * HTTPS proxy, which accepts the connection even when the Core behind it is down
 * (and answers e.g. 502). Only a real `/health` answer from the Core counts
 * ([CoreHealth.coreAnswered]).
 *
 * This check never stands for "the PC is off": the Core runs on the always-on
 * Pi (T23.2) and wakes the PC itself (T65.2, `pc_wake` over the page's
 * WebSocket). "Çekirdeğe ulaşılamıyor" means the Pi or the network is down, so
 * that screen has no wake button.
 */
class CoreProbe(
    private val main: Handler,
    private val http: HealthHttp = UrlConnectionHealthHttp(),
    private val homeHttp: HealthHttp = UrlConnectionHealthHttp(HOME_TIMEOUT_MS),
) {
    private val io: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "shadow-probe") }
    private var generation = 0

    /** Checks [home] (if any) and then [away]; [done] runs on the main thread, only for the latest call. */
    fun check(home: String?, away: String?, done: (CoreSelection) -> Unit) {
        val gen = ++generation
        io.execute {
            val selection = select(home, away, http, homeHttp)
            main.post { if (gen == generation) done(selection) }
        }
    }

    fun shutdown() {
        io.shutdownNow()
    }

    /** What can be decided without the network, or which `/health` to ask. */
    sealed interface Precheck {
        data class Done(val status: CoreStatus) : Precheck
        data class Ask(val endpoint: CoreAddress.Endpoint, val healthUrl: String) : Precheck
    }

    companion object {
        /** T21.3.3: long enough for a LAN answer, short enough not to hold up the away address. */
        const val HOME_TIMEOUT_MS = 1_500

        fun precheck(url: String?, cleartextHost: String = CoreAddress.CLEARTEXT_HOST): Precheck {
            // The UI's connect screen handles a missing/invalid address.
            val endpoint = CoreAddress.parse(url) ?: return Precheck.Done(CoreStatus.Fine)
            if (!CoreAddress.cleartextAllowed(endpoint, cleartextHost)) return Precheck.Done(CoreStatus.CleartextBlocked(endpoint))
            val health = CoreHealth.healthUrl(url) ?: return Precheck.Done(CoreStatus.Fine)
            return Precheck.Ask(endpoint, health)
        }

        /** Blocking: Fine only if the Core itself answers `/health` (a proxy error, a timeout etc. → Unreachable). */
        fun statusOf(ask: Precheck.Ask, http: HealthHttp): CoreStatus {
            val up = try {
                CoreHealth.coreAnswered(http.getHealth(ask.healthUrl))
            } catch (_: Exception) {
                false
            }
            return if (up) CoreStatus.Fine else CoreStatus.Unreachable(ask.endpoint)
        }

        private fun statusOf(url: String?, http: HealthHttp, cleartextHost: String): CoreStatus =
            when (val first = precheck(url, cleartextHost)) {
                is Precheck.Done -> first.status
                is Precheck.Ask -> statusOf(first, http)
            }

        /**
         * Blocking. Home first: if it answers, use it. Otherwise the away address
         * decides the status (with only a home address, the home one does).
         */
        fun select(
            home: String?,
            away: String?,
            http: HealthHttp,
            homeHttp: HealthHttp,
            cleartextHost: String = CoreAddress.CLEARTEXT_HOST,
        ): CoreSelection {
            val awayUrl = away?.takeIf { it.isNotBlank() }
            val homeUrl = home?.takeIf { it.isNotBlank() }
                ?: return CoreSelection(null, statusOf(awayUrl, http, cleartextHost))
            val homeStatus = statusOf(homeUrl, homeHttp, cleartextHost)
            val homeAnswered = homeStatus == CoreStatus.Fine && precheck(homeUrl, cleartextHost) is Precheck.Ask
            if (homeAnswered) return CoreSelection(true, CoreStatus.Fine)
            if (awayUrl == null) return CoreSelection(null, homeStatus)
            val awayStatus = statusOf(awayUrl, http, cleartextHost)
            val awayAnswered = awayStatus == CoreStatus.Fine && precheck(awayUrl, cleartextHost) is Precheck.Ask
            return CoreSelection(if (awayAnswered) false else null, awayStatus)
        }

        /**
         * Blocking, for a background run: the connection by the address that answers now; null = none does. The
         * app's own choice may be from another place (it is made while the app is open) and is left as it is: an open
         * page belongs to it. Without a home address there is nothing to choose and nothing is asked.
         *
         * Away first, unlike [select]: it is TLS, while the home address is plain HTTP to a private IP that on a
         * foreign Wi-Fi may be somebody else's, and nobody is looking at this run. Home only when away does not answer.
         */
        fun reach(
            storage: BridgeStorage,
            http: HealthHttp = UrlConnectionHealthHttp(),
            homeHttp: HealthHttp = UrlConnectionHealthHttp(HOME_TIMEOUT_MS),
        ): BridgeStorage.Connection? {
            val home = storage.homeCoreUrl() ?: return storage.connection()
            return when {
                answers(storage.awayCoreUrl(), http) -> storage.connection(useHome = false)
                answers(home, homeHttp) -> storage.connection(useHome = true)
                else -> null
            }
        }

        private fun answers(url: String?, http: HealthHttp): Boolean {
            val ask = precheck(url) as? Precheck.Ask ?: return false
            return statusOf(ask, http) == CoreStatus.Fine
        }
    }
}
