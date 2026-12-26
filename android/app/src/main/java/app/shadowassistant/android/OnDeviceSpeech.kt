package app.shadowassistant.android

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log

/**
 * Where Android itself promises that recognition stays on the phone (T97.1).
 *
 * The one API with that promise is `SpeechRecognizer.createOnDeviceSpeechRecognizer`: the system binds the
 * on-device service of its own configuration, or it fails. `createSpeechRecognizer` may stream the audio to a
 * server, also with `EXTRA_PREFER_OFFLINE`, which is only a wish. So it is never used here, on no level:
 *
 * - below 31 the on-device API does not exist: not available;
 * - 31 to [LAST_CHECKED_API]: the on-device API;
 * - above: not available. Google's reference already marks the API as deprecated for a coming level, in favour of
 *   exactly that wish, so what it does there has to be read again before [LAST_CHECKED_API] is raised.
 */
object OnDevicePolicy {
    const val FIRST_API = 31

    /** The newest level whose on-device API was checked: SDK 37, where it is not deprecated. */
    const val LAST_CHECKED_API = 37

    fun guaranteed(sdk: Int): Boolean = sdk in FIRST_API..LAST_CHECKED_API
}

/** What a [SpeechEngine] reports, on the main thread. */
interface SpeechEvents {
    /** The microphone is open. */
    fun ready()
    fun level(rmsDb: Float)
    fun result(text: String)

    /** [code]: a `SpeechRecognizer.ERROR_*` value. */
    fun error(code: Int)
}

/** One recognizer for one utterance. Main thread only. */
interface SpeechEngine {
    fun start(events: SpeechEvents)

    /** The user has finished speaking; a result or an error follows. */
    fun finish()

    /** Closes the microphone and the recognizer; also ends a running recognition. */
    fun destroy()
}

/**
 * The on-device recognizer as a [Recorder] of [CaptureController], so that permission, pause, cancel and "one
 * capture at a time" are the same rules as for a recording. Its session answers with [RecognizedText] instead of
 * audio. Kept free of Android calls (unit-tested); [AndroidOnDeviceEngine] is the real engine.
 *
 * - The recognizer decides itself when the utterance is over. The session keeps its result or error for the
 *   `stopCapture` that follows, and [onEnded] tells the page to send it now.
 * - Each attempt has its own [Attempt], destroyed with its first end: a late callback changes nothing.
 * - Every failure ends here. Nothing else is tried.
 */
class OnDeviceRecorder(
    private val engine: () -> SpeechEngine?,
    private val focus: FocusHold,
    private val after: (delayMs: Long, task: () -> Unit) -> Unit,
    private val onEnded: () -> Unit,
) : Recorder {
    /** Audio focus while listening, as for a recording. */
    interface FocusHold {
        fun acquire()
        fun release()
    }

    @Volatile
    private var level = 0f
    private var live: Attempt? = null

    override fun level(): Float = level

    override fun start(done: (RecordingSession?, String?) -> Unit) {
        live?.discard()
        val created = engine() ?: return done(null, ErrorCode.NOT_SUPPORTED)
        val attempt = Attempt(created, done)
        live = attempt
        focus.acquire()
        after(START_TIMEOUT_MS) { attempt.startTimedOut() }
        try {
            created.start(attempt)
        } catch (_: SecurityException) {
            attempt.error(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS)
        }
    }

    override fun abandonStart() {
        live?.abandonStart()
    }

    private inner class Attempt(
        private val engine: SpeechEngine,
        private var started: ((RecordingSession?, String?) -> Unit)?,
    ) : SpeechEvents, RecordingSession {
        /** The result or failure; the engine is gone with it. */
        private var outcome: Captured? = null
        private var stopped: ((Captured?) -> Unit)? = null

        override fun ready() {
            val done = started ?: return
            started = null
            done(this, null)
        }

        override fun level(rmsDb: Float) {
            if (outcome == null) level = levelOf(rmsDb)
        }

        override fun result(text: String) {
            val said = text.trim()
            end(if (said.isEmpty()) CaptureFailed(ErrorCode.NO_SPEECH) else RecognizedText(said))
        }

        override fun error(code: Int) = end(CaptureFailed(errorCode(code)))

        override fun stop(done: (Captured?) -> Unit) {
            outcome?.let { return done(it) }
            stopped = done
            engine.finish()
            after(RESULT_TIMEOUT_MS) { end(CaptureFailed(ErrorCode.RECOGNIZER_FAILED)) }
        }

        /** Also after [stop], while its answer is awaited: that one is then `cancelled`. */
        override fun discard() = end(CaptureFailed(ErrorCode.CANCELLED), tell = false)

        fun startTimedOut() {
            if (started != null) end(CaptureFailed(ErrorCode.RECOGNIZER_FAILED))
        }

        fun abandonStart() {
            if (started != null) end(CaptureFailed(ErrorCode.CAPTURE_ABORTED))
        }

        /** The first end counts. [tell]: the page has not asked for the result yet and should. */
        private fun end(result: Captured, tell: Boolean = true) {
            if (outcome != null) return
            outcome = result
            if (live === this) live = null
            level = 0f
            engine.destroy()
            focus.release()
            val starting = started
            val stopping = stopped
            started = null
            stopped = null
            when {
                // A result without `ready` before it cannot be asked for: the start has failed.
                starting != null -> starting(null, (result as? CaptureFailed)?.code ?: ErrorCode.RECOGNIZER_FAILED)
                stopping != null -> stopping(result)
                tell -> onEnded()
            }
        }
    }

    companion object {
        /** Both below the page's own limit for a bridge call (15 s, docs/03 §4.2). */
        const val START_TIMEOUT_MS = 8_000L
        const val RESULT_TIMEOUT_MS = 8_000L

        /** `onRmsChanged` is documented without a range; recognizers report about -2 to 10 dB. */
        fun levelOf(rmsDb: Float): Float = if (rmsDb.isNaN()) 0f else ((rmsDb + 2f) / 12f).coerceIn(0f, 1f)

        fun errorCode(error: Int): String = when (error) {
            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
            -> ErrorCode.LANGUAGE_UNAVAILABLE
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> ErrorCode.NO_SPEECH
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> ErrorCode.PERMISSION_DENIED
            SpeechRecognizer.ERROR_AUDIO,
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
            SpeechRecognizer.ERROR_TOO_MANY_REQUESTS,
            -> ErrorCode.BUSY
            else -> ErrorCode.RECOGNIZER_FAILED
        }
    }
}

