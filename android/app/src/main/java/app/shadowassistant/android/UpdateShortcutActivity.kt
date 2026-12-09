package app.shadowassistant.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Bundle
import android.util.Log

/**
 * The launcher shortcut "Güncellemeleri denetle" (T64.6, docs/10 D5): no view, its own task
 * affinity (the launcher starts shortcuts with CLEAR_TASK, which must never clear
 * MainActivity's task and its open conversation). It brings MainActivity to the front through
 * its non-exported update entry ([UpdateIntents.ENTRY]) and finishes at once; MainActivity asks
 * the page to show the update screen (also on a cold start, once the page has loaded).
 */
class UpdateShortcutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            startActivity(
                Intent(UpdateIntents.ACTION_SHOW_UPDATES)
                    .setClassName(this, UpdateIntents.ENTRY)
                    .addFlags(UpdateIntents.SHOW_FLAGS),
            )
        } catch (e: ActivityNotFoundException) {
            Log.w("Shadow", "update: main screen did not start", e)
        }
        // Theme.NoDisplay: must finish before onResume.
        finish()
    }
}
