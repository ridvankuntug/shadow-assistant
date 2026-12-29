package app.shadowassistant.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.zip.ZipFile

/** The phone's type table, its permissions and the limits of the wire record (docs/21 D1, D2, D7). No value is real. */
class HealthTypesTest {
    private val read = "android.permission.health.READ_"
    private val everything = (HealthTypes.BATCHES.flatten() + HealthTypes.ROUTES).toSet()

    private fun type(id: String) = HealthTypes.ALL.single { it.id == id }

    /** The rows of the table in docs/21: id, permission, extension, busy, aggregate. */
    private fun documented(): List<List<Any>> {
        val doc = File("../../docs/21-health-data.md").readText()
        return Regex("""^\| `([a-z0-9_]+)`(\*?) \|(.*)\|$""", RegexOption.MULTILINE).findAll(doc.substringBefore("## D2")).map { m ->
            val cells = m.groupValues[3].split('|').map { it.trim() }
            listOf(m.groupValues[1], cells[2], cells[3].toInt(), m.groupValues[2] == "*", "-hc" in cells[5])
        }.toList()
    }

    @Test
    fun `the table equals docs 21 D1`() {
        val mine = HealthTypes.ALL.filter { it.medical == null }.map { t ->
            val permission = when {
                t.id == "symptoms" -> "SYMPTOM_* (${t.permissions.size})"
                else -> t.permissions.joinToString(" + ") { it.removePrefix(read) }
            }
            listOf(t.id, permission, t.ext, t.busy, t.days)
        }
        assertEquals(documented(), mine)
        assertEquals(45, mine.size)
        val doc = File("../../docs/21-health-data.md").readText().replace('\n', ' ')
        for (t in HealthTypes.ALL.filter { it.medical != null }) {
            val ending = t.permissions.single().removePrefix(read + "MEDICAL_DATA_")
            assertTrue(t.id, Regex("`${t.id}` \\([^)]*\\) $ending[ .]").containsMatchIn(doc))
            // The number is the SDK's.
            val sdk = Class.forName("android.health.connect.datatypes.MedicalResource").getField("MEDICAL_RESOURCE_TYPE_$ending")
            assertEquals(t.id, sdk.getInt(null), t.medical)
        }
        assertEquals(57, HealthTypes.ALL.map { it.id }.toSet().size)
    }

    @Test
    fun `the permissions are the manifest's and all the SDK has`() {
        val manifest = Regex("\"(android\\.permission\\.health\\.\\w+)\"").findAll(File("src/main/AndroidManifest.xml").readText())
            .map { it.groupValues[1] }.toList()
        assertEquals(115, manifest.size)
        assertEquals(everything, manifest.toSet())
        val sdk = Class.forName("android.health.connect.HealthPermissions").fields
            .filter { it.name.startsWith("READ_") }.map { it.get(null) as String }
        assertEquals(sdk.toSet(), everything)
    }

    @Test
    fun `every ordinary type has its record class`() {
        val source = File("src/main/java/app/shadowassistant/android/HealthRecords.kt").readText()
        for (t in HealthTypes.ALL.filter { it.medical == null && it.id != HealthTypes.EXERCISE_ROUTE }) {
            assertTrue(t.id, "\"${t.id}\" to " in source)
        }
        assertTrue("HealthTypes.EXERCISE_ROUTE to " in source)
    }

    /** Android 10-13 has none of these classes: a class that names one must not be loaded there. */
    @Test
    fun `only the reader and the record table name Health Connect's classes`() {
        // The build hands the tests a jar or a folder.
        val from = File(HealthTypes::class.java.protectionDomain!!.codeSource.location.toURI())
        val classes: Map<String, ByteArray> = if (from.isDirectory) {
            from.walk().filter { it.extension == "class" }.associate { it.name to it.readBytes() }
        } else {
            ZipFile(from).use { zip ->
                zip.entries().asSequence().filter { it.name.endsWith(".class") }
                    .associate { it.name.substringAfterLast('/') to zip.getInputStream(it).readBytes() }
            }
        }
        assertTrue("MainActivity.class" in classes)
        val naming = classes.filterValues { "android/health/" in it.toString(Charsets.ISO_8859_1) }.keys
            .map { it.removeSuffix(".class").substringBefore('$') }
        assertEquals(emptySet<String>(), naming.toSet() - setOf("HealthRecords", "HealthSource", "DayValue", "HealthReader"))
        assertTrue("HealthRecords" in naming)
    }

