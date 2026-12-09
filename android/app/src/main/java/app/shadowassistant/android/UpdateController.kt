package app.shadowassistant.android

import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.provider.Settings
import android.util.Log
import androidx.core.net.toUri

/**
 * "Güncellemeleri denetle" without a view of its own (T64.6, docs/10 D5): check → confirm →
 * "install unknown apps" access if needed → download + verify → system install dialog. Only on
 * user action; nothing runs in the background on its own. The page draws each [view] (event
 * `updateState`) and sends the user's choice back ([open], [install], [openInstallSettings],
 * [cancel]); the verification and the install stay here ([Updater], [UpdateRules],
 * [InstallSessions]).
 *
 * Main thread only. One per MainActivity. The background step reports to the process's
 * [Updater.job], not to this controller: after [release] the step goes on, and the controller of
 * a MainActivity recreated in the same process takes it over ([reopen]); an install it commits
 * still reports to that MainActivity through the status PendingIntent.
 */
class UpdateController(
    private val activity: Activity,
    private val main: Handler,
    private val onChange: (UpdateView) -> Unit,
) {
    var view: UpdateView = UpdateView.Idle
        private set

    /** Closed while a step runs (T64.7, [UpdateFlow.Close.HIDE]): the page shows no screen. */
    private var hidden = false

    /** What the page shows: [view], or no screen while it is hidden. */
    val screen: UpdateView get() = if (hidden) UpdateView.Idle else view

    /** What MainActivity saves across recreation ([UpdateFlow.saved]). */
    val saved: UpdateFlow.Saved get() = UpdateFlow.saved(view, hidden)

    private var available: Updater.Check.Available? = null
    private var waitingForInstallAccess = false
    private var released = false

    /** This controller as the owner of [Updater.job] (the step's progress and result). */
    private val owner = UpdateJob.Owner<Updater.Check.Available> { next, found, finished ->
        if (released) return@Owner
        if (finished) available = found
        show(next)
    }

    /**
     * The last install result the screen showed (also those delivered to `onNewIntent`, which do
     * not replace the activity's intent). Saved across recreation by MainActivity, so the screen
     * comes back to that result ([UpdateIntents.Launch.REDRAW_STATUS]).
     */
    var lastStatus: Intent? = null
        private set

    /**
     * Opens the screen: the launcher shortcut, the version panel (`openUpdates`), "Tekrar dene"
     * after a failed check (`updateCheck`). While a step runs (also one an earlier MainActivity
     * started) it only shows that step again; otherwise a new check (as the old screen always
     * began with one).
     */
    fun open() {
        hidden = false
        if (view.running) {
            show(view)
            return
        }
        if (takeOver(takeFinished = false)) return
        startCheck()
    }

    /**
     * After recreation with the screen open ([UpdateFlow.Saved.OPEN]) or hidden over a running
     * step ([UpdateFlow.Saved.HIDDEN], [hidden]). In the same process the old instance's step
     * goes on in [Updater.job]: this takes it over, hidden or not as before, and its result (also
     * one that ended in between) opens the screen. After process death there is no step: a new
     * check, hidden or not.
     */
    fun reopen(hidden: Boolean) {
        if (view.running) return
        this.hidden = hidden
        if (takeOver(takeFinished = true)) return
        startCheck()
    }

    /** Becomes the owner of the process's active step, if any ([UpdateJob.attach]). */
    private fun takeOver(takeFinished: Boolean): Boolean {
        when (val found = Updater.job.attach(owner, takeFinished)) {
            null -> return false
            is UpdateJob.Found.Running -> show(found.view)
            is UpdateJob.Found.Finished -> {
                available = found.available
                show(found.view)
            }
        }
        return true
    }

    /** "Güncelle", or "Tekrar dene" after a failed download/install. Ignored in any other state. */
    fun install() {
        val check = available ?: return
        val current = view
        if (current is UpdateView.Available || (current is UpdateView.Failed && current.retry == UpdateRetry.INSTALL)) {
            startDownload(check)
        }
    }

    /** "Ayarları aç" on the install access screen: Android's "install unknown apps" page for this app. */
    fun openInstallSettings() {
        if (view != UpdateView.NeedInstallAccess) return
        try {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:${activity.packageName}".toUri()))
        } catch (e: Exception) {
            Log.w(TAG, "update: no unknown-sources settings screen (${e.javaClass.simpleName})")
            show(UpdateView.NeedInstallAccessManual)
        }
    }

    /**
     * "Vazgeç" / "Kapat", or Back on the page (T64.7): closes the screen. While a step runs (no
     * button then, only Back) it only hides it: the step goes on and its result opens it again.
     */
    fun cancel() {
        when (UpdateFlow.close(view)) {
            UpdateFlow.Close.IGNORE -> Unit
            UpdateFlow.Close.HIDE -> if (!hidden) {
                hidden = true
                onChange(screen)
            }
            UpdateFlow.Close.CLOSE -> {
                available = null
                waitingForInstallAccess = false
                lastStatus = null
                show(UpdateView.Idle)
            }
        }
    }

    /** Back from the "install unknown apps" screen: continue if access was granted. */
    fun onResume() {
        if (waitingForInstallAccess && activity.packageManager.canRequestPackageInstalls()) {
            waitingForInstallAccess = false
            available?.let(::startDownload)
        }
    }

    fun release() {
        released = true
        Updater.job.detach(owner)
    }

    private fun show(next: UpdateView) {
        view = next
        if (hidden && !UpdateFlow.showsAgain(next)) return
        hidden = false
        onChange(next)
    }

    private fun startCheck() {
        available = null
        waitingForInstallAccess = false
        lastStatus = null
        if (Updater.job.active || !Updater.inFlight.compareAndSet(false, true)) {
            show(UpdateView.Busy)
            return
        }
        show(UpdateView.Checking)
        Updater.job.begin(UpdateView.Checking, owner)
        runCheck(Updater(activity), Updater.job, main)
    }

    private fun startDownload(check: Updater.Check.Available) {
        lastStatus = null
        if (!activity.packageManager.canRequestPackageInstalls()) {
            waitingForInstallAccess = true
            show(UpdateView.NeedInstallAccess)
            return
        }
        if (Updater.job.active || !Updater.inFlight.compareAndSet(false, true)) {
            show(UpdateView.Busy)
            return
        }
        show(UpdateView.Downloading(0))
        Updater.job.begin(UpdateView.Downloading(0), owner, check)
        runDownload(Updater(activity), check, Updater.job, main)
    }

    /**
     * Result of the install session ([Updater.install]). [redraw]: the same intent shown again
     * after recreation ([UpdateFlow.statusStep]).
     */
    fun handleStatus(intent: Intent, redraw: Boolean = false) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, Updater.NO_SESSION)
        when (val step = UpdateFlow.statusStep(status, sessionId, redraw, Updater.sessions)) {
            // A late result of a replaced, abandoned or finished session (e.g. the ABORTED of a
            // session a newer flow abandoned): not this screen's business.
            UpdateFlow.StatusStep.Ignore -> Log.i(TAG, "update: ignoring status of a stale session")
            is UpdateFlow.StatusStep.Show -> {
                lastStatus = intent
                if (step.view is UpdateView.Failed) Log.w(TAG, "update: install status=$status")
                show(step.view)
            }
            UpdateFlow.StatusStep.Confirm -> {
                lastStatus = intent
                val confirm = confirmIntent(intent)
                if (confirm == null) {
                    show(UpdateFlow.installFailed(status))
                    return
                }
                show(UpdateView.Waiting)
                try {
                    activity.startActivity(confirm)
                } catch (e: Exception) {
                    Log.w(TAG, "update: confirmation could not be shown (${e.javaClass.simpleName})")
                    show(UpdateFlow.installFailed(status))
                }
            }
        }
    }

    /**
     * The installer's confirmation screen. Launched only if it resolves to a system app (the
     * package installer), without any URI grant flags: the extra is never trusted blindly.
     */
    private fun confirmIntent(intent: Intent): Intent? {
        val confirm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        } ?: return null
        confirm.removeFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION,
        )
        val pm = activity.packageManager
        val target = confirm.resolveActivity(pm) ?: return null
        val info = try {
            pm.getApplicationInfo(target.packageName, 0)
        } catch (_: PackageManager.NameNotFoundException) {
            return null
        }
        return if (info.flags and ApplicationInfo.FLAG_SYSTEM != 0) confirm else null
    }

    /**
     * The step threads report only to [job] (through [main]): they hold no controller or
     * activity, so a recreated MainActivity takes their result over ([reopen]).
     */
    private companion object {
        const val TAG = "Shadow"

        fun runCheck(updater: Updater, job: UpdateJob<Updater.Check.Available>, main: Handler) {
            Thread {
                val result = runCatching { updater.check() }
                Updater.inFlight.set(false)
                main.post {
                    result.fold(
                        onSuccess = { check ->
                            when (check) {
                                is Updater.Check.UpToDate -> job.finish(UpdateView.UpToDate(check.installedName), null)
                                is Updater.Check.Available ->
                                    job.finish(UpdateView.Available(check.release.versionName, check.installedName), check)
                            }
                        },
                        onFailure = { job.finish(failed(it, UpdateRetry.CHECK), null) },
                    )
                }
            }.start()
        }

        fun runDownload(updater: Updater, check: Updater.Check.Available, job: UpdateJob<Updater.Check.Available>, main: Handler) {
            Thread {
                var lastPercent = -1
                val result = runCatching {
                    val apk = updater.download(check.release, check.manifest) { done, total ->
                        val percent = if (total > 0) ((done * 100) / total).toInt().coerceIn(0, 100) else 0
                        if (percent != lastPercent) {
                            lastPercent = percent
                            main.post { job.progress(UpdateView.Downloading(percent)) }
                        }
                    }
                    main.post { job.progress(UpdateView.Installing) }
                    updater.install(apk)
                }
                Updater.inFlight.set(false)
                main.post {
                    result.fold(
                        // The result may already be here (Android can fail a session at once): then
                        // its screen (with buttons) stays; "waiting" must not replace it.
                        onSuccess = { sessionId ->
                            job.finish(if (Updater.sessions.hasEnded(sessionId)) null else UpdateView.Waiting)
                        },
                        onFailure = { job.finish(failed(it, UpdateRetry.INSTALL)) },
                    )
                }
            }.start()
        }

        fun failed(error: Throwable, step: UpdateRetry): UpdateView.Failed {
            val failure = (error as? UpdateRules.UpdateException)?.failure
            Log.w(TAG, "update failed: ${failure ?: error.javaClass.simpleName}")
            return UpdateFlow.failed(failure, step)
        }
    }
}
