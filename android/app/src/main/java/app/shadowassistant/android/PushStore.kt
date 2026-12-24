package app.shadowassistant.android

import org.json.JSONException
import org.json.JSONObject

/** Firebase's client values (T60). Not secret, but not in this public repository either: the Core hands them out. */
data class FirebaseValues(val applicationId: String, val apiKey: String, val projectId: String, val senderId: String) {
    fun toJson(): JSONObject = JSONObject()
        .put("applicationId", applicationId)
        .put("apiKey", apiKey)
        .put("projectId", projectId)
        .put("senderId", senderId)

    companion object {
        /** Null when a value is missing or blank. */
        fun from(o: JSONObject?): FirebaseValues? {
            val v = listOf("applicationId", "apiKey", "projectId", "senderId").map { o?.optString(it).orEmpty() }
            return if (v.any { it.isBlank() }) null else FirebaseValues(v[0], v[1], v[2], v[3])
        }
    }
}

/**
 * This phone's registration: the FCM token and the message key ([key]: 32 bytes, base64url, made here
 * and known to the Core only). [confirmed]: the Core has it.
 */
data class PushRegistration(val token: String, val keyId: String, val key: String, val confirmed: Boolean) {
    override fun toString() = "PushRegistration(confirmed=$confirmed)"
}

/**
 * What push notifications keep on the phone (T60), in the store the page cannot read. The registration
 * is encrypted with the app's Android Keystore key, as the device token is. [log] gets no value.
 */
class PushStore(private val store: KeyValueStore, private val cipher: TokenCipher, private val log: (String) -> Unit) {
    fun firebase(): FirebaseValues? = FirebaseValues.from(store.get(FIREBASE_KEY)?.let(::parse))

    fun saveFirebase(values: FirebaseValues) = store.put(FIREBASE_KEY, values.toJson().toString())

    /** Null when there is none or it can no longer be decrypted: the phone then registers again. */
    fun registration(): PushRegistration? {
        val o = store.get(REGISTRATION_KEY)?.let(cipher::decrypt)?.let(::parse) ?: return null
        val r = PushRegistration(o.optString("token"), o.optString("keyId"), o.optString("key"), o.optBoolean("confirmed"))
        return r.takeIf { it.token.isNotEmpty() && it.keyId.isNotEmpty() && it.key.isNotEmpty() }
    }

    /** False when it could not be encrypted; it is never stored in plain text. */
    fun saveRegistration(r: PushRegistration): Boolean = try {
        val o = JSONObject().put("token", r.token).put("keyId", r.keyId).put("key", r.key).put("confirmed", r.confirmed)
        store.put(REGISTRATION_KEY, cipher.encrypt(o.toString()))
        true
    } catch (e: Exception) {
        log("push: registration could not be encrypted (${e.javaClass.simpleName})")
        false
    }

    private fun parse(json: String): JSONObject? = try {
        JSONObject(json)
    } catch (_: JSONException) {
        null
    }

    companion object {
        /** Binds the encrypted registration to its purpose (as the token's own). */
        const val REGISTRATION_KEY = "pushRegistration"
        private const val FIREBASE_KEY = "pushFirebase"
    }
}
