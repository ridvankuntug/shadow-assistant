package app.shadowassistant.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class CaptureControllerTest {
    private class FakeSession : RecordingSession {
        var stopDone: ((Captured?) -> Unit)? = null
        var discarded = false
        override fun stop(done: (Captured?) -> Unit) {
            stopDone = done
        }
        override fun discard() {
            discarded = true
        }
    }

    private class FakeRecorder : Recorder {
        val starts = mutableListOf<(RecordingSession?, String?) -> Unit>()
        override fun start(done: (RecordingSession?, String?) -> Unit) {
            starts += done
        }
        override fun level() = 0.5f
        var abandoned = 0
        override fun abandonStart() {
            abandoned++
        }
        var closing = false
        val waiting = mutableListOf<() -> Unit>()
        override fun whenClosed(task: () -> Unit) {
            if (closing) waiting += task else task()
        }
    }

    private class FakePermission(var isGranted: Boolean) : MicPermission {
        var requests = 0
        override fun granted() = isGranted
        override fun request() {
            requests++
        }
    }

    private lateinit var recorder: FakeRecorder
    private lateinit var speech: FakeRecorder
    private val ended = mutableListOf<String>()
    private lateinit var permission: FakePermission
    private var hasMic = true
    private val replies = mutableListOf<Pair<String, JSONObject>>()
    private lateinit var c: CaptureController

    @Before
    fun setUp() {
        recorder = FakeRecorder()
        speech = FakeRecorder()
        ended.clear()
        permission = FakePermission(true)
        hasMic = true
        replies.clear()
        c = CaptureController(recorder, speech, permission, { hasMic }, { id, p -> replies += id to p }, { ended += it })
        c.onResume()
    }

    private fun code(i: Int) = replies[i].second.getJSONObject("error").getString("code")
    private fun ok(i: Int) = replies[i].second.getBoolean("ok")

    /** Starts a capture and lets the microphone open successfully. */
    private fun record(id: String = "a1"): FakeSession {
        c.startCapture(id)
        val s = FakeSession()
        recorder.starts.last()(s, null)
        return s
    }

    @Test
    fun startThenStopReturnsTheUtterance() {
        val s = record()
        assertEquals("a1" to true, replies[0].first to ok(0))
        c.stopCapture("a2")
        s.stopDone!!(EncodedAudio("audio/wav", "UklGRg==", 1840))
        val p = replies[1].second
        assertEquals("a2", replies[1].first)
        assertTrue(p.getBoolean("ok"))
        assertEquals("audio/wav", p.getString("mime"))
        assertEquals("UklGRg==", p.getString("data"))
        assertEquals(1840, p.getLong("durationMs"))
        assertTrue(c.isIdle)
    }

    @Test
    fun secondStartIsBusy() {
        record()
        c.startCapture("a2")
        assertEquals("a2", replies[1].first)
        assertEquals(ErrorCode.BUSY, code(1))
    }

    @Test
    fun noMicrophoneIsNotSupported() {
        hasMic = false
        c.startCapture("a1")
        assertEquals(ErrorCode.NOT_SUPPORTED, code(0))
        assertTrue(recorder.starts.isEmpty())
    }

    @Test
    fun recorderErrorIsPassedThrough() {
        c.startCapture("a1")
        recorder.starts.last()(null, ErrorCode.BUSY)
        assertEquals(ErrorCode.BUSY, code(0))
        assertTrue(c.isIdle)
    }

    @Test
    fun permissionDeniedAnswersOnce() {
        permission.isGranted = false
        c.startCapture("a1")
        assertEquals(1, permission.requests)
        assertTrue(replies.isEmpty())
        c.onPause() // dialog pauses the activity; the pending start survives
        c.onPermissionResult(false)
        assertEquals(1, replies.size)
        assertEquals(ErrorCode.PERMISSION_DENIED, code(0))
        assertTrue(recorder.starts.isEmpty())
    }

    @Test
    fun grantWhilePausedStartsOnlyAfterResume() {
        permission.isGranted = false
        c.startCapture("a1")
        c.onPause()
        permission.isGranted = true
        c.onPermissionResult(true)
        assertTrue("must not record in the background", recorder.starts.isEmpty())
        c.onResume()
        assertEquals(1, recorder.starts.size)
        recorder.starts[0](FakeSession(), null)
        assertTrue(ok(0))
    }

    @Test
    fun cancelWhileAwaitingPermissionAnswersCancelledAndIgnoresLaterGrant() {
        permission.isGranted = false
        c.startCapture("a1")
        c.cancelCapture()
        assertEquals("a1", replies[0].first)
        assertEquals(ErrorCode.CANCELLED, code(0))
        c.onPermissionResult(true)
        c.onResume()
        assertTrue(recorder.starts.isEmpty())
        assertEquals(1, replies.size)
    }

    @Test
    fun cancelWhileMicIsOpeningReleasesItWithoutTouchingANewerCapture() {
        c.startCapture("a1")
        c.cancelCapture()
        assertEquals(ErrorCode.CANCELLED, code(0))
        c.startCapture("a2") // the UI may start again once a1 is answered
        val late = FakeSession()
        recorder.starts[0](late, null) // a1's microphone finally opens
        assertTrue(late.discarded)
        val fresh = FakeSession()
        recorder.starts[1](fresh, null)
        assertFalse(fresh.discarded)
        assertEquals("a2", replies[1].first)
        assertTrue(ok(1))
        assertEquals(2, replies.size)
    }

    @Test
    fun pauseCutsRecordingAndNextStopIsAbortedOnce() {
        val s = record()
        c.onPause()
        assertTrue(s.discarded)
        c.onResume()
        c.stopCapture("a2")
        assertEquals(ErrorCode.CAPTURE_ABORTED, code(1))
        c.stopCapture("a3")
        assertEquals(ErrorCode.NOT_RECORDING, code(2))
    }

    @Test
    fun micOpeningWhilePausedIsReleasedAndAborted() {
        c.startCapture("a1")
        c.onPause()
        val s = FakeSession()
        recorder.starts[0](s, null)
        assertTrue(s.discarded)
        assertEquals(ErrorCode.CAPTURE_ABORTED, code(0))
    }

    @Test
    fun stopCalledBeforePauseIsAnsweredNormally() {
        val s = record()
        c.stopCapture("a2")
        c.onPause()
        assertFalse(s.discarded)
        s.stopDone!!(EncodedAudio("audio/wav", "AA==", 500))
        assertTrue(ok(1))
    }

    @Test
    fun cancelDiscardsRecordingWithoutCallbackAndIsSafeWhenIdle() {
        c.cancelCapture()
        assertTrue(replies.isEmpty())
        val s = record()
        c.cancelCapture()
        assertTrue(s.discarded)
        assertEquals(1, replies.size) // only the start answer
        c.stopCapture("a2")
        assertEquals(ErrorCode.NOT_RECORDING, code(1))
    }

    @Test
    fun stopWithoutRecordingIsNotRecording() {
        c.stopCapture("a1")
        assertEquals(ErrorCode.NOT_RECORDING, code(0))
    }

    @Test
    fun startWhileBackgroundedWaitsForResume() {
        c.onPause()
        c.startCapture("a1")
        assertTrue(recorder.starts.isEmpty())
        c.onResume()
        assertEquals(1, recorder.starts.size)
    }

    @Test
    fun levelComesFromRecorder() {
        assertEquals(0.5f, c.level())
    }

    // --- T97.1: the on-device recognizer under the same rules

    private fun listen(id: String = "a1"): FakeSession {
        c.startListening(id)
        val s = FakeSession()
        speech.starts.last()(s, null)
        return s
    }

    @Test
    fun listeningUsesOnlyTheRecognizerAndStopAnswersWithTheText() {
        val s = listen()
        assertTrue(ok(0))
        assertTrue("never both", recorder.starts.isEmpty())
        c.stopCapture("a2")
        s.stopDone!!(RecognizedText("ışığı kapat"))
        assertEquals("ışığı kapat", replies[1].second.getString("text"))
        assertFalse(replies[1].second.has("data"))
        assertTrue(c.isIdle)
    }

    @Test
    fun aFailedRecognitionIsAnsweredAndNothingElseIsTried() {
        c.startListening("a1")
        speech.starts.last()(null, ErrorCode.LANGUAGE_UNAVAILABLE)
        assertEquals(ErrorCode.LANGUAGE_UNAVAILABLE, code(0))
        val s = listen("a2")
        c.stopCapture("a3")
        s.stopDone!!(CaptureFailed(ErrorCode.NO_SPEECH))
        assertEquals(ErrorCode.NO_SPEECH, code(2))
        assertTrue(recorder.starts.isEmpty())
        assertTrue(c.isIdle)
    }

    @Test
    fun recordingAndListeningExcludeEachOther() {
        listen()
        c.startCapture("a2")
        assertEquals(ErrorCode.BUSY, code(1))
        c.cancelCapture()
        record("a3")
        c.startListening("a4")
        assertEquals("a4", replies.last().first)
        assertEquals(ErrorCode.BUSY, code(replies.lastIndex))
        assertEquals(1, speech.starts.size)
    }

    @Test
    fun listeningNeedsThePermission() {
        permission.isGranted = false
        c.startListening("a1")
        c.onPermissionResult(false)
        assertEquals(ErrorCode.PERMISSION_DENIED, code(0))
        c.startListening("a2")
        c.onPermissionResult(true)
        assertEquals(1, speech.starts.size)
        assertTrue(recorder.starts.isEmpty())
    }

    @Test
    fun leavingTheAppCutsListeningAndAStartUnderWay() {
        val s = listen()
        c.onPause()
        assertTrue(s.discarded)
        c.stopCapture("a2")
        assertEquals(ErrorCode.CAPTURE_ABORTED, code(1))
        c.onResume()
        c.startListening("a3")
        c.onPause()
        assertEquals(1, speech.abandoned)
        speech.starts.last()(null, ErrorCode.CAPTURE_ABORTED)
        assertEquals("a3", replies[2].first)
        assertEquals(ErrorCode.CAPTURE_ABORTED, code(2))
    }

    @Test
    fun cancelEndsAStartUnderWayAndAnAwaitedResult() {
        c.startListening("a1")
        c.cancelCapture()
        assertEquals(1, speech.abandoned)
        assertEquals(ErrorCode.CANCELLED, code(0))
        speech.starts.last()(null, ErrorCode.CAPTURE_ABORTED) // its late answer
        assertEquals(1, replies.size)
        val s = listen("a2")
        c.stopCapture("a3")
        c.cancelCapture()
        assertTrue(s.discarded)
    }

    @Test
    fun listeningWaitsUntilTheRecorderHasClosedItsMicrophone() {
        c.startCapture("a1")
        c.cancelCapture()
        recorder.closing = true
        c.startListening("a2")
        assertTrue(speech.starts.isEmpty())
        recorder.waiting.removeAt(0)()
        assertEquals(1, speech.starts.size)
        c.cancelCapture()
        // Cancelled, or the app left, while it waits: the recognizer never starts.
        c.startListening("a3")
        c.cancelCapture()
        recorder.waiting.removeAt(0)()
        c.startListening("a4")
        c.onPause()
        recorder.waiting.removeAt(0)()
        assertEquals(1, speech.starts.size)
        assertEquals("a4", replies.last().first)
        assertEquals(ErrorCode.CAPTURE_ABORTED, code(replies.lastIndex))
        assertEquals(listOf("a1", "a2", "a3", "a4"), replies.map { it.first })
        assertTrue(c.isIdle)
    }

    @Test
    fun releaseEndsEveryState() {
        c.startListening("a1")
        c.release()
        assertEquals(1, speech.abandoned)
        assertTrue(c.isIdle)
        val s = listen("a2")
        c.stopCapture("a3")
        c.release()
        assertTrue(s.discarded)
    }

    @Test
    fun theEndIsToldOnlyForARunningListening() {
        c.onSpeechEnded()
        record("a1")
        c.onSpeechEnded()
        c.cancelCapture()
        assertTrue(ended.isEmpty())
        listen("a2")
        c.onSpeechEnded()
        assertEquals(listOf("a2"), ended)
    }
}
