package app.shadowassistant.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** [HealthSync] against a small Health Connect and a small Core (docs/21 D5). Every number is invented. */
class HealthSyncTest {
    private val zone = ZoneId.of("Europe/Istanbul")
    private val hour = 3_600_000L
    private val day = 24 * hour

    /** The app is killed: whatever was not stored is lost. */
    private class Killed : Error()

    private inner class Prefs : KeyValueStore {
        val map = HashMap<String, String>()
        override fun get(key: String) = map[key]
        override fun put(key: String, value: String) {
            step()
            map[key] = value
        }
        override fun remove(key: String) {
            step()
            map.remove(key)
        }
    }

    private class Item(val type: String, val start: Long, val modified: Long, val fat: Int = 0)

    private var clock = Instant.parse("2026-06-15T09:00:00Z").toEpochMilli()
    private var steps = 0
    private var killAt = -1

    /** Every store write, Health Connect call and Core answer is a place where the app may be killed. */
    private fun step() {
        if (steps++ == killAt) throw Killed()
    }

    // --- Health Connect ---------------------------------------------------------------------------

    private val hc = object : HealthData {
        val items = LinkedHashMap<String, Item>()
        val log = ArrayList<Pair<String, String>>() // (type, id), one per change
        var expired = false
        var refuse: (String) -> HealthDataException.Kind? = { null }
        val calls = ArrayList<String>()
        var page = 3

        fun put(id: String, type: String, start: Long, fat: Int = 0) {
            items[id] = Item(type, start, clock, fat)
            log += type to id
        }

        fun delete(id: String) {
            log += items.remove(id)!!.type to id
        }

        private fun called(what: String, type: HealthType) {
            step()
            calls += "$what ${type.id}"
            refuse(type.id)?.let { throw HealthDataException(it) }
        }

        private fun record(id: String, i: Item, medical: Boolean = false) =
            if (medical) {
                HealthJson.medical(id, clock, "x".repeat(i.fat))
            } else {
                HealthJson.record(id, i.start, null, null, null, i.modified, HealthFields(i.start).apply { value("n", 1); if (i.fat > 0) rows("samples", List(i.fat) { listOf(it) }) })
            }

        override fun token(type: HealthType): String {
            called("token", type)
            expired = false
            return log.size.toString()
        }

        override fun changes(type: HealthType, token: String): HealthChanges {
            called("changes", type)
            if (expired) throw HealthDataException(HealthDataException.Kind.TOKEN)
            val from = token.toInt()
            val to = minOf(log.size, from + page)
            val ids = log.subList(from, to).filter { it.first == type.id }.map { it.second }.distinct()
            val (there, gone) = ids.partition { it in items }
            return HealthChanges(there.map { record(it, items.getValue(it), type.medical != null) }, gone, to.toString(), to < log.size)
        }

        override fun read(type: HealthType, from: Long, to: Long?, max: Int): List<HealthRecord>? {
            called("read", type)
            return items.filterValues { it.type == type.id && it.start >= from && (to == null || it.start < to) }
                .map { record(it.key, it.value) }.takeIf { it.size <= max }
        }

        override fun oldest(type: HealthType): Long? {
            called("oldest", type)
            return items.values.filter { it.type == type.id }.minOfOrNull { it.start }
        }

        override fun days(type: HealthType, from: LocalDate, to: LocalDate): Map<LocalDate, Map<String, Double>> {
            called("days", type)
            return items.values.filter { it.type == type.id }.groupBy { dayOf(it.start) }
                .filterKeys { it in from..to }.mapValues { mapOf("count" to it.value.size.toDouble()) }
        }

        override fun medical(type: HealthType, page: String?): HealthPage {
            called("medical", type)
            val all = items.filterValues { it.type == type.id }.map { record(it.key, it.value, true) }
            val at = page?.toInt() ?: 0
            return HealthPage(all.drop(at).take(3), (at + 3).takeIf { it < all.size }?.toString())
        }
    }

    // --- Core -------------------------------------------------------------------------------------

