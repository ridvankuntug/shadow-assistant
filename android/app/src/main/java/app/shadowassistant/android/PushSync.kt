package app.shadowassistant.android

import org.json.JSONException
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64

/**
 * Registers this phone for push notifications (T60, docs/02 "Push notifications") over the Core's
 * `/device/push`, with the device token. GET says how to reach Firebase and which key the Core has; a
 * new FCM token and message key go up only when that is not this phone's current one.
 *
 * The decisions without Android; [PushWorker] runs it.
 */
class PushSync(
    private val store: PushStore,
    /** One request to `/device/push`; [body] null = GET. Null = no answer. */
    private val http: (body: String?) -> CoreHttp.Answer?,
    /** Starts Firebase with these values; false = it already runs with others (they count from the next start). */
    private val startFirebase: (FirebaseValues) -> Boolean,
    /** The app's FCM token; [renew] = a new one instead of the current. Null = none to get now. */
    private val fcmToken: (renew: Boolean) -> String?,
    private val random: (Int) -> ByteArray = { n -> ByteArray(n).also(SecureRandom()::nextBytes) },
) {
    enum class Result { DONE, RETRY, GIVE_UP }

    /** One at a time in the process: WorkManager lets a replaced job finish next to the new one. */
    fun run(): Result = synchronized(LOCK) { sync() }

    private fun sync(): Result {
        val got = http(null)
        // An older Core, or one without push notifications: nothing to do.
        if (got?.code == 404) return Result.DONE
        if (got == null || got.code != 200) return failed(got?.code)
        val answer = try {
            JSONObject(got.body)
        } catch (_: JSONException) {
            return Result.GIVE_UP
        }
        val firebase = FirebaseValues.from(answer.optJSONObject("firebase")) ?: return Result.GIVE_UP
        if (store.firebase() != firebase) store.saveFirebase(firebase)
        if (!startFirebase(firebase)) return Result.DONE

        val coreKeyId = if (answer.isNull("keyId")) null else answer.optString("keyId")
        val current = store.registration()
        // The Core had this phone and has it no more: FCM refused the token, or this is another Core. A new
        // token ends what the old one could still receive.
        val token = fcmToken(coreKeyId == null && current?.confirmed == true) ?: return Result.RETRY
        if (current != null && current.keyId == coreKeyId && current.token == token) {
            if (!current.confirmed) store.saveRegistration(current.copy(confirmed = true)) // only the answer was lost
            return Result.DONE
        }
        // Kept before it is sent: whatever the Core takes, this phone can read. A retry sends the same one.
        val next = current?.takeIf { !it.confirmed && it.token == token }
            ?: PushRegistration(token, keyId = base64(random(KEY_ID_BYTES)), key = base64(random(KEY_BYTES)), confirmed = false)
        if (!store.saveRegistration(next)) return Result.GIVE_UP
        val body = JSONObject().put("token", next.token).put("keyId", next.keyId).put("key", next.key)
        val put = http(body.toString())
        if (put == null || put.code !in 200..299) return failed(put?.code)
        store.saveRegistration(next.copy(confirmed = true))
        return Result.DONE
    }

    private fun failed(code: Int?): Result = if (code == null || code in 500..599) Result.RETRY else Result.GIVE_UP

    companion object {
        const val PATH = "/device/push"
        private val LOCK = Any()
        private const val KEY_BYTES = 32
        private const val KEY_ID_BYTES = 16

        private fun base64(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }
}
