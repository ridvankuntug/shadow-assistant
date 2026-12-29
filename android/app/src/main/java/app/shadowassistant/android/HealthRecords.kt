package app.shadowassistant.android

import android.health.connect.datatypes.ActiveCaloriesBurnedRecord
import android.health.connect.datatypes.ActivityIntensityRecord
import android.health.connect.datatypes.AggregationType
import android.health.connect.datatypes.AlcoholConsumptionRecord
import android.health.connect.datatypes.BasalBodyTemperatureRecord
import android.health.connect.datatypes.BasalMetabolicRateRecord
import android.health.connect.datatypes.BloodGlucoseRecord
import android.health.connect.datatypes.BloodPressureRecord
import android.health.connect.datatypes.BodyFatRecord
import android.health.connect.datatypes.BodyTemperatureRecord
import android.health.connect.datatypes.BodyWaterMassRecord
import android.health.connect.datatypes.BoneMassRecord
import android.health.connect.datatypes.CervicalMucusRecord
import android.health.connect.datatypes.CyclingPedalingCadenceRecord
import android.health.connect.datatypes.DistanceRecord
import android.health.connect.datatypes.ElevationGainedRecord
import android.health.connect.datatypes.ExerciseCompletionGoal
import android.health.connect.datatypes.ExerciseSessionRecord
import android.health.connect.datatypes.FloorsClimbedRecord
import android.health.connect.datatypes.HeartRateRecord
import android.health.connect.datatypes.HeartRateVariabilityRmssdRecord
import android.health.connect.datatypes.HeightRecord
import android.health.connect.datatypes.HydrationRecord
import android.health.connect.datatypes.InstantRecord
import android.health.connect.datatypes.IntermenstrualBleedingRecord
import android.health.connect.datatypes.IntervalRecord
import android.health.connect.datatypes.LeanBodyMassRecord
import android.health.connect.datatypes.MenstrualCyclePhaseRecord
import android.health.connect.datatypes.MenstruationFlowRecord
import android.health.connect.datatypes.MenstruationPeriodRecord
import android.health.connect.datatypes.MindfulnessSessionRecord
import android.health.connect.datatypes.NutritionRecord
import android.health.connect.datatypes.OvulationTestRecord
import android.health.connect.datatypes.OxygenSaturationRecord
import android.health.connect.datatypes.PlannedExerciseSessionRecord
import android.health.connect.datatypes.PowerRecord
import android.health.connect.datatypes.Record
import android.health.connect.datatypes.RespiratoryRateRecord
import android.health.connect.datatypes.RestingHeartRateRecord
import android.health.connect.datatypes.SexualActivityRecord
import android.health.connect.datatypes.SkinTemperatureRecord
import android.health.connect.datatypes.SleepSessionRecord
import android.health.connect.datatypes.SpeedRecord
import android.health.connect.datatypes.StepsCadenceRecord
import android.health.connect.datatypes.StepsRecord
import android.health.connect.datatypes.SymptomRecord
import android.health.connect.datatypes.TotalCaloriesBurnedRecord
import android.health.connect.datatypes.Vo2MaxRecord
import android.health.connect.datatypes.WeightRecord
import android.health.connect.datatypes.WheelchairPushesRecord
import android.health.connect.datatypes.units.Energy
import android.health.connect.datatypes.units.Length
import android.health.connect.datatypes.units.Mass
import android.health.connect.datatypes.units.Power
import android.health.connect.datatypes.units.TemperatureDelta
import android.health.connect.datatypes.units.Velocity
import android.health.connect.datatypes.units.Volume
import android.os.Build.VERSION_CODES.UPSIDE_DOWN_CAKE
import android.os.ext.SdkExtensions
import androidx.annotation.RequiresApi
import androidx.annotation.RequiresExtension
import java.time.Duration

/** One key of a day's aggregate (docs/21 D4). [unit] turns Health Connect's result into the number of D1. */
@RequiresApi(UPSIDE_DOWN_CAKE)
class DayValue(
    val key: String,
    val type: AggregationType<*>,
    val unit: (Any) -> Double,
    val decimals: Int = HealthJson.DECIMALS,
)

