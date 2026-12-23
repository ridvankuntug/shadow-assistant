package app.shadowassistant.android.t8

import java.io.File
import java.time.Instant

/** Which command of the T8.1 set (docs/17) is spoken: #1-#30, twice. */
data class Position(val command: Int, val pass: Int) {
    fun next(): Position = when {
        command < COMMANDS -> copy(command = command + 1)
        pass < PASSES -> Position(1, pass + 1)
        else -> this
    }

    fun previous(): Position = when {
        command > 1 -> copy(command = command - 1)
        pass > 1 -> Position(COMMANDS, pass - 1)
        else -> this
    }

    companion object {
        const val COMMANDS = 30
        const val PASSES = 2
        val FIRST = Position(1, 1)

        /** A stored position; values outside the set are moved to its nearest end. */
        fun of(command: Int, pass: Int) = Position(command.coerceIn(1, COMMANDS), pass.coerceIn(1, PASSES))
    }
}

/** What was set up when the utterance started. */
data class RunSetup(
    val at: Instant,
    val position: Position,
    val recognizer: String,
    val preferOffline: Boolean,
    /** The phone had a working internet connection. */
    val online: Boolean,
)

enum class Outcome(val label: String) {
    RESULT("result"),

    /** `onResults` without a recognized text: not a result, so it has no latency either. */
    EMPTY("empty"),
    ERROR("error"),
    CANCELLED("cancelled"),
}

/** One line of the results file. Times are milliseconds after the start of listening. */
data class Row(
    val setup: RunSetup,
    val outcome: Outcome,
    val error: String?,
    /** The recognizer's candidates, best first; none for errors and cancelled utterances. */
    val texts: List<String>,
    val endOfSpeechMs: Long?,
    val finishedMs: Long,
) {
    /** docs/17: `onEndOfSpeech` → `onResults`; null unless [outcome] is RESULT and an end of speech was reported. */
    val latencyMs: Long? = if (outcome == Outcome.RESULT) endOfSpeechMs?.let { finishedMs - it } else null
}

/**
 * One utterance, from startListening to its first final callback. Recognizers may
 * send a stray error after the results (or repeat a callback): only the first end
 * of speech and the first final callback count. [now] values come from one
 * monotonic clock.
 */
class Run(private val setup: RunSetup, private val startedMs: Long) {
    private var endOfSpeechMs: Long? = null
    var finished = false
        private set

    fun endOfSpeech(now: Long) {
        if (!finished && endOfSpeechMs == null) endOfSpeechMs = now - startedMs
    }

    fun results(now: Long, texts: List<String>): Row? =
        finish(now, if (texts.firstOrNull().isNullOrBlank()) Outcome.EMPTY else Outcome.RESULT, null, texts)

    fun error(now: Long, code: Int): Row? = finish(now, Outcome.ERROR, RecognizerErrors.describe(code), emptyList())

    fun cancel(now: Long): Row? = finish(now, Outcome.CANCELLED, null, emptyList())

    /** The row to store, or null when this utterance already has one. */
    private fun finish(now: Long, outcome: Outcome, error: String?, texts: List<String>): Row? {
        if (finished) return null
        finished = true
        return Row(setup, outcome, error, texts, endOfSpeechMs, now - startedMs)
    }
}

object RecognizerErrors {
    /** `SpeechRecognizer.ERROR_*`; by value, because some are newer than minSdk. */
    private val names = mapOf(
        1 to "NETWORK_TIMEOUT",
        2 to "NETWORK",
        3 to "AUDIO",
        4 to "SERVER",
        5 to "CLIENT",
        6 to "SPEECH_TIMEOUT",
        7 to "NO_MATCH",
        8 to "RECOGNIZER_BUSY",
        9 to "INSUFFICIENT_PERMISSIONS",
        10 to "TOO_MANY_REQUESTS",
        11 to "SERVER_DISCONNECTED",
        12 to "LANGUAGE_NOT_SUPPORTED",
        13 to "LANGUAGE_UNAVAILABLE",
        14 to "CANNOT_CHECK_SUPPORT",
        15 to "CANNOT_LISTEN_TO_DOWNLOAD_EVENTS",
    )

    fun describe(code: Int): String = "$code ${names[code] ?: "UNKNOWN"}"
}

/** The recognition services to offer, given as (package, flattened component name). */
object RecognizerChoice {
    private val preferred = listOf("com.google.android.googlequicksearchbox", "com.google.android.tts")

    /**
     * Leaves out [shadowPackages] (this debug app and the release app next to it):
     * Shadow's service refuses every request, and it is the
     * system default while Shadow is the default assistant (android/README.md), so the
     * system default is never used blindly. Google's services come first.
     */
    fun order(installed: List<Pair<String, String>>, shadowPackages: Set<String>): List<String> = installed
        .filter { (pkg, _) -> pkg !in shadowPackages }
        .sortedWith(
            compareBy(
                { (pkg, _) -> preferred.indexOf(pkg).let { if (it < 0) preferred.size else it } },
                { (_, component) -> component },
            ),
        )
        .map { (_, component) -> component }
}

/** The results file: tab-separated with a header line, UTF-8. */
class RecognizerLog(private val file: File) {
    fun append(row: Row) {
        file.parentFile?.mkdirs()
        val header = if (file.length() == 0L) HEADER + "\n" else ""
        file.appendText(header + line(row) + "\n")
    }

    /** Number of stored rows (without the header). */
    fun count(): Int = if (file.isFile) (file.readLines().size - 1).coerceAtLeast(0) else 0

    fun read(): String = if (file.isFile) file.readText() else ""

    /** False if the file is still there. */
    fun delete(): Boolean = !file.exists() || file.delete()

    companion object {
        val HEADER = listOf(
            "at", "command", "pass", "recognizer", "prefer_offline", "online", "outcome", "error",
            "text", "alternatives", "end_of_speech_ms", "finished_ms", "latency_ms",
        ).joinToString("\t")

        fun line(row: Row): String = listOf(
            row.setup.at,
            row.setup.position.command,
            row.setup.position.pass,
            row.setup.recognizer,
            yesNo(row.setup.preferOffline),
            yesNo(row.setup.online),
            row.outcome.label,
            row.error,
            row.texts.firstOrNull(),
            row.texts.drop(1).joinToString(" | "),
            row.endOfSpeechMs,
            row.finishedMs,
            row.latencyMs,
        ).joinToString("\t") { cell(it) }

        private fun yesNo(value: Boolean) = if (value) "yes" else "no"

        /** A tab or line break inside a text would break the table. */
        private fun cell(value: Any?): String = value?.toString().orEmpty().replace(Regex("""[\t\r\n]+"""), " ")
    }
}