    @Test
    fun `a phone only has the types of its extension level and permissions`() {
        assertEquals(emptyList<HealthType>(), HealthPermissions.types(0, everything))
        val first = HealthPermissions.types(7, everything).map { it.id }
        assertTrue("steps" in first && "exercise_route" !in first && "symptoms" !in first)
        assertEquals(HealthTypes.ALL.size, HealthPermissions.types(22, everything).size)
        assertFalse(HealthPermissions.types(21, everything).any { it.id == "cycle_phase" })
        assertFalse(HealthPermissions.types(22, everything - (read + "SLEEP")).any { it.id == "sleep" })
    }

    @Test
    fun `one symptom is enough, a route needs both`() {
        val symptoms = type("symptoms")
        assertTrue(HealthPermissions.allowed(symptoms) { it == read + "SYMPTOM_COUGH" })
        assertFalse(HealthPermissions.allowed(symptoms) { false })
        assertFalse(HealthPermissions.allowed(type("exercise_route")) { it == read + "EXERCISE" })
        assertTrue(HealthPermissions.allowed(type("exercise_route")) { it == read + "EXERCISE" || it == HealthTypes.ROUTES })
    }

    @Test
    fun `four screens, refused ones are passed, nothing is asked twice`() {
        val granted = HashSet<String>()
        fun next(after: Int, known: Set<String> = everything) = HealthPermissions.nextBatch(after, known, granted::contains)
        val data = next(-1)!!
        assertEquals(0, data.first)
        assertEquals(41, data.second.size)
        assertFalse(HealthTypes.ROUTES in data.second)
        // All refused: symptoms and medical still follow, history and background do not.
        assertEquals(59, next(0)!!.second.size)
        assertEquals(12, next(1)!!.second.size)
        assertNull(next(2))
        granted += read + "SLEEP"
        assertEquals(3 to listOf(HealthTypes.HISTORY, HealthTypes.BACKGROUND), next(2))
        assertNull(next(3))
        // What is there, or unknown to the phone, is not asked; an empty screen is skipped.
        assertEquals(40, next(-1)!!.second.size)
        assertEquals(3, next(-1, setOf(read + "SLEEP", HealthTypes.HISTORY))!!.first)
        granted += everything - HealthTypes.ROUTES
        assertNull(next(-1))
    }

    @Test
    fun `the status names types and states only`() {
        val off = HealthPermissions.status(0, everything, { true }, syncing = false, lastOk = null, error = null)
        assertEquals("""{"supported":false}""", off.toString())
        val granted = setOf(read + "STEPS", HealthTypes.HISTORY)
        val s = HealthPermissions.status(7, everything, granted::contains, syncing = true, lastOk = 5, error = "network")
        assertEquals(
            setOf("supported", "known", "granted", "background", "history", "syncing", "lastOk", "error"),
            s.keys().asSequence().toSet(),
        )
        assertEquals(listOf("steps", "steps_cadence"), s.getJSONArray("granted").let { a -> List(a.length(), a::getString) })
        assertEquals(HealthPermissions.types(7, everything).size, s.getJSONArray("known").length())
        assertTrue(s.getBoolean("history") && !s.getBoolean("background") && s.getBoolean("syncing"))
        assertEquals("network", s.getString("error"))
        assertTrue(HealthPermissions.status(7, everything, { false }, false, null, null).isNull("lastOk"))
    }