/** How one type is read: its record classes, its daily aggregates and what goes into D2's `values`, `series` and `text`. */
@RequiresApi(UPSIDE_DOWN_CAKE)
class HealthSource(val classes: List<Class<out Record>>, val days: List<DayValue>, private val fill: HealthFields.(Record) -> Unit) {
    /** Null: this record has nothing for the type. */
    fun record(r: Record): HealthRecord? {
        val (start, end, offset) = when (r) {
            is IntervalRecord -> Triple(r.startTime, r.endTime, r.startZoneOffset)
            is InstantRecord -> Triple(r.time, null, r.zoneOffset)
            else -> return null
        }
        val fields = HealthFields(start.toEpochMilli())
        fields.fill(r)
        if (fields.absent) return null
        return HealthJson.record(
            id = r.metadata.id,
            start = start.toEpochMilli(),
            end = end?.toEpochMilli(),
            offsetSeconds = offset?.totalSeconds,
            app = r.metadata.dataOrigin.packageName,
            modified = r.metadata.lastModifiedTime.toEpochMilli(),
            fields = fields,
        )
    }
}

/**
 * The type table of docs/21 D1 in Health Connect's classes. Types of a later extension level are added only where the
 * phone has it. Loaded on Android 14 and up only (see [HealthTypes]).
 */
@RequiresApi(UPSIDE_DOWN_CAKE)
object HealthRecords {
    private const val W_TO_KCAL_PER_DAY = 86_400 / 4_184.0

    /** An exercise's two series together stay within the Core's 1000 rows. */
    private const val EXERCISE_ROWS = HealthJson.MAX_ROWS / 2

    private val number: (Any) -> Double = { (it as Number).toDouble() }
    private val meters: (Any) -> Double = { (it as Length).inMeters }

    // Health Connect's "calories" are small ones.
    private val kcal: (Any) -> Double = { (it as Energy).inCalories / 1000 }
    private val grams: (Any) -> Double = { (it as Mass).inGrams }

    fun start(r: Record): Long? = when (r) {
        is IntervalRecord -> r.startTime.toEpochMilli()
        is InstantRecord -> r.time.toEpochMilli()
        else -> null
    }

    private inline fun <reified T : Record> source(
        vararg days: DayValue,
        crossinline fill: HealthFields.(T) -> Unit,
    ) = HealthSource(listOf(T::class.java), days.toList()) { fill(it as T) }

    /** Average, lowest and highest of a day. */
    private fun stats(avg: AggregationType<*>, min: AggregationType<*>, max: AggregationType<*>, unit: (Any) -> Double) =
        arrayOf(DayValue("avg", avg, unit), DayValue("min", min, unit), DayValue("max", max, unit))

    private class Nutrient(val key: String, val total: AggregationType<Mass>?, val get: (NutritionRecord) -> Mass?)

