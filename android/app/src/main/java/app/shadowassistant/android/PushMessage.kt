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
    val sentAt: Long,
    /** What a tap opens: an inbox item's id, or [TURN_PREFIX] and a turn id for an answer. */
    val item: String,
    /** Which raise of [item] this is ([ShownItems]). */
    val raise: Int,
    val title: String,
    val body: String,
    val urgent: Boolean,
) {
    /** Old enough to be a replay (FCM drops an undelivered message after 12 h), or from the future. */
    fun fresh(nowMs: Long): Boolean = sentAt in (nowMs - MAX_AGE_MS)..(nowMs + MAX_SKEW_MS)

    companion object {
        const val TURN_PREFIX = "turn:"
        const val MAX_AGE_MS = 13 * 60 * 60 * 1000L
        const val MAX_SKEW_MS = 10 * 60 * 1000L

        /**
         * Opens the `data` of an FCM message with this phone's key; null when it was sealed for another
         * registration, was changed on the way or is no push of this version.
         */
        fun open(data: Map<String, String>, registration: PushRegistration): PushMessage? {
            val json = PushSeal.open("1", data, registration) ?: return null
            return try {
                PushMessage(
                    sentAt = json.getLong("sentAt"),
                    item = Notifier.validItemId(json.getString("item")) ?: return null,
                    raise = json.getInt("raise"),
                    title = json.getString("title"),
                    body = json.getString("body"),
                    urgent = json.getBoolean("urgent"),
                )
            } catch (_: JSONException) {
                null
            }
        }
    }
}

/** The notification of [item] is over, up to this [raise] of it ([PushMessage.item], [PushMessage.raise]). */
data class ClearedItem(val item: String, val raise: Int)

/**
 * The Core's silent message that items were resolved or deleted (T97.2): their notifications go. Apps before
 * it ignore it by its version. No time inside: a replayed one takes away only what is gone anyway.
 */
data class PushClear(val items: List<ClearedItem>) {
    companion object {
        /** As [PushMessage.open]; an entry that is no item is left out. */
        fun open(data: Map<String, String>, registration: PushRegistration): PushClear? {
            val json = PushSeal.open("2", data, registration) ?: return null
            return try {
                val list = json.getJSONArray("clear")
                PushClear(
                    (0 until list.length()).mapNotNull { i ->
                        val entry = list.getJSONArray(i)
                        Notifier.validItemId(entry.getString(0))?.let { ClearedItem(it, entry.getInt(1)) }
                    },
                )
            } catch (_: JSONException) {
                null
            }
        }
    }
}

/** Opens what core/src/push/seal.ts sealed. */
private object PushSeal {
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    fun open(version: String, data: Map<String, String>, registration: PushRegistration): JSONObject? {
        if (data["v"] != version) return null
        return try {
            val sealed = Base64.getUrlDecoder().decode(data["d"] ?: return null)
            if (sealed.size < IV_BYTES + TAG_BITS / 8) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            val key = SecretKeySpec(Base64.getUrlDecoder().decode(registration.key), "AES")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
            cipher.updateAAD("shadow-push:v$version:${registration.keyId}".toByteArray())
            JSONObject(String(cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES), Charsets.UTF_8))
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: IllegalArgumentException) {
            null // bad base64 or key
        } catch (_: JSONException) {
            null
        }
    }
}

/**
 * What this phone already has, by item and raise: the same thing can arrive as a push and through the
 * page's own connection, in either order and hours apart. Whoever takes it first shows it; a raise not
 * newer than the last one taken is not news (that also covers a replayed push). On disk, since both the
 * app and the push service may be started anew in between.
 *
 * An item the Core says is over ([clear], T97.2) counts as taken up to that raise, so a push of it that comes
 * later is not shown; a newer raise of it is news again.
 */
class ShownItems(private val store: KeyValueStore) {
    /** True = nobody had [raise] of [item] yet; from now on it is taken. */
    fun take(item: String, raise: Int, nowMs: Long): Boolean = synchronized(LOCK) {
        val all = load()
        val before = all.optJSONObject(item)
        if (before != null && before.optInt("raise") >= raise) return@synchronized false
        all.put(item, JSONObject().put("raise", raise).put("at", nowMs))
        save(all, nowMs)
        true
    }

    /** Takes [items] as over; [cancel] removes the notification of each that was not raised again since. */
    fun clear(items: List<ClearedItem>, nowMs: Long, cancel: (item: String) -> Unit): Unit = synchronized(LOCK) {
        val all = load()
        val over = items.filter { (all.optJSONObject(it.item)?.optInt("raise") ?: 0) <= it.raise }
        over.forEach { all.put(it.item, JSONObject().put("raise", it.raise).put("at", nowMs).put("over", true)) }
        save(all, nowMs)
        over.forEach { cancel(it.item) }
    }

    /** Runs [post] unless the item was cleared since it was taken: a clearing message may come in between. */
    fun show(item: String, post: () -> Unit): Unit = synchronized(LOCK) {
        if (load().optJSONObject(item)?.optBoolean("over") != true) post()
    }

    fun has(item: String, raise: Int): Boolean = synchronized(LOCK) { (load().optJSONObject(item)?.optInt("raise") ?: return false) >= raise }

    private fun save(all: JSONObject, nowMs: Long) {
        // The oldest go first, but none that a push still on its way could repeat.
        val over = all.length() - MAX
        if (over > 0) {
            all.keys().asSequence().map { it to all.getJSONObject(it).optLong("at") }.toList()
                .filter { (_, at) -> at < nowMs - PushMessage.MAX_AGE_MS - PushMessage.MAX_SKEW_MS }
                .sortedBy { it.second }.take(over).forEach { all.remove(it.first) }
        }
        store.put(KEY, all.toString())
    }

    private fun load(): JSONObject = try {
        JSONObject(store.get(KEY) ?: "{}")
    } catch (_: JSONException) {
        JSONObject()
    }

    companion object {
        const val MAX = 500
        private const val KEY = "itemsShown"
        private val LOCK = Any()
    }
}

/**
 * Whether the page took a push's item itself. The activity in front is not enough: its connection may be
 * dead, or the item still on its way. So the push waits a moment for the page to say it has the item, and
 * is shown if it does not, or as soon as the app is left.
 */
fun pageTakes(inFront: () -> Boolean, taken: () -> Boolean, sleep: (Long) -> Unit): Boolean {
    repeat(PAGE_WAIT_STEPS) {
        if (taken()) return true
        if (!inFront()) return false
        sleep(PAGE_WAIT_STEP_MS)
    }
    return taken()
}

const val PAGE_WAIT_STEP_MS = 100L
const val PAGE_WAIT_STEPS = 30
