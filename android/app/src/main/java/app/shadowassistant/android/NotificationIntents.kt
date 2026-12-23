package app.shadowassistant.android

import android.content.Intent

/**
 * A tap on an inbox item's system notification (T88.4). Its PendingIntent ([Notifier]) targets
 * [ENTRY], a non-exported `<activity-alias>` of MainActivity, so no other app can name an item. The
 * intent carries only the item's id (in the data URI: PendingIntents of two items must differ, and
 * extras do not count for that); the page finds the item in its inbox and opens the answer it
 * announces, or the inbox. The conversation and its WebView stay as they are.
 */
object NotificationIntents {
    const val ACTION_OPEN_ITEM = "app.shadowassistant.android.action.OPEN_NOTIFICATION"

    /** The non-exported `<activity-alias>` of MainActivity (AndroidManifest.xml). */
    const val ENTRY = "app.shadowassistant.android.NotificationActivity"

    /** `shadow-item:<item id>`; nothing resolves this scheme, the component is always explicit. */
    const val SCHEME = "shadow-item"

    /** Brings the existing MainActivity (singleTask) to the front with `onNewIntent`. */
    const val FLAGS = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP

    /**
     * The tapped item's id, or null when the intent is no tap. [handled]: the instance before
     * already had this launch intent (saved state), or Recents delivers it again
     * (`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`), as [UpdateIntents.launch].
     */
    fun itemId(action: String?, component: String?, raw: String?, handled: Boolean = false): String? =
        if (handled || action != ACTION_OPEN_ITEM || component != ENTRY) null else Notifier.validItemId(raw)
}