    private val NUTRIENTS = listOf(
        Nutrient("protein", NutritionRecord.PROTEIN_TOTAL) { it.protein },
        Nutrient("totalCarbohydrate", NutritionRecord.TOTAL_CARBOHYDRATE_TOTAL) { it.totalCarbohydrate },
        Nutrient("sugar", NutritionRecord.SUGAR_TOTAL) { it.sugar },
        Nutrient("dietaryFiber", NutritionRecord.DIETARY_FIBER_TOTAL) { it.dietaryFiber },
        Nutrient("totalFat", NutritionRecord.TOTAL_FAT_TOTAL) { it.totalFat },
        Nutrient("saturatedFat", NutritionRecord.SATURATED_FAT_TOTAL) { it.saturatedFat },
        Nutrient("unsaturatedFat", NutritionRecord.UNSATURATED_FAT_TOTAL) { it.unsaturatedFat },
        Nutrient("monounsaturatedFat", NutritionRecord.MONOUNSATURATED_FAT_TOTAL) { it.monounsaturatedFat },
        Nutrient("polyunsaturatedFat", NutritionRecord.POLYUNSATURATED_FAT_TOTAL) { it.polyunsaturatedFat },
        // Its aggregate came later than the record field.
        Nutrient("transFat", if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 10) NutritionRecord.TRANS_FAT_TOTAL else null) { it.transFat },
        Nutrient("cholesterol", NutritionRecord.CHOLESTEROL_TOTAL) { it.cholesterol },
        Nutrient("sodium", NutritionRecord.SODIUM_TOTAL) { it.sodium },
        Nutrient("potassium", NutritionRecord.POTASSIUM_TOTAL) { it.potassium },
        Nutrient("calcium", NutritionRecord.CALCIUM_TOTAL) { it.calcium },
        Nutrient("iron", NutritionRecord.IRON_TOTAL) { it.iron },
        Nutrient("magnesium", NutritionRecord.MAGNESIUM_TOTAL) { it.magnesium },
        Nutrient("zinc", NutritionRecord.ZINC_TOTAL) { it.zinc },
        Nutrient("phosphorus", NutritionRecord.PHOSPHORUS_TOTAL) { it.phosphorus },
        Nutrient("iodine", NutritionRecord.IODINE_TOTAL) { it.iodine },
        Nutrient("selenium", NutritionRecord.SELENIUM_TOTAL) { it.selenium },
        Nutrient("copper", NutritionRecord.COPPER_TOTAL) { it.copper },
        Nutrient("manganese", NutritionRecord.MANGANESE_TOTAL) { it.manganese },
        Nutrient("chromium", NutritionRecord.CHROMIUM_TOTAL) { it.chromium },
        Nutrient("molybdenum", NutritionRecord.MOLYBDENUM_TOTAL) { it.molybdenum },
        Nutrient("chloride", NutritionRecord.CHLORIDE_TOTAL) { it.chloride },
        Nutrient("caffeine", NutritionRecord.CAFFEINE_TOTAL) { it.caffeine },
        Nutrient("vitaminA", NutritionRecord.VITAMIN_A_TOTAL) { it.vitaminA },
        Nutrient("vitaminB6", NutritionRecord.VITAMIN_B6_TOTAL) { it.vitaminB6 },
        Nutrient("vitaminB12", NutritionRecord.VITAMIN_B12_TOTAL) { it.vitaminB12 },
        Nutrient("vitaminC", NutritionRecord.VITAMIN_C_TOTAL) { it.vitaminC },
        Nutrient("vitaminD", NutritionRecord.VITAMIN_D_TOTAL) { it.vitaminD },
        Nutrient("vitaminE", NutritionRecord.VITAMIN_E_TOTAL) { it.vitaminE },
        Nutrient("vitaminK", NutritionRecord.VITAMIN_K_TOTAL) { it.vitaminK },
        Nutrient("thiamin", NutritionRecord.THIAMIN_TOTAL) { it.thiamin },
        Nutrient("riboflavin", NutritionRecord.RIBOFLAVIN_TOTAL) { it.riboflavin },
        Nutrient("niacin", NutritionRecord.NIACIN_TOTAL) { it.niacin },
        Nutrient("pantothenicAcid", NutritionRecord.PANTOTHENIC_ACID_TOTAL) { it.pantothenicAcid },
        Nutrient("folate", NutritionRecord.FOLATE_TOTAL) { it.folate },
        Nutrient("folicAcid", NutritionRecord.FOLIC_ACID_TOTAL) { it.folicAcid },
        Nutrient("biotin", NutritionRecord.BIOTIN_TOTAL) { it.biotin },
    )

    val SOURCES: Map<String, HealthSource> = buildMap {
        putAll(everywhere())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 12) putAll(ext12())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 13) putAll(ext13())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 15) putAll(ext15())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 16) putAll(ext16())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 21) putAll(ext21())
        if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 22) putAll(ext22())
    }

    private fun everywhere(): Map<String, HealthSource> = mapOf(
        "steps" to source<StepsRecord>(DayValue("count", StepsRecord.STEPS_COUNT_TOTAL, number)) { value("count", it.count) },
        "distance" to source<DistanceRecord>(DayValue("m", DistanceRecord.DISTANCE_TOTAL, meters)) { value("m", it.distance.inMeters) },
        "active_calories" to source<ActiveCaloriesBurnedRecord>(
            DayValue("kcal", ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL, kcal),
        ) { value("kcal", kcal(it.energy)) },
        "total_calories" to source<TotalCaloriesBurnedRecord>(
            DayValue("kcal", TotalCaloriesBurnedRecord.ENERGY_TOTAL, kcal),
        ) { value("kcal", kcal(it.energy)) },
        "floors" to source<FloorsClimbedRecord>(
            DayValue("floors", FloorsClimbedRecord.FLOORS_CLIMBED_TOTAL, number),
        ) { value("floors", it.floors) },
        "elevation" to source<ElevationGainedRecord>(
            DayValue("m", ElevationGainedRecord.ELEVATION_GAINED_TOTAL, meters),
        ) { value("m", it.elevation.inMeters) },
        "wheelchair_pushes" to source<WheelchairPushesRecord>(
            DayValue("count", WheelchairPushesRecord.WHEEL_CHAIR_PUSHES_COUNT_TOTAL, number),
        ) { value("count", it.count) },
        // The aggregates of these three samples types came with extension 10; without them the Core uses the records.
        "speed" to source<SpeedRecord>(
            *if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 10) {
                stats(SpeedRecord.SPEED_AVG, SpeedRecord.SPEED_MIN, SpeedRecord.SPEED_MAX) { (it as Velocity).inMetersPerSecond }
            } else {
                emptyArray()
            },
        ) { r -> samples(r.samples.map { it.time.toEpochMilli() to it.speed.inMetersPerSecond }) },
        "power" to source<PowerRecord>(
            *stats(PowerRecord.POWER_AVG, PowerRecord.POWER_MIN, PowerRecord.POWER_MAX) { (it as Power).inWatts },
        ) { r -> samples(r.samples.map { it.time.toEpochMilli() to it.power.inWatts }) },
        "steps_cadence" to source<StepsCadenceRecord>(
            *if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 10) {
                stats(
                    StepsCadenceRecord.STEPS_CADENCE_RATE_AVG,
                    StepsCadenceRecord.STEPS_CADENCE_RATE_MIN,
                    StepsCadenceRecord.STEPS_CADENCE_RATE_MAX,
                    number,
                )
            } else {
                emptyArray()
            },
        ) { r -> samples(r.samples.map { it.time.toEpochMilli() to it.rate }) },
        "cycling_cadence" to source<CyclingPedalingCadenceRecord>(
            *if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 10) {
                stats(
                    CyclingPedalingCadenceRecord.RPM_AVG,
                    CyclingPedalingCadenceRecord.RPM_MIN,
                    CyclingPedalingCadenceRecord.RPM_MAX,
                    number,
                )
            } else {
                emptyArray()
            },
        ) { r -> samples(r.samples.map { it.time.toEpochMilli() to it.revolutionsPerMinute }) },
        "exercise" to source<ExerciseSessionRecord> { r ->
            value("kind", r.exerciseType)
            if (SdkExtensions.getExtensionVersion(UPSIDE_DOWN_CAKE) >= 19 && r.hasRateOfPerceivedExertion()) {
                value("rpe", r.rateOfPerceivedExertion)
            }
            rows(
                "segments",
                r.segments.take(EXERCISE_ROWS).map {
                    listOf(
                        seconds(it.startTime.toEpochMilli()),
                        seconds(it.endTime.toEpochMilli()),
                        it.segmentType,
                        it.repetitionsCount,
                    )
                },
            )
            rows(
                "laps",
                r.laps.take(EXERCISE_ROWS).map {
                    listOf(
                        seconds(it.startTime.toEpochMilli()),
                        seconds(it.endTime.toEpochMilli()),
                        HealthJson.number(it.length?.inMeters),
                    )
                },
            )
            text("title", r.title)
            text("notes", r.notes)
        },
        "sleep" to source<SleepSessionRecord> { r ->
            rows("stages", r.stages.map { listOf(seconds(it.startTime.toEpochMilli()), seconds(it.endTime.toEpochMilli()), it.type) })
            text("title", r.title)
            text("notes", r.notes)
        },
        "heart_rate" to source<HeartRateRecord>(
            *stats(HeartRateRecord.BPM_AVG, HeartRateRecord.BPM_MIN, HeartRateRecord.BPM_MAX, number),
        ) { r -> samples(r.samples.map { it.time.toEpochMilli() to it.beatsPerMinute.toDouble() }) },
        "resting_heart_rate" to source<RestingHeartRateRecord>(
            *stats(RestingHeartRateRecord.BPM_AVG, RestingHeartRateRecord.BPM_MIN, RestingHeartRateRecord.BPM_MAX, number),
        ) { value("bpm", it.beatsPerMinute) },
        "hrv" to source<HeartRateVariabilityRmssdRecord> { value("ms", it.heartRateVariabilityMillis) },
        "blood_pressure" to source<BloodPressureRecord> {
            value("systolic", it.systolic.inMillimetersOfMercury)
            value("diastolic", it.diastolic.inMillimetersOfMercury)
            value("position", it.bodyPosition)
            value("location", it.measurementLocation)
        },
        "blood_glucose" to source<BloodGlucoseRecord> {
            value("mmol", it.level.inMillimolesPerLiter)
            value("relation", it.relationToMeal)
            value("meal", it.mealType)
            value("specimen", it.specimenSource)
        },
        "oxygen_saturation" to source<OxygenSaturationRecord> { value("pct", it.percentage.value) },
        "respiratory_rate" to source<RespiratoryRateRecord> { value("rate", it.rate) },
        "body_temperature" to source<BodyTemperatureRecord> {
            value("c", it.temperature.inCelsius)
            value("location", it.measurementLocation)
        },
        "vo2_max" to source<Vo2MaxRecord> {
            value("vo2", it.vo2MillilitersPerMinuteKilogram)
            value("method", it.measurementMethod)
        },
        "weight" to source<WeightRecord> { value("kg", it.weight.inGrams / 1000) },
        "height" to source<HeightRecord> { value("m", it.height.inMeters) },
        "body_fat" to source<BodyFatRecord> { value("pct", it.percentage.value) },
        "lean_mass" to source<LeanBodyMassRecord> { value("kg", it.mass.inGrams / 1000) },
        "bone_mass" to source<BoneMassRecord> { value("kg", it.mass.inGrams / 1000) },
        "body_water" to source<BodyWaterMassRecord> { value("kg", it.bodyWaterMass.inGrams / 1000) },
        "basal_metabolic_rate" to source<BasalMetabolicRateRecord> { value("kcalDay", it.basalMetabolicRate.inWatts * W_TO_KCAL_PER_DAY) },
        "nutrition" to source<NutritionRecord>(
            DayValue("energy", NutritionRecord.ENERGY_TOTAL, kcal),
            DayValue("energyFromFat", NutritionRecord.ENERGY_FROM_FAT_TOTAL, kcal),
            *NUTRIENTS.mapNotNull { n -> n.total?.let { DayValue(n.key, it, grams, HealthJson.GRAM_DECIMALS) } }.toTypedArray(),
        ) { r ->
            value("energy", r.energy?.let(kcal))
            value("energyFromFat", r.energyFromFat?.let(kcal))
            for (n in NUTRIENTS) value(n.key, n.get(r)?.inGrams, HealthJson.GRAM_DECIMALS)
            value("meal", r.mealType)
            text("meal", r.mealName)
        },
        "hydration" to source<HydrationRecord>(
            DayValue("l", HydrationRecord.VOLUME_TOTAL, { (it as Volume).inLiters }),
        ) { value("l", it.volume.inLiters) },
        "menstruation" to HealthSource(listOf(MenstruationPeriodRecord::class.java, MenstruationFlowRecord::class.java), emptyList()) {
            if (it is MenstruationFlowRecord) value("flow", it.flow)
        },
        "intermenstrual_bleeding" to source<IntermenstrualBleedingRecord> {},
        "ovulation_test" to source<OvulationTestRecord> { value("result", it.result) },
        "cervical_mucus" to source<CervicalMucusRecord> {
            value("appearance", it.appearance)
            value("sensation", it.sensation)
        },
        "basal_body_temperature" to source<BasalBodyTemperatureRecord> {
            value("c", it.temperature.inCelsius)
            value("location", it.measurementLocation)
        },
        "sexual_activity" to source<SexualActivityRecord> { value("protection", it.protectionUsed) },
    )

    private fun ext12(): Map<String, HealthSource> = mapOf(
        HealthTypes.EXERCISE_ROUTE to source<ExerciseSessionRecord> { r ->
            val route = r.route
            val points = route?.routeLocations.orEmpty()
            // Held back, not missing: said as an error, or the Core would be told to delete the route.
            if (route == null && r.hasRoute()) throw HealthDataException(HealthDataException.Kind.OTHER)
            absent = points.isEmpty()
            value("n", points.size)
            rows(
                "points",
                HealthJson.thin(points).map {
                    listOf(
                        seconds(it.time.toEpochMilli()),
                        HealthJson.number(it.latitude, 5),
                        HealthJson.number(it.longitude, 5),
                        HealthJson.number(it.altitude?.inMeters, 1),
                    )
                },
            )
        },
    )

    @RequiresExtension(UPSIDE_DOWN_CAKE, 13)
    private fun ext13(): Map<String, HealthSource> = mapOf(
        "planned_exercise" to source<PlannedExerciseSessionRecord> { r ->
            value("kind", r.exerciseType)
            value("min", r.duration.toMinutes())
            rows(
                "steps",
                r.blocks.flatMapIndexed { i, block ->
                    block.steps.map { step ->
                        val (goalKind, goalValue) = goal(step.completionGoal)
                        listOf(i, block.repetitions, step.exerciseType, step.exerciseCategory, goalKind, HealthJson.number(goalValue))
                    }
                },
            )
            text("title", r.title)
            text("notes", r.notes)
        },
        "skin_temperature" to source<SkinTemperatureRecord>(
            *stats(
                SkinTemperatureRecord.SKIN_TEMPERATURE_DELTA_AVG,
                SkinTemperatureRecord.SKIN_TEMPERATURE_DELTA_MIN,
                SkinTemperatureRecord.SKIN_TEMPERATURE_DELTA_MAX,
            ) { (it as TemperatureDelta).inCelsius },
        ) { r ->
            val deltas = r.deltas.map { it.time.toEpochMilli() to it.delta.inCelsius }
            value("delta", if (deltas.isEmpty()) null else deltas.map { it.second }.average())
            value("baseline", r.baseline?.inCelsius)
            value("location", r.measurementLocation)
            sampleRows(deltas)
        },
    )

    /** docs/21 D2, `planned_exercise`: goalKind and goalValue. */
    @RequiresExtension(UPSIDE_DOWN_CAKE, 13)
    private fun goal(g: ExerciseCompletionGoal): Pair<Int, Double?> = when (g) {
        is ExerciseCompletionGoal.DistanceGoal -> 1 to g.distance.inMeters
        is ExerciseCompletionGoal.DistanceWithVariableRestGoal -> 1 to g.distance.inMeters
        is ExerciseCompletionGoal.DurationGoal -> 2 to g.duration.seconds.toDouble()
        is ExerciseCompletionGoal.StepsGoal -> 3 to g.steps.toDouble()
        is ExerciseCompletionGoal.RepetitionsGoal -> 4 to g.repetitions.toDouble()
        is ExerciseCompletionGoal.TotalCaloriesBurnedGoal -> 5 to kcal(g.totalCalories)
        is ExerciseCompletionGoal.ActiveCaloriesBurnedGoal -> 6 to kcal(g.activeCalories)
        else -> 0 to null
    }

    @RequiresExtension(UPSIDE_DOWN_CAKE, 15)
    private fun ext15(): Map<String, HealthSource> = mapOf(
        "mindfulness" to source<MindfulnessSessionRecord> {
            value("kind", it.mindfulnessSessionType)
            text("title", it.title)
            text("notes", it.notes)
        },
    )

    @RequiresExtension(UPSIDE_DOWN_CAKE, 16)
    private fun ext16(): Map<String, HealthSource> = mapOf(
        "activity_intensity" to source<ActivityIntensityRecord>(
            DayValue("min", ActivityIntensityRecord.DURATION_TOTAL, { (it as Duration).toMinutes().toDouble() }),
        ) { value("kind", it.activityIntensityType) },
    )

    @RequiresExtension(UPSIDE_DOWN_CAKE, 21)
    private fun ext21(): Map<String, HealthSource> = mapOf(
        "alcohol" to source<AlcoholConsumptionRecord> {
            value("kind", it.beverageType)
            value("l", it.servingVolume?.inLiters)
            value("pct", it.alcoholByVolume?.value)
            text("notes", it.notes)
        },
        "symptoms" to source<SymptomRecord> {
            value("kind", it.symptomType)
            value("severity", it.severity)
            if (it.count > 0) value("count", it.count)
            text("notes", it.notes)
        },
    )

    @RequiresExtension(UPSIDE_DOWN_CAKE, 22)
    private fun ext22(): Map<String, HealthSource> = mapOf(
        "cycle_phase" to source<MenstrualCyclePhaseRecord> {
            value("phase", it.phase)
            if (it.isDayOfCycleSet) value("day", it.dayOfCycle)
        },
    )
}
