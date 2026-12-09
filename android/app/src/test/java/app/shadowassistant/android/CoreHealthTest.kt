package app.shadowassistant.android

import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress

/**
 * The Core's `/health` for [CoreProbe] (moved out of the phone's wake flow with T65.2):
 * [UrlConnectionHealthHttp] against a loopback server (the JVM has no network security config),
 * [CoreHealth]'s answer and URL.
 */
class CoreHealthTest {
    private val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0).apply { start() }
    private val base = "http://127.0.0.1:${server.address.port}"
    private val http = UrlConnectionHealthHttp()

    @After
    fun stop() {
        runCatching { server.stop(0) }
    }

    private fun route(path: String, status: Int, body: String, headers: Map<String, String> = emptyMap(), seen: MutableList<String?>? = null) {
        server.createContext(path) { ex ->
            seen?.add(ex.requestHeaders.getFirst("Authorization"))
            seen?.add(ex.requestMethod)
            headers.forEach { (k, v) -> ex.responseHeaders.add(k, v) }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            if (bytes.isNotEmpty()) ex.responseBody.use { it.write(bytes) } else ex.close()
        }
    }

    @Test
    fun healthGetWithoutAToken() {
        val seen = mutableListOf<String?>()
        route("/health", 200, """{"status":"ok","service":"core"}""", seen = seen)
        assertTrue(CoreHealth.coreAnswered(http.getHealth("$base/health")))
        assertEquals(listOf(null, "GET"), seen) // no token to the Core
    }

    @Test
    fun redirectsAreNotFollowed() {
        route("/health", 302, "", mapOf("Location" to "$base/elsewhere"))
        route("/elsewhere", 200, """{"service":"core"}""")
        val answer = http.getHealth("$base/health")
        assertEquals(302, answer.status)
        assertFalse(CoreHealth.coreAnswered(answer))
    }

    @Test
    fun noServerIsAnIOException() {
        server.stop(0)
        val result = runCatching { http.getHealth("$base/health") }
        assertTrue(result.exceptionOrNull() is java.io.IOException)
    }

    @Test
    fun onlyACoreHealthAnswerCounts() {
        assertTrue(CoreHealth.coreAnswered(HttpAnswer(200, """{"status":"ok","service":"core","version":"0.1.0"}""")))
        assertFalse(CoreHealth.coreAnswered(HttpAnswer(200, """{"status":"ok","service":"wake-svc"}""")))
        assertFalse(CoreHealth.coreAnswered(HttpAnswer(200, "OK")))
        assertFalse(CoreHealth.coreAnswered(HttpAnswer(200, "<html>router login</html>")))
        assertFalse(CoreHealth.coreAnswered(HttpAnswer(503, """{"service":"core"}""")))
    }

    @Test
    fun healthUrlFollowsTheCoreAddress() {
        assertEquals("http://192.0.2.10:8700/health", CoreHealth.healthUrl("ws://192.0.2.10:8700/ws"))
        assertEquals("https://core.example.test:443/health", CoreHealth.healthUrl("wss://core.example.test/ws"))
        assertEquals("http://[::1]:8700/health", CoreHealth.healthUrl("ws://[::1]:8700/ws"))
        assertNull(CoreHealth.healthUrl("http://192.0.2.10:8700"))
        assertNull(CoreHealth.healthUrl(null))
    }

    @Test
    fun bodyIsCappedAndStopsAtTheDeadline() {
        val big = ByteArray(UrlConnectionHealthHttp.MAX_BODY_BYTES * 2) { 'a'.code.toByte() }
        assertEquals(
            UrlConnectionHealthHttp.MAX_BODY_BYTES,
            UrlConnectionHealthHttp.readCapped(ByteArrayInputStream(big), Long.MAX_VALUE).length,
        )
        // A trickling server: one byte per read, the clock passes the deadline after three reads.
        var now = 0L
        val trickle = object : InputStream() {
            override fun read(): Int = 'x'.code
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                now += 10
                b[off] = 'x'.code.toByte()
                return 1
            }
        }
        assertEquals("xxx", UrlConnectionHealthHttp.readCapped(trickle, deadlineNanos = 30, now = { now }))
    }
}