/**
 * `SpeechRecognizer` made with `createOnDeviceSpeechRecognizer` (see [OnDevicePolicy]). That call takes no component
 * and does not look at the default recognizer, so it cannot end up at another app's service or at our own refusing one
 * (`assist/AssistServices.kt`). A missing Turkish language pack is an error; its download is never asked for.
 */
class AndroidOnDeviceEngine private constructor(private val recognizer: SpeechRecognizer) : SpeechEngine {
    override fun start(events: SpeechEvents) {
        recognizer.setRecognitionListener(Listener(events))
        recognizer.startListening(
            Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, LANGUAGE)
                // Not what keeps the audio here (the on-device recognizer does); it only says the same once more.
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true),
        )
    }

    override fun finish() = recognizer.stopListening()

    override fun destroy() = recognizer.destroy()

    private class Listener(private val events: SpeechEvents) : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) = events.ready()
        override fun onRmsChanged(rmsdB: Float) = events.level(rmsdB)
        override fun onResults(results: Bundle?) =
            events.result(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
        override fun onError(error: Int) {
            Log.i(TAG, "on-device recognition ended with error $error")
            events.error(error)
        }
        override fun onBeginningOfSpeech() = Unit
        override fun onBufferReceived(buffer: ByteArray?) = Unit
        override fun onEndOfSpeech() = Unit
        override fun onPartialResults(partialResults: Bundle?) = Unit
        override fun onEvent(eventType: Int, params: Bundle?) = Unit
    }

    companion object {
        private const val TAG = "ShadowSpeech"
        const val LANGUAGE = "tr-TR"

        fun available(context: Context): Boolean =
            Build.VERSION.SDK_INT >= OnDevicePolicy.FIRST_API &&
                OnDevicePolicy.guaranteed(Build.VERSION.SDK_INT) &&
                SpeechRecognizer.isOnDeviceRecognitionAvailable(context)

        /** Null: this phone has no on-device recognizer (any more). */
        fun create(context: Context): AndroidOnDeviceEngine? {
            if (Build.VERSION.SDK_INT < OnDevicePolicy.FIRST_API || !available(context)) return null
            return try {
                AndroidOnDeviceEngine(SpeechRecognizer.createOnDeviceSpeechRecognizer(context))
            } catch (_: UnsupportedOperationException) {
                null
            }
        }

        fun focusHold(focus: AudioFocus) = object : OnDeviceRecorder.FocusHold {
            override fun acquire() = focus.acquire(FOCUS_OWNER) { /* as for a recording: listening goes on */ }
            override fun release() = focus.release(FOCUS_OWNER)
        }

        private const val FOCUS_OWNER = "speech"

        fun delayed(main: Handler): (Long, () -> Unit) -> Unit = { ms, task -> main.postDelayed(task, ms) }
    }
}
