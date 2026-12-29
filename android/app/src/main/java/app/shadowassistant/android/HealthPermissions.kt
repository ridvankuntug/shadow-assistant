package app.shadowassistant.android

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.ext.SdkExtensions
import org.json.JSONArray
import org.json.JSONObject

/** Which health types this phone can give and which the user allowed (docs/21 D7). Asking is [MainActivity]'s, on a button only. */
object HealthPermissions {
    /** Android 14's extension level, 0 on an older Android: `android.health.connect` is then not there at all. */
    fun extension(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            SdkExtensions.getExtensionVersion(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        } else {
            0
        }

    fun granted(context: Context): (String) -> Boolean =
        { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    /** The permissions this phone knows. Asked once per process: an update of the module ends it. */
    fun known(context: Context): Set<String> = knownPermissions ?: run {
        val names = if (extension() == 0) emptyList() else HealthTypes.BATCHES.flatten() + HealthTypes.ROUTES
        names.filterTo(HashSet()) { name ->
            try {
                context.packageManager.getPermissionInfo(name, 0)
                true
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }
        }.also { knownPermissions = it }
    }

    @Volatile
    private var knownPermissions: Set<String>? = null

    /** The types of this phone: its extension level has them and it knows their permissions. */
    fun types(extension: Int, known: Set<String>): List<HealthType> =
        HealthTypes.ALL.filter { extension >= it.ext && allowed(it, known::contains) }

    fun allowed(type: HealthType, granted: (String) -> Boolean): Boolean =
        if (type.anyPermission) type.permissions.any(granted) else type.permissions.all(granted)

    /** The types that can be read now; empty on a phone without Health Connect. */
    fun readable(context: Context): List<HealthType> {
        val extension = extension()
        val granted = granted(context)
        return HealthTypes.ALL.filter { extension >= it.ext && allowed(it, granted) }
    }

    /** The next permission screen after batch [after] (-1 = the first one): its number and what is missing. Null = done. */
    fun nextBatch(after: Int, known: Set<String>, granted: (String) -> Boolean): Pair<Int, List<String>>? {
        val batches = HealthTypes.BATCHES
        for (i in after + 1..batches.lastIndex) {
            if (i == batches.lastIndex && batches.dropLast(1).flatten().none(granted)) return null
            val missing = batches[i].filter { it in known && !granted(it) }
            if (missing.isNotEmpty()) return i to missing
        }
        return null
    }

    /** `healthStatus()` for the page. [extension] 0 = not supported. [error] as in docs/21 D7. */
    fun status(
        extension: Int,
        known: Set<String>,
        granted: (String) -> Boolean,
        syncing: Boolean,
        lastOk: Long?,
        error: String?,
    ): JSONObject {
        if (extension == 0) return JSONObject().put("supported", false)
        val types = types(extension, known)
        return JSONObject()
            .put("supported", true)
            .put("known", JSONArray(types.map { it.id }))
            .put("granted", JSONArray(types.filter { allowed(it, granted) }.map { it.id }))
            .put("background", granted(HealthTypes.BACKGROUND))
            .put("history", granted(HealthTypes.HISTORY))
            .put("syncing", syncing)
            .put("lastOk", lastOk ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
    }
}
