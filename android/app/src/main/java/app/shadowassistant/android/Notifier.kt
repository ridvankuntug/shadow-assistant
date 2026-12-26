package app.shadowassistant.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build

/**
 * System notifications (docs/03 §4.1, docs/08 §T7.w.5 Delivery), three channels:
 *
 * - confirmations ([notify]): high importance, one notification that the next
 *   confirmation request replaces;
 * - inbox items ([notifyItem]): "Bildirimler", default importance without
 *   sound or vibration;
 * - urgent inbox items: "Acil bildirimler", high importance with the default sound.
 *
 * Inbox items also come as push notifications ([ShadowMessagingService], T60); [ShownItems] keeps one
 * that arrives both ways from showing twice.
 *
 * All of them always carry their text; on the lock screen Android puts "Yeni bildirim" in its place
 * while the phone's own setting hides sensitive content ([hideOnLockScreen]).
 *
 * Every inbox item is its own notification (tag from the item id), so two
 * items show as two and raising one again replaces only that one. Tapping
 * brings the app back, an item's also with its id ([NotificationIntents]); dismissing only removes the system notification and
 * never touches the item (there is no delete intent). The other way round, an item that was resolved or
 * deleted takes its notification with it ([cancelItem], T97.2). Without the
 * notification permission (Android 13+) every call is ignored.
 */
class Notifier(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    init {
        val items = NotificationChannel(ITEMS_CHANNEL, context.getString(R.string.notification_channel_items), NotificationManager.IMPORTANCE_DEFAULT)
            .apply {
                setSound(null, null)
                enableVibration(false)
            }
        manager.createNotificationChannels(
            listOf(
                NotificationChannel(CHANNEL, context.getString(R.string.notification_channel), NotificationManager.IMPORTANCE_HIGH),
                items,
                NotificationChannel(URGENT_CHANNEL, context.getString(R.string.notification_channel_urgent), NotificationManager.IMPORTANCE_HIGH),
            ),
        )
    }

    /** A confirmation request (replaces the previous one). */
    fun notify(title: String, body: String) {
        val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val builder = build(CHANNEL, title, body, open) ?: return
        builder.setCategory(Notification.CATEGORY_REMINDER)
        manager.notify(NOTIFICATION_ID, hideOnLockScreen(builder, CHANNEL).build())
    }

    /** An inbox item, on the quiet or ([urgent]) the urgent channel, keyed by [itemId]. */
    fun notifyItem(itemId: String, title: String, body: String, urgent: Boolean) {
        val open = Intent(NotificationIntents.ACTION_OPEN_ITEM, Uri.fromParts(NotificationIntents.SCHEME, itemId, null))
            .setClassName(context, NotificationIntents.ENTRY)
            .addFlags(NotificationIntents.FLAGS)
        val builder = build(itemChannel(urgent), title, body, open) ?: return
        if (urgent) builder.setCategory(Notification.CATEGORY_REMINDER)
        manager.notify(itemTag(itemId), ITEM_NOTIFICATION_ID, hideOnLockScreen(builder, itemChannel(urgent)).build())
    }

    /** Takes an inbox item's notification away, if it is there; silent. */
    fun cancelItem(itemId: String) = manager.cancel(itemTag(itemId), ITEM_NOTIFICATION_ID)

    /** The ids of the inbox items whose notification is there now. */
    fun shownItemIds(): List<String> =
        manager.activeNotifications.filter { it.id == ITEM_NOTIFICATION_ID }.mapNotNull { taggedItem(it.tag) }

    /** What a lock screen that hides sensitive content shows instead: no text, no buttons. */
    private fun hideOnLockScreen(builder: Notification.Builder, channel: String): Notification.Builder =
        builder.setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(
            Notification.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_stat_shadow)
                .setContentTitle(context.getString(R.string.notification_hidden))
                .build(),
        )

    /** The common builder, or null without the notification permission. */
    private fun build(channel: String, title: String, body: String, tap: Intent): Notification.Builder? {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return null
        }
        val open = PendingIntent.getActivity(
            context,
            0,
            tap,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_shadow)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentIntent(open)
            .setAutoCancel(true)
    }

    companion object {
        const val CHANNEL = "shadow_confirmations"
        const val ITEMS_CHANNEL = "shadow_notifications"
        const val URGENT_CHANNEL = "shadow_notifications_urgent"
        /** The confirmation notification (one at a time). */
        const val NOTIFICATION_ID = 1
        /**
         * Inbox items share this id and differ by tag (Android keys a
         * notification by tag + id), so no item can replace the confirmation
         * or another item, whatever its id.
         */
        const val ITEM_NOTIFICATION_ID = 2
        /** Core item ids are `n-` + 16 hex characters, an answer's `turn:` + its id of up to 128; anything longer is refused. */
        const val MAX_ITEM_ID = 160

        fun itemChannel(urgent: Boolean): String = if (urgent) URGENT_CHANNEL else ITEMS_CHANNEL

        private const val TAG_PREFIX = "item:"

        fun itemTag(itemId: String): String = "$TAG_PREFIX$itemId"

        /** The other way round; null for a tag that is not an item's. */
        fun taggedItem(tag: String?): String? = tag?.takeIf { it.startsWith(TAG_PREFIX) }?.removePrefix(TAG_PREFIX)

        /** The item id as the bridge accepts it, or null (blank, too long or with control characters). */
        fun validItemId(raw: String?): String? {
            if (raw.isNullOrBlank() || raw.length > MAX_ITEM_ID) return null
            return if (raw.any { it.isISOControl() }) null else raw
        }
    }
}