    private inner class Core {
        var epoch = "e1"
        var on = setOf("sleep", "steps", "weight")
        val since = HashMap<String, Long>()
        val records = HashMap<String, HashMap<String, Long>>()
        val days = HashMap<String, HashMap<String, Double>>()
        val posts = ArrayList<JSONObject>()
        val sizes = ArrayList<Int>()

        /** The answer to a request instead of taking it; body null = GET, -1 = no answer. */
        var answer: (JSONObject?) -> Int? = { null }
        var loseAnswerAt = -1

        fun request(body: String?): CoreHttp.Answer? {
            step()
            val o = body?.let(::JSONObject)
            answer(o)?.let { return if (it == -1) null else CoreHttp.Answer(it, "") }
            if (o == null) {
                return CoreHttp.Answer(200, JSONObject().put("version", 1).put("epoch", epoch).put("on", org.json.JSONArray(on)).put("since", JSONObject(since.toMap())).toString())
            }
            posts += o
            sizes += body.toByteArray().size
            if (!o.has("done")) take(o)
            step() // taken, the phone never hears of it
            return CoreHttp.Answer(200, "{}")
        }

        private fun take(o: JSONObject) {
            val type = o.getString("type")
            val mine = records.getOrPut(type) { HashMap() }
            val sent = o.optJSONArray("records")?.let { a -> List(a.length(), a::getJSONObject) }.orEmpty()
            o.optJSONObject("window")?.let { w ->
                val to = if (w.isNull("to")) Long.MAX_VALUE else w.getLong("to")
                val ids = sent.map { it.getString("id") }
                mine.entries.removeIf { it.value >= w.getLong("from") && it.value < to && it.key !in ids }
            }
            for (r in sent) mine[r.getString("id")] = r.optLong("start")
            o.optJSONArray("deleted")?.let { a -> for (i in 0 until a.length()) mine.remove(a.getString(i)) }
            o.optJSONObject("days")?.let { d -> for (k in d.keys()) days.getOrPut(type) { HashMap() }[k] = d.getJSONObject(k).getDouble("count") }
        }
    }

    private val prefs = Prefs()
    private val store = HealthStore(prefs)
    private val core = Core()
    private val logged = ArrayList<String>()
    private var stopped = false
    private var slept = 0L

    private fun dayOf(t: Long): LocalDate = Instant.ofEpochMilli(t).atZone(zone).toLocalDate()

    private fun run(
        vararg ids: String = arrayOf("steps", "sleep", "weight"),
        history: Boolean = true,
        tick: Long = 0,
    ): HealthSync.Result = HealthSync(
        store = store,
        http = {
            clock += tick
            core.request(it)
        },
        data = hc,
        types = HealthTypes.ALL.filter { it.id in ids },
        history = history,
        now = { clock },
        pace = HealthPace({ clock }) {
            slept += it
            clock += it
        },
        stopped = { stopped },
        zone = zone,
        log = { logged += it },
    ).run()

    private fun inHc(type: String) = hc.items.filterValues { it.type == type }.keys

    private fun assertSame(vararg types: String = arrayOf("steps", "sleep", "weight")) {
        for (t in types) assertEquals(t, inHc(t), core.records[t]?.keys.orEmpty())
    }

    private fun fill() {
        for (i in 0 until 5) hc.put("st$i", "steps", clock - i * 10 * hour)
        for (i in 0 until 5) hc.put("sl$i", "sleep", clock - i * 20 * day)
        hc.put("w0", "weight", clock - 200 * day)
    }

    @Test
    fun `the first run brings everything, the next one only what changed`() {
        fill()
        assertEquals(HealthSync.Result.DONE, run())
        assertSame()
        assertFalse(core.posts.last().getBoolean("backfill"))
        assertEquals(clock, store.lastOk)
        assertNull(store.error)
        for (t in listOf("steps", "sleep", "weight")) assertNull(store.type(t)!!.cursor)

        core.posts.clear()
        hc.put("st9", "steps", clock)
        hc.put("sl0", "sleep", clock - hour) // moved
        hc.delete("w0")
        run()
        assertSame()
        // Records and days of the steps, the night, the deleted weight, the end. No window.
        assertEquals(5, core.posts.size)
        assertTrue(core.posts.none { it.has("window") })
        assertTrue(core.posts.last().getBoolean("done"))

        core.posts.clear()
        run()
        assertEquals(1, core.posts.size)
    }

    @Test
    fun `the token comes before the first read and is stored after the answer`() {
        fill()
        run("sleep")
        assertTrue(hc.calls.indexOf("token sleep") < hc.calls.indexOf("read sleep"))
        val token = store.type("sleep")!!.token
        hc.put("new", "sleep", clock)
        core.answer = { if (it?.has("records") == true) 503 else null }
        assertEquals(HealthSync.Result.RETRY, run("sleep"))
        assertEquals(token, store.type("sleep")!!.token)
        assertEquals("network", store.error)
        core.answer = { null }
        assertEquals(HealthSync.Result.DONE, run("sleep"))
        assertNull(store.error)
        assertSame("sleep")
    }

