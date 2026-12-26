package app.shadowassistant.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.KeyGenerator
import kotlin.concurrent.thread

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
    private val sealed = "30nwubQkyhKyMlcIP5QlVR8eGUoNpQCQ6mCnCW5x9gV98lGm07F5lvDCr2a4mkwTcLTmdmsZXGLhcbFmQ7Z3sFAzWjrQEs9NLaXW7N6D50R0v9U1ZK-OLKasdv1re1GwomdK9BDxryAliSAHRmnWJupRC8n4aNykF490-fsUma1iGeE07gmU6aFLFYoVFXg_ObeeuuylCpClAtWyAQa3cmjIw0F54dWybhNB6A-_1tr-lAEk7kS76D_f3uMQiXnqVJrnjiW3xsP8Hh2URlvYUr_puSyCX2nwdlkRU6WYi9y2KH0bCMK97LnBe1az2OhBWzw7GvoD5lRvVw_1tJFgR2KMzjZDsC0xS0G2TEm1vb9VbQP5GEOgO_2Q7oYrJZamBkF8GNnrhvd91EJmZXeRhFJMGHV5Kay28br6dpls345X_vxwJONUU1G2S6pEP9nL9G4-7-VHGMyCWY2cLOHlY9hYdZVuc6GcMjzYGV7F0u9wSz7qm38i9uhGBJ5QaLLYAExTZUI6rJ9CtVWFl7TFZIEGZwBQysfDEc3HNv_WBbrwSRaRC1P4TLPHb7OFcqfTMap9jQIADk8vgQBTB7xI2B_yIAdyUPx0wnmP9xkGVrCj8Y7mAUFufS-dYd5LtCmiCVz4W3X1ni8FDLWuTpaU60QKTMIHXOAPKaS_n9DRn5Q7Jagfrg7z1K6GcuJzYeA5iAGAv7D4wB5eXziM"
    private val sentAt = 1_800_000_000_000L

    @Test
    fun opensWhatTheCoreSealed() {
        val m = PushMessage.open(mapOf("v" to "1", "d" to sealed), registration)
        assertEquals(PushMessage(sentAt, "n-0123456789abcdef", 3, "Kapı açık", "Örnek: ş 😀", urgent = true), m)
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

    /** Written by the Core's sealClear as [sealed]; it clears two items, up to raise 3 and raise 1. */
    private val sealedClear = "6bKtPjPutkPCgyEDtm2VQuPQ-97lBr5Gjv1TmVyaN1JwL04nZQD14F_yjPFWIXUsVRcsq79bgLhx8o53mWYG0XMCaXmdkD_t_SngyiT7l2_3JtFJ6bfH3XziyWbmoo1CYwXvJ0pCPT32uk7kQCTY9OTGYfqzZyKy-jNIWb170qocmUkuVCOIGlL5T6q4wMC3SbL4hr5Dk93tUIZ3E3_XuPy1eZ0p2oZrVXMf3agnxtIv2FXR1vy_XD-yLR-rMxvbsYGLDyb6lcO9zRf1P9XuwEYgTg4457slB2qUu_918Hj1SGb6GTAsgf1IVDqgGlfDP2Bk-raWkPCa3GpP-u6wglrPndp5BRIRw_5o0OH6aH-7aiMtYnvS46vX5Sob8W_DMim4gjek6Uy37uPdK1ylVRUQvD7YmGWFfI20wzTE1ZPxuYzt5dTeCaSzGoePkCsUSKhnhSHnpC1jvmotkJcnw9ihnS3VC14PuYllgV9vLYT1fkHMbbdIGconirapsbf6BC3VYOmmr_ga2ygh6Lv644nrr1zWtzHe7F2ujdTfUmh2MK157OvOl_y-kZCk9t7OQfab-eftP_weHrnUzpy0p6G1A6taMWg2gzZb4BIJerhUivdfAQzXL5rRmGlCLiDpcfb6Y-EuvqAI8Wo_VbqdpWvDBdFTCDb2Sw6Pquprnbnlz1d7m7t5_98RpXU7l-UnTlGVUzETqw5e8NAy"

    @Test
    fun opensAClearingMessageAndTellsTheTwoKindsApart() {
        val clear = mapOf("v" to "2", "d" to sealedClear)
        assertEquals(PushClear(listOf(ClearedItem("n-0123456789abcdef", 3), ClearedItem("turn:t1", 1))), PushClear.open(clear, registration))
        assertNull("what an app before T97.2 does with it", PushMessage.open(clear, registration))
        assertNull("passed off as a notification", PushMessage.open(clear + ("v" to "1"), registration))
        assertNull(PushClear.open(mapOf("v" to "1", "d" to sealed), registration))
        assertNull(PushClear.open(mapOf("v" to "2", "d" to sealed), registration))
        assertNull(PushClear.open(clear, registration.copy(keyId = "another-key-id-00")))
        assertNull(PushClear.open(mapOf("v" to "2"), registration))
    }

    @Test
    fun anOldMessageOrOneFromTheFutureIsRefused() {
        val m = PushMessage(sentAt, "n-1", 1, "a", "b", urgent = false)
        assertTrue(m.fresh(sentAt))
        assertTrue(m.fresh(sentAt + 12 * 3_600_000L))
        assertFalse(m.fresh(sentAt + PushMessage.MAX_AGE_MS + 1))
        assertFalse(m.fresh(sentAt - PushMessage.MAX_SKEW_MS - 1))
    }

    // --- once on the phone ----------------------------------------------------

    @Test
    fun eachRaiseIsTakenOnceAlsoAfterARestartAndALateCopy() {
        assertTrue(ShownItems(raw).take("n-1", 1, sentAt))
        assertFalse("another process, much later", ShownItems(raw).take("n-1", 1, sentAt + 24 * 3_600_000L))
        assertFalse(ShownItems(raw).has("n-1", 2))
        assertTrue("raised again", ShownItems(raw).take("n-1", 2, sentAt))
        assertFalse("a late copy of the first raise", ShownItems(raw).take("n-1", 1, sentAt))
        assertTrue(ShownItems(raw).has("n-1", 1))
        assertTrue(ShownItems(raw).take("turn:t1", 1, sentAt))
        raw.map.replaceAll { _, _ -> "{broken" }
        assertTrue(ShownItems(raw).take("n-1", 1, sentAt))
    }

    /** The notifications on the screen, as [Notifier] keeps them. */
    private val screen = LinkedHashSet<String>()

    private fun push(item: String, raise: Int, nowMs: Long = sentAt) {
        if (ShownItems(raw).take(item, raise, nowMs)) ShownItems(raw).show(item) { screen += item }
    }

    private fun clear(vararg items: ClearedItem, nowMs: Long = sentAt) = ShownItems(raw).clear(items.toList(), nowMs) { screen -= it }

    @Test
    fun aClearedItemLeavesTheScreenAndItsLatePushIsNotShown() {
        push("n-1", 1)
        push("n-2", 1)
        clear(ClearedItem("n-1", 1), ClearedItem("n-3", 2))
        assertEquals(setOf("n-2"), screen)
        push("n-3", 2, sentAt + 12 * 3_600_000L) // overtaken by its own clearing message
        push("n-3", 1)
        push("n-1", 1)
        assertEquals(setOf("n-2"), screen)
        assertTrue("nor waits for the page", ShownItems(raw).has("n-3", 2))
    }

    @Test
    fun anItemRaisedAgainAfterItWasClearedIsShownAndAnOldClearDoesNotTakeItAway() {
        push("n-1", 1)
        clear(ClearedItem("n-1", 1))
        push("n-1", 2)
        assertEquals(setOf("n-1"), screen)
        clear(ClearedItem("n-1", 1)) // replayed, or late
        assertEquals(setOf("n-1"), screen)
        clear(ClearedItem("n-1", 2))
        assertEquals(emptySet<String>(), screen)
    }

    @Test
    fun aClearBetweenTakingAnItemAndShowingItWins() {
        val shown = ShownItems(raw)
        assertTrue(shown.take("n-1", 1, sentAt))
        clear(ClearedItem("n-1", 1))
        shown.show("n-1") { screen += "n-1" }
        assertEquals(emptySet<String>(), screen)
        shown.show("summary") { screen += "summary" } // never taken: the page's own
        assertEquals(setOf("summary"), screen)
    }

    @Test
    fun clearingTheWholeInboxKeepsTheRecordBoundedLater() {
        clear(*Array(ShownItems.MAX + 100) { ClearedItem("n-$it", 1) })
        assertFalse("still on its way maybe", ShownItems(raw).take("n-0", 1, sentAt + PushMessage.MAX_AGE_MS))
        assertTrue(ShownItems(raw).take("n-new", 1, sentAt + 24 * 3_600_000L))
        assertEquals(ShownItems.MAX, JSONObject(raw.map.values.single()).length())
    }

    @Test
    fun theRecordIsBoundedButForgetsNothingAPushCouldRepeat() {
        val shown = ShownItems(raw)
        repeat(ShownItems.MAX + 20) { assertTrue(shown.take("n-$it", 1, sentAt + it)) }
        assertFalse(shown.take("n-0", 1, sentAt + PushMessage.MAX_AGE_MS))
        val later = sentAt + 24 * 3_600_000L
        assertTrue(shown.take("n-new", 1, later))
        assertFalse(shown.has("n-0", 1))
        assertFalse(shown.has("n-20", 1))
        assertTrue(shown.has("n-21", 1))
        assertEquals(ShownItems.MAX, JSONObject(raw.map.values.single()).length())
    }

    @Test
    fun inFrontOnlyAnItemThePageReallyHasIsLeftToIt() {
        var slept = 0L
        val sleep = { ms: Long -> slept += ms }
        assertFalse("closed: at once", pageTakes({ false }, { false }, sleep))
        assertEquals(0L, slept)
        assertTrue("the page gets it a moment later", pageTakes({ true }, { slept >= 500 }, sleep))
        slept = 0
        assertFalse("a dead connection", pageTakes({ true }, { false }, sleep))
        assertEquals(PAGE_WAIT_STEP_MS * PAGE_WAIT_STEPS, slept)
        slept = 0
        assertFalse("left meanwhile", pageTakes({ slept < 300 }, { false }, sleep))
        assertEquals(300L, slept)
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

    /** onNewToken and onResume at the same moment; WorkManager does not stop the replaced job's thread. */
    @Test
    fun twoJobsAtOnceEndWithTheSameKeyOnBothSides() {
        val core = FakeCore()
        val inside = AtomicInteger()
        var overlap = false
        val http = { body: String? ->
            if (inside.incrementAndGet() > 1) overlap = true
            Thread.sleep(30)
            core.http(body).also { inside.decrementAndGet() }
        }
        val jobs = List(2) { thread { PushSync(store, http, { true }, { fcm }).run() } }
        jobs.forEach { it.join() }
        assertFalse(overlap)
        assertEquals(1, core.posts.size)
        assertEquals(core.keyId, store.registration()?.keyId)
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
