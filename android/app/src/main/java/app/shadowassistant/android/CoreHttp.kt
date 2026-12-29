package app.shadowassistant.android

import java.net.HttpURLConnection
import java.net.URL

/** Background requests to the Core's HTTP routes with the device token (`/device/state`, `/device/push`, `/device/health`). */
object CoreHttp {
    data class Answer(val code: Int, val body: String)

    private const val TIMEOUT_MS = 10_000
    private const val MAX_ANSWER_CHARS = 16 * 1024

    /**
     * GET, or POST with a JSON [body]. Redirects are not followed, so the bearer token only ever goes to
     * the configured Core. Throws [java.io.IOException] on a network error, also after [readTimeoutMs] without an answer.
     */
    fun request(url: String, token: String, body: String?, readTimeoutMs: Int = TIMEOUT_MS): Answer {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.connectTimeout = TIMEOUT_MS
            conn.readTimeout = readTimeoutMs
            conn.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(bytes) }
            }
            val code = conn.responseCode
            return Answer(code, if (code == HttpURLConnection.HTTP_OK) read(conn) else "")
        } finally {
            conn.disconnect()
        }
    }

    private fun read(conn: HttpURLConnection): String = conn.inputStream.reader(Charsets.UTF_8).use { r ->
        val out = StringBuilder()
        val buf = CharArray(4096)
        while (out.length < MAX_ANSWER_CHARS) {
            val n = r.read(buf)
            if (n < 0) break
            out.appendRange(buf, 0, n)
        }
        out.toString()
    }
}
