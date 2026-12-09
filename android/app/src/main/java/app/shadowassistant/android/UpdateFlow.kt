package app.shadowassistant.android

import android.content.Intent
import android.content.pm.PackageInstaller

/**
 * What the page's update screen shows (T64.6; event `updateState`, docs/03 §4.3). The decisions
 * (check, download, verification, install) stay native in [UpdateController]; this is only the
 * state, with nothing but what the screen needs: no URL, digest or file path.
 */
sealed interface UpdateView {
    /** No screen. */
    data object Idle : UpdateView
    data object Checking : UpdateView
    data class UpToDate(val installed: String) : UpdateView
    data class Available(val version: String, val installed: String) : UpdateView
    /** "Bilinmeyen uygulamaları yükle" is missing: the page offers its settings screen. */
    data object NeedInstallAccess : UpdateView
    /** That settings screen could not be opened: the page says where it is. */
    data object NeedInstallAccessManual : UpdateView
    data class Downloading(val percent: Int) : UpdateView
    data object Installing : UpdateView
    /** Waiting for Android's install confirmation. */
    data object Waiting : UpdateView
    data object Done : UpdateView
    data object Aborted : UpdateView
    /** Another check/download runs in this process ([Updater.inFlight]). */
    data object Busy : UpdateView
    /** [retry]: which step "Tekrar dene" repeats; null = no retry. [status]: the installer's code ([UpdateError.INSTALL]). */
    data class Failed(val error: UpdateError, val retry: UpdateRetry? = null, val status: Int? = null) : UpdateView

    /** A background step runs: no button on the page; closing the screen only hides it ([UpdateFlow.close]). */
    val running: Boolean get() = this == Checking || this is Downloading || this == Installing
}

/** The error kinds of [UpdateView.Failed], by their wire name. */
enum class UpdateError(val wire: String) {
    NETWORK("network"),
    NO_RELEASE("noRelease"),
    BAD_RELEASE("badRelease"),
    BLOCKED("blocked"),
    TOO_LARGE("tooLarge"),
    HASH("hash"),
    PACKAGE("package"),
    NOT_NEWER("notNewer"),
    SIGNER("signer"),
    GENERIC("generic"),
    CONFLICT("conflict"),
    STORAGE("storage"),
    INSTALL("install"),
}

/** The step "Tekrar dene" repeats: the check (`updateCheck`) or download + install (`updateInstall`). */
enum class UpdateRetry(val wire: String) { CHECK("check"), INSTALL("install") }

/** Pure decisions of the update flow (unit-tested; [UpdateController] does the platform calls). */
object UpdateFlow {
    /** A failed check ([UpdateRetry.CHECK]) or download/install ([UpdateRetry.INSTALL]). */
    fun failed(failure: UpdateRules.Failure?, step: UpdateRetry): UpdateView.Failed {
        val error = when (failure) {
            UpdateRules.Failure.NETWORK -> UpdateError.NETWORK
            UpdateRules.Failure.NO_RELEASE -> UpdateError.NO_RELEASE
            UpdateRules.Failure.BAD_RELEASE -> UpdateError.BAD_RELEASE
            UpdateRules.Failure.BLOCKED_URL -> UpdateError.BLOCKED
            UpdateRules.Failure.TOO_LARGE -> UpdateError.TOO_LARGE
            UpdateRules.Failure.HASH_MISMATCH -> UpdateError.HASH
            UpdateRules.Failure.WRONG_PACKAGE -> UpdateError.PACKAGE
            UpdateRules.Failure.NOT_NEWER -> UpdateError.NOT_NEWER
            UpdateRules.Failure.SIGNER_MISMATCH -> UpdateError.SIGNER
            UpdateRules.Failure.INSTALL, null -> UpdateError.GENERIC
        }
        // Only what a second try can fix; a verification failure stays (nothing was installed).
        val canRetry = failure == UpdateRules.Failure.NETWORK || failure == UpdateRules.Failure.INSTALL || failure == null
        return UpdateView.Failed(error, if (canRetry) step else null)
    }

    /** What closing the screen (`updateCancel`: its buttons, or Back on the page, T64.7) does. */
    enum class Close {
        /** No screen. */
        IGNORE,

        /**
         * A step runs: the screen goes, the step goes on (as Back left the earlier UpdateActivity's
         * thread running) and shows the screen again once it ends ([showsAgain]).
         */
        HIDE,

        /** The screen closes; the flow forgets the release it found. */
        CLOSE,
    }

    fun close(view: UpdateView): Close = when {
        view == UpdateView.Idle -> Close.IGNORE
        view.running -> Close.HIDE
        else -> Close.CLOSE
    }

    /**
     * Whether a hidden screen ([Close.HIDE]) comes back with [next]: once the step no longer runs
     * (its result, an error, Android's install confirmation). Progress of the running step stays
     * hidden. So the confirmation the install asks for, and a failure, are never left unseen.
     */
    fun showsAgain(next: UpdateView): Boolean = !next.running

    /** What MainActivity saves about the screen across recreation (no install result to save). */
    enum class Saved {
        NONE,

        /** Shown: the new instance opens it again ([UpdateIntents.Launch.REOPEN]). */
        OPEN,

        /**
         * Hidden while its step runs ([Close.HIDE]): the new instance takes the step over hidden
         * ([UpdateIntents.Launch.REOPEN_HIDDEN], [UpdateJob]), so its result or failure still
         * opens the screen; after process death it checks again, hidden.
         */
        HIDDEN,
    }

    fun saved(view: UpdateView, hidden: Boolean): Saved = when {
        view == UpdateView.Idle -> Saved.NONE
        hidden && view.running -> Saved.HIDDEN
        else -> Saved.OPEN
    }

