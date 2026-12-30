package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

class CoreProbeTest {
    private class FakeHttp(private val answer: () -> HttpAnswer) : HealthHttp {
        override fun getHealth(healthUrl: String): HttpAnswer = answer()
        override fun postProof(proveUrl: String, body: String): HttpAnswer = answer()
    }

    private val token = "phone-token-0123456789abcdef"
    private val box = "wss://box.example.ts.net/ws"
    private val lan = "ws://10.0.0.2:8700/ws"
    private val plainAway = "ws://10.0.0.3:8700/ws"
    private val lanEndpoint = CoreAddress.Endpoint(false, "10.0.0.2", 8700)
    private val boxEndpoint = CoreAddress.Endpoint(true, "box.example.ts.net", 443)
    private val boxHealth = "https://box.example.ts.net:443/health"
    private val lanProve = "http://10.0.0.2:8700/device/prove"

    private fun core() = FakeCore(token)
    private fun otherToken() = FakeCore("another-token-0123456789")

    /** Only a Core's `/health`: an older Core, or a stranger. */
    private fun healthOnly() = FakeCore(null)
    private fun down() = FakeCore(token, up = false)

    private fun at(home: String?, away: String?) = BridgeStorage.Addresses(home, away, token, paired = true)
    private fun select(home: String?, away: String?, http: HealthHttp, homeHttp: HealthHttp) =
        CoreProbe.select(at(home, away), http, homeHttp, "")

    @Test
    fun nothingToProbeWithoutAUsableAddress() {
        assertEquals(CoreProbe.Precheck.Done(CoreStatus.Fine), CoreProbe.precheck(null, ""))
        assertEquals(CoreProbe.Precheck.Done(CoreStatus.Fine), CoreProbe.precheck("not a url", ""))
    }

    @Test
    fun plainAddressWithoutDevHostIsBlockedBeforeAnyRequest() {
        val endpoint = CoreAddress.Endpoint(false, "192.0.2.10", 8700)
        assertEquals(CoreProbe.Precheck.Done(CoreStatus.CleartextBlocked(endpoint)), CoreProbe.precheck("ws://192.0.2.10:8700/ws", ""))
        assertEquals(
            CoreProbe.Precheck.Ask(endpoint, "http://192.0.2.10:8700/health", "http://192.0.2.10:8700/device/prove"),
            CoreProbe.precheck("ws://192.0.2.10:8700/ws", "192.0.2.10"),
        )
    }

    @Test
    fun homeIsAskedFirstWithItsOwnClientAndWins() {
        val home = core()
        val away = core()
        assertEquals(CoreSelection(true, CoreStatus.Fine), select(lan, box, away, home))
        assertEquals(listOf(lanProve), home.asked)
        assertEquals(emptyList<String>(), away.asked)
        assertFalse(home.bodies.single().contains(token))
    }

    @Test
    fun awayIsUsedWhenHomeDoesNotAnswer() {
        val away = healthOnly()
        assertEquals(CoreSelection(false, CoreStatus.Fine), select(lan, box, away, down()))
        // TLS needs no proof: an older Core keeps working there.
        assertEquals(listOf(boxHealth), away.asked)
        // Neither answers: keep the current choice, report the away address.
        assertEquals(CoreSelection(null, CoreStatus.Unreachable(boxEndpoint)), select(lan, box, down(), down()))
    }

    @Test
    fun aPlainAddressCountsOnlyWithAProof() {
        // Home, by a stranger or an older Core: away.
        assertEquals(CoreSelection(false, CoreStatus.Fine), select(lan, box, core(), healthOnly()))
        assertEquals(CoreSelection(null, CoreStatus.Unreachable(lanEndpoint)), select(lan, null, core(), healthOnly()))
        // By the scheme, not by the slot: the away address may be plain, the home one TLS.
        assertEquals(CoreSelection(false, CoreStatus.Fine), select(lan, plainAway, core(), down()))
        assertEquals(
            CoreSelection(null, CoreStatus.Unreachable(CoreAddress.Endpoint(false, "10.0.0.3", 8700))),
            select(null, plainAway, healthOnly(), down()),
        )
        assertEquals(CoreSelection(true, CoreStatus.Fine), select(box, plainAway, down(), healthOnly()))
    }

