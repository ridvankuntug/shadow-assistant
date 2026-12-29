package app.shadowassistant.android

/**
 * One data type of Health Connect as docs/21 D1 lists it: one switch in the Core, one sync unit here.
 *
 * @property ext the extension level of Android 14 the phone needs ([HealthPermissions.extension]); 7 = every Android 14.
 * @property busy many records a day: read in slices of a day.
 * @property days Health Connect's own daily aggregate is sent too (D4, the `-hc` types).
 * @property medical Health Connect's medical resource type; null = an ordinary record.
 * @property anyPermission one of [permissions] is enough to read what it covers.
 */
class HealthType(
    val id: String,
    val permissions: List<String>,
    val ext: Int = 7,
    val busy: Boolean = false,
    val days: Boolean = false,
    val medical: Int? = null,
    val anyPermission: Boolean = false,
)

/**
 * The phone's half of docs/21 D1. Only names and numbers: `android.health.connect` does not exist before
 * Android 14, so its classes are named in [HealthRecords] and [HealthReader] alone, which an older phone never loads.
 */
object HealthTypes {
    private const val READ = "android.permission.health.READ_"

    const val HISTORY = READ + "HEALTH_DATA_HISTORY"
    const val BACKGROUND = READ + "HEALTH_DATA_IN_BACKGROUND"

    /** Android ignores an app's request for it: only the user gives it, in Health Connect's settings. */
    const val ROUTES = READ + "EXERCISE_ROUTES"

    const val EXERCISE_ROUTE = "exercise_route"

    private fun type(id: String, permission: String, ext: Int = 7, busy: Boolean = false, days: Boolean = false) =
        HealthType(id, listOf(READ + permission), ext, busy, days)

    private fun medical(id: String, permission: String, type: Int) =
        HealthType("medical_$id", listOf(READ + "MEDICAL_DATA_" + permission), ext = 19, medical = type)

    private val SYMPTOMS = (
        "ABDOMINAL_PAIN ACNE BACK_PAIN BLOATING BRAIN_FOG BREAST_TENDERNESS BRITTLE_NAILS BURNING_MOUTH CHEST_PAIN " +
            "CHEST_TIGHTNESS CHILLS CONSTIPATION COUGH CRAMPS CRAVINGS DEHYDRATION DIARRHEA DIFFICULTY_SWALLOWING DIZZINESS " +
            "DRY_SKIN EARACHES FATIGUE FEVER GENERALIZED_BODY_ACHE HAIR_LOSS HEADACHE HEARTBURN HEART_PALPITATIONS " +
            "HOT_FLASHES INSOMNIA JOINT_PAIN JOINT_STIFFNESS LOSS_OF_APPETITE LOSS_OF_CONSCIOUSNESS LOWER_BACK_PAIN " +
            "MEMORY_LAPSE MOOD_CHANGE MUSCLE_PAIN NAUSEA NIGHT_SWEATS PELVIC_PAIN RAPID_POUNDING_OR_FLUTTERING_HEARTBEAT " +
            "REDUCED_CAPACITY_FOR_EXERCISE RUNNY_NOSE SHORTNESS_OF_BREATH SKIPPED_HEARTBEAT SLEEPINESS SLEEP_CHANGES " +
            "SNEEZING SNORE SORE_THROAT STOMACH_ACHE STUFFY_NOSE UNEXPLAINED_WEIGHT_CHANGES VAGINAL_DRYNESS " +
            "VAGINAL_ITCHINESS VOMITING WATER_RETENTION WHEEZING"
        ).split(' ').map { READ + "SYMPTOM_" + it }

