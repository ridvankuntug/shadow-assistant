package app.shadowassistant.android

import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * One push notification (T60, docs/02 "Push notifications"), as the Core sealed it: Google only
 * carries it. The counterpart is core/src/push/seal.ts.
 */
data class PushMessage(
    val id: String,
    val sentAt: Long,
    /** What a tap opens: an inbox item's id, or [TURN_PREFIX] and a turn id for an answer. */
    val item: String,
    val title: String,
    val body: String,
    val urgent: Boolean,
    /** The page had a connection when the Core sent this: in front, it shows the content itself. */
    val connected: Boolean,
) {
    /** Old enough to be a replay (FCM drops an undelivered message after 12 h), or from the future. */
    fun fresh(nowMs: Long): Boolean = sentAt in (nowMs - MAX_AGE_MS)..(nowMs + MAX_SKEW_MS)

    companion object {
        const val TURN_PREFIX = "turn:"
        const val MAX_AGE_MS = 13 * 60 * 60 * 1000L
        const val MAX_SKEW_MS = 10 * 60 * 1000L
        private const val VERSION = "1"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128

        /**
         * Opens the `data` of an FCM message with this phone's key; null when it was sealed for another
         * registration, was changed on the way or is no push of this version.
         */
        fun open(data: Map<String, String>, registration: PushRegistration): PushMessage? {
            if (data["v"] != VERSION) return null
            return try {
                val sealed = Base64.getUrlDecoder().decode(data["d"] ?: return null)
                if (sealed.size < IV_BYTES + TAG_BITS / 8) return null
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                val key = SecretKeySpec(Base64.getUrlDecoder().decode(registration.key), "AES")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
                cipher.updateAAD("shadow-push:v1:${registration.keyId}".toByteArray())
                val json = JSONObject(String(cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES), Charsets.UTF_8))
                PushMessage(
                    id = json.getString("id"),
                    sentAt = json.getLong("sentAt"),
                    item = Notifier.validItemId(json.getString("item")) ?: return null,
                    title = json.getString("title"),
                    body = json.getString("body"),
                    urgent = json.getBoolean("urgent"),
                    connected = json.getBoolean("connected"),
                )
            } catch (_: GeneralSecurityException) {
                null
            } catch (_: IllegalArgumentException) {
                null // bad base64 or key
            } catch (_: JSONException) {
                null
            }
        }
    }
}

/**
 * The same thing can reach the phone twice: as a push and through the page's own connection. The first
 * one is shown. An answer ([PushMessage.TURN_PREFIX]) is shown once; any other item again when its text
 * changed or [WINDOW_MS] has passed, since an alert may be raised again. Kept in memory: the page ends
 * with the process.
 */
class ShownNotices(private val now: () -> Long) {
    private data class Shown(val title: String, val body: String, val at: Long)

    private val shown = object : LinkedHashMap<String, Shown>() {
        override fun removeEldestEntry(eldest: Map.Entry<String, Shown>) = size > MAX
    }

    /** Whether to show it; then it counts as shown. */
    @Synchronized
    fun first(item: String, title: String, body: String): Boolean {
        val before = shown[item]
        val at = now()
        if (before != null) {
            if (item.startsWith(PushMessage.TURN_PREFIX)) return false
            if (before.title == title && before.body == body && at - before.at in 0 until WINDOW_MS) return false
        }
        shown[item] = Shown(title, body, at)
        return true
    }

    companion object {
        const val WINDOW_MS = 2 * 60 * 1000L
        private const val MAX = 200
    }
}
