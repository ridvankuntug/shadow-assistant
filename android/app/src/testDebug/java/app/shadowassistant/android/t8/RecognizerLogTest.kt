package app.shadowassistant.android.t8

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.time.Instant

class RecognizerLogTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val setup = RunSetup(Instant.parse("2026-01-02T03:04:05Z"), Position(7, 2), "pkg/.Service", preferOffline = false, online = true)

    // --- utterance → row ----------------------------------------------------------

    @Test
    fun latencyIsEndOfSpeechToResults() {
        val run = Run(setup, startedMs = 1_000)
        run.endOfSpeech(3_500)
        val row = run.results(4_200, listOf("evde sıcaklık kaç", "evde sıcaklık kaç mı"))!!
        assertEquals(700L, row.latencyMs)
        assertEquals(2_500L, row.endOfSpeechMs)
        assertEquals(3_200L, row.finishedMs)
        assertEquals(Outcome.RESULT, row.outcome)
    }

    @Test
    fun resultWithoutEndOfSpeechHasNoLatency() {
        assertNull(Run(setup, 0).results(900, listOf("hava nasıl"))!!.latencyMs)
    }

    @Test
    fun onlyTheFirstEndOfSpeechCounts() {
        val run = Run(setup, 0)
        run.endOfSpeech(1_000)
        run.endOfSpeech(1_800)
        assertEquals(1_000L, run.results(2_000, listOf("a"))!!.latencyMs)
    }

    @Test
    fun resultsWithoutTextAreEmptyAndHaveNoLatency() {
        for (texts in listOf(emptyList(), listOf(""), listOf(" ", "aç"))) {
            val run = Run(setup, 0)
            run.endOfSpeech(1_000)
            val row = run.results(1_400, texts)!!
            assertEquals(Outcome.EMPTY, row.outcome)
            assertNull(row.latencyMs)
            assertEquals(1_000L, row.endOfSpeechMs)
            assertEquals("empty", RecognizerLog.line(row).split("\t")[6])
        }
    }

    @Test
    fun errorKeepsTheCodeAndHasNoLatency() {
        val run = Run(setup, 0)
        run.endOfSpeech(1_000)
        val row = run.error(1_500, 7)!!
        assertEquals("7 NO_MATCH", row.error)
        assertEquals(1_500L, row.finishedMs)
        assertNull(row.latencyMs)
        assertEquals("99 UNKNOWN", RecognizerErrors.describe(99))
    }

    @Test
    fun oneRowPerUtterance() {
        val run = Run(setup, 0)
        assertFalse(run.finished)
        run.results(1_000, listOf("a"))
        assertTrue(run.finished)
        assertNull(run.error(1_001, 5))
        assertNull(run.results(1_002, listOf("b")))
        assertNull(run.cancel(1_003))
    }

    // --- position -----------------------------------------------------------------

    @Test
    fun positionWalksBothPassesAndStopsAtTheEnds() {
        assertEquals(Position(2, 1), Position.FIRST.next())
        assertEquals(Position(1, 2), Position(30, 1).next())
        assertEquals(Position(30, 2), Position(30, 2).next())
        assertEquals(Position(30, 1), Position(1, 2).previous())
        assertEquals(Position.FIRST, Position.FIRST.previous())
    }

    @Test
    fun storedPositionOutsideTheSetIsMovedInside() {
        assertEquals(Position(12, 2), Position.of(12, 2))
        assertEquals(Position.FIRST, Position.of(0, -1))
        assertEquals(Position(30, 2), Position.of(31, 3))
    }

    // --- recognizer list ----------------------------------------------------------

    @Test
    fun shadowsRefusingServicesAreNeverOffered() {
        val installed = listOf(
            "own.app" to "own.app/.Stub",
            "own.app.debug" to "own.app.debug/.Stub",
            "z.vendor" to "z.vendor/.B",
            "com.google.android.tts" to "com.google.android.tts/.S",
            "a.vendor" to "a.vendor/.A",
            "com.google.android.googlequicksearchbox" to "com.google.android.googlequicksearchbox/.S",
        )
        assertEquals(
            listOf("com.google.android.googlequicksearchbox/.S", "com.google.android.tts/.S", "a.vendor/.A", "z.vendor/.B"),
            RecognizerChoice.order(installed, setOf("own.app", "own.app.debug")),
        )
        assertEquals(emptyList<String>(), RecognizerChoice.order(listOf("own.app" to "own.app/.Stub"), setOf("own.app")))
    }

    // --- file ---------------------------------------------------------------------

    @Test
    fun lineHasOneCellPerColumn() {
        val row = Row(setup, Outcome.RESULT, null, listOf("ışığı\taç\n", "ışık aç", "ışığı at"), 1_200, 1_900)
        assertEquals(
            "2026-01-02T03:04:05Z\t7\t2\tpkg/.Service\tno\tyes\tresult\t\tışığı aç \tışık aç | ışığı at\t1200\t1900\t700",
            RecognizerLog.line(row),
        )
        val cancelled = Row(setup, Outcome.CANCELLED, null, emptyList(), null, 50)
        assertEquals(RecognizerLog.HEADER.split("\t").size, RecognizerLog.line(cancelled).split("\t").size)
    }

    @Test
    fun fileGetsOneHeaderAndIsDeleted() {
        val file = File(folder.root, "t8/results.tsv")
        val log = RecognizerLog(file)
        assertEquals(0, log.count())
        assertEquals("", log.read())
        val row = Row(setup, Outcome.ERROR, "2 NETWORK", emptyList(), null, 10)
        log.append(row)
        log.append(row)
        assertEquals(2, log.count())
        assertEquals(listOf(RecognizerLog.HEADER, RecognizerLog.line(row), RecognizerLog.line(row)), file.readLines())
        assertTrue(log.delete())
        assertFalse(file.exists())
        assertTrue(log.delete())
        assertEquals(0, log.count())
    }
}
