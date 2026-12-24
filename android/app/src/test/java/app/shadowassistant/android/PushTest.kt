package app.shadowassistant.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import javax.crypto.KeyGenerator

/** T60: opening the Core's push messages, showing each thing once, and registering at the Core. All values are invented. */
class PushTest {
    private class MapStore : KeyValueStore {
        val map = HashMap<String, String>()
        override fun get(key: String) = map[key]
        override fun put(key: String, value: String) {
            map[key] = value
        }
        override fun remove(key: String) {
            map.remove(key)
        }
    }

    private val raw = MapStore()
    private val deviceKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val store = PushStore(raw, AesGcmTokenCipher({ deviceKey }, PushStore.REGISTRATION_KEY.toByteArray())) {}

    // --- messages -------------------------------------------------------------

    /** Bytes 0..31, as in core/test/push.test.ts. */
    private val registration = PushRegistration(
        token = "fcm-token-1",
        keyId = "key-id-0123456789",
        key = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { it.toByte() }),
        confirmed = true,
    )

    /** Written by the Core's sealPush (core/src/push/seal.ts) with that key. */
    private val sealed = "dxbVNiXTofAe2DITXpfE_oE30avuY36oEuKxiCan2koYog9bsji4ftG_Zxr0Mu-XwCDUc20bKhOLMer-9k2T38MHoHCtveeubUmcpH4LPhcUKbtHIX2Jhdex5NlcQNNl6jMKmpXZfoWsiB1LNa-hXWx0hfDOWdUfst5sR48rMYOw8be7xzP6hlK-MOsbF668brHPwxjIgR6_aRBN4v7tuSuILuZVudbmAO75iNcZkPs-SaIih7YUAATbki39UIW48WkAfiYoIlzsEX-OQ_ujWfTiOjiZx-vBZxjCJqPgDuA2OorkvIvkZQCmHkRbSiQ0z1ehnOzI-UyR3_nXEQkVWuy_N3bgeQYVSUYi3o_DCQ0jWrGI95A5U-QLe7A8bDfbqe4_3lAaWIlLFZ0jqY4NN-ztadQPILC_ACUV1PaEGtKdbYqMJXF1Ik67HqzuAoS0tcHswIoI5I38RxrfJ6LNY_u2XbllYcyYBhDEtZz3TjL6spmKhccilr-Wpci98GTWFEps4MMxJnYiP_2rYOKNOYH1WoRQczgTTtJq7Do456d7tdLb3W3-IzChDuNkzp_8eL1hpprVHPZO0rL0W3GVoinbxUz5zfDrjaHmprurLO9WMhlAnz30vDWwMTq5pApBXCmfac_QoAUQVr67eVeTutpDZmM9LwtBHTY1CSH7fKEwNj-z6vmE3F9Fe6erKYqbgANb0IprGjgxVcv6"
    private val sentAt = 1_800_000_000_000L

    @Test
    fun opensWhatTheCoreSealed() {
        val m = PushMessage.open(mapOf("v" to "1", "d" to sealed), registration)
        assertEquals(PushMessage("m1", sentAt, "n-0123456789abcdef", "Kapı açık", "Örnek: ş 😀", urgent = true, connected = false), m)
    }

    @Test
    fun refusesOtherKeysChangesAndVersions() {
        val data = mapOf("v" to "1", "d" to sealed)
        val otherKey = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32))
        assertNull(PushMessage.open(data, registration.copy(key = otherKey)))
        assertNull(PushMessage.open(data, registration.copy(keyId = "another-key-id-00")))
        assertNull(PushMessage.open(data + ("d" to sealed.replaceRange(40, 41, if (sealed[40] == 'A') "B" else "A")), registration))
        for (bad in listOf(emptyMap(), mapOf("v" to "2", "d" to sealed), mapOf("v" to "1"), mapOf("v" to "1", "d" to "%%"), mapOf("v" to "1", "d" to "AAAA"))) {
            assertNull(PushMessage.open(bad, registration))
        }
    }

    @Test
    fun aMessageCountsOnceAndNotWhenItIsOld() {
        val m = PushMessage("m1", sentAt, "n-1", "a", "b", urgent = false, connected = false)
        assertTrue(m.fresh(sentAt))
        assertTrue(m.fresh(sentAt + 12 * 3_600_000L))
        assertFalse(m.fresh(sentAt + PushMessage.MAX_AGE_MS + 1))
        assertFalse(m.fresh(sentAt - PushMessage.MAX_SKEW_MS - 1))

        assertTrue(store.firstTime("m1", sentAt, sentAt))
        assertTrue(store.firstTime("m2", sentAt, sentAt))
        // Still known while the message would pass as fresh.
        assertFalse(store.firstTime("m1", sentAt, sentAt + PushMessage.MAX_AGE_MS))
        store.firstTime("m3", sentAt + PushMessage.MAX_AGE_MS + 1, sentAt + PushMessage.MAX_AGE_MS + 1)
        assertFalse(raw.map.values.any { it.contains("m1") })
    }

    // --- once on the screen ---------------------------------------------------

    @Test
    fun theSameThingIsShownOnceHoweverItArrives() {
        var now = 0L
        val shown = ShownNotices { now }
        assertTrue(shown.first("n-1", "Kapı", "açık"))
        assertFalse(shown.first("n-1", "Kapı", "açık"))
        assertTrue("a new text", shown.first("n-1", "Kapı", "hâlâ açık"))
        assertTrue(shown.first("n-2", "Kapı", "açık"))
        now += ShownNotices.WINDOW_MS
        assertTrue("raised again later", shown.first("n-1", "Kapı", "hâlâ açık"))
        assertTrue(shown.first("turn:t1", "Yanıt hazır", "Hava güneşli."))
        now += 24 * 3_600_000L
        assertFalse("an answer never twice", shown.first("turn:t1", "Yanıt hazır, geçmişe bak", ""))
    }

    // --- registration ---------------------------------------------------------

    private val firebase = FirebaseValues("app-1", "example-key", "example-project", "123")

    /** A Core with [keyId] on record; `down`: answers nothing. */
    private inner class FakeCore(var keyId: String? = null, var code: Int = 200, var down: Boolean = false) {
        val posts = ArrayList<JSONObject>()
        var loseAnswer = false

        fun http(body: String?): CoreHttp.Answer? {
            if (down) return null
            if (code != 200) return CoreHttp.Answer(code, "")
            if (body == null) {
                return CoreHttp.Answer(200, JSONObject().put("firebase", firebase.toJson()).put("keyId", keyId ?: JSONObject.NULL).toString())
            }
            posts += JSONObject(body)
            keyId = posts.last().getString("keyId")
            return if (loseAnswer) null else CoreHttp.Answer(204, "")
        }
    }

    private var fcm: String? = "fcm-token-1"
    private val renewed = ArrayList<Boolean>()

    private fun sync(core: FakeCore, start: (FirebaseValues) -> Boolean = { true }) = PushSync(store, core::http, start, { renew ->
        renewed += renew
        if (renew) fcm = "$fcm-new"
        fcm
    }).run()

    @Test
    fun registersOnceAndOnlyStoresTheKeyEncrypted() {
        val core = FakeCore()
        assertEquals(PushSync.Result.DONE, sync(core))
        assertEquals(PushSync.Result.DONE, sync(core))
        assertEquals(1, core.posts.size)
        val r = store.registration()!!
        assertTrue(r.confirmed)
        assertEquals(listOf(r.token, r.keyId, r.key), listOf("token", "keyId", "key").map(core.posts[0]::getString))
        assertEquals(32, Base64.getUrlDecoder().decode(r.key).size)
        assertEquals(firebase, store.firebase())
        assertFalse(raw.map.values.any { it.contains(r.key) || it.contains(r.token) })
        assertFalse(r.toString().contains(r.key))
        assertEquals(listOf(false, false), renewed)
    }

    @Test
    fun aNewFcmTokenGoesUpWithANewKey() {
        val core = FakeCore()
        sync(core)
        val key = store.registration()!!.key
        fcm = "fcm-token-2"
        sync(core)
        assertEquals("fcm-token-2", core.posts[1].getString("token"))
        assertNotEquals(key, store.registration()!!.key)
    }

    @Test
    fun aCoreThatForgotThisPhoneGetsANewToken() {
        val core = FakeCore()
        sync(core)
        core.keyId = null
        sync(core)
        assertEquals(listOf(false, true), renewed)
        assertEquals("fcm-token-1-new", core.posts[1].getString("token"))
    }

    @Test
    fun aLostAnswerKeepsTheKeyTheCoreTook() {
        val core = FakeCore().apply { loseAnswer = true }
        assertEquals(PushSync.Result.RETRY, sync(core))
        val r = store.registration()!!
        assertFalse(r.confirmed)
        assertEquals(PushSync.Result.DONE, sync(core))
        assertEquals(1, core.posts.size)
        assertEquals(r.copy(confirmed = true), store.registration())
        // Not taken at all: the retry sends the same one.
        core.keyId = null
        store.saveRegistration(r)
        core.loseAnswer = false
        sync(core)
        assertEquals(r.key, core.posts[1].getString("key"))
        assertFalse(renewed.contains(true))
    }

    @Test
    fun anOlderCoreIsQuietAndErrorsAreBounded() {
        assertEquals(PushSync.Result.DONE, sync(FakeCore(code = 404)))
        assertEquals(PushSync.Result.GIVE_UP, sync(FakeCore(code = 401)))
        assertEquals(PushSync.Result.RETRY, sync(FakeCore(code = 503)))
        assertEquals(PushSync.Result.RETRY, sync(FakeCore(down = true)))
        assertNull(store.firebase())
        fcm = null
        assertEquals(PushSync.Result.RETRY, sync(FakeCore()))
        assertNull(store.registration())
        // Firebase already runs with other values: kept for the next start of the process.
        val other = FakeCore()
        assertEquals(PushSync.Result.DONE, sync(other) { false })
        assertEquals(firebase, store.firebase())
        assertEquals(0, other.posts.size)
    }

    @Test
    fun aRegistrationThatCannotBeReadCountsAsNone() {
        store.saveRegistration(registration)
        assertEquals(registration, store.registration())
        raw.map[PushStore.REGISTRATION_KEY] = "v1:AAAA:AAAA"
        assertNull(store.registration())
        assertNull(FirebaseValues.from(JSONObject().put("apiKey", "x")))
    }
}
