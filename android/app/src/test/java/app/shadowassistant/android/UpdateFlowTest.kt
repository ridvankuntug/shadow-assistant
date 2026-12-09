package app.shadowassistant.android

import android.content.Intent
import android.content.pm.PackageInstaller
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The update screen moved to the page (T64.6): routing, install results, and the page's payload. */
class UpdateFlowTest {
    private val main = "app.shadowassistant.android.MainActivity"

    // --- routing: the shortcut trampoline and the install-status PendingIntent --------------

    @Test
    fun `the entry alias carries the show request and the install result`() {
        assertEquals(UpdateIntents.Route.SHOW, UpdateIntents.route(UpdateIntents.ACTION_SHOW_UPDATES, UpdateIntents.ENTRY))
        assertEquals(UpdateIntents.Route.STATUS, UpdateIntents.route(UpdateIntents.ACTION_INSTALL_STATUS, UpdateIntents.ENTRY))
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(Intent.ACTION_MAIN, UpdateIntents.ENTRY))
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(null, UpdateIntents.ENTRY))
    }

    @Test
    fun `the exported MainActivity ignores update actions from other apps`() {
        // Another app can start MainActivity (launcher, assist) but not the non-exported alias.
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(UpdateIntents.ACTION_INSTALL_STATUS, main))
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(UpdateIntents.ACTION_SHOW_UPDATES, main))
        assertEquals(UpdateIntents.Route.NONE, UpdateIntents.route(UpdateIntents.ACTION_INSTALL_STATUS, null))
    }

    @Test
    fun `the entry keeps the old UpdateActivity name and its status action`() {
        // A status PendingIntent of the previous version still finds a target.
        assertEquals("app.shadowassistant.android.UpdateActivity", UpdateIntents.ENTRY)
        assertEquals("app.shadowassistant.android.action.UPDATE_INSTALL_STATUS", UpdateIntents.ACTION_INSTALL_STATUS)
    }

    @Test
    fun `the shortcut brings MainActivity forward without clearing its task`() {
        val f = UpdateIntents.SHOW_FLAGS
        assertTrue(f and Intent.FLAG_ACTIVITY_NEW_TASK != 0)
        assertEquals(0, f and Intent.FLAG_ACTIVITY_CLEAR_TASK)
        assertEquals(0, f and Intent.FLAG_ACTIVITY_CLEAR_TOP)
        assertEquals(0, UpdateIntents.STATUS_FLAGS and Intent.FLAG_ACTIVITY_CLEAR_TASK)
    }

    @Test
    fun `a cold start handles the launch request`() {
        assertEquals(UpdateIntents.Launch.SHOW, UpdateIntents.launch(false, false, false, false, UpdateIntents.Route.SHOW))
        assertEquals(UpdateIntents.Launch.STATUS, UpdateIntents.launch(false, false, false, false, UpdateIntents.Route.STATUS))
        assertEquals(UpdateIntents.Launch.NONE, UpdateIntents.launch(false, false, false, false, UpdateIntents.Route.NONE))
    }

    @Test
    fun `a recreated activity does not handle its launch intent again`() {
        // The first instance handled it; a repeat would start the confirmation twice or reopen a closed screen.
        assertEquals(UpdateIntents.Launch.NONE, UpdateIntents.launch(true, false, false, false, UpdateIntents.Route.STATUS))
        assertEquals(UpdateIntents.Launch.NONE, UpdateIntents.launch(true, false, false, false, UpdateIntents.Route.SHOW))
        assertEquals(UpdateIntents.Launch.REDRAW_STATUS, UpdateIntents.launch(true, true, false, false, UpdateIntents.Route.NONE))
        assertEquals(UpdateIntents.Launch.REOPEN, UpdateIntents.launch(true, false, true, false, UpdateIntents.Route.NONE))
    }

    @Test
    fun `a task restarted from Recents does not handle its root intent again`() {
        // The alias's intent became the task's root; Recents delivers it again without saved state.
        assertEquals(UpdateIntents.Launch.NONE, UpdateIntents.launch(false, false, false, true, UpdateIntents.Route.SHOW))
        assertEquals(UpdateIntents.Launch.NONE, UpdateIntents.launch(false, false, false, true, UpdateIntents.Route.STATUS))
        // Saved state still wins (it says what the screen was, not the intent).
        assertEquals(UpdateIntents.Launch.REDRAW_STATUS, UpdateIntents.launch(true, true, false, true, UpdateIntents.Route.STATUS))
        assertEquals(UpdateIntents.Launch.REOPEN, UpdateIntents.launch(true, false, true, true, UpdateIntents.Route.SHOW))
    }

    @Test
    fun `closing hides a running step and closes anything else (T64_7)`() {
        assertEquals(UpdateFlow.Close.IGNORE, UpdateFlow.close(UpdateView.Idle))
        listOf(UpdateView.Checking, UpdateView.Downloading(40), UpdateView.Installing)
            .forEach { assertEquals(it.toString(), UpdateFlow.Close.HIDE, UpdateFlow.close(it)) }
        closable.forEach { assertEquals(it.toString(), UpdateFlow.Close.CLOSE, UpdateFlow.close(it)) }
    }

    @Test
    fun `a hidden screen comes back once the step ends, not for its progress`() {
        listOf(UpdateView.Checking, UpdateView.Downloading(41), UpdateView.Installing)
            .forEach { assertFalse(it.toString(), UpdateFlow.showsAgain(it)) }
        // Android's install confirmation (waiting), results and errors are never left unseen.
        closable.forEach { assertTrue(it.toString(), UpdateFlow.showsAgain(it)) }
    }

    private val closable =
        listOf(
            UpdateView.UpToDate("1.0"),
            UpdateView.Available("1.1", "1.0"),
            UpdateView.NeedInstallAccess,
            UpdateView.NeedInstallAccessManual,
            UpdateView.Waiting,
            UpdateView.Done,
            UpdateView.Aborted,
            UpdateView.Busy,
            UpdateView.Failed(UpdateError.NETWORK, UpdateRetry.CHECK),
        )

    // --- install results --------------------------------------------------------------------

    @Test
    fun `a result after process death is shown`() {
        // A fresh process knows no session: the result is UNKNOWN and still reaches the screen.
        val fresh = InstallSessions()
        assertEquals(
            UpdateFlow.StatusStep.Show(UpdateView.Done),
            UpdateFlow.statusStep(PackageInstaller.STATUS_SUCCESS, 7, redraw = false, sessions = fresh),
        )
        val again = InstallSessions()
        assertEquals(
            UpdateFlow.StatusStep.Confirm,
            UpdateFlow.statusStep(PackageInstaller.STATUS_PENDING_USER_ACTION, 8, redraw = false, sessions = again),
        )
    }

    @Test
    fun `a stale session's result is ignored`() {
        val sessions = InstallSessions()
        sessions.begin(1)
        sessions.replace(emptyList()) // a newer flow replaced it
        sessions.begin(2)
        assertEquals(
            UpdateFlow.StatusStep.Ignore,
            UpdateFlow.statusStep(PackageInstaller.STATUS_FAILURE_ABORTED, 1, redraw = false, sessions = sessions),
        )
    }

    @Test
    fun `the current session asks for confirmation, then shows its end`() {
        val sessions = InstallSessions()
        sessions.begin(3)
        assertEquals(UpdateFlow.StatusStep.Confirm, UpdateFlow.statusStep(PackageInstaller.STATUS_PENDING_USER_ACTION, 3, false, sessions))
        assertEquals(
            UpdateFlow.StatusStep.Show(UpdateView.Aborted),
            UpdateFlow.statusStep(PackageInstaller.STATUS_FAILURE_ABORTED, 3, false, sessions),
        )
        // Its repeat is stale now.
        assertEquals(UpdateFlow.StatusStep.Ignore, UpdateFlow.statusStep(PackageInstaller.STATUS_FAILURE_ABORTED, 3, false, sessions))
    }

    @Test
    fun `a redraw neither classifies again nor confirms twice`() {
        val sessions = InstallSessions()
        sessions.begin(4)
        sessions.onResult(4, terminal = true) // ended
        assertEquals(
            UpdateFlow.StatusStep.Show(UpdateView.Done),
            UpdateFlow.statusStep(PackageInstaller.STATUS_SUCCESS, 4, redraw = true, sessions = sessions),
        )
        assertEquals(
            UpdateFlow.StatusStep.Show(UpdateView.Waiting),
            UpdateFlow.statusStep(PackageInstaller.STATUS_PENDING_USER_ACTION, 4, redraw = true, sessions = sessions),
        )
    }

    @Test
    fun `install results map to the old screen's messages`() {
        assertEquals(UpdateView.Done, UpdateFlow.installResult(PackageInstaller.STATUS_SUCCESS))
        assertEquals(UpdateView.Aborted, UpdateFlow.installResult(PackageInstaller.STATUS_FAILURE_ABORTED))
        assertEquals(UpdateView.Failed(UpdateError.CONFLICT), UpdateFlow.installResult(PackageInstaller.STATUS_FAILURE_CONFLICT))
        assertEquals(UpdateView.Failed(UpdateError.CONFLICT), UpdateFlow.installResult(PackageInstaller.STATUS_FAILURE_INCOMPATIBLE))
        assertEquals(UpdateView.Failed(UpdateError.STORAGE), UpdateFlow.installResult(PackageInstaller.STATUS_FAILURE_STORAGE))
        assertEquals(
            UpdateView.Failed(UpdateError.INSTALL, status = PackageInstaller.STATUS_FAILURE_BLOCKED),
            UpdateFlow.installResult(PackageInstaller.STATUS_FAILURE_BLOCKED),
        )
    }

    @Test
    fun `only network and install failures can be retried`() {
        assertEquals(UpdateView.Failed(UpdateError.NETWORK, UpdateRetry.CHECK), UpdateFlow.failed(UpdateRules.Failure.NETWORK, UpdateRetry.CHECK))
        assertEquals(UpdateView.Failed(UpdateError.GENERIC, UpdateRetry.INSTALL), UpdateFlow.failed(UpdateRules.Failure.INSTALL, UpdateRetry.INSTALL))
        assertEquals(UpdateView.Failed(UpdateError.GENERIC, UpdateRetry.CHECK), UpdateFlow.failed(null, UpdateRetry.CHECK))
        assertEquals(UpdateView.Failed(UpdateError.HASH), UpdateFlow.failed(UpdateRules.Failure.HASH_MISMATCH, UpdateRetry.INSTALL))
        assertEquals(UpdateView.Failed(UpdateError.SIGNER), UpdateFlow.failed(UpdateRules.Failure.SIGNER_MISMATCH, UpdateRetry.INSTALL))
        assertEquals(UpdateView.Failed(UpdateError.BLOCKED), UpdateFlow.failed(UpdateRules.Failure.BLOCKED_URL, UpdateRetry.CHECK))
    }

    @Test
    fun `only background steps are running`() {
        assertTrue(UpdateView.Checking.running)
        assertTrue(UpdateView.Downloading(5).running)
        assertTrue(UpdateView.Installing.running)
        assertFalse(UpdateView.Waiting.running)
        assertFalse(UpdateView.Idle.running)
    }

    // --- the page's payload ------------------------------------------------------------------

    private val everyView = listOf(
        UpdateView.Idle,
        UpdateView.Checking,
        UpdateView.UpToDate("0.1.57"),
        UpdateView.Available("0.1.58", "0.1.57"),
        UpdateView.NeedInstallAccess,
        UpdateView.NeedInstallAccessManual,
        UpdateView.Downloading(42),
        UpdateView.Installing,
        UpdateView.Waiting,
        UpdateView.Done,
        UpdateView.Aborted,
        UpdateView.Busy,
        UpdateView.Failed(UpdateError.NETWORK, UpdateRetry.CHECK),
        UpdateView.Failed(UpdateError.INSTALL, status = -1),
    ) + UpdateError.entries.map { UpdateView.Failed(it) }

    @Test
    fun `updateState carries only the screen's fields`() {
        val allowed = setOf("state", "installed", "version", "percent", "error", "retry", "status")
        for (view in everyView) {
            val payload = BridgeJs.updateState(view)
            val keys = payload.keys().asSequence().toSet()
            assertTrue("$view: $keys", allowed.containsAll(keys))
            val text = payload.toString()
            // No URL, digest, path or token can be in it.
            for (secret in listOf("http", "sha", "/", "token", "apk")) assertFalse("$view: $text", text.contains(secret, ignoreCase = true))
        }
    }

    @Test
    fun `updateState payloads`() {
        assertEquals("""{"state":"idle"}""", BridgeJs.updateState(UpdateView.Idle).toString())
        val available = BridgeJs.updateState(UpdateView.Available("0.1.58", "0.1.57"))
        assertEquals("available", available.getString("state"))
        assertEquals("0.1.58", available.getString("version"))
        assertEquals("0.1.57", available.getString("installed"))
        assertEquals(42, BridgeJs.updateState(UpdateView.Downloading(42)).getInt("percent"))
        val failed = BridgeJs.updateState(UpdateView.Failed(UpdateError.NETWORK, UpdateRetry.INSTALL))
        assertEquals("network", failed.getString("error"))
        assertEquals("install", failed.getString("retry"))
        assertFalse(failed.has("status"))
        val install = BridgeJs.updateState(UpdateView.Failed(UpdateError.INSTALL, status = -1))
        assertEquals(-1, install.getInt("status"))
        assertFalse(install.has("retry"))
        assertEquals("BridgeJs.UPDATE_STATE", "updateState", BridgeJs.UPDATE_STATE)
    }

    @Test
    fun `a screen hidden over a running step is saved as hidden and reopened hidden`() {
        assertEquals(UpdateFlow.Saved.NONE, UpdateFlow.saved(UpdateView.Idle, hidden = false))
        assertEquals(UpdateFlow.Saved.OPEN, UpdateFlow.saved(UpdateView.Checking, hidden = false))
        assertEquals(UpdateFlow.Saved.OPEN, UpdateFlow.saved(UpdateView.Done, hidden = false))
        assertEquals(UpdateFlow.Saved.HIDDEN, UpdateFlow.saved(UpdateView.Checking, hidden = true))
        assertEquals(UpdateFlow.Saved.HIDDEN, UpdateFlow.saved(UpdateView.Downloading(40), hidden = true))
        assertEquals(
            UpdateIntents.Launch.REOPEN_HIDDEN,
            UpdateIntents.launch(true, false, false, false, UpdateIntents.Route.NONE, savedHidden = true),
        )
        // A saved install result still wins.
        assertEquals(
            UpdateIntents.Launch.REDRAW_STATUS,
            UpdateIntents.launch(true, true, false, false, UpdateIntents.Route.NONE, savedHidden = true),
        )
    }
}
