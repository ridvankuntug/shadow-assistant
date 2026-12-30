package app.shadowassistant.android

import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.IOException
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

private const val TAG = "Shadow"

/** Starts Firebase before anything else runs in the process: a push may be what started it. */
class ShadowApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val values = AppStorage.push(this) { Log.w(TAG, it) }.firebase() ?: return
        PushFirebase.start(this, values)
    }
}

/**
 * Firebase without its Gradle plugin and `google-services.json` (T60): the values come from the Core
 * ([PushSync]), so none is in this repository or the APK. Until they are known Firebase is not started,
 * and nothing of it contacts Google.
 */
object PushFirebase {
    /** True = Firebase runs with [values]; false = with others until the next process start, or not at all. */
    fun start(context: Context, values: FirebaseValues): Boolean = try {
        val options = FirebaseOptions.Builder()
            .setApplicationId(values.applicationId)
            .setApiKey(values.apiKey)
            .setProjectId(values.projectId)
            .setGcmSenderId(values.senderId)
            .build()
        val running = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
        (running ?: FirebaseApp.initializeApp(context.applicationContext, options)).options == options
    } catch (e: RuntimeException) {
        Log.w(TAG, "push: Firebase not started (${e.javaClass.simpleName})")
        false
    }
}

/** Whether the activity is in front; its page then shows or says what comes in. */
object AppFront {
    @Volatile
    var resumed = false
        set(value) {
            if (field && !value) left++
            field = value
        }

    /** How often the app left the front: tells a run that it did, also when it is back already (T101). */
    @Volatile
    var left = 0
        private set
}

/** Receives the Core's push messages, also while the app is closed (FCM starts the process). */
class ShadowMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        val registration = AppStorage.push(this) { Log.w(TAG, it) }.registration()
        val now = System.currentTimeMillis()
        val clear = registration?.let { PushClear.open(message.data, it) }
        if (clear != null) {
            AppStorage.shownItems(this).clear(clear.items, now, Notifier(this)::cancelItem)
            return
        }
        val push = registration?.let { PushMessage.open(message.data, it) }
        if (push == null || !push.fresh(now)) {
            Log.w(TAG, "push: message ignored (${if (push == null) "not readable" else "too old"})")
            return
        }
        val shown = AppStorage.shownItems(this)
        // On a background thread of FCM's, so waiting is fine.
        if (pageTakes({ AppFront.resumed }, { shown.has(push.item, push.raise) }, Thread::sleep)) return
        if (!shown.take(push.item, push.raise, now)) return
        shown.show(push.item) { Notifier(this).notifyItem(push.item, push.title, push.body, push.urgent) }
    }

    override fun onNewToken(token: String) = PushWorker.enqueue(this)
}

/** Runs [PushSync] with the Core address that answers now ([CoreProbe.reach]), as [CaseBatteryWorker] does for the case battery. */
class PushWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = try {
        when (sync()) {
            PushSync.Result.DONE -> Result.success()
            PushSync.Result.RETRY -> if (runAttemptCount < CaseBattery.MAX_RETRIES) Result.retry() else Result.failure()
            PushSync.Result.GIVE_UP -> {
                Log.w(TAG, "push: registration not possible; tried again when the app is opened")
                Result.failure()
            }
        }
    } catch (e: Exception) {
        // Never let an exception reach WorkManager's log: its message could carry a header value.
        Log.w(TAG, "push: unexpected ${e.javaClass.simpleName}; giving up")
        Result.failure()
    }

    private fun sync(): PushSync.Result {
        val ctx = applicationContext
        val localNetwork = ctx.checkSelfPermission(LocalNetworkPermission.PERMISSION) == PackageManager.PERMISSION_GRANTED
        if (LocalNetworkPermission.missing(Build.VERSION.SDK_INT, localNetwork)) return PushSync.Result.DONE
        val storage = AppStorage.bridge(ctx) { Log.w(TAG, it) }
        if (!CaseBattery.headerSafeToken(storage.connection()?.token)) return PushSync.Result.DONE
        val connection = CoreProbe.reach(storage) ?: return PushSync.Result.RETRY
        val url = CaseBattery.deviceUrl(connection.coreUrl, PushSync.PATH) ?: return PushSync.Result.DONE
        return PushSync(
            store = AppStorage.push(ctx) { Log.w(TAG, it) },
            http = { body ->
                try {
                    CoreProbe.proven(connection) { CoreHttp.request(url, connection.token, body) }
                } catch (e: IOException) {
                    Log.w(TAG, "push: Core not reached (${e.javaClass.simpleName})")
                    null
                }
            },
            startFirebase = { PushFirebase.start(ctx, it) },
            fcmToken = ::fcmToken,
        ).run()
    }

    private fun fcmToken(renew: Boolean): String? = try {
        val messaging = FirebaseMessaging.getInstance()
        if (renew) await(messaging.deleteToken())
        await(messaging.token)
    } catch (e: ExecutionException) {
        // No Play services, no network, or Google refused the client values.
        Log.w(TAG, "push: no FCM token (${e.cause?.javaClass?.simpleName})")
        null
    } catch (_: TimeoutException) {
        Log.w(TAG, "push: no FCM token (timeout)")
        null
    }

    private fun <T> await(task: Task<T>): T = Tasks.await(task, FCM_TIMEOUT_S, TimeUnit.SECONDS)

    companion object {
        private const val WORK_NAME = "push.register"
        private const val FCM_TIMEOUT_S = 30L

        /** After a start or return of the app, a changed Core or token, and a new FCM token. The newest settings count. */
        fun enqueue(context: Context) {
            val request = OneTimeWorkRequestBuilder<PushWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            try {
                WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.REPLACE, request)
            } catch (e: IllegalStateException) {
                Log.w(TAG, "push: could not enqueue (${e.javaClass.simpleName})")
            }
        }
    }
}