    /** A terminal install result (anything but PENDING_USER_ACTION). */
    fun installResult(status: Int): UpdateView = when (status) {
        PackageInstaller.STATUS_SUCCESS -> UpdateView.Done
        PackageInstaller.STATUS_FAILURE_ABORTED -> UpdateView.Aborted
        PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
            UpdateView.Failed(UpdateError.CONFLICT)
        PackageInstaller.STATUS_FAILURE_STORAGE -> UpdateView.Failed(UpdateError.STORAGE)
        else -> installFailed(status)
    }

    fun installFailed(status: Int): UpdateView.Failed = UpdateView.Failed(UpdateError.INSTALL, status = status)

    /** What to do with an install-session result. */
    sealed interface StatusStep {
        /** A late result of a replaced, abandoned or finished session: not the screen's business. */
        data object Ignore : StatusStep

        /** Show Android's confirmation (only after checking it targets the system installer). */
        data object Confirm : StatusStep
        data class Show(val view: UpdateView) : StatusStep
    }

    /**
     * Classifies an install result. [redraw]: the same result shown again after the activity was
     * recreated (not classified again, and the confirmation is not started twice). [sessions]
     * decides CURRENT / UNKNOWN / STALE: after process death it is empty, so the result is
     * UNKNOWN and still shown (the system dialog may have been open while the process died).
     */
    fun statusStep(status: Int, sessionId: Int, redraw: Boolean, sessions: InstallSessions): StatusStep {
        val terminal = status != PackageInstaller.STATUS_PENDING_USER_ACTION
        if (redraw) return StatusStep.Show(if (terminal) installResult(status) else UpdateView.Waiting)
        if (sessions.onResult(sessionId, terminal) == InstallSessions.Verdict.STALE) return StatusStep.Ignore
        return if (terminal) StatusStep.Show(installResult(status)) else StatusStep.Confirm
    }
}

/**
 * How the update screen is reached (T64.6). MainActivity is exported (launcher, assist), so it
 * honours the update actions only when they arrive through [ENTRY], a non-exported alias of
 * MainActivity: no other app can open it, so neither a fake install result (whose confirmation
 * intent the shell would start) nor a forged "show" request can come in from outside.
 *
 * - The launcher shortcut goes to [UpdateShortcutActivity] (no view, its own task affinity, so
 *   the launcher's CLEAR_TASK never clears the conversation), which starts [ENTRY] with
 *   [ACTION_SHOW_UPDATES] and finishes at once.
 * - [Updater]'s install-status PendingIntent targets [ENTRY] with [ACTION_INSTALL_STATUS]: the
 *   running MainActivity gets it in `onNewIntent`, or `onCreate` after process death.
 *
 * [ENTRY] keeps the name of the earlier UpdateActivity, so a status PendingIntent created by the
 * previous version (the update that removed that activity) still finds a target.
 */
object UpdateIntents {
    const val ACTION_SHOW_UPDATES = "app.shadowassistant.android.action.SHOW_UPDATES"
    const val ACTION_INSTALL_STATUS = "app.shadowassistant.android.action.UPDATE_INSTALL_STATUS"

    /** The non-exported `<activity-alias>` of MainActivity (AndroidManifest.xml). */
    const val ENTRY = "app.shadowassistant.android.UpdateActivity"

    /**
     * Brings the existing MainActivity (singleTask) to the front with `onNewIntent`. Never
     * CLEAR_TASK / CLEAR_TOP: the open conversation and its WebView stay as they are.
     */
    const val SHOW_FLAGS = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP

    /** The install-status intent's flags (as before T64.6). */
    const val STATUS_FLAGS = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP

    enum class Route { SHOW, STATUS, NONE }

    /** [component]: the intent's component class name. Only [ENTRY] carries an update action. */
    fun route(action: String?, component: String?): Route = when {
        component != ENTRY -> Route.NONE
        action == ACTION_SHOW_UPDATES -> Route.SHOW
        action == ACTION_INSTALL_STATUS -> Route.STATUS
        else -> Route.NONE
    }

    enum class Launch {
        /** Recreated with a saved install result: show its screen again ([UpdateFlow.statusStep] redraw). */
        REDRAW_STATUS,

        /** Recreated while the screen was open without a result: open it again (the running step taken over, else a new check). */
        REOPEN,

        /** Recreated while the screen was hidden over a running step: take it over (else check again), still hidden. */
        REOPEN_HIDDEN,

        /** Handle the launch intent's install result. */
        STATUS,

        /** Open the screen (a new check). */
        SHOW,
        NONE,
    }

    /**
     * What MainActivity's `onCreate` does about the update screen. [restored]: there is saved
     * state, so the launch intent was already handled by the instance before (a repeat must not
     * be classified again: it would start the confirmation twice or be dropped as stale).
     * [fromHistory]: the launch intent has `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`. With no task
     * left, the alias's SHOW / STATUS intent became the task's root intent; Recents restarting the
     * task without saved state (API 29/30 Back, package update, reboot) delivers it again, already
     * handled: no new check, and no confirmation of a finished session.
     */
    fun launch(
        restored: Boolean,
        savedStatus: Boolean,
        savedOpen: Boolean,
        fromHistory: Boolean,
        route: Route,
        savedHidden: Boolean = false,
    ): Launch = when {
        savedStatus -> Launch.REDRAW_STATUS
        savedOpen -> Launch.REOPEN
        savedHidden -> Launch.REOPEN_HIDDEN
        restored -> Launch.NONE
        fromHistory -> Launch.NONE
        route == Route.STATUS -> Launch.STATUS
        route == Route.SHOW -> Launch.SHOW
        else -> Launch.NONE
    }
}