    @Test
    fun `killed at any point, the next runs still end with the same data`() {
        fill()
        run()
        val stateBefore = HashMap(prefs.map)
        val coreBefore = core.records.mapValues { HashMap(it.value) }
        val itemsBefore = LinkedHashMap(hc.items)
        val logBefore = ArrayList(hc.log)
        for (fresh in listOf(true, false)) {
            var at = 0
            while (true) {
                prefs.map.clear()
                if (!fresh) prefs.map.putAll(stateBefore)
                core.records.clear()
                core.days.clear()
                if (!fresh) coreBefore.forEach { (k, v) -> core.records[k] = HashMap(v) }
                hc.items.clear()
                hc.items.putAll(itemsBefore)
                hc.log.clear()
                hc.log.addAll(logBefore)
                // More changes than one page, one of them older than the usual days.
                for (i in 0 until 4) hc.put("x$i", "steps", clock - i * hour)
                hc.put("old", "steps", clock - 60 * day)
                for (i in 4 until 8) hc.put("x$i", "steps", clock - i * hour)
                hc.delete("sl1")
                steps = 0
                killAt = at++
                val killed = try {
                    run()
                    false
                } catch (_: Killed) {
                    true
                }
                killAt = -1
                run()
                assertSame()
                assertEquals("day of the old record, killed at ${at - 1}", 1.0, core.days["steps"]!![dayOf(clock - 60 * day).toString()]!!, 0.0)
                assertEquals(HealthSync.Result.DONE, run())
                if (!killed) break
            }
            assertTrue("$at places", at > 20)
        }
    }

    @Test
    fun `an expired token starts again and removes what was deleted meanwhile`() {
        fill()
        run()
        hc.delete("sl2")
        hc.expired = true
        run()
        assertSame()
        // The same by age alone, and for a new Core folder.
        hc.delete("sl3")
        clock += HealthSync.TOKEN_MS + 1
        hc.calls.clear()
        run()
        assertTrue("token sleep" in hc.calls && "changes sleep" !in hc.calls)
        assertSame()
        core.epoch = "e2"
        core.records.clear()
        run()
        assertSame()
        assertEquals("e2", store.epoch)
    }

    @Test
    fun `the history permission reads the old time too`() {
        fill()
        run(history = false)
        assertFalse(store.type("sleep")!!.history)
        hc.calls.clear()
        run(history = false)
        assertTrue("token sleep" !in hc.calls)
        run(history = true)
        assertTrue("token sleep" in hc.calls)
        assertTrue(store.type("sleep")!!.history)
        assertEquals(1, hc.calls.count { it == "token sleep" })
        run(history = false) // taken back: nothing starts again
        assertEquals(1, hc.calls.count { it == "token sleep" })
    }

    @Test
    fun `an off or revoked type keeps its state and goes on later`() {
        fill()
        run()
        core.on = setOf("steps", "weight")
        hc.put("sl8", "sleep", clock)
        hc.calls.clear()
        run()
        assertTrue(hc.calls.none { it.endsWith("sleep") })
        core.on = setOf("sleep")
        hc.calls.clear()
        run("steps")
        assertEquals(emptyList<String>(), hc.calls)
        run()
        assertSame("sleep")
        assertTrue("token sleep" !in hc.calls)
    }

    @Test
    fun `the back-fill stops at the Core's since and at the oldest record`() {
        fill()
        core.since["sleep"] = clock - 50 * day
        run()
        val from = core.posts.filter { it.optString("type") == "sleep" && it.has("window") }.minOf { it.getJSONObject("window").getLong("from") }
        assertEquals(clock - 50 * day, from)
        assertEquals(setOf("sl0", "sl1", "sl2"), core.records["sleep"]!!.keys.toSet())
        val weight = core.posts.filter { it.optString("type") == "weight" }.minOf { it.getJSONObject("window").getLong("from") }
        assertEquals(clock - 200 * day, weight)
        // Windows touch each other, the newest one is open: a plan for tomorrow is in it.
        val windows = core.posts.filter { it.optString("type") == "weight" }.map { it.getJSONObject("window") }
        assertTrue(windows.first().isNull("to"))
        windows.zipWithNext { a, b -> assertEquals(a.getLong("from"), b.getLong("to")) }
    }

    @Test
    fun `a record of the future is sent`() {
        hc.put("plan", "planned_exercise", clock + 3 * day)
        core.on = setOf("planned_exercise")
        run("planned_exercise")
        assertSame("planned_exercise")
        assertNull(store.type("planned_exercise")!!.cursor)
    }

