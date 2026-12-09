package app.shadowassistant.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageLoadTest {
    @Test
    fun notLoadedBeforeAnyLoad() {
        assertFalse(PageLoad().loaded)
    }

    @Test
    fun trustedPageWithoutErrorIsLoaded() {
        val load = PageLoad()
        load.started()
        assertTrue(load.finished(trusted = true))
        assertTrue(load.loaded)
    }

    @Test
    fun untrustedPageIsNotLoaded() {
        val load = PageLoad()
        load.started()
        assertFalse(load.finished(trusted = false))
        assertFalse(load.loaded)
    }

    @Test
    fun mainFrameErrorKeepsThePanel() {
        // onPageFinished still arrives after a failed main frame: no Core check may close the panel.
        val load = PageLoad()
        load.started()
        load.mainFrameFailed()
        assertFalse(load.finished(trusted = true))
        assertFalse(load.loaded)
    }

    @Test
    fun aNewLoadClearsTheError() {
        val load = PageLoad()
        load.started()
        load.mainFrameFailed()
        load.finished(trusted = true)
        load.started() // "Tekrar dene" on the panel reloads
        assertFalse(load.loaded)
        assertTrue(load.finished(trusted = true))
    }

    @Test
    fun anErrorAfterALoadedPageUnloadsIt() {
        val load = PageLoad()
        load.started()
        load.finished(trusted = true)
        load.mainFrameFailed()
        assertFalse(load.loaded)
    }
}
