package app.shadowassistant.android.t8

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.Spinner
import android.widget.TextView
import androidx.core.content.edit
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.shadowassistant.android.R
import app.shadowassistant.android.UpdateRules
import java.io.File
import java.io.IOException
import java.time.Instant

/**
 * T8.2 measurement screen (docs/17, "T8 - Measurement steps"), **debug builds only**:
 * runs the Android [SpeechRecognizer] in Turkish and stores one row per utterance in
 * the app's private storage ([RecognizerLog]). It has no connection to the Core: the
 * recognized text is shown and stored, never sent to the assistant, and runs nothing.
 */
class RecognizerTestActivity : Activity() {
    /** [component] null: the system's on-device recognizer (API 31+). */
    private class Choice(val component: String?, val label: String) {
        /** As written to the results file. */
        val id = component ?: ON_DEVICE

        override fun toString() = label // shown by ArrayAdapter
    }

    private lateinit var log: RecognizerLog
    private lateinit var positionView: TextView
    private lateinit var recognizerView: Spinner
    private lateinit var offlineView: CheckBox
    private lateinit var listenButton: Button
    private lateinit var statusView: TextView
    private lateinit var copyButton: Button
    private lateinit var rowsView: TextView

    private var position = Position.FIRST
    private var lastText = ""
    private var micMissing = false
    private var recognizer: SpeechRecognizer? = null
    private var current: Run? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_recognizer_test)
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.t8_root)) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        log = RecognizerLog(File(filesDir, "t8/results.tsv"))
        positionView = findViewById(R.id.t8_position)
        recognizerView = findViewById(R.id.t8_recognizer)
        offlineView = findViewById(R.id.t8_prefer_offline)
        listenButton = findViewById(R.id.t8_listen)
        statusView = findViewById(R.id.t8_status)
        copyButton = findViewById(R.id.t8_copy)
        rowsView = findViewById(R.id.t8_rows)

        val choices = choices()
        recognizerView.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, choices)
        restoreSetup(choices)

        onClick(R.id.t8_previous) { moveTo(position.previous()) }
        onClick(R.id.t8_next) { moveTo(position.next()) }
        onClick(R.id.t8_restart) { moveTo(Position.FIRST) }
        onClick(R.id.t8_listen) { if (current == null) listen() else cancel() }
        onClick(R.id.t8_copy) {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("T8", lastText))
        }
        onClick(R.id.t8_export) { pickExportFile() }
        onClick(R.id.t8_delete) { confirmDelete() }
        render()
        if (choices.isEmpty()) {
            listenButton.isEnabled = false
            statusView.setText(R.string.t8_no_recognizer)
        }
    }

    /** The microphone may have been allowed in the permission dialog or in the system settings. */
    override fun onResume() {
        super.onResume()
        if (micMissing && hasMic()) {
            micMissing = false
            statusView.setText(R.string.t8_idle)
        }
    }

    override fun onPause() {
        saveSetup()
        super.onPause()
    }

    /** Never listens in the background. */
    override fun onStop() {
        cancel()
        super.onStop()
    }

    /**
     * Position, recognizer and offline choice survive a closed app: the measurement takes a
     * while and the user switches to Shadow in between. Own file, debug builds only.
     */
    private fun restoreSetup(choices: List<Choice>) {
        val stored = setupPrefs()
        position = Position.of(stored.getInt(KEY_COMMAND, 1), stored.getInt(KEY_PASS, 1))
        offlineView.isChecked = stored.getBoolean(KEY_OFFLINE, false)
        val index = choices.indexOfFirst { it.id == stored.getString(KEY_RECOGNIZER, null) }
        if (index >= 0) recognizerView.setSelection(index) // else (none stored, or uninstalled): the first
    }

    private fun saveSetup() = setupPrefs().edit {
        putInt(KEY_COMMAND, position.command)
        putInt(KEY_PASS, position.pass)
        putBoolean(KEY_OFFLINE, offlineView.isChecked)
        putString(KEY_RECOGNIZER, (recognizerView.selectedItem as? Choice)?.id)
    }

    private fun setupPrefs() = getSharedPreferences("t8", MODE_PRIVATE)

    private fun hasMic() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun choices(): List<Choice> {
        val installed = packageManager.queryIntentServices(Intent(RecognitionService.SERVICE_INTERFACE), 0)
            .map { it.serviceInfo.packageName to ComponentName(it.serviceInfo.packageName, it.serviceInfo.name).flattenToShortString() }
        val services = RecognizerChoice.order(installed, setOf(packageName, UpdateRules.RELEASE_PACKAGE)).map { Choice(it, it) }
        val onDevice = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(this)
        return if (onDevice) services + Choice(null, getString(R.string.t8_on_device)) else services
    }

    private fun listen() {
        if (!hasMic()) {
            micMissing = true
            statusView.setText(R.string.t8_no_mic) // stays if the user denies
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
            return
        }
        val choice = recognizerView.selectedItem as? Choice ?: return
        val created = create(choice) ?: run {
            statusView.setText(R.string.t8_start_failed)
            return
        }
        val setup = RunSetup(Instant.now(), position, choice.id, offlineView.isChecked, isOnline())
        val started = Run(setup, SystemClock.elapsedRealtime())
        recognizer = created
        current = started
        lastText = ""
        statusView.setText(R.string.t8_starting)
        render()
        created.setRecognitionListener(Listener(started))
        created.startListening(
            Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "tr-TR")
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, MAX_RESULTS)
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, setup.preferOffline),
        )
    }

    private fun create(choice: Choice): SpeechRecognizer? = try {
        when {
            choice.component != null ->
                SpeechRecognizer.createSpeechRecognizer(this, ComponentName.unflattenFromString(choice.component))
            Build.VERSION.SDK_INT >= 31 -> SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
            else -> null
        }
    } catch (_: UnsupportedOperationException) {
        null // the on-device recognizer went away since the list was made
    }

    private fun cancel() {
        val row = current?.cancel(SystemClock.elapsedRealtime()) ?: return
        finishRun(row, getString(R.string.t8_cancelled))
    }

    private fun finishRun(row: Row, status: String) {
        recognizer?.destroy() // also cancels
        recognizer = null
        current = null
        lastText = row.texts.firstOrNull().orEmpty()
        // The row's own value (measured at the start), so the screen and the file always agree.
        val online = getString(if (row.setup.online) R.string.t8_online else R.string.t8_offline)
        statusView.text = getString(R.string.t8_with_connection, status, online)
        try {
            log.append(row)
        } catch (_: IOException) {
            statusView.setText(R.string.t8_file_failed)
        }
        render()
    }

    private fun moveTo(target: Position) {
        position = target
        lastText = ""
        statusView.setText(R.string.t8_idle)
        render()
    }

    private fun render() {
        val idle = current == null
        positionView.text = getString(R.string.t8_position, position.command, position.pass)
        listenButton.setText(if (idle) R.string.t8_start else R.string.t8_cancel)
        for (id in IDLE_ONLY) findViewById<View>(id).isEnabled = idle
        copyButton.isEnabled = lastText.isNotBlank()
        val rows = try {
            log.count()
        } catch (_: IOException) {
            null
        }
        rowsView.text = rows?.let { getString(R.string.t8_rows, it) } ?: getString(R.string.t8_file_failed)
        // Without rows an export would only overwrite an older file with nothing.
        findViewById<View>(R.id.t8_export).isEnabled = idle && rows != null && rows > 0
    }

    private fun describe(row: Row): String {
        val none = getString(R.string.t8_none)
        return getString(
            R.string.t8_result,
            row.texts.firstOrNull().orEmpty().ifBlank { none },
            row.texts.drop(1).joinToString(" | ").ifEmpty { none },
            row.latencyMs?.let { getString(R.string.t8_latency, it) } ?: none,
        )
    }

    private fun isOnline(): Boolean {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        return connectivity.getNetworkCapabilities(connectivity.activeNetwork)
            ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    }

    /** The system file dialog; the user picks the place, no storage permission needed. */
    private fun pickExportFile() {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("text/tab-separated-values")
            .putExtra(Intent.EXTRA_TITLE, "t8-android.tsv")
        try {
            @Suppress("DEPRECATION") // plain Activity, as in MainActivity: no androidx.activity dependency
            startActivityForResult(intent, REQ_EXPORT)
        } catch (_: ActivityNotFoundException) {
            statusView.setText(R.string.t8_file_failed)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        val target = data?.data
        if (requestCode == REQ_EXPORT && resultCode == RESULT_OK && target != null) export(target)
    }

    private fun export(target: Uri) {
        val done = try {
            // "wt": truncate when an older export is overwritten. The BOM makes Excel read UTF-8.
            contentResolver.openOutputStream(target, "wt")?.use { it.write(("\uFEFF" + log.read()).toByteArray()) } != null
        } catch (_: IOException) {
            false
        } catch (_: SecurityException) {
            false
        }
        statusView.setText(if (done) R.string.t8_exported else R.string.t8_file_failed)
    }

    private fun confirmDelete() {
        AlertDialog.Builder(this)
            .setMessage(R.string.t8_delete_confirm)
            .setPositiveButton(R.string.t8_delete) { _, _ ->
                statusView.setText(if (log.delete()) R.string.t8_idle else R.string.t8_file_failed)
                render()
            }
            .setNegativeButton(R.string.t8_cancel, null)
            .show()
    }

    private fun onClick(id: Int, action: () -> Unit) = findViewById<View>(id).setOnClickListener { action() }

    /** Bound to its own [Run], so a late callback of an earlier utterance changes nothing. */
    private inner class Listener(private val own: Run) : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) = status(R.string.t8_speak)

        override fun onEndOfSpeech() {
            own.endOfSpeech(SystemClock.elapsedRealtime())
            status(R.string.t8_processing)
        }

        override fun onResults(results: Bundle?) {
            val now = SystemClock.elapsedRealtime()
            val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
            own.results(now, texts)?.let { finishRun(it, describe(it)) }
        }

        override fun onError(error: Int) {
            own.error(SystemClock.elapsedRealtime(), error)?.let { finishRun(it, getString(R.string.t8_error, it.error)) }
        }

        private fun status(text: Int) {
            if (!own.finished) statusView.setText(text)
        }

        override fun onBeginningOfSpeech() = Unit
        override fun onRmsChanged(rmsdB: Float) = Unit
        override fun onBufferReceived(buffer: ByteArray?) = Unit
        override fun onPartialResults(partialResults: Bundle?) = Unit
        override fun onEvent(eventType: Int, params: Bundle?) = Unit
    }

    private companion object {
        const val REQ_MIC = 1
        const val REQ_EXPORT = 2
        const val MAX_RESULTS = 5
        const val ON_DEVICE = "on-device"
        const val KEY_COMMAND = "command"
        const val KEY_PASS = "pass"
        const val KEY_OFFLINE = "prefer_offline"
        const val KEY_RECOGNIZER = "recognizer"

        /** Not usable while an utterance runs: they would change what its row says. */
        val IDLE_ONLY = listOf(
            R.id.t8_previous, R.id.t8_next, R.id.t8_restart, R.id.t8_recognizer, R.id.t8_prefer_offline, R.id.t8_delete,
        )
    }
}
