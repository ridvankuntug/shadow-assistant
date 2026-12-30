package app.shadowassistant.android

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** What the sync needs from Health Connect ([HealthReader]). Every call may throw [HealthDataException]. */
interface HealthData {
    fun token(type: HealthType): String

    fun changes(type: HealthType, token: String): HealthChanges

    /** Everything with [from] <= start < [to] (null = no end); null when it is more than [max] records. */
    fun read(type: HealthType, from: Long, to: Long?, max: Int): List<HealthRecord>?

    /** Start of the oldest record; null = there is none. */
    fun oldest(type: HealthType): Long?

    /** Health Connect's aggregates per local day, [from]..[to] inclusive; a day without data is left out. */
    fun days(type: HealthType, from: LocalDate, to: LocalDate): Map<LocalDate, Map<String, Double>>

    fun medical(type: HealthType, page: String?): HealthPage
}

class HealthChanges(val records: List<HealthRecord>, val deleted: List<String>, val next: String, val more: Boolean) {
    companion object {
        /**
         * One page of Health Connect's change log. A record comes with its content, so it exists now: an id that is in
         * [deleted] too was deleted and written again (an app that replaces a night), and stays. [absent]: records that
         * have nothing (more) for this type.
         */
        fun of(records: List<HealthRecord>, absent: List<String>, deleted: List<String>, next: String, more: Boolean): HealthChanges {
            val there = records.mapTo(HashSet()) { it.id }
            return HealthChanges(records, (deleted + absent).distinct() - there, next, more)
        }
    }
}

class HealthPage(val records: List<HealthRecord>, val next: String?)

/** Keeps the requests of all runs in this process under the Core's 120 a minute. */
class HealthPace(private val now: () -> Long, private val sleep: (Long) -> Unit) {
    private val sent = ArrayDeque<Long>()

    @Synchronized
    fun waitForTurn() {
        if (sent.size >= PER_MINUTE) {
            // A clock that was set back must not stop the sync for longer than the minute.
            val wait = (sent.removeFirst() + MINUTE_MS - now()).coerceAtMost(MINUTE_MS)
            if (wait > 0) sleep(wait)
        }
        sent.addLast(now())
    }

    private companion object {
        const val PER_MINUTE = 100
        const val MINUTE_MS = 60_000L
    }
}

/**
 * One run of the health sync (docs/21 D5): what changed since the change tokens, then the next pieces of the
 * back-fill. The rule everywhere: **a token or cursor is stored only after the Core's 200**, so a run that is cut at
 * any point repeats its last request, which changes nothing in the Core.
 *
 * The decisions without Android; [HealthWorker] runs it. [log] gets type ids, codes and class names, never a value.
 */
