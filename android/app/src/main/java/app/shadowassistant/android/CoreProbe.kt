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

    /** A Core answered at a plain address and does not know the token; the page says so. Nothing may be sent there. */
    data object WrongToken : CoreStatus
}

/**
 * The result of one check (T21.3.3): [useHome] null keeps the current choice
 * (nothing answered, so switching would not help); true/false: the home / away
 * address answered and should be used ([CoreStatus.WrongToken]: only for the page to say so).
 */
data class CoreSelection(val useHome: Boolean?, val status: CoreStatus)

/**
 * Checks whether the Core can be reached so the shell can show a clear native
 * error instead of a page that silently keeps reconnecting, and picks between
 * the Core's home and away address (T21.3.3): the home address is asked first
 * with a short timeout ([HOME_TIMEOUT_MS], [homeHttp]); if it does not answer,
 * the away address is asked. A TLS address is asked for the Core's own `GET /health` (same host and
 * port as the WebSocket; no token, no other data; the app still talks to nothing but the Core): the
 * certificate names the host. A plain one, home or away, must prove that it knows the device token
 * ([CoreProof], T104). The WebSocket itself is made by the UI, for a plain address after [prove].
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

    /** Its own thread: the page waits for it, and a check may take seconds. */
    private val proofs: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "shadow-prove") }
    private var generation = 0

    /** Checks the stored addresses, home first; [done] runs on the main thread, only for the latest call. */
    fun check(storage: BridgeStorage, done: (CoreSelection) -> Unit) {
        val gen = ++generation
        io.execute {
            val selection = select(storage.addresses(), http, homeHttp)
            main.post { if (gen == generation) done(selection) }
        }
    }

    /** [proofOf] for the page, before it opens a WebSocket to [url]; [done] runs on the main thread. */
    fun prove(storage: BridgeStorage, url: String?, done: (CoreStatus?) -> Unit) = proofs.execute {
        val status = proofOf(url, storage.addresses(), http, homeHttp)
        main.post { done(status) }
    }

    fun shutdown() {
        io.shutdownNow()
        proofs.shutdownNow()
    }

    /** What can be decided without the network, or whom to ask: [healthUrl] with TLS, [proveUrl] without. */
    sealed interface Precheck {
        data class Done(val status: CoreStatus) : Precheck
        data class Ask(val endpoint: CoreAddress.Endpoint, val healthUrl: String, val proveUrl: String) : Precheck
    }

    companion object {
        /** T21.3.3: long enough for a LAN answer, short enough not to hold up the away address. */
        const val HOME_TIMEOUT_MS = 1_500

        fun precheck(url: String?, cleartextHost: String = CoreAddress.CLEARTEXT_HOST): Precheck {
            // The UI's connect screen handles a missing/invalid address.
            val endpoint = CoreAddress.parse(url) ?: return Precheck.Done(CoreStatus.Fine)
            if (!CoreAddress.cleartextAllowed(endpoint, cleartextHost)) return Precheck.Done(CoreStatus.CleartextBlocked(endpoint))
            val health = CoreHealth.healthUrl(url) ?: return Precheck.Done(CoreStatus.Fine)
            val prove = CaseBattery.deviceUrl(url, CoreProof.PATH, cleartextHost) ?: return Precheck.Done(CoreStatus.Fine)
            return Precheck.Ask(endpoint, health, prove)
        }

        /**
         * Blocking: Fine only if the Core itself answers (a proxy error, a timeout etc. → Unreachable): `/health` with
         * TLS, a valid proof without. By the scheme, not by home or away: the away address may be plain too.
         */
        fun statusOf(ask: Precheck.Ask, token: String?, http: HealthHttp): CoreStatus {
            val unreachable = CoreStatus.Unreachable(ask.endpoint)
            return try {
                if (ask.endpoint.secure) {
                    return if (CoreHealth.coreAnswered(http.getHealth(ask.healthUrl))) CoreStatus.Fine else unreachable
                }
                // Nothing to ask with; the page asks the user for a token.
                val proof = CoreProof(token ?: return CoreStatus.WrongToken)
                when (proof.verdict(http.postProof(ask.proveUrl, proof.request()))) {
                    CoreProof.Verdict.PROVEN -> CoreStatus.Fine
                    CoreProof.Verdict.WRONG_TOKEN -> CoreStatus.WrongToken
                    CoreProof.Verdict.NOT_THE_CORE -> unreachable
                }
            } catch (_: Exception) {
                unreachable
            }
        }

        private fun statusOf(url: String?, token: String?, http: HealthHttp, cleartextHost: String): CoreStatus =
            when (val first = precheck(url, cleartextHost)) {
                is Precheck.Done -> first.status
                is Precheck.Ask -> statusOf(first, token, http)
            }

        /**
         * Blocking. Home first: if it answers, use it. Otherwise the away address
         * decides the status (with only a home address, the home one does). A Core that
         * does not know the token counts only when no address answers.
         */
        fun select(
            at: BridgeStorage.Addresses,
            http: HealthHttp,
            homeHttp: HealthHttp,
            cleartextHost: String = CoreAddress.CLEARTEXT_HOST,
        ): CoreSelection {
            val awayUrl = at.away?.takeIf { it.isNotBlank() }
            val homeUrl = at.home?.takeIf { it.isNotBlank() }
                ?: return CoreSelection(null, statusOf(awayUrl, at.token, http, cleartextHost))
            val homeStatus = statusOf(homeUrl, at.token, homeHttp, cleartextHost)
            val homeAnswered = homeStatus == CoreStatus.Fine && precheck(homeUrl, cleartextHost) is Precheck.Ask
            if (homeAnswered) return CoreSelection(true, CoreStatus.Fine)
            if (awayUrl == null) return CoreSelection(null, homeStatus)
            val awayStatus = statusOf(awayUrl, at.token, http, cleartextHost)
            val awayAnswered = awayStatus == CoreStatus.Fine && precheck(awayUrl, cleartextHost) is Precheck.Ask
            return when {
                awayAnswered -> CoreSelection(false, CoreStatus.Fine)
                homeStatus == CoreStatus.WrongToken -> CoreSelection(true, homeStatus)
                awayStatus == CoreStatus.WrongToken -> CoreSelection(false, awayStatus)
                else -> CoreSelection(null, awayStatus)
            }
        }

        /**
         * Blocking, for a background run: the connection by the address that answers now, home first ([select]); null =
         * none does. The app's own choice may be from another place (it is made while the app is open) and is left as
         * it is: an open page belongs to it. A TLS address without a home one is not asked: there is nothing to choose.
         *
         * The token is the one the address was asked with, also when the user changes both meanwhile.
         */
        fun reach(
            storage: BridgeStorage,
            http: HealthHttp = UrlConnectionHealthHttp(),
            homeHttp: HealthHttp = UrlConnectionHealthHttp(HOME_TIMEOUT_MS),
        ): BridgeStorage.Connection? {
            val at = storage.addresses()
            val token = at.token?.takeIf { at.paired } ?: return null
            val chosen = if (at.home == null && CoreAddress.parse(at.away)?.secure == true) {
                at.away
            } else {
                val selection = select(at, http, homeHttp)
                if (selection.status != CoreStatus.Fine) return null
                if (selection.useHome == true) at.home else at.away
            }
            return chosen?.takeIf { CoreAddress.usable(it) }?.let { BridgeStorage.Connection(it, token) }
        }

        /**
         * Blocking: [send] with [connection], over a plain address only after a new proof; null = none, nothing was sent.
         * For a run of many requests: it can last minutes, and the phone may be in another network by then.
         */
        fun <T> proven(connection: BridgeStorage.Connection, http: HealthHttp = UrlConnectionHealthHttp(), send: () -> T): T? {
            val ask = precheck(connection.coreUrl) as? Precheck.Ask ?: return null
            if (!ask.endpoint.secure && statusOf(ask, connection.token, http) != CoreStatus.Fine) return null
            return send()
        }

        /**
         * Blocking: the status of [url] if it is one of the stored addresses, else null and nothing is asked: the page
         * must not send this phone anywhere else. Also while address and token are not [BridgeStorage.Addresses.paired]:
         * a proof shows that they belong together, and it does not give the token away.
         */
        fun proofOf(
            url: String?,
            at: BridgeStorage.Addresses,
            http: HealthHttp,
            homeHttp: HealthHttp,
            cleartextHost: String = CoreAddress.CLEARTEXT_HOST,
        ): CoreStatus? {
            val isHome = CoreAddress.sameAddress(url, at.home)
            if (!isHome && !CoreAddress.sameAddress(url, at.away)) return null
            return statusOf(url, at.token, if (isHome) homeHttp else http, cleartextHost)
        }
    }
}