    private fun record(start: Long = 0, fill: HealthFields.() -> Unit): JSONObject =
        JSONObject(HealthJson.record("r", start, null, 10_800, "com.example.app", 9, HealthFields(start).apply(fill)).json)

    @Test
    fun `a record has the fields of D2`() {
        val o = record(1_000) {
            value("kg", 80.10000000000001)
            value("bad", Double.NaN)
            value("none", null)
            text("title", "x".repeat(3_000))
            text("notes", " ")
        }
        assertEquals(setOf("id", "start", "offset", "app", "modified", "values", "text"), o.keys().asSequence().toSet())
        assertEquals(180, o.getInt("offset"))
        assertEquals("""{"kg":80.1}""", o.getJSONObject("values").toString())
        assertEquals(setOf("title"), o.getJSONObject("text").keys().asSequence().toSet())
        assertEquals(2_000, o.getJSONObject("text").getString("title").length)
    }

    @Test
    fun `samples become minutes, values come from all of them`() {
        val o = record(60_000) { samples(listOf(60_000L to 50.0, 90_000L to 70.0, 121_000L to 90.0)) }
        assertEquals("""[[0,60],[60,90]]""", o.getJSONObject("series").getJSONArray("samples").toString())
        val v = o.getJSONObject("values")
        assertEquals(listOf(70.0, 50.0, 90.0, 3.0), listOf("avg", "min", "max", "n").map(v::getDouble))
        assertFalse(record { samples(emptyList()) }.has("values"))
        // Ten hours, one a second: at most 240 rows, wider steps.
        val long = HealthJson.buckets((0L until 36_000L).map { it to 1.0 })
        assertEquals(150, long.size)
        assertEquals(240L, long[1][0])
        assertEquals(240, HealthJson.buckets((0L until 240L).map { it * 60 to 1.0 }).size)
    }

    @Test
    fun `nutrients in grams keep microgram amounts`() {
        val amounts = mapOf("vitaminB12" to 2.4e-6, "selenium" to 55e-6, "iodine" to 150e-6, "protein" to 31.5)
        val values = record { amounts.forEach { (k, v) -> value(k, v, HealthJson.GRAM_DECIMALS) } }.getJSONObject("values")
        // A day total as HealthReader rounds it and HealthSync writes it.
        val day = JSONObject(JSONObject(amounts.mapValues { HealthJson.number(it.value, HealthJson.GRAM_DECIMALS)!! }).toString())
        for ((key, amount) in amounts) {
            assertEquals(key, amount, values.getDouble(key), 0.0)
            assertEquals(key, amount, day.getDouble(key), 0.0)
        }
        // A sum's float noise is rounded away.
        assertEquals(150e-6, HealthJson.number(List(3) { 50e-6 }.sum(), HealthJson.GRAM_DECIMALS)!!, 0.0)
        assertEquals(0.3, HealthJson.number(0.1 + 0.2, HealthJson.GRAM_DECIMALS)!!, 0.0)
    }

    @Test
    fun `long series, routes and documents are cut`() {
        val o = record { rows("stages", List(1_500) { listOf(it, null) }) }
        val rows: JSONArray = o.getJSONObject("series").getJSONArray("stages")
        assertEquals(1_000, rows.length())
        assertTrue(rows.getJSONArray(0).isNull(1))
        for (n in listOf(0, 1, 500, 501, 999, 1_000, 1_001, 100_000)) assertTrue("$n", HealthJson.thin(List(n) { it }).size <= 500)
        assertEquals(500, HealthJson.thin(List(500) { it }).size)
        assertEquals(41.01235, HealthJson.number(41.0123456, 5)!!, 0.0)

        val small = JSONObject(HealthJson.medical("s/1/a", 7, "{}").json)
        assertEquals("{}", small.getJSONObject("text").getString("fhir"))
        assertFalse(small.has("start"))
        assertFalse(JSONObject(HealthJson.medical("s/1/a", 7, "ş".repeat(40_000)).json).has("text"))
    }
}
