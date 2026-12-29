package app.shadowassistant.android

import android.content.Context
import android.health.connect.AggregateRecordsGroupedByPeriodResponse
import android.health.connect.AggregateRecordsRequest
import android.health.connect.HealthConnectException
import android.health.connect.HealthConnectManager
import android.health.connect.LocalTimeRangeFilter
import android.health.connect.MedicalResourceId
import android.health.connect.ReadMedicalResourcesInitialRequest
import android.health.connect.ReadMedicalResourcesPageRequest
import android.health.connect.ReadMedicalResourcesResponse
import android.health.connect.ReadRecordsRequestUsingFilters
import android.health.connect.ReadRecordsResponse
import android.health.connect.TimeInstantRangeFilter
import android.health.connect.changelog.ChangeLogTokenRequest
import android.health.connect.changelog.ChangeLogTokenResponse
import android.health.connect.changelog.ChangeLogsRequest
import android.health.connect.changelog.ChangeLogsResponse
import android.health.connect.datatypes.AggregationType
import android.health.connect.datatypes.MedicalResource
import android.health.connect.datatypes.Record
import android.os.Build.VERSION_CODES.UPSIDE_DOWN_CAKE
import android.os.OutcomeReceiver
import android.os.ext.SdkExtensions
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.annotation.RequiresExtension
import java.time.Instant
import java.time.LocalDate
import java.time.Period
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Health Connect for [HealthSync]. Blocks, so not on the main thread. Loaded on Android 14 and up only. */
@RequiresApi(UPSIDE_DOWN_CAKE)
class HealthReader private constructor(private val manager: HealthConnectManager) : HealthData {