    @Test
    fun `slices are halved until they fit`() {
        for (i in 0 until 4_500) hc.put("s$i", "sleep", clock - i * 60_000L)
        for (i in 0 until 100) hc.put("f$i", "weight", clock - i * hour, fat = 1_000)
        for (i in 0 until 2_500) hc.put("same$i", "steps", clock - hour) // no time to cut by
        run()
        assertSame()
        assertTrue(core.sizes.max() <= 512 * 1024)
        assertTrue(core.posts.all { (it.optJSONArray("records")?.length() ?: 0) <= 2_000 })
        // A 413 halves too.
        hc.items.clear()
        for (i in 0 until 8) hc.put("n$i", "sleep", clock - i * day)
        core.epoch = "e3"
        core.answer = { if ((it?.optJSONArray("records")?.length() ?: 0) > 3) 413 else null }
        assertEquals(HealthSync.Result.DONE, run("sleep"))
        assertSame("sleep")
    }

    @Test
    fun `a page of changes over the limit goes in parts`() {
        run()
        hc.page = 10_000
        for (i in 0 until 300) hc.put("w$i", "weight", clock - i, fat = 1_000)
        hc.put("gone", "weight", clock)
        hc.delete("gone")
        core.posts.clear()
        run()
        assertSame()
        assertTrue(core.posts.size > 2 && core.sizes.max() <= 512 * 1024)
    }

    @Test
    fun `every status ends the run or the type as documented`() {
        fill()
        fun ends(code: Int, result: HealthSync.Result, error: String?) {
            prefs.map.clear()
            core.answer = { code }
            assertEquals("$code", result, run())
            assertEquals("$code", error, store.error)
            prefs.map.clear()
            core.answer = { if (it?.optString("type") == "sleep") code else null }
            assertEquals("$code", result, run())
            assertEquals("$code", error, store.error)
            assertNull(store.lastOk)
        }
        ends(401, HealthSync.Result.END, "forbidden")
        ends(403, HealthSync.Result.END, "forbidden")
        ends(404, HealthSync.Result.END, "no_core")
        ends(429, HealthSync.Result.RETRY, "network")
        ends(500, HealthSync.Result.RETRY, "network")
        ends(503, HealthSync.Result.RETRY, "network")
        ends(-1, HealthSync.Result.END, "network") // no answer: not again before the next hour
        for (code in listOf(400, 409, 415)) {
            prefs.map.clear()
            core.records.clear()
            logged.clear()
            core.answer = { if (it?.optString("type") == "sleep") code else null }
            assertEquals(HealthSync.Result.DONE, run())
            assertSame("steps", "weight")
            assertNotNull(store.type("sleep")!!.cursor) // nothing is taken as sent
            assertEquals(code != 409, logged.any { "sleep" in it })
        }
    }

    @Test
    fun `without the Core nothing is read from Health Connect and one request is all`() {
        fill()
        var asked = 0
        core.answer = { asked++; -1 }
        assertEquals(HealthSync.Result.END, run())
        assertEquals(1, asked)
        assertEquals(emptyList<String>(), hc.calls)
        core.answer = { null }
        assertEquals(HealthSync.Result.DONE, run())
        assertSame()
    }

    @Test
    fun `mobile data alone cannot reach the Core, Wi-Fi and a VPN can`() {
        assertFalse(HealthSync.reachable(cellular = true, vpn = false))
        assertTrue(HealthSync.reachable(cellular = true, vpn = true))
        assertTrue(HealthSync.reachable(cellular = false, vpn = true))
        assertTrue(HealthSync.reachable(cellular = false, vpn = false))
    }

    @Test
    fun `one type that cannot be read does not stop the others`() {
        fill()
        hc.refuse = { if (it == "sleep") HealthDataException.Kind.OTHER else null }
        assertEquals(HealthSync.Result.DONE, run())
        assertSame("steps", "weight")
        assertEquals("hc", store.error)
        assertEquals(clock, store.lastOk)
        hc.refuse = { null }
        run()
        assertSame()
        assertNull(store.error)
        // Too many calls: the changes' phase ends the run; in the back-fill what was sent counts.
        hc.refuse = { HealthDataException.Kind.NOT_NOW }
        assertEquals(HealthSync.Result.END, run())
        assertEquals("hc", store.error)
        prefs.map.clear()
        hc.refuse = { if (hc.calls.last().startsWith("read")) HealthDataException.Kind.NOT_NOW else null }
        core.posts.clear()
        assertEquals(HealthSync.Result.DONE, run())
        assertTrue(core.posts.single().getBoolean("backfill"))
        assertNull(store.error)
    }

