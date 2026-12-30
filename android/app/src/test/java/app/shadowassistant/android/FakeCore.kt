package app.shadowassistant.android

import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** The signature of docs/22, written apart from [CoreProof] so that a mistake there shows. */
fun proofMac(token: String, side: String, nonce: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(MessageDigest.getInstance("SHA-256").digest(token.toByteArray()), "HmacSHA256"))
    return mac.doFinal("shadow-prove-1 $side\n$nonce".toByteArray()).joinToString("") { "%02x".format(it) }
}

/** What stands at an address: a Core with [token]s; null = something that has only a Core's `/health` (also an older Core). */
class FakeCore(private vararg val tokens: String?, private val up: Boolean = true) : HealthHttp {
    val asked = mutableListOf<String>()
    val bodies = mutableListOf<String>()

    override fun getHealth(healthUrl: String): HttpAnswer {
        ask(healthUrl)
        return HttpAnswer(200, """{"status":"ok","service":"core","version":"0.1.0"}""")
    }

    override fun postProof(proveUrl: String, body: String): HttpAnswer {
        ask(proveUrl)
        bodies += body
        return answer(body, *tokens)
    }

    private fun ask(url: String) {
        asked += url
        if (!up) throw IOException("timeout")
    }

    companion object {
        fun answer(body: String, vararg tokens: String?): HttpAnswer {
            if (tokens.all { it == null }) return HttpAnswer(404, """{"error":"not_found"}""")
            val asked = JSONObject(body)
            val nonce = asked.getString("nonce")
            val token = tokens.filterNotNull().find { proofMac(it, "phone", nonce) == asked.getString("mac") }
                ?: return HttpAnswer(401, """{"error":"unauthorized","service":"core"}""")
            return HttpAnswer(200, """{"service":"core","mac":"${proofMac(token, "core", nonce)}"}""")
        }
    }
}
