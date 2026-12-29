package app.shadowassistant.android

import org.json.JSONException
import org.json.JSONObject

/**
 * Where the sync of one type stands (docs/21 D5).
 *
 * @property token Health Connect's change token: everything after it is still to send.
 * @property tokenAt when it was given; Health Connect forgets it after 30 days.
 * @property cursor the back-fill goes on below this start time ([OPEN] = nothing read yet); null = done.
 * @property history the permission for old data was there when the back-fill began.
 * @property daysFrom earliest day whose aggregate is still to send for changes the Core already has.
 */
data class HealthTypeState(
    val token: String,
    val tokenAt: Long,
    val cursor: Long?,
    val history: Boolean,
    val daysFrom: Long? = null,
) {
    companion object {
        /** The first slice has no end, so records planned for the future are in it. */
        const val OPEN = Long.MAX_VALUE
    }
}

/** The sync's memory between runs, written at once ([SharedPrefsStore] commits). No health value is in it. */
class HealthStore(private val store: KeyValueStore) {
    /** The Core's data folder the state belongs to; another one starts from the beginning. */
    val epoch: String? get() = store.get(EPOCH)
    val lastOk: Long? get() = store.get(LAST_OK)?.toLongOrNull()
    val error: String? get() = store.get(ERROR)

    /** The epoch last: cut in between, the next run resets again. */
    fun reset(epoch: String) {
        for (type in HealthTypes.ALL) store.remove(TYPE + type.id)
        store.put(EPOCH, epoch)
    }

    fun type(id: String): HealthTypeState? {
        val o = try {
            JSONObject(store.get(TYPE + id) ?: return null)
        } catch (_: JSONException) {
            return null
        }
        val token = o.optString("token").ifEmpty { return null }
        fun time(key: String) = if (o.has(key)) o.optLong(key) else null
        return HealthTypeState(token, o.optLong("tokenAt"), time("cursor"), o.optBoolean("history"), time("daysFrom"))
    }

    fun save(id: String, s: HealthTypeState) {
        val o = JSONObject().put("token", s.token).put("tokenAt", s.tokenAt).put("history", s.history)
        // put() with null leaves the key out.
        o.put("cursor", s.cursor).put("daysFrom", s.daysFrom)
        store.put(TYPE + id, o.toString())
    }

    fun finished(at: Long, error: String?) {
        store.put(LAST_OK, at.toString())
        if (error == null) store.remove(ERROR) else store.put(ERROR, error)
    }

    fun failed(error: String) = store.put(ERROR, error)

    private companion object {
        const val EPOCH = "epoch"
        const val LAST_OK = "lastOk"
        const val ERROR = "error"
        const val TYPE = "type."
    }
}
