package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The update step across MainActivity instances (T64.7): a recreated screen takes the running
 * step over instead of starting a second check ("Busy") and losing the first one's result.
 */
class UpdateJobTest {
    private data class Report(val view: UpdateView, val available: String?, val finished: Boolean)

    /** A controller's view of the job: what it got, and the screen with [UpdateFlow.showsAgain]. */
    private class Screen(var hidden: Boolean) : UpdateJob.Owner<String> {
        val reports = mutableListOf<Report>()
        var shown: UpdateView = UpdateView.Idle
        var view: UpdateView = UpdateView.Idle

        override fun onJob(view: UpdateView, available: String?, finished: Boolean) {
            reports += Report(view, available, finished)
            show(view)
        }

        fun show(next: UpdateView) {
            view = next
            if (hidden && !UpdateFlow.showsAgain(next)) return
            hidden = false
            shown = next
        }
    }

    @Test
    fun `a screen recreated while the step runs stays hidden and gets its result`() {
        val job = UpdateJob<String>()
        val old = Screen(hidden = true)
        assertTrue(job.begin(UpdateView.Checking, old))
        job.detach(old)

        val new = Screen(hidden = true)
        val found = job.attach(new, takeFinished = true)
        assertEquals(UpdateJob.Found.Running(UpdateView.Checking), found)
        new.show((found as UpdateJob.Found.Running).view)
        assertEquals(UpdateView.Idle, new.shown)
        assertEquals(UpdateFlow.Saved.HIDDEN, UpdateFlow.saved(new.view, new.hidden))

        job.finish(UpdateView.Available("1.2", "1.1"), "release")
        assertEquals(listOf(Report(UpdateView.Available("1.2", "1.1"), "release", true)), new.reports)
        assertEquals(UpdateView.Available("1.2", "1.1"), new.shown)
        assertTrue(old.reports.isEmpty())
        assertFalse(job.active)
    }

    @Test
    fun `progress of a taken-over download stays hidden, its failure opens the screen`() {
        val job = UpdateJob<String>()
        val old = Screen(hidden = false)
        job.begin(UpdateView.Downloading(0), old, available = "release")
        job.progress(UpdateView.Downloading(10))
        job.detach(old)
        job.progress(UpdateView.Downloading(20))

        val new = Screen(hidden = true)
        assertEquals(UpdateJob.Found.Running(UpdateView.Downloading(20)), job.attach(new, takeFinished = true))
        job.progress(UpdateView.Downloading(30))
        job.progress(UpdateView.Installing)
        assertEquals(UpdateView.Idle, new.shown)

        val failed = UpdateView.Failed(UpdateError.NETWORK, UpdateRetry.INSTALL)
        job.finish(failed)
        // The release stays with the failure, so "Tekrar dene" can download again.
        assertEquals(Report(failed, "release", true), new.reports.last())
        assertEquals(failed, new.shown)
        assertEquals(listOf(Report(UpdateView.Downloading(10), "release", false)), old.reports)
    }

    @Test
    fun `a visible screen recreated mid-step shows the step, not a second check`() {
        val job = UpdateJob<String>()
        job.begin(UpdateView.Downloading(40), Screen(hidden = false))
        val new = Screen(hidden = false)
        val found = job.attach(new, takeFinished = true) as UpdateJob.Found.Running
        new.show(found.view)
        assertEquals(UpdateView.Downloading(40), new.shown)
        // No second step can begin while this one is active (the controller shows no "Busy" then:
        // it takes the step over first).
        assertFalse(job.begin(UpdateView.Checking, new))
    }

    @Test
    fun `a result that ended between the two instances is handed over at once`() {
        val job = UpdateJob<String>()
        val old = Screen(hidden = true)
        job.begin(UpdateView.Checking, old)
        job.detach(old)
        job.finish(UpdateView.UpToDate("1.1"), null)
        assertTrue(job.active)
        assertTrue(old.reports.isEmpty())

        val new = Screen(hidden = true)
        assertEquals(UpdateJob.Found.Finished(UpdateView.UpToDate("1.1"), null), job.attach(new, takeFinished = true))
        assertFalse(job.active)
        assertNull(job.attach(Screen(hidden = false), takeFinished = true))
    }

    @Test
    fun `a new check by the user drops an old unclaimed result`() {
        val job = UpdateJob<String>()
        val old = Screen(hidden = false)
        job.begin(UpdateView.Checking, old)
        job.detach(old)
        job.finish(UpdateView.UpToDate("1.1"), null)

        assertNull(job.attach(Screen(hidden = false), takeFinished = false))
        assertFalse(job.active)
        assertTrue(job.begin(UpdateView.Checking, Screen(hidden = false)))
    }

    @Test
    fun `a detached owner gets nothing more, also when another one detaches`() {
        val job = UpdateJob<String>()
        val old = Screen(hidden = false)
        job.begin(UpdateView.Checking, old)
        val new = Screen(hidden = false)
        job.attach(new, takeFinished = true)
        job.detach(old) // late onDestroy of the old instance: the new owner stays
        job.finish(UpdateView.UpToDate("1.1"), null)
        assertTrue(old.reports.isEmpty())
        assertEquals(1, new.reports.size)
    }

    @Test
    fun `an install whose session already reported shows nothing more, once`() {
        // The session's own result (confirmation or outcome) came through the status intent; the
        // step ends without a view, so the confirmation is not started or replaced again.
        val job = UpdateJob<String>()
        val screen = Screen(hidden = false)
        job.begin(UpdateView.Downloading(0), screen, "release")
        job.progress(UpdateView.Installing)
        job.finish(null)
        job.finish(UpdateView.Waiting)
        job.progress(UpdateView.Installing)
        assertEquals(listOf(Report(UpdateView.Installing, "release", false)), screen.reports)
        assertFalse(job.active)
    }

    @Test
    fun `a step's result reaches its owner once`() {
        val job = UpdateJob<String>()
        val screen = Screen(hidden = false)
        job.begin(UpdateView.Downloading(0), screen)
        job.finish(UpdateView.Waiting)
        job.finish(UpdateView.Waiting)
        assertEquals(listOf(Report(UpdateView.Waiting, null, true)), screen.reports)
        assertNull(job.attach(Screen(hidden = false), takeFinished = true))
    }
}