class HealthSync(
    private val store: HealthStore,
    /** One request to `/device/health`; null body = GET. Null = no answer. */
    private val http: (body: String?) -> CoreHttp.Answer?,
    private val data: HealthData,
    /** The types this phone has and may read. */
    private val types: List<HealthType>,
    /** Whether data from before the last 30 days may be read. */
    private val history: Boolean,
    private val now: () -> Long,
    private val pace: HealthPace,
    /** The run must end quietly: cancelled, or the app left the front and may not read in the background. */
    private val stopped: () -> Boolean,
    private val zone: ZoneId = ZoneId.systemDefault(),
    private val log: (String) -> Unit,
) {
    enum class Result {
        /** All sent, or as much as can be for now. */
        DONE,

        /** The time was up; go on in a new run. */
        MORE,

        /** The Core answered but is busy or failing: again with WorkManager's backoff. */
        RETRY,

        /** Ended early, and trying again soon would not help: the next hour or app start does. */
        END,
    }

    /** Ends the run. [error]: for the page; null = keep what it was. */
    private class End(val result: Result, val error: String?) : Exception()

    /** Leaves out this type for this run. */
    private class Skip : Exception()

    /** Nothing more is read in this run, but what was sent counts. [more]: go on in a new run at once. */
    private class Enough(val more: Boolean) : Exception()

    private class Plan(val epoch: String, val on: Set<String>, val since: Map<String, Long>)

    private class Window(val from: Long, val to: Long?)

    private var deadline = 0L
    private val skipped = HashSet<String>()
    private var unread = false
    private var changesSent = false

    fun run(): Result = try {
        sync()
    } catch (e: End) {
        e.error?.let(store::failed)
        e.result
    }

    private fun sync(): Result {
        deadline = now() + RUN_MS
        val plan = plan()
        if (store.epoch != plan.epoch) store.reset(plan.epoch)
        // The types with little data first: a long back-fill does not keep them waiting.
        val active = types.filter { it.id in plan.on }.sortedBy { it.busy }
        var enough: Enough? = null
        try {
            for (type in active) step(type) { changes(type) }
            changesSent = true
            for (type in active) step(type) { backfill(type, plan.since[type.id] ?: 0) }
        } catch (e: Enough) {
            enough = e
        }
        val left = enough != null || active.any { it.id !in skipped && store.type(it.id)?.cursor != null }
        val done = request(JSONObject().put("done", true).put("backfill", left).toString())
        if (done.code != 200) throw End(Result.RETRY, NETWORK)
        store.finished(now(), if (unread) HC else null)
        return if (enough?.more == true) Result.MORE else Result.DONE
    }

    private fun plan(): Plan {
        val answer = request(null)
        if (answer.code != 200) throw End(Result.RETRY, NETWORK)
        return try {
            val o = JSONObject(answer.body)
            val on = o.getJSONArray("on").let { a -> List(a.length(), a::getString) }
            val since = o.optJSONObject("since") ?: JSONObject()
            Plan(o.getString("epoch"), on.toSet(), since.keys().asSequence().associateWith(since::getLong))
        } catch (_: JSONException) {
            throw End(Result.RETRY, NETWORK)
        }
    }

    /** One type's part. What Health Connect refuses for one type does not keep the others from being read. */
    private fun step(type: HealthType, part: () -> Unit) {
        if (type.id in skipped) return
        checkTime()
        try {
            part()
        } catch (_: Skip) {
            skipped += type.id
        } catch (e: HealthDataException) {
            checkStopped() // the app left the front: that is why it was refused
            log("health: ${type.id} not read (${e.kind})")
            if (e.kind == HealthDataException.Kind.NOT_NOW) {
                // Expected while old data is read (Health Connect's rate limit): the next hour goes on.
                throw if (changesSent) Enough(more = false) else End(Result.END, HC)
            }
            skipped += type.id
            unread = true
        }
    }

    /** A call to Health Connect. What it said counts only if the run may still read: see [stopped]. */
    private inline fun <T> ask(call: HealthData.() -> T): T = data.call().also { checkStopped() }

    // --- Changes ------------------------------------------------------------------------------

    private fun changes(type: HealthType) {
        var s = store.type(type.id) ?: return begin(type)
        if (now() - s.tokenAt > TOKEN_MS || (history && !s.history)) return begin(type)
        while (true) {
            val page = try {
                ask { changes(type, s.token) }
            } catch (e: HealthDataException) {
                if (e.kind == HealthDataException.Kind.TOKEN) return begin(type)
                throw e
            }
            val changed = page.records.isNotEmpty() || page.deleted.isNotEmpty()
            sendAll(type, page.records, page.deleted, null)
            // A deletion does not say when it was measured, so the usual days are sent again for it.
            val today = day(now()).toEpochDay()
            val first = if (!type.days || !changed) null else page.records.mapNotNull { it.start }.minOrNull()?.let { day(it).toEpochDay() } ?: today
            val from = listOfNotNull(s.daysFrom, first).minOrNull()
            // Before the last token is stored; pages before it only note the day, so a cut run still sends it.
            if (!page.more && from != null) sendDays(type, from, today)
            s = s.copy(token = page.next, tokenAt = now(), daysFrom = if (page.more) from else null)
            store.save(type.id, s)
            if (!page.more) return
            checkTime()
        }
    }

    /** The token first: what changes while the back-fill reads comes with the next run's changes. */
    private fun begin(type: HealthType) {
        val token = ask { token(type) }
        store.save(type.id, HealthTypeState(token, now(), HealthTypeState.OPEN, history))
    }

    private fun sendDays(type: HealthType, from: Long, today: Long) {
        val first = minOf(from, today - (CHANGE_DAYS - 1)).coerceAtLeast(today - (MAX_DAYS - 1))
        val days = ask { days(type, LocalDate.ofEpochDay(first), LocalDate.ofEpochDay(today)) }
        if (days.isNotEmpty() && send(type, body(type, emptyList(), emptyList(), null, days)) != 200) refused(type, 413)
    }

    // --- Back-fill ----------------------------------------------------------------------------

    /** Newest to oldest, one window after the other. [since]: the Core takes nothing from before it. */
    private fun backfill(type: HealthType, since: Long) {
        val s = store.type(type.id) ?: return
        var cursor = s.cursor ?: return
        if (type.medical != null) return medical(type, s)
        // Not below the oldest record: what an earlier phone sent from before this one's time stays.
        val floor = ask { oldest(type) }?.let { maxOf(it, since) }
        val full = if (type.busy) DAY_MS else 30 * DAY_MS
        var span = full
        while (floor != null && cursor > floor) {
            checkTime()
            val to = cursor.takeIf { it != HealthTypeState.OPEN }
            val end = to ?: maxOf(now(), floor + 1)
            val from = maxOf(floor, end - span)
            val window = Window(from, to)
            val smallest = span <= MIN_SPAN_MS || end - from <= MIN_SPAN_MS
            val records = ask { read(type, from, to, if (smallest) Int.MAX_VALUE else MAX_RECORDS) }
            val body = records?.takeIf { it.size <= MAX_RECORDS }
                ?.let { body(type, it, emptyList(), window, touchedDays(type, from, end)) }
            val fits = body != null && body.length <= MAX_BYTES && body.toByteArray(Charsets.UTF_8).size <= MAX_BYTES
            if (!fits || send(type, body!!) == 413) {
                if (!smallest || records == null) {
                    span = minOf(span, end - from) / 2
                    continue
                }
                // Cannot be cut in time any more: in pieces, the first one with the window.
                sendAll(type, records, emptyList(), window)
            }
            cursor = from
            store.save(type.id, s.copy(cursor = cursor))
            // One dense stretch does not keep the rest in small steps.
            span = minOf(full, span * 2)
        }
        store.save(type.id, s.copy(cursor = null))
    }

    private fun touchedDays(type: HealthType, from: Long, end: Long): Map<LocalDate, Map<String, Double>> =
        if (type.days) ask { days(type, day(from), day(end - 1)) } else emptyMap()

    /** Medical records have no time to read by: all of them, page by page, from the start again if it was cut. */
    private fun medical(type: HealthType, s: HealthTypeState) {
        var window: Window? = Window(0, null)
        var page: String? = null
        do {
            checkStopped()
            val p = ask { medical(type, page) }
            sendAll(type, p.records, emptyList(), window)
            window = null
            page = p.next
        } while (page != null)
        store.save(type.id, s.copy(cursor = null))
    }

    // --- Requests -----------------------------------------------------------------------------

    /** In as many requests as the limits need: [window] goes with the first, [deleted] with the last or after it. */
    private fun sendAll(type: HealthType, records: List<HealthRecord>, deleted: List<String>, window: Window?) {
        if (records.isEmpty() && deleted.isEmpty() && window == null) return
        val parts = ArrayList<List<HealthRecord>>()
        var part = ArrayList<HealthRecord>()
        var bytes = 0
        for (r in records) {
            if (part.isNotEmpty() && (part.size == MAX_RECORDS || bytes + r.bytes > MAX_BYTES - ENVELOPE_BYTES)) {
                parts += part
                part = ArrayList()
                bytes = 0
            }
            part += r
            bytes += r.bytes + 1
        }
        parts += part
        // `bytes` is the last part's: the ids go with it if they fit, an id being at most 300 characters.
        val together = deleted.size <= MAX_DELETED && bytes + deleted.sumOf { it.length + 4 } <= MAX_BYTES - ENVELOPE_BYTES
        parts.forEachIndexed { i, p ->
            sendPart(type, p, if (together && i == parts.lastIndex) deleted else emptyList(), window.takeIf { i == 0 })
        }
        if (!together) for (ids in deleted.chunked(MAX_DELETED)) sendPart(type, emptyList(), ids, null)
    }

    private fun sendPart(type: HealthType, records: List<HealthRecord>, deleted: List<String>, window: Window?) {
        val code = send(type, body(type, records, deleted, window, emptyMap()))
        if (code != 413) return
        if (records.size < 2) refused(type, code)
        val half = records.size / 2
        sendPart(type, records.take(half), emptyList(), window)
        sendPart(type, records.drop(half), deleted, null)
    }

    private fun body(
        type: HealthType,
        records: List<HealthRecord>,
        deleted: List<String>,
        window: Window?,
        days: Map<LocalDate, Map<String, Double>>,
    ): String = buildString {
        append("{\"type\":").append(JSONObject.quote(type.id))
        if (window != null) append(",\"window\":{\"from\":").append(window.from).append(",\"to\":").append(window.to).append('}')
        // Joined as text: every record is JSON already, and its size is known.
        if (records.isNotEmpty()) records.joinTo(this, ",", ",\"records\":[", "]") { it.json }
        if (deleted.isNotEmpty()) append(",\"deleted\":").append(JSONArray(deleted))
        if (days.isNotEmpty()) append(",\"days\":").append(JSONObject(days.mapKeys { it.key.toString() }.mapValues { JSONObject(it.value) }))
        append('}')
    }

    private fun refused(type: HealthType, code: Int): Nothing {
        log("health: ${type.id} not taken by the Core ($code)")
        throw Skip()
    }

    /** 200 or 413; every other answer ends the type or the run. */
    private fun send(type: HealthType, body: String): Int {
        val code = request(body).code
        if (code == 200 || code == 413) return code
        if (code == 409) throw Skip() // switched off since the plan
        refused(type, code)
    }

    private fun request(body: String?): CoreHttp.Answer {
        checkStopped()
        pace.waitForTurn()
        checkStopped()
        // Not reached: away without Tailscale this lasts for hours, and every attempt costs battery.
        val answer = http(body) ?: throw End(Result.END, NETWORK)
        when (answer.code) {
            401, 403 -> throw End(Result.END, FORBIDDEN)
            404 -> throw End(Result.END, NO_CORE)
            429, in 500..599 -> throw End(Result.RETRY, NETWORK)
        }
        return answer
    }

    private fun checkTime() {
        checkStopped()
        if (now() >= deadline) throw Enough(more = true)
    }

    private fun checkStopped() {
        if (stopped()) throw End(Result.END, null)
    }

    private fun day(time: Long): LocalDate = Instant.ofEpochMilli(time).atZone(zone).toLocalDate()

    companion object {
        const val PATH = "/device/health"

        /**
         * Whether the phone's network can lead to the Core at all: it is at home (Wi-Fi) or behind a VPN (Tailscale),
         * never on mobile data alone. Which Wi-Fi or VPN it is stays unknown (the Wi-Fi's name needs the location
         * permission), so on those one attempt tells. A VPN over mobile data has both flags.
         */
        fun reachable(cellular: Boolean, vpn: Boolean): Boolean = vpn || !cellular

        /** The Core takes 512 KiB; [ENVELOPE_BYTES] of this stay free for the type and the window. */
        const val MAX_BYTES = 480 * 1024
        const val MAX_RECORDS = 2_000

        /** Half of what the Core takes, so the longest ids fit the size too. */
        private const val MAX_DELETED = 1_000
        private const val ENVELOPE_BYTES = 1024

        /** WorkManager gives a run ten minutes. */
        const val RUN_MS = 8 * 60_000L
        private const val DAY_MS = 24 * 3_600_000L
        private const val MIN_SPAN_MS = 60_000L

        /** One day before Health Connect forgets a token. */
        const val TOKEN_MS = 29 * DAY_MS

        /** After a change the aggregates of this many days are sent again, and of older changed ones up to [MAX_DAYS]. */
        private const val CHANGE_DAYS = 31
        private const val MAX_DAYS = 400

        // The page's words (docs/21 D7).
        const val NETWORK = "network"
        const val FORBIDDEN = "forbidden"
        const val NO_CORE = "no_core"
        const val HC = "hc"
    }
}
