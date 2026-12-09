package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * T65.2: the old wake settings (wake-svc addresses, encrypted wake token) are deleted once,
 * silently. The file and the Keystore key are deleted whole ([AppStorage.forgetLegacyWake]);
 * here with fakes, a map standing in for the wake file.
 */
class LegacyWakeSettingsTest {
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

    private val secretToken = "wake-token_0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZabc"

    /** The wake file of an earlier version: both addresses, the migration marker, the encrypted token. */
    private val wakeFile = HashMap(
        mapOf(
            "wakeAddress" to "https://wake.example.test:8443",
            "wakeHomeAddress" to "http://10.0.0.5:8704",
            "wakeAddressesV2" to "1",
            "wakeToken" to "v1:aXY=:$secretToken",
        ),
    )
    private var keyPresent = true
    private val flags = MapStore()
    private val logs = mutableListOf<String>()
    private var fileDeletes = 0
    private var keyDeletes = 0
    private var fileFails = false
    private var keyFails = false

    private fun cleanup() = LegacyWakeSettings(
        flags = flags,
        deleteFile = {
            fileDeletes++
            if (fileFails) throw SecurityException("no")
            wakeFile.clear()
            true
        },
        deleteKey = {
            keyDeletes++
            if (keyFails) throw java.security.KeyStoreException("no")
            keyPresent = false
        },
        log = { logs += it },
    )

    @Test
    fun deletesTheAddressesTheTokenAndItsKeyOnce() {
        assertTrue(cleanup().forget())
        assertTrue(wakeFile.isEmpty())
        assertFalse(keyPresent)
        assertEquals("1", flags.get(LegacyWakeSettings.DONE_KEY))
        assertTrue(logs.isEmpty()) // silent when it works
        // Idempotent: later starts do nothing at all.
        assertTrue(cleanup().forget())
        assertTrue(cleanup().forget())
        assertEquals(1, fileDeletes)
        assertEquals(1, keyDeletes)
    }

    @Test
    fun nothingStoredIsFineToo() {
        wakeFile.clear()
        keyPresent = false
        assertTrue(cleanup().forget())
        assertEquals("1", flags.get(LegacyWakeSettings.DONE_KEY))
    }

    @Test
    fun aFailureIsRetriedAtTheNextStartAndNeverLogsAValue() {
        fileFails = true
        assertFalse(cleanup().forget())
        assertNull(flags.get(LegacyWakeSettings.DONE_KEY))
        assertEquals(0, keyDeletes) // the file goes first
        fileFails = false
        keyFails = true
        assertFalse(cleanup().forget())
        assertTrue(wakeFile.isEmpty())
        assertNull(flags.get(LegacyWakeSettings.DONE_KEY))
        keyFails = false
        assertTrue(cleanup().forget())
        assertFalse(keyPresent)
        assertEquals("1", flags.get(LegacyWakeSettings.DONE_KEY))
        assertEquals(2, logs.size)
        for (line in logs) {
            assertFalse(line, line.contains(secretToken))
            assertFalse(line, line.contains("wake.example.test") || line.contains("10.0.0.5"))
        }
    }

    @Test
    fun aFileThatStaysIsRetried() {
        val stays = LegacyWakeSettings(flags, deleteFile = { false }, deleteKey = { keyDeletes++ }, log = { logs += it })
        assertFalse(stays.forget())
        assertNull(flags.get(LegacyWakeSettings.DONE_KEY))
        assertEquals(0, keyDeletes)
        assertEquals(1, logs.size)
    }

    @Test
    fun theNamesAreTheOnesEarlierVersionsUsed() {
        // A rename here would leave the old file and key behind for good.
        assertEquals("shadow_wake", AppStorage.PREFS_WAKE)
        assertEquals("shadow.wakeToken.v1", AppStorage.WAKE_KEY_ALIAS)
        // Never the device token's file or key.
        assertTrue(AppStorage.PREFS_WAKE !in setOf(AppStorage.PREFS_PLAIN, AppStorage.PREFS_SECRET, AppStorage.PREFS_FLAGS))
        assertTrue(AppStorage.WAKE_KEY_ALIAS != AppStorage.KEY_ALIAS)
    }
}
