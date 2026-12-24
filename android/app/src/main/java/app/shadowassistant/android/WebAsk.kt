package app.shadowassistant.android

import android.webkit.PermissionRequest

/** What the page may ask the WebView itself for ("Hey Shadow", T42, docs/20). */
object WebAsk {
    /**
     * The microphone for the page's own listening: only the bundled UI, only the microphone, and only
     * while the app already has the permission. Never a prompt from here: the page listens by itself,
     * so a dialog would come out of nowhere. The permission is asked by push-to-talk ([CaptureController]).
     */
    fun mayListen(origin: String?, resources: List<String>, micGranted: Boolean): Boolean =
        UiOrigin.isTrustedUrl(origin) && resources == listOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE) && micGranted

    /** The files of a chooser result: several come as clip data, a single one often as `data` only. */
    fun <T : Any> chosenFiles(clip: List<T?>, single: T?): List<T> =
        clip.filterNotNull().ifEmpty { listOfNotNull(single) }
}
