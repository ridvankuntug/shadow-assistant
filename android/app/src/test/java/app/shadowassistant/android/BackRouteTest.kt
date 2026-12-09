package app.shadowassistant.android

import app.shadowassistant.android.BackRoute.Panel
import app.shadowassistant.android.BackRoute.Target
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Where Android's Back goes (T64.7). */
class BackRouteTest {
    private fun target(
        panel: Panel = Panel.NONE,
        pageLoaded: Boolean = true,
        trusted: Boolean = true,
        pageLayers: Boolean = false,
    ) = BackRoute.target(panel, pageLoaded, trusted, pageLayers)

    @Test
    fun `main screen with nothing open keeps Android's Back`() {
        assertEquals(Target.SYSTEM, target())
        assertFalse(BackRoute.intercepts(Panel.NONE, pageLoaded = true, trusted = true, pageLayers = false))
    }

    @Test
    fun `an open layer of a loaded trusted page goes to the page`() {
        assertEquals(Target.PAGE, target(pageLayers = true))
        assertTrue(BackRoute.intercepts(Panel.NONE, pageLoaded = true, trusted = true, pageLayers = true))
    }

    @Test
    fun `a page that is not loaded or not trusted never gets Back`() {
        assertEquals(Target.SYSTEM, target(pageLoaded = false, pageLayers = true))
        assertEquals(Target.SYSTEM, target(trusted = false, pageLayers = true))
    }

    @Test
    fun `the native wake panel closes before the page's layers`() {
        assertEquals(Target.WAKE_PANEL, target(panel = Panel.WAKE))
        assertEquals(Target.WAKE_PANEL, target(panel = Panel.WAKE, pageLayers = true))
        // Even before the page loaded (it reloads under a wake from the page).
        assertEquals(Target.WAKE_PANEL, target(panel = Panel.WAKE, pageLoaded = false))
        assertTrue(BackRoute.intercepts(Panel.WAKE, pageLoaded = false, trusted = false, pageLayers = false))
    }

    @Test
    fun `a Back report from an earlier load is dropped`() {
        assertTrue(BackRoute.currentReport(reportGeneration = 3, currentGeneration = 3))
        assertFalse(BackRoute.currentReport(reportGeneration = 2, currentGeneration = 3))
    }

    @Test
    fun `the fallback panel without a page keeps Android's Back`() {
        assertEquals(Target.SYSTEM, target(panel = Panel.FALLBACK))
        assertEquals(Target.SYSTEM, target(panel = Panel.FALLBACK, pageLayers = true))
        assertFalse(BackRoute.intercepts(Panel.FALLBACK, pageLoaded = true, trusted = true, pageLayers = true))
    }
}
