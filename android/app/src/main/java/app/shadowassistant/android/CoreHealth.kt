package app.shadowassistant.android

import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/** An HTTP answer: status and (capped) body text. */
data class HttpAnswer(val status: Int, val body: String)

/**
 * What [CoreProbe] asks a Core address: `GET /health` (T21.3.3) and `POST /device/prove` (T104).
 * Throws (usually [IOException]) when there is no answer (incl. timeouts). Before T65.2 this lived with the phone's own wake flow, which
 * asked wake-svc directly; waking now goes through the Core (`pc_wake`, the page's WebSocket).
 */
interface HealthHttp {
    /** `GET <healthUrl>`, no redirects, no token. */
    fun getHealth(healthUrl: String): HttpAnswer

    /** `POST <proveUrl>` with a JSON [body] ([CoreProof.request]), no redirects, no token. */
    fun postProof(proveUrl: String, body: String): HttpAnswer
}

/** What a `/health` answer means and where to ask it, without Android (unit-tested). */
object CoreHealth {
    /** Any `200` whose body says `"service":"core"` (a proxy's error page or another service does not count). */
    fun coreAnswered(answer: HttpAnswer): Boolean =
        answer.status == 200 && jsonOrNull(answer.body)?.optString("service") == "core"

    /** `wss://host:port/ws` → `https://host:port/health` (`ws` → `http`); null for an unusable Core address. */
    fun healthUrl(coreUrl: String?): String? {
        val core = CoreAddress.parse(coreUrl) ?: return null
        val scheme = if (core.secure) "https" else "http"
        val host = if (core.host.contains(':')) "[${core.host}]" else core.host
        return "$scheme://$host:${core.port}/health"
    }

    fun jsonOrNull(text: String): JSONObject? = try {
        JSONObject(text)
    } catch (_: JSONException) {
        null
    }
}

/**
 * [HealthHttp] over [HttpURLConnection]. Callers pass only URLs that passed the cleartext gate
 * ([CoreAddress.cleartextAllowed]: TLS, or plain HTTP to a private IPv4 address). [timeoutMs] is
 * shorter for the Core's home address ([CoreProbe.HOME_TIMEOUT_MS]). No redirects, no caches,
 * bodies read up to [MAX_BODY_BYTES]; nothing here logs.
 */
class UrlConnectionHealthHttp(private val timeoutMs: Int = TIMEOUT_MS) : HealthHttp {
    override fun getHealth(healthUrl: String): HttpAnswer = ask(healthUrl, null)

    override fun postProof(proveUrl: String, body: String): HttpAnswer = ask(proveUrl, body)

    /** GET, or POST with a JSON [json]. */
    private fun ask(url: String, json: String?): HttpAnswer {
        val conn = URL(url).openConnection() as? HttpURLConnection ?: throw IOException("not an HTTP URL")
        try {
            conn.requestMethod = if (json == null) "GET" else "POST"
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.setRequestProperty("Accept", "application/json")
            if (json != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                // No fixed-length streaming: with it a 401 can come without its body.
                conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            }
            val status = conn.responseCode
            if (status < 0) throw IOException("no HTTP status")
            // The status is the answer: a body that fails or stalls while being read is treated as empty.
            val body = try {
                val stream = if (status >= 400) conn.errorStream else conn.inputStream
                stream?.use { readCapped(it, System.nanoTime() + timeoutMs * 1_000_000L) }.orEmpty()
            } catch (_: IOException) {
                ""
            }
            return HttpAnswer(status, body)
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        const val TIMEOUT_MS = 3_000
        const val MAX_BODY_BYTES = 16 * 1024

        /**
         * Reads at most [MAX_BODY_BYTES] and stops at [deadlineNanos] (System.nanoTime), so a
         * server that trickles bytes cannot hold a request beyond its timeout (each read is
         * still bounded by the read timeout). A cut body is not valid JSON: callers treat it as
         * unknown. Throws [IOException] if reading fails.
         */
        fun readCapped(input: InputStream, deadlineNanos: Long, now: () -> Long = System::nanoTime): String {
            val buf = ByteArray(MAX_BODY_BYTES)
            var n = 0
            while (n < buf.size && now() - deadlineNanos < 0) {
                val r = input.read(buf, n, buf.size - n)
                if (r < 0) break
                n += r
            }
            return String(buf, 0, n, Charsets.UTF_8)
        }
    }
}