    override fun token(type: HealthType): String {
        val request = ChangeLogTokenRequest.Builder()
        if (type.medical != null) {
            if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) < 19) throw HealthDataException(HealthDataException.Kind.OTHER)
            request.addMedicalResourceType(type.medical)
        } else {
            source(type).classes.forEach(request::addRecordType)
        }
        return call<ChangeLogTokenResponse> { manager.getChangeLogToken(request.build(), DIRECT, it) }.token
    }

    override fun changes(type: HealthType, token: String): HealthChanges {
        val request = ChangeLogsRequest.Builder(token).setPageSize(PAGE).build()
        val r = call<ChangeLogsResponse>(refusedToken = true) { manager.getChangeLogs(request, DIRECT, it) }
        val records = ArrayList<HealthRecord>()
        val absent = ArrayList<String>()
        val deleted: List<String>
        if (type.medical != null) {
            if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) < 19) throw HealthDataException(HealthDataException.Kind.OTHER)
            records += r.upsertedMedicalResources.map(::medicalRecord)
            deleted = r.deletedMedicalResources.map { medicalId(it.deletedMedicalResourceId) }
        } else {
            deleted = r.deletedLogs.map { it.deletedRecordId }
            for (record in r.upsertedRecords) {
                // Nothing (more) for this type, e.g. an exercise whose route is gone.
                map(type, record, records) { absent += record.metadata.id }
            }
        }
        return HealthChanges.of(records, absent, deleted, r.nextChangesToken, r.hasMorePages())
    }

    override fun read(type: HealthType, from: Long, to: Long?, max: Int): List<HealthRecord>? {
        val out = ArrayList<HealthRecord>()
        for (cls in source(type).classes) {
            var page = NO_PAGE
            do {
                val r = page(cls, from, to, PAGE, page)
                for (record in r.records) map(type, record, out) {}
                if (out.size > max) return null
                page = r.nextPageToken
            } while (page != NO_PAGE)
        }
        // Health Connect's range is not relied on: the Core takes the window as exactly this.
        return out.filter { val start = it.start ?: return@filter false; start >= from && (to == null || start < to) }
    }

    override fun oldest(type: HealthType): Long? = source(type).classes.mapNotNull { cls ->
        // Ascending by start is the default order.
        page(cls, 0, null, 1, NO_PAGE).records.firstOrNull()?.let { HealthRecords.start(it) }
    }.minOrNull()

    override fun days(type: HealthType, from: LocalDate, to: LocalDate): Map<LocalDate, Map<String, Double>> {
        val range = LocalTimeRangeFilter.Builder().setStartTime(from.atStartOfDay()).setEndTime(to.plusDays(1).atStartOfDay()).build()
        val out = sortedMapOf<LocalDate, MutableMap<String, Double>>()
        // Only aggregates of the same result type may be asked for together (nutrition has energy and masses).
        for (values in source(type).days.groupBy { it.unit }.values) {
            val request = AggregateRecordsRequest.Builder<Any>(range)
            for (v in values) request.addAggregationType(anyType(v.type))
            val groups = call<List<AggregateRecordsGroupedByPeriodResponse<Any>>> {
                manager.aggregateGroupByPeriod(request.build(), Period.ofDays(1), DIRECT, it)
            }
            for (group in groups) for (v in values) {
                val n = HealthJson.number(group.get(anyType(v.type))?.let(v.unit), v.decimals) ?: continue
                out.getOrPut(group.startTime.toLocalDate()) { LinkedHashMap() }[v.key] = n
            }
        }
        return out
    }

    override fun medical(type: HealthType, page: String?): HealthPage {
        if (type.medical == null || SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) < 19) {
            throw HealthDataException(HealthDataException.Kind.OTHER)
        }
        val request = if (page == null) {
            ReadMedicalResourcesInitialRequest.Builder(type.medical).setPageSize(MEDICAL_PAGE).build()
        } else {
            ReadMedicalResourcesPageRequest.Builder(page).setPageSize(MEDICAL_PAGE).build()
        }
        val r = call<ReadMedicalResourcesResponse> { manager.readMedicalResources(request, DIRECT, it) }
        return HealthPage(r.medicalResources.map(::medicalRecord), r.nextPageToken)
    }

    @RequiresExtension(UPSIDE_DOWN_CAKE, 16)
    private fun medicalRecord(m: MedicalResource) =
        HealthJson.medical(medicalId(m.id), System.currentTimeMillis(), m.fhirResource.data)

    @RequiresExtension(UPSIDE_DOWN_CAKE, 16)
    private fun medicalId(id: MedicalResourceId) = "${id.dataSourceId}/${id.fhirResourceType}/${id.fhirResourceId}"

    private fun source(type: HealthType): HealthSource =
        HealthRecords.SOURCES[type.id] ?: throw HealthDataException(HealthDataException.Kind.OTHER)

    /** One odd record is left out; it must not keep the type from being read for good. */
    private inline fun map(type: HealthType, record: Record, into: MutableList<HealthRecord>, absent: () -> Unit) {
        val mapped = try {
            source(type).record(record)
        } catch (e: HealthDataException) {
            throw e
        } catch (e: RuntimeException) {
            Log.w(TAG, "health: a ${type.id} record left out (${e.javaClass.simpleName})")
            return
        }
        if (mapped != null) into += mapped else absent()
    }

    private fun <T : Record> page(cls: Class<T>, from: Long, to: Long?, size: Int, page: Long): ReadRecordsResponse<T> {
        val range = TimeInstantRangeFilter.Builder().setStartTime(Instant.ofEpochMilli(from))
        if (to != null) range.setEndTime(Instant.ofEpochMilli(to))
        val request = ReadRecordsRequestUsingFilters.Builder(cls).setTimeRangeFilter(range.build()).setPageSize(size)
        if (page != NO_PAGE) request.setPageToken(page)
        return call { manager.readRecords(request.build(), DIRECT, it) }
    }

    /**
     * One call, waited for. Health Connect answers on its own thread. [refusedToken]: an invalid argument means the change
     * token. Only the error's code goes on: its message may name what was asked for.
     */
    private fun <T : Any> call(refusedToken: Boolean = false, start: (OutcomeReceiver<T, HealthConnectException>) -> Unit): T {
        val done = CompletableFuture<T>()
        try {
            start(object : OutcomeReceiver<T, HealthConnectException> {
                override fun onResult(result: T) {
                    done.complete(result)
                }

                override fun onError(error: HealthConnectException) {
                    done.completeExceptionally(error)
                }
            })
            return done.get(TIMEOUT_S, TimeUnit.SECONDS)
        } catch (e: ExecutionException) {
            val code = (e.cause as? HealthConnectException)?.errorCode
            Log.w(TAG, "health: Health Connect answered error $code")
            throw HealthDataException(
                when (code) {
                    HealthConnectException.ERROR_RATE_LIMIT_EXCEEDED,
                    HealthConnectException.ERROR_DATA_SYNC_IN_PROGRESS,
                    -> HealthDataException.Kind.NOT_NOW
                    HealthConnectException.ERROR_INVALID_ARGUMENT ->
                        if (refusedToken) HealthDataException.Kind.TOKEN else HealthDataException.Kind.OTHER
                    else -> HealthDataException.Kind.OTHER
                },
            )
        } catch (_: TimeoutException) {
            Log.w(TAG, "health: Health Connect did not answer")
            throw HealthDataException(HealthDataException.Kind.OTHER)
        } catch (e: RuntimeException) {
            // Refused before it was sent (a permission, an argument).
            Log.w(TAG, "health: Health Connect refused a call (${e.javaClass.simpleName})")
            throw HealthDataException(HealthDataException.Kind.OTHER)
        }
    }

    companion object {
        private const val TAG = "Shadow"
        private const val PAGE = 1_000
        private const val MEDICAL_PAGE = 100
        private const val NO_PAGE = -1L
        private const val TIMEOUT_S = 60L
        private val DIRECT = Runnable::run

        /** Null: no Health Connect on this phone. */
        fun open(context: Context): HealthData? =
            context.getSystemService(HealthConnectManager::class.java)?.let { HealthReader(it) }

        /** The request's type parameter only names the result; [DayValue.unit] knows what it is. */
        @Suppress("UNCHECKED_CAST")
        private fun anyType(type: AggregationType<*>) = type as AggregationType<Any>
    }
}
