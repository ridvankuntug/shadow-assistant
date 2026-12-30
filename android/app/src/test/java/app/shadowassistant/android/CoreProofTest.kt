package app.shadowassistant.android

import app.shadowassistant.android.CoreProof.Verdict
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress

/** The Core's proof (T104, docs/22), also over real HTTP against a loopback server. All values are invented. */
class CoreProofTest {
    // The fixed values are the same as in core/test/device-prove.test.ts: both sides must compute them alike.
    private val token = "phone-token-0123456789abcdef"
    private val nonce = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    private val phoneMac = "2052e1d1135cafb2804c6de7db8f72122735df9f751e9c675260112a20c113c7"
    private val coreMac = "59c48929968b615c8bf308fbc8fa75ab887874e2dbdce332d1488d4412125474"

    private val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0).apply { start() }
    private val seen = StringBuilder()

    @After
    fun stop() = server.stop(0)

    @Test
    fun theFixedVector() {
        val proof = CoreProof(token, nonce)
        val request = JSONObject(proof.request())
        assertEquals(setOf("nonce", "mac"), request.keys().asSequence().toSet())
        assertEquals(listOf(nonce, phoneMac), listOf(request.getString("nonce"), request.getString("mac")))
        assertEquals(Verdict.PROVEN, proof.verdict(HttpAnswer(200, """{"service":"core","mac":"$coreMac"}""")))
    }

    @Test
    fun onlyTheRightSignatureCounts() {
        val proof = CoreProof(token, nonce)
        assertEquals(Verdict.WRONG_TOKEN, proof.verdict(HttpAnswer(401, """{"error":"unauthorized","service":"core"}""")))
        for (answer in listOf(
            HttpAnswer(200, """{"service":"core","mac":"$phoneMac"}"""), // our own, sent back
            HttpAnswer(200, """{"service":"core","mac":"${proofMac("another-token-0123456789", "core", nonce)}"}"""),
            HttpAnswer(200, """{"service":"core","mac":""}"""),
            HttpAnswer(200, """{"status":"ok","service":"core"}"""),
            HttpAnswer(200, """{"service":"other","mac":"$coreMac"}"""),
            HttpAnswer(302, """{"service":"core","mac":"$coreMac"}"""),
            HttpAnswer(401, """{"error":"unauthorized"}"""), // a router's login
            HttpAnswer(404, """{"error":"not_found"}"""), // an older Core
            HttpAnswer(200, "<html>"),
        )) assertEquals(answer.toString(), Verdict.NOT_THE_CORE, proof.verdict(answer))
    }

    @Test
    fun aNewNonceForEveryQuestion() {
        val nonces = List(2) { JSONObject(CoreProof(token).request()).getString("nonce") }
        assertTrue(nonces.all { Regex("[0-9a-f]{64}").matches(it) })
        assertNotEquals(nonces[0], nonces[1])
        // So an old answer does not fit.
        assertEquals(Verdict.NOT_THE_CORE, CoreProof(token).verdict(HttpAnswer(200, """{"service":"core","mac":"$coreMac"}""")))
    }

    private fun serve(path: String, answer: (String) -> HttpAnswer, headers: Map<String, String> = emptyMap()) {
        server.createContext(path) { ex: HttpExchange ->
            val body = ex.requestBody.readBytes().decodeToString()
            seen.append("${ex.requestMethod} ${ex.requestURI} ${ex.requestHeaders.entries} $body\n")
            headers.forEach { (k, v) -> ex.responseHeaders.add(k, v) }
            val reply = answer(body)
            val bytes = reply.body.toByteArray()
            ex.sendResponseHeaders(reply.status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            if (bytes.isNotEmpty()) ex.responseBody.use { it.write(bytes) } else ex.close()
        }
    }

    private fun ask(): CoreStatus {
        val port = server.address.port
        val plain = CoreProbe.precheck("ws://127.0.0.1:$port/ws", "127.0.0.1") as CoreProbe.Precheck.Ask
        return CoreProbe.statusOf(plain, token, UrlConnectionHealthHttp())
    }

    @Test
    fun aCoreWithTheTokenAnswersOverHttp() {
        serve("/device/prove", { FakeCore.answer(it, token) })
        assertEquals(CoreStatus.Fine, ask())
        assertTrue(seen.toString(), seen.startsWith("POST /device/prove"))
        assertFalse(seen.contains(token))
    }

    @Test
    fun aCoreWithoutTheTokenIsAWrongToken() {
        serve("/device/prove", { FakeCore.answer(it, "another-token-0123456789") })
        assertEquals(CoreStatus.WrongToken, ask())
    }

    @Test
    fun aHostThatOnlySaysItIsTheCoreIsRefusedAndNeverSeesTheToken() {
        serve("/", { HttpAnswer(200, """{"status":"ok","service":"core"}""") })
        assertTrue(ask() is CoreStatus.Unreachable)
        assertFalse(seen.contains(token))
        assertFalse(seen.contains("Authorization", ignoreCase = true))
    }

    @Test
    fun redirectsAreNotFollowed() {
        serve("/device/prove", { HttpAnswer(307, "") }, mapOf("Location" to "/elsewhere"))
        serve("/elsewhere", { FakeCore.answer(it, token) })
        assertTrue(ask() is CoreStatus.Unreachable)
        assertFalse(seen.contains("/elsewhere"))
    }
}