    val ALL: List<HealthType> = listOf(
        type("steps", "STEPS", busy = true, days = true),
        type("distance", "DISTANCE", busy = true, days = true),
        type("active_calories", "ACTIVE_CALORIES_BURNED", busy = true, days = true),
        type("total_calories", "TOTAL_CALORIES_BURNED", busy = true, days = true),
        type("floors", "FLOORS_CLIMBED", days = true),
        type("elevation", "ELEVATION_GAINED", days = true),
        type("wheelchair_pushes", "WHEELCHAIR_PUSHES", days = true),
        type("activity_intensity", "ACTIVITY_INTENSITY", ext = 16, days = true),
        type("speed", "SPEED", busy = true, days = true),
        type("power", "POWER", busy = true, days = true),
        type("steps_cadence", "STEPS", busy = true, days = true),
        type("cycling_cadence", "EXERCISE", busy = true, days = true),
        type("exercise", "EXERCISE"),
        HealthType(EXERCISE_ROUTE, listOf(READ + "EXERCISE", ROUTES), ext = 12),
        type("planned_exercise", "PLANNED_EXERCISE", ext = 13),
        type("sleep", "SLEEP"),
        type("mindfulness", "MINDFULNESS", ext = 15),
        type("heart_rate", "HEART_RATE", busy = true, days = true),
        type("resting_heart_rate", "RESTING_HEART_RATE", days = true),
        type("hrv", "HEART_RATE_VARIABILITY", busy = true),
        type("blood_pressure", "BLOOD_PRESSURE"),
        type("blood_glucose", "BLOOD_GLUCOSE"),
        type("oxygen_saturation", "OXYGEN_SATURATION", busy = true),
        type("respiratory_rate", "RESPIRATORY_RATE", busy = true),
        type("body_temperature", "BODY_TEMPERATURE"),
        type("skin_temperature", "SKIN_TEMPERATURE", ext = 13, days = true),
        type("vo2_max", "VO2_MAX"),
        type("weight", "WEIGHT"),
        type("height", "HEIGHT"),
        type("body_fat", "BODY_FAT"),
        type("lean_mass", "LEAN_BODY_MASS"),
        type("bone_mass", "BONE_MASS"),
        type("body_water", "BODY_WATER_MASS"),
        type("basal_metabolic_rate", "BASAL_METABOLIC_RATE"),
        type("nutrition", "NUTRITION", days = true),
        type("hydration", "HYDRATION", days = true),
        type("alcohol", "ALCOHOL_CONSUMPTION", ext = 21),
        HealthType("symptoms", SYMPTOMS, ext = 21, anyPermission = true),
        type("menstruation", "MENSTRUATION"),
        type("intermenstrual_bleeding", "INTERMENSTRUAL_BLEEDING"),
        type("cycle_phase", "MENSTRUAL_CYCLE_PHASE", ext = 22),
        type("ovulation_test", "OVULATION_TEST"),
        type("cervical_mucus", "CERVICAL_MUCUS"),
        type("basal_body_temperature", "BASAL_BODY_TEMPERATURE"),
        type("sexual_activity", "SEXUAL_ACTIVITY"),
        // The numbers are MedicalResource.MEDICAL_RESOURCE_TYPE_…
        medical("vaccines", "VACCINES", 1),
        medical("allergies", "ALLERGIES_INTOLERANCES", 2),
        medical("pregnancy", "PREGNANCY", 3),
        medical("social", "SOCIAL_HISTORY", 4),
        medical("vitals", "VITAL_SIGNS", 5),
        medical("labs", "LABORATORY_RESULTS", 6),
        medical("conditions", "CONDITIONS", 7),
        medical("procedures", "PROCEDURES", 8),
        medical("medications", "MEDICATIONS", 9),
        medical("personal", "PERSONAL_DETAILS", 10),
        medical("practitioners", "PRACTITIONER_DETAILS", 11),
        medical("visits", "VISITS", 12),
    )

    /**
     * What is asked for, one permission screen after the other (docs/21 D7): data, symptoms, medical, and last
     * history and background, which Android gives only next to a data type.
     */
    val BATCHES: List<List<String>> = run {
        val (medical, data) = ALL.filter { it.id != "symptoms" }.partition { it.medical != null }
        listOf(
            data.flatMap { it.permissions }.distinct() - ROUTES,
            SYMPTOMS,
            medical.flatMap { it.permissions },
            listOf(HISTORY, BACKGROUND),
        )
    }
}