    @Test
    fun `a stopped run ends quietly, also when the app left the front`() {
        fill()
        stopped = true
        assertEquals(HealthSync.Result.END, run())
        assertEquals(0, core.posts.size)
        stopped = false
        hc.refuse = {
            stopped = true
            HealthDataException.Kind.OTHER
        }
        assertEquals(HealthSync.Result.END, run())
        assertNull(store.error)
        assertNull(store.lastOk)
    }

    /** Health Connect gives an app in the background an empty answer, not an error. */
    @Test
    fun `an empty answer after the app left the front changes nothing`() {
        fill()
        run()
        val saved = HashMap(prefs.map)
        for (call in listOf("oldest sleep", "read sleep", "changes sleep", "days steps", "token sleep")) {
            prefs.map.clear()
            if (call.startsWith("changes")) prefs.map.putAll(saved)
            val before = core.records.mapValues { HashMap(it.value) }
            stopped = false
            val items = LinkedHashMap(hc.items)
            hc.refuse = {
                if (hc.calls.last() == call) {
                    stopped = true
                    hc.items.clear()
                }
                null
            }
            assertEquals(call, HealthSync.Result.END, run())
            hc.items.putAll(items)
            hc.refuse = { null }
            assertEquals(call, before, core.records.mapValues { HashMap(it.value) })
            stopped = false
            run()
            assertSame()
            assertNull(store.type("sleep")!!.cursor)
        }
    }

    @Test
    fun `an id that was deleted and written again stays`() {
        val night = HealthJson.record("n", 1, 2, null, null, 3, HealthFields(1))
        val page = HealthChanges.of(listOf(night), absent = listOf("route"), deleted = listOf("n", "gone"), next = "t", more = false)
        assertEquals(listOf("n"), page.records.map { it.id })
        assertEquals(listOf("gone", "route"), page.deleted)
    }

    @Test
    fun `many deletions next to a full request go on their own`() {
        run()
        hc.page = 10_000
        val long = "x".repeat(290)
        for (i in 0 until 1_500) hc.put("$long$i", "weight", clock)
        core.posts.clear()
        run()
        for (i in 0 until 1_500) hc.delete("$long$i")
        for (i in 0 until 80) hc.put("w$i", "weight", clock, fat = 1_000)
        core.sizes.clear()
        run()
        assertSame()
        assertTrue(core.sizes.max() <= 512 * 1024)
    }

    @Test
    fun `one dense stretch does not keep the rest in small steps`() {
        for (i in 0 until 9_000) hc.put("s$i", "sleep", clock - i * 1_000L)
        hc.put("first", "sleep", clock - 900 * day)
        run("sleep")
        assertSame("sleep")
        assertTrue("${core.posts.size}", core.posts.size < 70)
    }

    @Test
    fun `a run stops after eight minutes and says that more is to come`() {
        for (i in 0 until 60) hc.put("st$i", "steps", clock - i * day)
        assertEquals(HealthSync.Result.MORE, run(tick = 30_000))
        assertTrue(core.posts.last().getBoolean("backfill"))
        var runs = 1
        while (run(tick = 30_000) == HealthSync.Result.MORE) runs++
        assertTrue("$runs", runs in 2..10)
        assertSame("steps")
        assertFalse(core.posts.last().getBoolean("backfill"))
    }

    @Test
    fun `at most a hundred requests a minute`() {
        for (i in 0 until 250) hc.put("st$i", "steps", clock - i * day)
        val from = clock
        run()
        assertSame("steps")
        assertTrue("$slept", slept in 2 * 60_000L..3 * 60_000L)
        assertEquals(slept, clock - from)
    }

    @Test
    fun `medical records come page by page, the first with an open window`() {
        core.on = setOf("medical_labs")
        core.records["medical_labs"] = hashMapOf("stale" to 0L)
        for (i in 0 until 8) hc.put("s/3/$i", "medical_labs", 0, fat = 60_000)
        run("medical_labs")
        assertSame("medical_labs")
        val windows = core.posts.filter { it.has("window") }
        assertEquals("""{"from":0,"to":null}""", windows.single().getJSONObject("window").let { """{"from":${it["from"]},"to":${it["to"]}}""" })
        hc.delete("s/3/1")
        run("medical_labs")
        assertSame("medical_labs")
    }

    @Test
    fun `nothing about the data is logged`() {
        fill()
        hc.refuse = { if (it == "steps") HealthDataException.Kind.OTHER else null }
        core.answer = { if (it?.optString("type") == "sleep") 400 else null }
        run()
        assertEquals(listOf("health: sleep not taken by the Core (400)", "health: steps not read (OTHER)"), logged.sorted())
    }
}
