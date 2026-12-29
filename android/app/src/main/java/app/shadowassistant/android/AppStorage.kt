package app.shadowassistant.android

import android.content.Context

/**
 * The app's stores, opened the same way by the activity and by background work
 * (the case battery worker reads the Core address and device token from here; no
 * second configuration place). SharedPreferences instances are per-process
 * singletons, so the activity and a worker share the same thread-safe objects.
 */
object AppStorage {
    internal const val PREFS_PLAIN = "shadow_storage"
    internal const val PREFS_SECRET = "shadow_secure"
    internal const val PREFS_FLAGS = "shadow_native"
    internal const val PREFS_HEALTH = "shadow_health"
    internal const val KEY_ALIAS = "shadow.deviceToken.v1"

    /** Before T65.2: the phone's own wake settings (file and Keystore key); only deleted now ([forgetLegacyWake]). */
    internal const val PREFS_WAKE = "shadow_wake"
    internal const val WAKE_KEY_ALIAS = "shadow.wakeToken.v1"

    /** Bridge storage (UI keys; the device token encrypted with the Keystore key). [log] never receives the token. */
    fun bridge(context: Context, log: (String) -> Unit): BridgeStorage {
        val app = context.applicationContext
        return BridgeStorage(
            plain = SharedPrefsStore(app.getSharedPreferences(PREFS_PLAIN, Context.MODE_PRIVATE)),
            secret = SharedPrefsStore(app.getSharedPreferences(PREFS_SECRET, Context.MODE_PRIVATE)),
            cipher = AesGcmTokenCipher({ AndroidKeystoreKey.getOrCreate(KEY_ALIAS) }, BridgeStorage.TOKEN_KEY.toByteArray()),
            log = log,
        )
    }

    /** What push notifications keep (T60), next to the device token and under the same Keystore key. */
    fun push(context: Context, log: (String) -> Unit): PushStore = PushStore(
        SharedPrefsStore(context.applicationContext.getSharedPreferences(PREFS_SECRET, Context.MODE_PRIVATE)),
        AesGcmTokenCipher({ AndroidKeystoreKey.getOrCreate(KEY_ALIAS) }, PushStore.REGISTRATION_KEY.toByteArray()),
        log,
    )

    /** Which inbox items and answers this phone already has (T60). */
    fun shownItems(context: Context): ShownItems =
        ShownItems(SharedPrefsStore(context.applicationContext.getSharedPreferences(PREFS_SECRET, Context.MODE_PRIVATE)))

    /** How far the health sync is (T101): change tokens and times, no health value. */
    fun health(context: Context): HealthStore =
        HealthStore(SharedPrefsStore(context.applicationContext.getSharedPreferences(PREFS_HEALTH, Context.MODE_PRIVATE)))

    /**
     * T65.2: deletes the old wake settings (wake-svc addresses and the encrypted wake token) once,
     * silently; see [LegacyWakeSettings]. [log] never receives a value from them.
     */
    fun forgetLegacyWake(context: Context, log: (String) -> Unit): Boolean {
        val app = context.applicationContext
        return LegacyWakeSettings(
            flags = flags(app),
            // Also drops the process's cached instance; true when the file (and its backup) is gone.
            deleteFile = { app.deleteSharedPreferences(PREFS_WAKE) },
            deleteKey = { AndroidKeystoreKey.delete(WAKE_KEY_ALIAS) },
            log = log,
        ).forget()
    }

    /** Native-only flags the page cannot read. */
    fun flags(context: Context): KeyValueStore =
        SharedPrefsStore(context.applicationContext.getSharedPreferences(PREFS_FLAGS, Context.MODE_PRIVATE))
}
