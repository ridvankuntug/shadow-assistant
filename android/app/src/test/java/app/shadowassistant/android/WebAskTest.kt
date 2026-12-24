package app.shadowassistant.android

import android.webkit.PermissionRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebAskTest {
    private val mic = listOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)

    @Test
    fun onlyTheBundledPageGetsTheMicrophoneAndOnlyWithThePermission() {
        assertTrue(WebAsk.mayListen("https://${UiOrigin.HOST}/", mic, micGranted = true))
        assertFalse(WebAsk.mayListen("https://${UiOrigin.HOST}/", mic, micGranted = false))
        for (origin in listOf(null, "", "http://${UiOrigin.HOST}/", "https://example.test/")) {
            assertFalse("$origin", WebAsk.mayListen(origin, mic, micGranted = true))
        }
        assertFalse(WebAsk.mayListen("https://${UiOrigin.HOST}/", mic + PermissionRequest.RESOURCE_VIDEO_CAPTURE, micGranted = true))
        assertFalse(WebAsk.mayListen("https://${UiOrigin.HOST}/", listOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE), micGranted = true))
        assertFalse(WebAsk.mayListen("https://${UiOrigin.HOST}/", emptyList(), micGranted = true))
    }

    @Test
    fun chosenFilesComeFromTheClipOrTheSingleOne() {
        assertEquals(listOf("a", "b"), WebAsk.chosenFiles(listOf("a", null, "b"), "a"))
        assertEquals(listOf("a"), WebAsk.chosenFiles(emptyList(), "a"))
        assertEquals(emptyList<String>(), WebAsk.chosenFiles<String>(emptyList(), null))
    }
}
