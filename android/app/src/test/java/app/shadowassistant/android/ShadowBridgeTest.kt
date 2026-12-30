package app.shadowassistant.android

import android.webkit.JavascriptInterface
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * ShadowBridge needs a Handler and the audio classes (Android framework), so
 * it is not run here; this guards its shape instead.
 *
 * Regression: the constructor callbacks `notify` / `notifyItem` had the names
 * of the @JavascriptInterface methods. Inside the class `notify(t, b)` resolves
 * to the member function (a function wins over a property's `invoke`), so the
 * posted runnable called the bridge method again instead of the notifier: no
 * notification was ever shown and the main thread kept re-posting.
 */
class ShadowBridgeTest {
    private val methods = ShadowBridge::class.java.declaredMethods.filter { !it.isSynthetic }

    private val jsMethods = methods
        .filter { it.isAnnotationPresent(JavascriptInterface::class.java) }
        .map { it.name }
        .toSet()

    /**
     * `vibrate` is allowed: its callback takes a LongArray and the bridge
     * method a String?, so `vibrate(timings)` can only match the property.
     */
    private val allowed = setOf("vibrate")

    @Test
    fun `no callback field shares a name with a method`() {
        assertTrue("bridge methods found", "notify" in jsMethods && "notifyItem" in jsMethods)
        val callbacks = ShadowBridge::class.java.declaredFields
            .filter { kotlin.Function::class.java.isAssignableFrom(it.type) }
            .map { it.name }
        assertTrue("postNotify" in callbacks && "postNotifyItem" in callbacks)
        // T65.2: the Core's home address; the shell's own wake flow and its methods are gone.
        assertTrue("getHomeCoreUrl" in jsMethods && "checkHomeCoreUrl" in jsMethods && "setHomeCoreUrl" in jsMethods)
        assertTrue("onHomeCoreUrlChanged" in callbacks)
        assertTrue("getAwayCoreUrl" in jsMethods) // T64.1
        for (gone in listOf("wakePc", "setPcState", "wakeCore", "openAddresses")) assertTrue(gone, gone !in jsMethods)
        // T64.6: the page's Core screen.
        assertTrue("retryConnection" in jsMethods && "openAppSettings" in jsMethods)
        assertTrue("retryCoreCheck" in callbacks && "showAppSettings" in callbacks)
        // T64.6: the page's update screen.
        assertTrue(
            "updateCheck" in jsMethods && "updateInstall" in jsMethods &&
                "updateOpenInstallSettings" in jsMethods && "updateCancel" in jsMethods,
        )
        assertTrue(
            "checkUpdate" in callbacks && "installUpdate" in callbacks &&
                "openInstallAccess" in callbacks && "closeUpdate" in callbacks,
        )
        assertTrue("proveCore" in jsMethods && "proveAddress" in callbacks) // T104
        // T64.7: Back.
        assertTrue("setBackLayers" in jsMethods && "onBackLayers" in callbacks)
        // T88: the page's start reason and the tapped notification.
        assertTrue("getPageStart" in jsMethods && "getOpenedNotification" in jsMethods && "clearOpenedNotification" in jsMethods)
        assertTrue("pageStart" in callbacks && "openedItem" in callbacks && "onOpenedItemShown" in callbacks)
        // T97.1: the on-device recognizer.
        assertTrue("canListenOnDevice" in jsMethods && "startListening" in jsMethods && "hasOnDeviceSpeech" in callbacks)
        // T97.2: the notifications of items that are gone.
        assertTrue("shownItems" in jsMethods && "dismissItem" in jsMethods && "notifiedItems" in callbacks && "cancelItem" in callbacks)
        // T101: Health Connect.
        assertTrue(jsMethods.containsAll(listOf("healthStatus", "healthRequest", "healthOpenSettings", "healthSync")))
        assertTrue(callbacks.containsAll(listOf("healthInfo", "askHealth", "showHealthSettings", "startHealthSync")))
        val names = methods.map { it.name }.toSet()
        assertEquals(emptySet<String>(), callbacks.filter { it in names && it !in allowed }.toSet())
    }

    @Test
    fun `home address answers are the ones the page knows`() {
        assertEquals("", ShadowBridge.homeAnswer(CoreAddress.HomeCheck.Ok("ws://10.0.0.2:8700/ws")))
        assertEquals("", ShadowBridge.homeAnswer(CoreAddress.HomeCheck.Ok(null)))
        assertEquals("invalid", ShadowBridge.homeAnswer(CoreAddress.HomeCheck.Invalid))
        assertEquals("cleartext", ShadowBridge.homeAnswer(CoreAddress.HomeCheck.Cleartext))
    }

    @Test
    fun `the vibrate exception still holds`() {
        // The allow-list is only safe while the two signatures cannot match each other.
        val field = ShadowBridge::class.java.getDeclaredField("vibrate")
        assertEquals(Function1::class.java, field.type)
        val method = methods.single { it.name == "vibrate" }
        assertEquals(listOf(String::class.java), method.parameterTypes.toList())
    }
}
