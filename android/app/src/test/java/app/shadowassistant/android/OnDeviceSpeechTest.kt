package app.shadowassistant.android

import android.speech.SpeechRecognizer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class OnDeviceSpeechTest {
    private class FakeEngine : SpeechEngine {
        var events: SpeechEvents? = null
        var finished = 0
        var destroyed = 0
        var refuse = false
        override fun start(events: SpeechEvents) {
            if (refuse) throw SecurityException("no")
            this.events = events
        }
        override fun finish() {
            finished++
        }
        override fun destroy() {
            destroyed++
        }
    }

    private var engine: FakeEngine? = FakeEngine()
    private var held = 0
    private var ended = 0
    private val timers = mutableListOf<Pair<Long, () -> Unit>>()
    private val starts = mutableListOf<Pair<RecordingSession?, String?>>()
    private val results = mutableListOf<Captured?>()
    private val focus = object : OnDeviceRecorder.FocusHold {
        override fun acquire() {
            held++
        }
        override fun release() {
            held--
        }
    }
    private val recorder = OnDeviceRecorder({ engine }, focus, { ms, task -> timers += ms to task }, { ended++ })

    private fun start(): FakeEngine {
        val e = engine!!
        recorder.start { s, error -> starts += s to error }
        return e
    }

    private fun session(): RecordingSession = starts.last().first!!

    @Test
    fun `only the levels whose on-device promise was checked`() {
        assertEquals((31..37).toList(), (26..45).filter(OnDevicePolicy::guaranteed))
    }

    @Test
    fun `release code never makes another recognizer nor asks for a language pack`() {
        val sources = File("src/main/java").walk().filter { it.extension == "kt" }.toList()
        assertTrue(sources.any { it.name == "OnDeviceSpeech.kt" })
        for (f in sources) {
            val code = f.readLines().filterNot { it.trim().startsWith("*") || it.trim().startsWith("/*") || it.trim().startsWith("//") }
            for (bad in listOf("createSpeechRecognizer", "triggerModelDownload", "ACTION_VOICE_SEARCH_HANDS_FREE", "startActivityForResult(Intent(RecognizerIntent")) {
                assertFalse("${f.name}: $bad", code.any { bad in it })
            }
        }
    }

    @Test
    fun `stop asks for the result and answers once`() {
        val e = start()
        assertTrue(starts.isEmpty())
        e.events!!.ready()
        assertNull(starts[0].second)
        e.events!!.level(4f)
        assertEquals(0.5f, recorder.level())
        session().stop { results += it }
        assertEquals(1, e.finished)
        assertTrue(results.isEmpty())
        e.events!!.result(" ışığı kapat ")
        e.events!!.result("başka")
        e.events!!.error(SpeechRecognizer.ERROR_CLIENT)
        timers.forEach { it.second() }
        assertEquals(listOf<Captured?>(RecognizedText("ışığı kapat")), results)
        assertEquals(1, e.destroyed)
        assertEquals(0, held)
        assertEquals(0f, recorder.level())
        assertEquals("the page asked itself", 0, ended)
    }

    @Test
    fun `a recognizer that ends by itself keeps its result for the stop`() {
        val e = start()
        e.events!!.ready()
        e.events!!.result("müziği aç")
        assertEquals(1, ended)
        assertEquals(1, e.destroyed)
        session().stop { results += it }
        assertEquals(listOf<Captured?>(RecognizedText("müziği aç")), results)
        assertEquals(0, e.finished)
    }

    @Test
    fun `a missing recognizer or language pack fails the start and nothing else is tried`() {
        engine = null
        recorder.start { s, error -> starts += s to error }
        assertEquals(null to ErrorCode.NOT_SUPPORTED, starts[0])
        engine = FakeEngine()
        val e = start()
        e.events!!.error(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)
        assertEquals(null to ErrorCode.LANGUAGE_UNAVAILABLE, starts[1])
        e.events!!.ready()
        assertEquals(2, starts.size)
        assertEquals(1, e.destroyed)
        assertEquals(0, held)
        assertEquals(0, ended)
    }

    @Test
    fun `a refused start is a permission error`() {
        engine!!.refuse = true
        start()
        assertEquals(null to ErrorCode.PERMISSION_DENIED, starts[0])
        assertEquals(0, held)
    }

    @Test
    fun `no answer from the recognizer ends the start and the stop`() {
        start()
        timers.single { it.first == OnDeviceRecorder.START_TIMEOUT_MS }.second()
        assertEquals(null to ErrorCode.RECOGNIZER_FAILED, starts[0])
        timers.clear()
        val e = FakeEngine().also { engine = it }
        start()
        e.events!!.ready()
        timers.removeAt(0).second() // the start's: too late to matter
        assertEquals(0, e.destroyed)
        session().stop { results += it }
        timers.single().second()
        assertEquals(listOf<Captured?>(CaptureFailed(ErrorCode.RECOGNIZER_FAILED)), results)
        assertEquals(1, e.destroyed)
        assertTrue(OnDeviceRecorder.START_TIMEOUT_MS < 15_000 && OnDeviceRecorder.RESULT_TIMEOUT_MS < 15_000)
    }

    @Test
    fun `an empty result is no speech`() {
        val e = start()
        e.events!!.ready()
        session().stop { results += it }
        e.events!!.result("  ")
        assertEquals(listOf<Captured?>(CaptureFailed(ErrorCode.NO_SPEECH)), results)
    }

    @Test
    fun `cancel ignores late callbacks, also while the result is awaited`() {
        val first = start()
        first.events!!.ready()
        session().discard()
        first.events!!.result("evet")
        assertEquals(0, ended)
        assertEquals(1, first.destroyed)
        val second = FakeEngine().also { engine = it }
        start()
        second.events!!.ready()
        first.events!!.level(10f)
        assertEquals(0f, recorder.level())
        session().stop { results += it }
        session().discard()
        second.events!!.result("evet")
        assertEquals(listOf<Captured?>(CaptureFailed(ErrorCode.CANCELLED)), results)
        assertEquals(0, held)
    }

    @Test
    fun `an abandoned start closes the recognizer at once`() {
        val e = start()
        recorder.abandonStart()
        assertEquals(1, e.destroyed)
        assertEquals(null to ErrorCode.CAPTURE_ABORTED, starts[0])
        e.events!!.ready()
        assertEquals(1, starts.size)
        recorder.abandonStart() // idle: nothing
    }

    @Test
    fun `every recognizer error has a code the page knows`() {
        assertEquals(ErrorCode.LANGUAGE_UNAVAILABLE, OnDeviceRecorder.errorCode(SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED))
        assertEquals(ErrorCode.NO_SPEECH, OnDeviceRecorder.errorCode(SpeechRecognizer.ERROR_NO_MATCH))
        assertEquals(ErrorCode.NO_SPEECH, OnDeviceRecorder.errorCode(SpeechRecognizer.ERROR_SPEECH_TIMEOUT))
        assertEquals(ErrorCode.PERMISSION_DENIED, OnDeviceRecorder.errorCode(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS))
        assertEquals(ErrorCode.BUSY, OnDeviceRecorder.errorCode(SpeechRecognizer.ERROR_RECOGNIZER_BUSY))
        for (other in listOf(SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_CLIENT, 99)) {
            assertEquals(ErrorCode.RECOGNIZER_FAILED, OnDeviceRecorder.errorCode(other))
        }
    }

    @Test
    fun `levels stay in range`() {
        for ((db, level) in listOf(-20f to 0f, -2f to 0f, 10f to 1f, 40f to 1f, Float.NaN to 0f)) {
            assertEquals(level, OnDeviceRecorder.levelOf(db))
        }
    }
}
