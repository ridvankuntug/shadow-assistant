package app.shadowassistant.android

import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * The Core's proof that it knows the device token (T104, docs/22), asked before anything goes to a plain address: on
 * a foreign Wi-Fi somebody else may own that private IP. The token itself is not in the question.
 */
class CoreProof(
    private val token: String,
    /** 32 bytes as hex, new for every question: an old answer must not fit. */
    private val nonce: String = ByteArray(32).also(SecureRandom()::nextBytes).hex(),
) {
    enum class Verdict { PROVEN, WRONG_TOKEN, NOT_THE_CORE }

    fun request(): String = JSONObject().put("nonce", nonce).put("mac", mac("phone").hex()).toString()

    fun verdict(answer: HttpAnswer): Verdict {
        val body = CoreHealth.jsonOrNull(answer.body)?.takeIf { it.optString("service") == "core" } ?: return Verdict.NOT_THE_CORE
        return when {
            answer.status == 401 -> Verdict.WRONG_TOKEN
            answer.status == 200 && MessageDigest.isEqual(mac("core").hex().toByteArray(), body.optString("mac").toByteArray()) -> Verdict.PROVEN
            else -> Verdict.NOT_THE_CORE
        }
    }

    /** The side is part of the signed text, so our own MAC sent back is not an answer. */
    private fun mac(side: String): ByteArray {
        val key = MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8))
        return Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, algorithm))
            doFinal("shadow-prove-1 $side\n$nonce".toByteArray(Charsets.UTF_8))
        }
    }

    companion object {
        const val PATH = "/device/prove"

        private fun ByteArray.hex(): String = joinToString("") { "%02x".format(Locale.ROOT, it) }
    }
}
