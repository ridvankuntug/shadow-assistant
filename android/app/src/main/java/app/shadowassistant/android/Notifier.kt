package app.shadowassistant.android

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings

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
 * that arrives both ways from showing twice. Their text is never on the lock screen ([LockScreen]).
 *
 * Every inbox item is its own notification (tag from the item id), so two
 * items show as two and raising one again replaces only that one. Tapping
 * brings the app back, an item's also with its id ([NotificationIntents]); dismissing only removes the system notification and
 * never touches the item (there is no delete intent). Without the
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
        val notification = build(CHANNEL, title, body, open)?.setCategory(Notification.CATEGORY_REMINDER)?.build() ?: return
        manager.notify(NOTIFICATION_ID, notification)
    }

    /** An inbox item, on the quiet or ([urgent]) the urgent channel, keyed by [itemId]. */
    fun notifyItem(itemId: String, title: String, body: String, urgent: Boolean) {
        val open = Intent(NotificationIntents.ACTION_OPEN_ITEM, Uri.fromParts(NotificationIntents.SCHEME, itemId, null))
            .setClassName(context, NotificationIntents.ENTRY)
            .addFlags(NotificationIntents.FLAGS)
        val hidden = context.getString(R.string.notification_hidden)
        val lockScreen = lockScreen()
        val withText = lockScreen != LockScreen.NO_TEXT
        val builder = build(itemChannel(urgent), if (withText) title else hidden, if (withText) body else "", open) ?: return
        if (urgent) builder.setCategory(Notification.CATEGORY_REMINDER)
        when (lockScreen) {
            LockScreen.NO_TEXT -> builder.setVisibility(Notification.VISIBILITY_PUBLIC)
            LockScreen.LEFT_OUT -> builder.setVisibility(Notification.VISIBILITY_SECRET)
            LockScreen.REPLACED -> builder.setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(
                Notification.Builder(context, itemChannel(urgent))
                    .setSmallIcon(R.drawable.ic_stat_shadow)
                    .setContentTitle(hidden)
                    .build(),
            )
        }
        manager.notify(itemTag(itemId), ITEM_NOTIFICATION_ID, builder.build())
    }

    private fun lockScreen(): LockScreen {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        val hides = try {
            Settings.Secure.getInt(context.contentResolver, LockScreen.SETTING) == 0
        } catch (_: Settings.SettingNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
        return LockScreen.of(keyguard.isKeyguardLocked, keyguard.isDeviceLocked, hides)
    }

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

        fun itemTag(itemId: String): String = "item:$itemId"

        /** The item id as the bridge accepts it, or null (blank, too long or with control characters). */
        fun validItemId(raw: String?): String? {
            if (raw.isNullOrBlank() || raw.length > MAX_ITEM_ID) return null
            return if (raw.any { it.isISOControl() }) null else raw
        }
    }
}

/**
 * How an item's notification keeps its text off the lock screen, whatever the phone's setting "show
 * sensitive content" says. Android replaces the text itself only while that setting hides it and the
 * device is really locked (not for a trusted one, or without a secure lock).
 */
enum class LockScreen {
    /** Text in the shade; Android puts "Yeni bildirim" on the lock screen. */
    REPLACED,

    /** Posted while in use, on a phone that would show the text: nothing of it on the lock screen later. */
    LEFT_OUT,

    /** Posted on the lock screen, on a phone that would show the text: only "Yeni bildirim"; a tap opens the item. */
    NO_TEXT,
    ;

    companion object {
        /** `Settings.Secure.LOCK_SCREEN_ALLOW_PRIVATE_NOTIFICATIONS` (readable, but not in the SDK); 0 = hidden. */
        const val SETTING = "lock_screen_allow_private_notifications"

        /** [hides] = the setting is known to hide sensitive content. */
        fun of(keyguardShown: Boolean, deviceLocked: Boolean, hides: Boolean): LockScreen = when {
            hides && (deviceLocked || !keyguardShown) -> REPLACED
            keyguardShown -> NO_TEXT
            else -> LEFT_OUT
        }
    }
}
