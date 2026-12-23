package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** T88.4: which intents name a tapped inbox item; T88.2: the page's start reasons. */
class NotificationIntentsTest {
    private val action = NotificationIntents.ACTION_OPEN_ITEM
    private val entry = NotificationIntents.ENTRY
    private val id = "n-0123456789abcdef"

    @Test
    fun `only the alias with the action and a plain id is a tap`() {
        assertEquals(id, NotificationIntents.itemId(action, entry, id))
        // MainActivity is exported: another app can send it any action.
        assertNull(NotificationIntents.itemId(action, "app.shadowassistant.android.MainActivity", id))
        assertNull(NotificationIntents.itemId(action, UpdateIntents.ENTRY, id))
        assertNull(NotificationIntents.itemId("android.intent.action.MAIN", entry, id))
        assertNull(NotificationIntents.itemId(null, null, null))
        for (bad in listOf(null, "", "n-1\n2", "x".repeat(Notifier.MAX_ITEM_ID + 1))) {
            assertNull(NotificationIntents.itemId(action, entry, bad))
        }
    }

    @Test
    fun `an intent delivered again is not a tap`() {
        assertNull(NotificationIntents.itemId(action, entry, id, handled = true))
    }

    @Test
    fun `the update entry ignores it and the alias is not exported`() {
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(action, entry))
        val alias = Regex("<activity-alias[^>]*NotificationActivity[^>]*/>").find(File("src/main/AndroidManifest.xml").readText())?.value
        assertTrue(alias.orEmpty(), alias != null && "android:exported=\"false\"" in alias && "android:targetActivity=\".MainActivity\"" in alias)
    }

    @Test
    fun `page start reasons`() {
        val home = "ws://10.0.0.2:8700/ws"
        val away = "wss://core.example/ws"
        assertEquals(PageStart.COLD, PageStart.created(restored = false, rendererGone = false))
        assertEquals(PageStart.RECREATED, PageStart.created(restored = true, rendererGone = false))
        assertEquals(PageStart.RENDERER_GONE, PageStart.created(restored = true, rendererGone = true))
        assertEquals(PageStart.ADDRESS_HOME, PageStart.reload(active = home, loaded = away, home = home))
        assertEquals(PageStart.ADDRESS_AWAY, PageStart.reload(active = away, loaded = home, home = home))
        assertEquals(PageStart.ADDRESS_AWAY, PageStart.reload(active = away, loaded = home, home = null))
        assertEquals(PageStart.POLICY, PageStart.reload(active = away, loaded = away, home = home))
    }
}