    @Test
    fun aWrongTokenIsSaidOnlyWhenNoAddressAnswers() {
        assertEquals(CoreSelection(false, CoreStatus.Fine), select(lan, box, core(), otherToken()))
        assertEquals(CoreSelection(true, CoreStatus.WrongToken), select(lan, box, down(), otherToken()))
        assertEquals(CoreSelection(false, CoreStatus.WrongToken), select(lan, plainAway, otherToken(), down()))
        assertEquals(CoreSelection(null, CoreStatus.WrongToken), select(null, plainAway, otherToken(), down()))
        assertEquals(CoreSelection(null, CoreStatus.WrongToken), select(lan, null, down(), otherToken()))
    }

    @Test
    fun eitherAddressMayBeMissing() {
        assertEquals(CoreSelection(null, CoreStatus.Fine), select(null, box, core(), down()))
        assertEquals(CoreSelection(true, CoreStatus.Fine), select(lan, null, down(), core()))
        assertEquals(CoreSelection(null, CoreStatus.Unreachable(lanEndpoint)), select(lan, "", down(), down()))
        // Nothing configured: nothing asked, the UI's connect screen takes over.
        assertEquals(CoreSelection(null, CoreStatus.Fine), select(null, null, down(), down()))
    }

    @Test
    fun aRefusedHomeAddressIsNeverAsked() {
        val home = core()
        assertEquals(CoreSelection(false, CoreStatus.Fine), select("ws://box.example.test:8700/ws", box, core(), home))
        assertEquals(emptyList<String>(), home.asked)
    }

    @Test
    fun onlyTheCoreItselfCountsAsReachable() {
        val ask = CoreProbe.precheck(box, "") as CoreProbe.Precheck.Ask
        fun status(http: HealthHttp) = CoreProbe.statusOf(ask, token, http)
        val core = core()
        assertEquals(CoreStatus.Fine, status(core))
        assertEquals(listOf(boxHealth), core.asked)
        // The box's HTTPS proxy is up but the PC is off: Tailscale serve answers 502.
        assertEquals(CoreStatus.Unreachable(boxEndpoint), status(FakeHttp { HttpAnswer(502, "") }))
        // Something else answers 200 (not the Core).
        assertEquals(CoreStatus.Unreachable(boxEndpoint), status(FakeHttp { HttpAnswer(200, "<html>") }))
        // No answer at all (timeout, no route, TLS failure).
        assertEquals(CoreStatus.Unreachable(boxEndpoint), status(FakeHttp { throw IOException("timeout") }))
    }

    @Test
    fun thePageGetsAProofForAStoredAddressOnly() {
        val http = core()
        val homeHttp = otherToken()
        fun proof(url: String?) = CoreProbe.proofOf(url, at(lan, plainAway), http, homeHttp, "")
        assertEquals(CoreStatus.WrongToken, proof(lan))
        assertEquals(CoreStatus.Fine, proof(plainAway))
        val asked = http.asked + homeHttp.asked
        for (url in listOf(null, "", "ws://10.0.0.9:8700/ws", "ws://10.0.0.2:8701/ws", "wss://10.0.0.2:8700/ws", "http://10.0.0.2:8700/ws")) {
            assertNull(url, proof(url))
        }
        assertEquals(asked, http.asked + homeHttp.asked)
        // A stored address that the cleartext gate refuses is not asked either.
        val name = "ws://box.example.test:8700/ws"
        assertEquals(
            CoreStatus.CleartextBlocked(CoreAddress.Endpoint(false, "box.example.test", 8700)),
            CoreProbe.proofOf(name, at(null, name), http, homeHttp, ""),
        )
        assertEquals(asked, http.asked + homeHttp.asked)
    }

    @Test
    fun theAnswerToThePage() {
        fun state(status: CoreStatus?) = BridgeJs.proven(status).let { "${it.getBoolean("ok")} ${it.getString("state")}" }
        assertEquals("true proven", state(CoreStatus.Fine))
        assertEquals("true unauthorized", state(CoreStatus.WrongToken))
        for (other in listOf(null, CoreStatus.Unreachable(lanEndpoint), CoreStatus.CleartextBlocked(lanEndpoint))) {
            assertEquals("true unreachable", state(other))
        }
    }
}
