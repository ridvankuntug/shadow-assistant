package app.shadowassistant.android

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.round

/**
 * One record ready to send (docs/21 D2). [start] is null for a medical one: the Core finds its date.
 * No generated toString: a record must not get into a log line.
 */
class HealthRecord(val id: String, val start: Long?, val json: String) {
    val bytes: Int = json.toByteArray(Charsets.UTF_8).size
}

/** Collects the type's own part of a record; [HealthRecords] fills it. Android-free, so the limits are testable. */
class HealthFields(private val start: Long) {
    private val values = JSONObject()
    private val series = JSONObject()
    private val text = JSONObject()

    /** The record has nothing for this type (an exercise without a route). */
    var absent = false

    /** Null and not finite = left out. */
    fun value(key: String, value: Number?, decimals: Int = HealthJson.DECIMALS) {
        HealthJson.number(value?.toDouble(), decimals)?.let { values.put(key, it) }
    }

    fun text(key: String, value: CharSequence?) {
        if (!value.isNullOrBlank()) text.put(key, value.toString().take(HealthJson.MAX_TEXT))
    }

    fun seconds(time: Long): Long = Math.floorDiv(time - start, 1000L)

    fun rows(name: String, rows: List<List<Number?>>) {
        if (rows.isEmpty()) return
        val out = JSONArray()
        for (row in rows.take(HealthJson.MAX_ROWS)) out.put(JSONArray().also { r -> row.forEach { r.put(it ?: JSONObject.NULL) } })
        series.put(name, out)
    }

    /** (time, value) samples: mean, lowest, highest and count of all of them, and the reduced series. */
    fun samples(samples: List<Pair<Long, Double>>) {
        val v = samples.map { it.second }.filter { it.isFinite() }
        if (v.isEmpty()) return
        value("avg", v.average())
        value("min", v.min())
        value("max", v.max())
        value("n", v.size)
        sampleRows(samples)
    }

    fun sampleRows(samples: List<Pair<Long, Double>>) =
        rows("samples", HealthJson.buckets(samples.filter { it.second.isFinite() }.map { seconds(it.first) to it.second }))

    fun into(record: JSONObject) {
        if (values.length() > 0) record.put("values", values)
        if (series.length() > 0) record.put("series", series)
        if (text.length() > 0) record.put("text", text)
    }
}

object HealthJson {
    const val MAX_TEXT = 2_000
    const val MAX_FHIR_BYTES = 64 * 1024
    const val MAX_SAMPLE_ROWS = 240
    const val MAX_ROUTE_POINTS = 500

    /** Per series. The Core takes 1000 rows a record; only an exercise has two series, which share them. */
    const val MAX_ROWS = 1_000

    const val DECIMALS = 4

    /** For nutrients, which travel in grams: a microgram is the sixth decimal (docs/21 D1). */
    const val GRAM_DECIMALS = 9

    /** Rounded, so 80.1 does not travel as 80.10000000000001. */
    fun number(value: Double?, decimals: Int = DECIMALS): Double? {
        if (value == null || !value.isFinite()) return null
        var factor = 1.0
        repeat(decimals) { factor *= 10 }
        return round(value * factor) / factor
    }

    fun record(
        id: String,
        start: Long,
        end: Long?,
        offsetSeconds: Int?,
        app: String?,
        modified: Long,
        fields: HealthFields,
    ): HealthRecord {
        val o = JSONObject().put("id", id).put("start", start)
        if (end != null) o.put("end", end)
        if (offsetSeconds != null) o.put("offset", offsetSeconds / 60)
        if (!app.isNullOrEmpty()) o.put("app", app)
        o.put("modified", modified)
        fields.into(o)
        return HealthRecord(id, start, o.toString())
    }

    /** A medical document, sent as it is; one over the limit goes without its text (docs/21, deviation 4). */
    fun medical(id: String, readAt: Long, fhir: String): HealthRecord {
        val o = JSONObject().put("id", id).put("modified", readAt)
        if (fhir.toByteArray(Charsets.UTF_8).size <= MAX_FHIR_BYTES) o.put("text", JSONObject().put("fhir", fhir))
        return HealthRecord(id, null, o.toString())
    }

    /** One mean per minute as `[second, mean]`; wider steps while there are more than [MAX_SAMPLE_ROWS]. */
    fun buckets(samples: List<Pair<Long, Double>>): List<List<Number>> {
        var width = 60L
        while (true) {
            val groups = samples.groupBy({ Math.floorDiv(it.first, width) }, { it.second }).toSortedMap()
            if (groups.size <= MAX_SAMPLE_ROWS) {
                return groups.mapNotNull { (bucket, v) -> number(v.average())?.let { listOf<Number>(bucket * width, it) } }
            }
            width *= 2
        }
    }

    /** Every k-th item, at most [max]. */
    fun <T> thin(items: List<T>, max: Int = MAX_ROUTE_POINTS): List<T> {
        val step = (items.size + max - 1) / max
        return if (step <= 1) items else items.filterIndexed { i, _ -> i % step == 0 }
    }
}

/** Health Connect refused a call or did not answer. Carries only the [kind]: its own message could hold a value. */
class HealthDataException(val kind: Kind) : Exception(kind.name) {
    enum class Kind {
        /** The change token is not (or no longer) usable. */
        TOKEN,

        /** Nothing can be read for now: the rate limit, or Health Connect is busy with its own data. */
        NOT_NOW,

        /** This type cannot be read; others may. */
        OTHER,
    }
}
