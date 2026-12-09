package app.shadowassistant.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
        load.reset()
        load.started()
        assertTrue(load.finished(trusted = true))
        assertTrue(load.loaded)
    }

    @Test
    fun untrustedPageIsNotLoaded() {
        val load = PageLoad()
        load.reset()
        load.started()
        assertFalse(load.finished(trusted = false))
        assertFalse(load.loaded)
    }

    @Test
    fun mainFrameErrorKeepsThePanel() {
        // onPageFinished still arrives after a failed main frame: no Core check may close the panel.
        val load = PageLoad()
        load.reset()
        load.started()
        load.mainFrameFailed()
        assertFalse(load.finished(trusted = true))
        assertFalse(load.loaded)
    }

    @Test
    fun anErrorBeforeOnPageStartedKeepsThePanel() {
        // Chromium may report the main frame error (or the asset loader's 404) first:
        // onPageStarted must not clear it.
        val load = PageLoad()
        load.reset()
        load.mainFrameFailed()
        load.started()
        assertFalse(load.finished(trusted = true))
        assertFalse(load.loaded)
    }

    @Test
    fun aNewShellLoadClearsTheError() {
        val load = PageLoad()
        load.reset()
        load.started()
        load.mainFrameFailed()
        load.finished(trusted = true)
        load.reset() // "Tekrar dene" on the panel reloads (loadUi)
        load.started()
        assertFalse(load.loaded)
        assertTrue(load.finished(trusted = true))
    }

    @Test
    fun anErrorAfterALoadedPageUnloadsIt() {
        val load = PageLoad()
        load.reset()
        load.started()
        load.finished(trusted = true)
        load.mainFrameFailed()
        assertFalse(load.loaded)
    }

    @Test
    fun eachShellLoadIsANewGeneration() {
        // A Core check started for the previous load drops its result.
        val load = PageLoad()
        load.reset()
        val first = load.generation
        load.started()
        load.finished(trusted = true)
        load.reset()
        assertNotEquals(first, load.generation)
        assertFalse(load.loaded)
    }
}
