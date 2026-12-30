package app.shadowassistant.android

import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs [HealthSync] with the app's token and the Core address that answers now ([CoreProbe.reach]): every hour, when
 * the app opens and from the page's button. Nothing is enqueued before the user allowed a health type.
 */
class HealthWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        // One run at a time; what a second one would send, the first one does.
        if (!busy.compareAndSet(false, true)) return Result.success()
        onChange?.invoke()
        val result = try {
            sync()
        } catch (e: Exception) {
            // Never let an exception reach WorkManager's log: its message could carry a header or a health value.
            Log.w(TAG, "health: unexpected ${e.javaClass.simpleName}; giving up")
            HealthSync.Result.END
        } finally {
            busy.set(false)
            onChange?.invoke()
        }
        // Appended: this may be that same unique work, which must not cancel itself.
        val again = rerun.getAndSet(false)
        if (again || result == HealthSync.Result.MORE) enqueueOnce(applicationContext, ExistingWorkPolicy.APPEND_OR_REPLACE)
        return when (result) {
            HealthSync.Result.DONE, HealthSync.Result.END, HealthSync.Result.MORE -> Result.success()
            HealthSync.Result.RETRY -> if (runAttemptCount < CaseBattery.MAX_RETRIES) Result.retry() else Result.failure()
        }
    }

    private fun sync(): HealthSync.Result {
        val ctx = applicationContext
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return HealthSync.Result.END
        val types = HealthPermissions.readable(ctx)
        if (types.isEmpty()) {
            // Taken back: the next app start with a permission enqueues it again.
            WorkManager.getInstance(ctx).cancelUniqueWork(HOURLY)
            return HealthSync.Result.END
        }
        val granted = HealthPermissions.granted(ctx)
        val background = granted(HealthTypes.BACKGROUND)
        // Without the background permission Health Connect answers an app that is not in front with nothing, which looks
        // like "no data". So a run that lost the front once ends, also when the app is back.
        val left = AppFront.left
        val stopped = { isStopped || !(background || (AppFront.resumed && AppFront.left == left)) }
        if (stopped()) return HealthSync.Result.END
        val localNetwork = ctx.checkSelfPermission(LocalNetworkPermission.PERMISSION) == PackageManager.PERMISSION_GRANTED
        if (LocalNetworkPermission.missing(Build.VERSION.SDK_INT, localNetwork)) return HealthSync.Result.END
        val storage = AppStorage.bridge(ctx) { Log.w(TAG, it) }
        if (storage.connection() == null) return HealthSync.Result.END // not set up
        val connection = if (reachable(ctx)) CoreProbe.reach(storage) else null
        if (connection == null) {
            AppStorage.health(ctx).failed(HealthSync.NETWORK)
            return HealthSync.Result.END
        }
        val url = CaseBattery.deviceUrl(connection.coreUrl, HealthSync.PATH) ?: return HealthSync.Result.END
        if (!CaseBattery.headerSafeToken(connection.token)) return HealthSync.Result.END
        val data = HealthReader.open(ctx) ?: return HealthSync.Result.END
        return HealthSync(
            store = AppStorage.health(ctx),
            http = { body ->
                try {
                    CoreProbe.proven(connection) { CoreHttp.request(url, connection.token, body, READ_TIMEOUT_MS) }
                } catch (e: IOException) {
                    Log.w(TAG, "health: Core not reached (${e.javaClass.simpleName})")
                    null
                }
            },
            data = data,
            types = types,
            history = granted(HealthTypes.HISTORY),
            now = System::currentTimeMillis,
            pace = pace,
            stopped = stopped,
            log = { Log.w(TAG, it) },
        ).run()
    }

    /** Asks the phone only, no request goes out. Unknown = try. ACCESS_NETWORK_STATE comes with WorkManager's manifest. */
    private fun reachable(ctx: Context): Boolean {
        val connectivity = ctx.getSystemService(ConnectivityManager::class.java) ?: return true
        val network = connectivity.getNetworkCapabilities(connectivity.activeNetwork) ?: return true
        return HealthSync.reachable(
            cellular = network.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
            vpn = network.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
        )
    }

    companion object {
        private const val TAG = "Shadow"
        private const val HOURLY = "health.hourly"
        private const val ONCE = "health.once"

        /** The Core answers after the files are on disk; its first upload of a type reads that type's files. */
        private const val READ_TIMEOUT_MS = 30_000
        private const val OPEN_AFTER_MS = 10 * 60_000L

        private val busy = AtomicBoolean(false)

        /** Asked for while a run was on ([syncNow]'s `again`): one more after it. */
        private val rerun = AtomicBoolean(false)

        /** For all runs of the process: the Core counts them together. */
        private val pace = HealthPace(SystemClock::elapsedRealtime, Thread::sleep)

        val running: Boolean get() = busy.get()

        /** Called on the worker's thread when a run begins or ends. */
        @Volatile
        var onChange: (() -> Unit)? = null

        /** The app came to the front: the hourly work is there, and a run now unless one just was. */
        fun onAppOpen(context: Context) {
            if (HealthPermissions.readable(context).isEmpty()) return
            enqueueHourly(context)
            val last = AppStorage.health(context).lastOk ?: 0
            if (System.currentTimeMillis() - last !in 0..OPEN_AFTER_MS) {
                // Without the background permission a run still on ends by itself: it lost the front.
                syncNow(context, again = !HealthPermissions.granted(context)(HealthTypes.BACKGROUND))
            }
        }

        /**
         * A run now, also when one waits for its next attempt. While one runs nothing is added, except with [again]
         * (that run does not have the new permissions, or is about to end): then one follows it.
         */
        fun syncNow(context: Context, again: Boolean = false) {
            if (HealthPermissions.readable(context).isEmpty()) return
            enqueueHourly(context)
            // Set before the look at the run: one that ends in between still sees it.
            if (again) rerun.set(true)
            if (running) return
            rerun.set(false)
            enqueueOnce(context, ExistingWorkPolicy.REPLACE)
        }

        private fun connected() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        private fun enqueueHourly(context: Context) = enqueue(context) {
            val request = PeriodicWorkRequestBuilder<HealthWorker>(1, TimeUnit.HOURS).setConstraints(connected()).build()
            enqueueUniquePeriodicWork(HOURLY, ExistingPeriodicWorkPolicy.KEEP, request)
        }

        private fun enqueueOnce(context: Context, policy: ExistingWorkPolicy) = enqueue(context) {
            enqueueUniqueWork(ONCE, policy, OneTimeWorkRequestBuilder<HealthWorker>().setConstraints(connected()).build())
        }

        private inline fun enqueue(context: Context, work: WorkManager.() -> Unit) {
            try {
                WorkManager.getInstance(context.applicationContext).work()
            } catch (e: IllegalStateException) {
                Log.w(TAG, "health: could not enqueue (${e.javaClass.simpleName})")
            }
        }
    }
}
