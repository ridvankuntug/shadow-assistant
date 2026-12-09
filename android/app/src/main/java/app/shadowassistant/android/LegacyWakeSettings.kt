package app.shadowassistant.android

/**
 * T65.2: removes what the phone's own wake flow stored before the Core took waking over
 * (`pc_wake`, T65.1): the wake-svc home/away addresses and the encrypted wake token. They
 * lived only in their own SharedPreferences file ([AppStorage.PREFS_WAKE]: keys `wakeAddress`,
 * `wakeHomeAddress`, `wakeAddressesV2`, `wakeToken`) under their own Keystore key
 * ([AppStorage.WAKE_KEY_ALIAS]); nothing else uses either, so both are deleted whole. The
 * values are never read, so the token can never reach a log.
 *
 * Runs at every start and does its work once: [DONE_KEY] in the native flags is set only after
 * both deletions succeeded; a failure is retried at the next start. Both steps are idempotent
 * (a missing file or key counts as deleted). The file goes first: should the key's deletion
 * fail, no blob is left that it could open.
 */
class LegacyWakeSettings(
    private val flags: KeyValueStore,
    /** Deletes the wake SharedPreferences file; true when it is gone (also when it never existed). */
    private val deleteFile: () -> Boolean,
    /** Deletes the wake Keystore key; a missing key is not an error. Throws on failure. */
    private val deleteKey: () -> Unit,
    private val log: (String) -> Unit,
) {
    /** True when everything is gone (now or at an earlier start). */
    fun forget(): Boolean {
        if (flags.get(DONE_KEY) != null) return true
        val fileGone = try {
            deleteFile()
        } catch (e: Exception) {
            log("old wake settings could not be deleted (${e.javaClass.simpleName}); retried at the next start")
            return false
        }
        if (!fileGone) {
            log("old wake settings could not be deleted; retried at the next start")
            return false
        }
        try {
            deleteKey()
        } catch (e: Exception) {
            log("old wake key could not be deleted (${e.javaClass.simpleName}); retried at the next start")
            return false
        }
        flags.put(DONE_KEY, "1")
        return true
    }

    companion object {
        /** In the native flags ([AppStorage.flags]); present once the old wake settings are gone. */
        const val DONE_KEY = "legacyWakeSettingsRemoved"
    }
}
