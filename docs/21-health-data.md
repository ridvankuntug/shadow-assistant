# 21 - Health data from the phone (T101)

Status: in progress (2026-12-29), see "Tasks". A trial on the phone showed that the sideloaded app gets
Health Connect permissions and can read in the background. No value in this document is real.

Contract for three independent parts: Core, UI, Android. Where code and this document differ, change
this document first. `HC` = Health Connect (the Android platform API, `android.health.connect`).

## Scope

- **In:** every HC data type, read-only, phone -> Core; a switch and "geçmişi sil" per type; daily
  totals; one line per day in the vault; one read-only model tool.
- **Out:** writing to HC, alerts or advice from values, cards and jobs about health, a database, charts,
  several people. Values never go to notifications or to the daily summary.

## D1 - Types

The Core's table (`core/src/health/types.ts`) is the source of truth for ids, labels, groups and
treatment. The phone has its own table (`HealthTypes.kt`; the record classes in `HealthRecords.kt`). Each side skips ids
it does not know. One row = one switch = one storage folder = one sync unit of the phone.

`compileSdk` is 37 (extension level 22), so **every type below is in the installed `android.jar`; no
bump is needed**. `Ext` is the needed extension level: the phone must have API 34+ and
`SdkExtensions.getExtensionVersion(34) >= Ext`; otherwise the type is skipped. 7 = every Android 14.

`Permission` is `android.permission.health.READ_…`. `Values`: keys of `record.values`, main one first,
unit in brackets; `~` = optional. `kind` and other codes are HC's own integer constants.
`Day` is how a day is summed up (D4): **total-hc**, **stats-hc** (avg/min/max from HC's aggregates),
**stats** (avg/min/max from records), **last**, **session**, **count**, **-** (none).
`Vault`: the text in the day line, `-` = not in the vault. `*` after the id = busy type (D3 files).

| Id | Label | Record class (`…Record`) | Permission | Ext | Values | Day | Vault |
|---|---|---|---|---|---|---|---|
| **Hareket** | | | | | | | |
| `steps`* | Adım | Steps | STEPS | 7 | count | total-hc | 8.240 adım |
| `distance`* | Mesafe | Distance | DISTANCE | 7 | m | total-hc | 5,9 km |
| `active_calories`* | Aktif kalori | ActiveCaloriesBurned | ACTIVE_CALORIES_BURNED | 7 | kcal | total-hc | 410 aktif kcal |
| `total_calories`* | Toplam kalori | TotalCaloriesBurned | TOTAL_CALORIES_BURNED | 7 | kcal | total-hc | 2.300 kcal harcanan |
| `floors` | Çıkılan kat | FloorsClimbed | FLOORS_CLIMBED | 7 | floors | total-hc | 9 kat |
| `elevation` | Tırmanış | ElevationGained | ELEVATION_GAINED | 7 | m | total-hc | 35 m tırmanış |
| `wheelchair_pushes` | Tekerlekli sandalye itişi | WheelchairPushes | WHEELCHAIR_PUSHES | 7 | count | total-hc | 900 itiş |
| `activity_intensity` | Aktivite yoğunluğu | ActivityIntensity | ACTIVITY_INTENSITY | 16 | kind | total-hc (key `min`: `DURATION_TOTAL`) | 32 dk yoğun aktivite |
| `speed`* | Hız | Speed | SPEED | 7 | avg, min, max (m/s), n | stats-hc | - |
| `power`* | Güç | Power | POWER | 7 | avg, min, max (W), n | stats-hc | - |
| `steps_cadence`* | Adım temposu | StepsCadence | STEPS | 7 | avg, min, max (1/min), n | stats-hc | - |
| `cycling_cadence`* | Pedal temposu | CyclingPedalingCadence | EXERCISE | 7 | avg, min, max (1/min), n | stats-hc | - |
| **Egzersiz** | | | | | | | |
| `exercise` | Egzersiz | ExerciseSession | EXERCISE | 7 | kind, rpe~ (ext 19) | session | egzersiz 45 dk |
| `exercise_route` | Egzersiz rotası (konum) | ExerciseSession, only `getRoute()` | EXERCISE + EXERCISE_ROUTES | 12 | n (points) | - | - |
| `planned_exercise` | Planlı egzersiz | PlannedExerciseSession | PLANNED_EXERCISE | 13 | kind, min | - | - |
| **Uyku ve zihin** | | | | | | | |
| `sleep` | Uyku | SleepSession | SLEEP | 7 | - | session | 7 sa 10 dk uyku (derin 1 sa 20 dk) |
| `mindfulness` | Farkındalık | MindfulnessSession | MINDFULNESS | 15 | kind | session | farkındalık 10 dk |
| **Kalp** | | | | | | | |
| `heart_rate`* | Nabız | HeartRate | HEART_RATE | 7 | avg, min, max (bpm), n | stats-hc | nabız 52-141 |
| `resting_heart_rate` | Dinlenme nabzı | RestingHeartRate | RESTING_HEART_RATE | 7 | bpm | stats-hc | dinlenme nabzı 58 |
| `hrv`* | Nabız değişkenliği | HeartRateVariabilityRmssd | HEART_RATE_VARIABILITY | 7 | ms | stats | nabız değişkenliği 41 ms |
| **Ölçümler** | | | | | | | |
| `blood_pressure` | Tansiyon | BloodPressure | BLOOD_PRESSURE | 7 | systolic, diastolic (mmHg), position, location | stats | tansiyon 121/79 |
| `blood_glucose` | Kan şekeri | BloodGlucose | BLOOD_GLUCOSE | 7 | mmol (mmol/L), relation, meal, specimen | stats | kan şekeri 5,4 mmol/L |
| `oxygen_saturation`* | Kandaki oksijen | OxygenSaturation | OXYGEN_SATURATION | 7 | pct | stats | oksijen %96 |
| `respiratory_rate`* | Solunum hızı | RespiratoryRate | RESPIRATORY_RATE | 7 | rate (1/min) | stats | solunum 14/dk |
| `body_temperature` | Vücut sıcaklığı | BodyTemperature | BODY_TEMPERATURE | 7 | c (°C), location | stats | ateş ölçümü 36,6 °C |
| `skin_temperature` | Cilt sıcaklığı | SkinTemperature | SKIN_TEMPERATURE | 13 | delta (mean, °C), baseline~, location | stats-hc | cilt sıcaklığı +0,2 °C |
| `vo2_max` | VO2 maks | Vo2Max | VO2_MAX | 7 | vo2 (ml/min/kg), method | last | VO2 maks 42 |
| **Vücut** | | | | | | | |
| `weight` | Kilo | Weight | WEIGHT | 7 | kg | last | 80,1 kg |
| `height` | Boy | Height | HEIGHT | 7 | m | last | boy 1,80 m |
| `body_fat` | Vücut yağı | BodyFat | BODY_FAT | 7 | pct | last | yağ %20 |
| `lean_mass` | Yağsız kütle | LeanBodyMass | LEAN_BODY_MASS | 7 | kg | last | yağsız 62 kg |
| `bone_mass` | Kemik kütlesi | BoneMass | BONE_MASS | 7 | kg | last | kemik 3,1 kg |
| `body_water` | Vücut suyu | BodyWaterMass | BODY_WATER_MASS | 7 | kg | last | vücut suyu 45 kg |
| `basal_metabolic_rate` | Bazal metabolizma | BasalMetabolicRate | BASAL_METABOLIC_RATE | 7 | kcalDay (kcal/day) | last | bazal 1.700 kcal |
| **Beslenme** | | | | | | | |
| `nutrition` | Beslenme | Nutrition | NUTRITION | 7 | energy (kcal), nutrients (below, g), meal | total-hc | 2.100 kcal alınan |
| `hydration` | Su | Hydration | HYDRATION | 7 | l | total-hc | 1,8 l su |
| `alcohol` | Alkol | AlcoholConsumption | ALCOHOL_CONSUMPTION | 21 | kind, l~, pct~ | count | alkol 1 kayıt |
| **Belirtiler** | | | | | | | |
| `symptoms` | Belirtiler | Symptom | SYMPTOM_* (59) | 21 | kind, severity, count~ | count | belirti 2 kayıt |
| **Döngü ve cinsel sağlık** | | | | | | | |
| `menstruation` | Adet | MenstruationPeriod + MenstruationFlow | MENSTRUATION | 7 | flow~ (absent = a period) | count | adet |
| `intermenstrual_bleeding` | Ara kanama | IntermenstrualBleeding | INTERMENSTRUAL_BLEEDING | 7 | - | count | ara kanama |
| `cycle_phase` | Döngü evresi | MenstrualCyclePhase | MENSTRUAL_CYCLE_PHASE | 22 | phase, day~ | last | döngü evresi: luteal |
| `ovulation_test` | Yumurtlama testi | OvulationTest | OVULATION_TEST | 7 | result | count | yumurtlama testi |
| `cervical_mucus` | Servikal mukus | CervicalMucus | CERVICAL_MUCUS | 7 | appearance, sensation | count | servikal mukus kaydı |
| `basal_body_temperature` | Bazal vücut sıcaklığı | BasalBodyTemperature | BASAL_BODY_TEMPERATURE | 7 | c (°C), location | last | bazal sıcaklık 36,4 °C |
| `sexual_activity` | Cinsel aktivite | SexualActivity | SEXUAL_ACTIVITY | 7 | protection | count | cinsel aktivite |

Group **Tıbbi kayıtlar** (FHIR, `MedicalResource`), 12 more rows, all ext 19, `Day` and `Vault` `-`. Id (label) =
`MEDICAL_RESOURCE_TYPE_…`, permission `READ_MEDICAL_DATA_…` with the same ending:
`medical_vaccines` (Aşılar) VACCINES · `medical_allergies` (Alerjiler) ALLERGIES_INTOLERANCES · `medical_pregnancy`
(Gebelik) PREGNANCY · `medical_social` (Sosyal geçmiş) SOCIAL_HISTORY · `medical_vitals` (Tıbbi ölçümler) VITAL_SIGNS ·
`medical_labs` (Laboratuvar sonuçları) LABORATORY_RESULTS · `medical_conditions` (Tanılar) CONDITIONS ·
`medical_procedures` (İşlemler) PROCEDURES · `medical_medications` (İlaçlar) MEDICATIONS · `medical_personal` (Kişisel
bilgiler) PERSONAL_DETAILS · `medical_practitioners` (Doktorlar) PRACTITIONER_DETAILS · `medical_visits` (Muayeneler) VISITS.

57 types: all 45 record classes and all 12 medical types. The medical API exists from ext 16; its
change tokens (`addMedicalResourceType`) only from 19, so 19 is required and there is one sync path.
Nutrient keys = the getter in camelCase without `get` (`protein`, `totalFat`, `vitaminB12`, …), plus
`energyFromFat` (kcal). The day keys of `nutrition` are the same; nutrient grams travel with 9 decimals, so microgram amounts stay.

## D2 - Record on the wire

```json
{"id":"<HC id>","start":1798500000000,"end":1798525200000,"offset":180,"app":"com.example.app",
 "modified":1798525300000,"values":{"kind":1},"series":{"stages":[[0,1800,4],[1800,3600,5]]},
 "text":{"title":"…","notes":"…"}}
```

| Field | Rule (Core) |
|---|---|
| `id` | required, 1-300 characters. Medical: `<dataSourceId>/<fhirType>/<fhirId>` |
| `start` | epoch ms, required, >= 0 and before the year 2100 (as every time here). Medical: absent, the Core finds it (below) |
| `end` | optional (instant records), >= `start` |
| `offset` | optional, minutes from UTC, -1080..1080 (start's offset); absent = Europe/Istanbul |
| `app` | optional, package name, at most 200 characters |
| `modified` | required, epoch ms (`Metadata.lastModifiedTime`); medical: the time of reading |
| `values` | optional, at most 60 keys `[a-z][A-Za-z0-9]{0,31}`, finite numbers |
| `series` | optional, names below, at most 1000 rows in all, a row = at most 8 finite numbers or `null` |
| `text` | optional, keys `title`, `notes`, `meal`, `fhir`; 2,000 characters each, `fhir` 65,536 |

The phone cuts longer texts (a longer `fhir` is left out whole); an unknown field, and a series name of another type, is dropped; `null` in
an optional field counts as absent. A **bad record is left out and counted** (`invalid`), it never fails the
request: one odd record must not block the sync for good.

Series (first column = seconds from `start`):

| Type | `series` |
|---|---|
| `heart_rate`, `speed`, `power`, `steps_cadence`, `cycling_cadence`, `skin_temperature` | `samples`: `[s, value]` |
| `sleep` | `stages`: `[s, endS, stage]` |
| `exercise` | `segments`: `[s, endS, type, reps]`; `laps`: `[s, endS, m or null]` |
| `exercise_route` | `points`: `[s, lat, lon, altM or null]`, 5 decimals |
| `planned_exercise` | `steps`: `[block, blockRepeats, exerciseType, category, goalKind, goalValue]`; goalKind 0 other, 1 m, 2 s, 3 steps, 4 repetitions, 5 total kcal, 6 active kcal |

**High volume:** the phone reduces samples to one mean per 60 s bucket, wider if a record would have
more than 240 rows; `values` avg/min/max/n come from all raw samples. Routes: every k-th point, at most
500. Core arithmetic uses `values`, never `series` (except sleep stages).

**Medical start:** the Core takes the first valid date of `effectiveDateTime`, `effectivePeriod.start`,
`occurrenceDateTime`, `performedDateTime`, `performedPeriod.start`, `onsetDateTime`, `authoredOn`,
`dateAsserted`, `period.start`, `recordedDate`, `issued`. None, a date before 1970, or bad JSON: `start` = 0.

## D3 - Storage

```
<SHADOW_DATA_DIR>/health/
  settings.json            {v, epoch, types: {<id>: {blocked: [[from, to|null], …], purge?: true}}}
  state.json               {v, sync?: {at, device, backfill}, last: {<id>: day}, dirty: [month], vaultDay?}
  <type>/<YYYY-MM>.json    {v, records: {<id>: record without id}, days: {<YYYY-MM-DD>: aggregates}}
  <type>/<YYYY-MM-D>.json  busy types: one file per ten days, D = first digit of the day
```

- **Day of a record** = the local date (own `offset`) of `start`; for **session** types of `end` (a
  night belongs to the morning). The file name is `day.slice(0, busy ? 9 : 7)`.
- **Size:** a heart rate record per minute is about 110 bytes stored, 160 KB a day, at most 1.6 MB per
  file. That file is rewritten (and mirrored) about hourly; a whole month would be 5 MB. Other types:
  KBs per month. About 40 files a year per busy type, 12 per other type that has data.
- **Memory:** one data file is parsed at a time. No record cache.
- **Find by id:** per type an in-memory map file -> `Uint32Array` of 32-bit id hashes, built at the
  first upload of that type after a Core start (reads that type's files once, yielding between files)
  and updated with every write; 4 bytes per record. A hit opens the file; a false hit only costs a read.
- **Merge** (one chain for all writes, settings and deletes): for each record drop the copy in another
  file (the start may have moved), keep the stored one if its `modified` is newer, else replace. Then
  `writeFileAtomic`. A repeated request changes nothing.
- **Mirror and backup:** nothing to add. The mirror copies changed files and removes deleted ones on
  the PC. A file that is quarantined (`.corrupt-…`) lies in the type's folder and goes with a delete.
- Only in role prod. Role dev: no store, no route, no feature.

### Blocked time: switches and "geçmişi sil" in one rule

`blocked` lists the times whose data is not taken. A record is **refused** when `[start, end]`
overlaps a blocked interval. (A record planned for the future counts as measured at `modified`; a
medical one, whose `modified` is only the time of reading, as undated: `start` 0. For a medical record only a start
a day or more after `modified` is the future: a date without a time is midnight UTC, 03:00 in Istanbul.)

- Off: append `[now, null]`. On: close it with `now`. Off = the last interval is open. No entry = on.
- "Geçmişi sil": `blocked = [[0, now]]` (type off: `[[0, null]]`), so it is by **measurement time**:
  older data that arrives late stays out as well. Undated medical records (`start` 0) stay out for good.
- A record that spans the moment (a night in progress) is refused as a whole. Said in "Limits".
- More than 100 intervals: the two oldest become one.

**Delete, in this order:** (1) `settings.json` with the new interval and `purge: true`; (2) months of
the type into `state.dirty`, `last` cleared; (3) remove the folder `<type>/`; (4) clear `purge`; (5) answer the
UI; (6) vault run now (D8). At startup every `purge: true` is finished before the route opens; one that could not be
is finished before the next upload of the type, and until then the type reads as empty.

**Lost settings must not switch anything on.** `settings.json` corrupt, or missing although `health/`
holds anything else (`state.json` is written at the first start): a new file with a new `epoch` and every type blocked `[[0, null]]` (all off), one
warning in the log. No `health/` folder: new `epoch`, all on. Unreadable (I/O): the store is not
available, the route answers 503 and `health_*` `internal`, nothing is written.

## D4 - Daily values

Phone and watch both record steps, so adding records counts twice. HC's own aggregates remove such
overlaps by the user's app priority. So the phone also sends **HC's aggregate per local day** for
every `-hc` type, and the Core stores it in `days` of the file of that day:
total types `{"count": 8240}` (keys as in `values`), stats types `{"avg":…, "min":…, "max":…}`.

The day summary is computed when it is read, in this order:

1. The day overlaps a blocked interval in any time zone (the phone's day; the Core does not know its zone) -> never the aggregate (it would hold refused data); rule 3.
   Not for a blocked time that began after the day was over in Istanbul: a stored aggregate is from before it (the
   upload refuses later ones), and switching off must not change an old day. A record of such a day that comes later
   drops the stored aggregate, whose successor is refused.
2. A stored aggregate exists -> it.
3. From records: **total** = the largest sum of one `app` (not the sum over apps); **stats** = mean
   weighted by `n` (or 1), min, max, for each value key; **last** = latest `start`; **count** = number of records;
   **session** = group overlapping sessions, take from each group the one with stages, else the longest,
   add the durations; sleep without the awake stages (1, 3, 7), deep = stage 5.

The Core refuses an aggregate for a day that overlaps a blocked interval, and drops the stored one when
a record of that day is removed (rule 3 until the phone sends it again).
"Today" and default ranges use Europe/Istanbul (as `clock.ts`).

## D5 - Sync: `/device/health`

Same listener, bearer token and order of checks as `/device/state` (docs/02). In addition the device
must be in `CORE_DEV_DEVICES`, as for the switches: one person's data, no other token may add to it.

### GET -> what to send

```json
{"version":1,"epoch":"<random>","on":["steps","sleep"],"since":{"sleep":1798500000000}}
```

`on`: ids of the types that are on. An id the phone knows but the Core does not list is not sent (off,
or an older Core). `since`: end of a blocked interval that starts at 0, for types that are on; the
back-fill stops there. The phone keeps `epoch`; another value = drop all sync state (new or restored Core).

### POST -> one type per request, or the end of a run

```json
{"type":"steps","window":{"from":1798400000000,"to":1798486400000},
 "records":[…],"deleted":["<id>"],"days":{"2026-12-28":{"count":8240}}}
{"done":true,"backfill":false}
```

- `records` (at most 2000), `deleted` (2000), `days` (400): each optional. Body at most **512 KiB**,
  30 s to arrive, **no gzip** (an hourly body is a few KB; no decompression limits to get wrong).
- `window` = "`records` is **everything** of this type with `from` <= `start` < `to`": the Core also
  removes stored records of that window that are not in `records`. `to: null` = no end. A record that is
  in the list but refused or invalid is not removed. Used by the back-fill only.
  The Core searches the files from one day before `from` to one day after `to` (session types are filed by `end`).
- Order in one request: `records`, `window` removal, `deleted`, then `days` (a removal drops the day's aggregate).
- `days` of a type that is not `-hc` are ignored. The four counts are records and day entries together (`removed`:
  records). `stored` = new or changed, so a repeat answers 0.
- `done` ends every successful run, also one without changes: "last sync" for the UI. `backfill`: history
  is still being read.

| Status | Body | Phone |
|---|---|---|
| `200` | GET as above; POST `{"stored":n,"removed":n,"refused":n,"invalid":n}` (done: zeros) | go on; only now store the token or cursor |
| `400` | `bad_request` (envelope only) | stop this type for this run, log the type name |
| `401`, `403` `not_allowed` | | end the run, no retry; state `forbidden` for the UI |
| `404` | | older Core: end the run quietly; state `no_core` |
| `405`, `415`, `413` | as `/device/state` | halve the slice on 413, else as 400 |
| `409` | `type_off` (off or unknown) | skip the type in this run |
| `429` | `rate_limited`, `Retry-After` | end the run, WorkManager backoff |
| `500`, `503` | `internal`, `unavailable` | end the run, WorkManager backoff |
| no answer | | end the run, no retry before the next hour or app start; state `network` |

The Core answers `413` without reading on, so the phone can lose that answer while it still sends: it checks the
size before sending and does not wait for a 413.

Rate: 120 requests per minute and device, one POST at a time per device (a second one: 429). The Core
answers after the files are on disk. Log line: device, type id and the four counts, nothing else.

### Phone algorithm

State per type (SharedPreferences, `commit()`): `token`, `tokenAt`, `cursor` (back-fill goes on below
it; absent = done), `history` (permission at the start of the back-fill), `daysFrom` (earliest day whose aggregate is
still to send for changes already sent). One run at a time (lock).

1. GET. For each type that is known, `on` and has its permission(s); others are left as they are:
2. **No usable state** (none, other `epoch`, `tokenAt` older than 29 days, HC refuses the token, or the
   history permission is new): take a change token **first**, store it with an open `cursor`:
   the first window has `to: null`, so it holds records planned for the future too.
3. **Changes:** `getChangeLogs` page by page -> POST `records` + `deleted`; after 200 store
   `nextChangesToken`. For an `-hc` type with changes send `days` of the last 31 days (from the earliest
   changed day if older, at most 400) **before** the last token is stored: one `aggregateGroupByPeriod` (1 day,
   `LocalTimeRangeFilter`).
4. **Back-fill**, after the changes of all types: newest to oldest, slices of 30 days (busy types 1 day),
   halved until they fit the limits (and doubled again after each one that did), each a POST with `window` (also when empty) and, for `-hc`, the
   `days` it touches; after 200 `cursor = from`. Ends at the oldest record (one ascending read, page
   size 1) or at `since`. The phone filters by `start` itself, whatever HC's range filter includes.
5. POST `done`.

- **Crash or no network:** nothing is stored before the 200, so the next run repeats the last request.
- **Token expired** (30 days without a sync): step 2 again; the windows also remove what was deleted
  meanwhile. No second mechanism. Not removed: deleted records older than the oldest one HC still has, which look
  the same as an earlier phone's.
- **An id in both lists** of a change page was deleted and written again: it is sent as a record only.
- **Off, or permission revoked:** state stays. On again within 30 days the token brings the changes and
  the Core refuses what was measured while off.
- **Medical:** the same change tokens (upserts and deletions, ext 19). The first read has no time filter:
  first page with `window {from: 0, to: null}`, later pages without; no cursor, it starts again if cut.
- **`exercise_route`** reads exercise sessions on its own with its own token and sends only those with a
  route, under the exercise's id; a changed session without a route is sent as `deleted`.
- **`menstruation`** uses one token and one window for both classes.
- **Reinstall:** no state -> back-fill; HC keeps its ids, so nothing doubles. **New phone:** its windows replace
  what the old one sent for the time its HC covers. Two phones at the same time are not supported.
- **HC rate limit** (`ERROR_RATE_LIMIT_EXCEEDED`, also `ERROR_DATA_SYNC_IN_PROGRESS`): nothing more is read; the next
  hour goes on. While changes are read the run ends with `error: hc`; in the back-fill it ends well, with `done`.
- **One type cannot be read** (any other HC error): it is left out of this run, the others go on, `done` is sent and
  `lastOk` set, but `error` is `hc`. One odd record that cannot be mapped is left out and logged by type.
- **Rate:** the phone sends at most 100 requests a minute, so a back-fill does not run into the Core's 120.
- **Core out of reach** (away, Tailscale off): on mobile data without a VPN the run ends before any request; on Wi-Fi
  or with a VPN it asks each address of the Core once. Health Connect is not read before the Core answered.
- **Address:** with a home address set, every run asks it first (1.5 s), then the away one (3 s), and uses the one that
  answers; the address the app chose when it was last open may be from another place. A plain address answers only with the
  Core's proof that it knows the token (docs/22), a TLS one with `/health`. The token is in neither question.
- **When:** unique periodic work every hour (network needed) and a one-time run when the app opens, if the
  last good run is more than 10 minutes old, or "Şimdi eşitle". A run stops after 8 minutes and enqueues its
  continuation while the back-fill is not done. Without the background permission only runs with the app
  in front read, and one that lost the front ends: HC then answers with an empty list, which must not count. No work is enqueued before a health permission is granted.

## D6 - UI protocol

Feature `health` (role prod, store built). Request model, errors and "answer to this socket only" as
*Scheduled jobs* (docs/02).

```json
{"type":"health_list","id":"h1"}
{"type":"health_set","id":"h2","typeId":"sleep","enabled":false}
{"type":"health_delete","id":"h3","typeId":"sleep"}
{"type":"health","id":"h1","canManage":true,
 "items":[{"typeId":"steps","label":"Adım","group":"Hareket","enabled":true,"last":"2026-12-28"}],
 "sync":{"at":1798525300000,"device":"phone","backfill":true}}
```

- `items` in table order; a new `group` value starts a group. `last`: last day with data, absent = none.
  Undated medical records give none; a plan can give a day to come. No record count (it would need reading files). `sync` absent = never.
- `health_list` is open to every device; `health_set` / `health_delete` need `canManage`
  (`CORE_DEV_DEVICES`), else `not_allowed`; unknown `typeId` -> `unknown_item`; file error -> `internal`.
- **Only by touch:** as with `job_set`, the change exists only as a client frame. No turn, router
  rule, learned rule or tool reaches `set` / `delete`; the model gets the read tool only. The UI
  sends `health_delete` only from the second button of the confirmation, never from a voice confirmation.
- The log names the device, the type and on/off/deleted.

### Settings section "Sağlık" (`HealthSection.tsx`, after "Zamanlanmış işler")

1. Intro: "Telefonundaki Health Connect verileri. Kapalı türün yeni verisi kaydedilmez."
2. **Only in the Android app** (`platform.health` present), by `status()`:
   - not supported: "Bu telefon Health Connect'i desteklemiyor (Android 14 gerekli)."
   - permissions missing: "N veri türü için izin yok." + button "İzin ver" (and, after a request, "Health
     Connect ayarlarını aç"); separate short lines for a missing background or history permission.
   - route permission missing: "Rotalar için Health Connect ayarlarında 'Egzersiz rotaları'na izin ver."
   - "Son eşitleme: …" or the last error in words; button "Şimdi eşitle".
   Android app without the methods: "Bu bölüm için uygulamayı güncelle." Browser and PC: nothing here.
3. Everywhere: "Son veri: <time>" from `sync`; "Geçmiş aktarılıyor…" while `backfill`.
4. Groups as `<details>` (closed; 57 rows), each row: switch with the label, "son: 28.12" or "veri yok", and
   "Geçmişi sil". On the phone a type it does not know has the hint "Bu telefonda yok".
5. Confirmation in the row, as in `NamesPanel`: "**Uyku** verileri silinsin mi? Notlardan da çıkar. Notların eski
   sürümlerinde (git) ve yedeklerde kalan kopyalar silinmez." Buttons "Sil" / "Vazgeç".
6. Without `canManage` everything is disabled with the hint used for the jobs.

## D7 - Native bridge (docs/03 §4)

All optional, offered **together**; the page checks `typeof bridge.healthStatus === "function"` and the
other three, as for `getHomeCoreUrl`. `bridgeVersion` stays 1.

| Method | Meaning |
|---|---|
| `healthStatus(): String` | JSON, sync: `{"supported":true,"known":["steps",…],"granted":["steps",…],"background":true,"history":true,"syncing":false,"lastOk":1798525300000,"error":null}`. `error`: `null`, `network`, `forbidden`, `no_core`, `hc`. `supported:false` -> the other fields may be missing |
| `healthRequest()` | shows Android's permission screens; ignored while one is open |
| `healthOpenSettings()` | HC's home screen (`android.health.connect.action.HEALTH_HOME_SETTINGS`; fallback: app settings). HC's page for one app (`ACTION_MANAGE_HEALTH_PERMISSIONS`) is for system apps only on newer Android versions and throws `SecurityException` |
| `healthSync()` | a run now |

Event `healthChanged` `{}`: the page asks `healthStatus()` again (permission screens closed, run started
or ended; also on the return from HC's settings). No value goes over the bridge.

**Permissions:** 115 in the manifest (42 data, 59 symptoms, 12 medical, history, background). Asked in
**four batches**, one after the other from `onRequestPermissionsResult`: data, symptoms, medical, history +
background (these need a granted data type). Only permissions the phone knows (`getPermissionInfo`) and that
are missing; an empty batch is skipped. `READ_EXERCISE_ROUTES` is in the manifest but in no batch: the SDK says that
Android ignores a request for it, only the user gives it in HC's settings. So `exercise_route` stays in `known` without
being in `granted` until then; the page shows its own hint for it and does not count it as missing for "İzin ver". Decide by `checkSelfPermission`, not by the result arrays. A
refusal goes on with the next batch and nothing is asked again without the button.
`symptoms` is read when at least one symptom permission is granted. Manifest: exported `activity-alias`
`HealthPermissionUsage` on `MainActivity`, permission `START_VIEW_PERMISSION_USAGE`, action
`VIEW_PERMISSION_USAGE`, category `HEALTH_PERMISSIONS`; it just opens the app.

## D8 - Vault

`Assistant/health/YYYY-MM.md`, through `VaultSync.writeIfChanged` (only where the sync runs). Generated text:
the notice line of `assistant-content.ts`, a title, one line per day that has data, oldest first:

```
# Sağlık 2026-12

- 28.12 · 8.240 adım · 7 sa 10 dk uyku (derin 1 sa 20 dk) · dinlenme nabzı 58
```

- Parts in table order, only types with a day value and a `Vault` text. Numbers `tr-TR`. Never coordinates, texts
  of other apps, or anything medical, not even a count.
- **When:** once a day at the first check (every 5 minutes) after 10:00 Europe/Istanbul, for the months in
  `state.dirty`; only days before today. A change to any day, today too, marks its month before the data file is
  written (not for types with `Day` `-`), so late data goes in with the next day's run. The run keeps today's month
  marked: a day with no data after 10:00 would else never get its line. The sync commits all files of a run together.
  After "geçmişi sil" the run is at once, at any hour; the delete also clears `vaultDay`, so a run that did not
  happen is made up for by the next daily one.
- **Nothing is lost:** a month is unmarked only when its file is in place and it did not change meanwhile. A failed
  run is tried again after 30 minutes, with one log line per reason. Where the vault sync does not run, the months
  just stay marked (at most one entry per month with data).
- This month has no file before its second day.
- A month without data left keeps the file with "Bu ay için kayıt yok." (the write gate cannot delete).
- Switching a type off changes no old line.

## D9 - Model tool

Service `shadow-health`, tool `health`, level `read`, `readOnlyHint`, built like `weather-tool.ts`.

- Input: `types?` (1-8 ids, enum of the table), `from?`, `to?` (`YYYY-MM-DD`, at most 366 days; default the
  last 7 days). Without `types`: which types have data, each with its last day.
- Output, at most 4,000 characters: per type a line per day (up to 31 days), per week (up to 92) or per
  month, then mean, lowest, highest and the change between the first and second half. Today is marked "şu
  ana kadar", with the time of the last sync. Exercise: up to 20 sessions with kind, duration, title. Symptoms:
  kind and severity in Turkish. Medical: up to 20 entries, date and `code.text` / first `display`, of the code before the rest.
  Routes: number and dates only, no coordinates. Planned exercise: kind, length, title.
- What does not fit gets coarser (day, week, month, only the averages; 20, 10, 5, 3 entries) and a note says so. A
  total of today is not in the averages. Types with `Day` `-`: without a range the newest 20 of all time, as they
  are rare, undated or still to come. Undated medical records are not in the list of types with data; a note says so.
- Never raw records. A type that is off still answers from what is stored and says it is off.
- The whole data part is wrapped with `externalText("telefon", …)`; the Core's notes stay outside. Row in
  docs/18 and in `external-text.test.ts`. Errors: "Sağlık verisi okunamadı."
- The description says: values only when the user asks, no diagnosis, name the day.

## Privacy and logs

- Logs, `/health`, errors and notifications: type ids, counts, status codes, error class names. Never a
  value, time of a measurement, title, app name or record id. The same in Android's `Log`.
- The vault notes are not readable by the model (`shadow-vault` allows `knowledge/**` only) and nothing reads them back.
  Shadow's answer in a turn that used the `health` tool is not given to the memory extraction (as with
  `shadow-vault`).
- Tests and examples use invented numbers. The conversation log stores a tool result as done / error only.

Limits:

- An answer spoken or shown is part of the conversation record like any other answer.
- The model session's own transcript (kept by the Claude CLI for a restart) holds the tool's answer, like that of every tool,
  and a conversation summary can repeat a value that was said.
- A health note edited by hand in the vault can leave a conflict copy (docs/13 §7.3); "geçmişi sil" does not touch it.
- A record that spans a switch or delete moment is lost as a whole (at most one night).
- After "geçmişi sil" on a medical type, a record dated a day or more ahead (a real appointment) is refused, also one
  made after the delete: it cannot be told from an old one. One less than a day ahead (tomorrow's date without a time
  too) counts by its start, so it comes back if the phone sends it again.
- `state.json` lost before the note of a deleted month was rewritten: a month without any data left is not marked again,
  so its old note stays.
- Copies in the vault's git history and encrypted backups stay after a delete; a restored backup brings them back.
- A delete that could not be finished **and** a `settings.json` lost before the next try: every type is off, but the
  type's old data is still there until "geçmişi sil" is pressed again.
- An older restored `health/` with the same `epoch` misses what came after the backup.

## Deviations from the brief

1. **Busy types: files per ten days**, not per month (hourly rewrite and mirror traffic).
2. **Upload only from `CORE_DEV_DEVICES`**, not from every device token.
3. **Medical needs ext 19**, not 16: one sync path instead of a second one without deletions.
4. **Reduced on the phone:** samples to minutes, routes to 500 points; planned exercise loses performance
   goals and links. A FHIR document over 64 KiB is sent without `text` and stored as an entry without content.
5. **No off period for undated medical records:** they cannot be placed in time, so one that appeared while
   the type was off comes in when it is on again. After a delete they stay out.
6. Route permission: only in HC's own settings (documented in the SDK), so there is a hint and no button for it.

## To check on the phone (from memory or not documented in the SDK jar)

- [ ] `READ_EXERCISE_ROUTES`, given in HC's settings: are routes readable in the background?
- [ ] `cycling_cadence` readable with `READ_EXERCISE`, `steps_cadence` with `READ_STEPS`?
- [ ] Symptoms with only some of the 59 permissions: filtered, or an error? (Error: require all.)
- [ ] Symptoms with some refused: does the read for the oldest record (page size 1) still find one?
- [ ] Which error an expired token gives (the 29-day rule covers it either way).
- [ ] The four permission batches come one after the other; the size of a first back-fill and HC's rate limit.
- [ ] Where Samsung ends a night, and whether the day totals equal those of Samsung Health.

## Tasks

`[ ]` open, `[~]` in progress, `[x]` done. One commit each. 1 -> 2 -> 3; then 4 and 5 -> 6 in parallel.

### 1. Core: types, store, route - Status: [x]

Files: `core/src/health/{types,record,settings,store,days,route}.ts`, `server.ts`, `index.ts`, `core/test/health-*.test.ts`,
docs/02 ("Device health"), docs/05 (`CORE_DEV_DEVICES`), `deploy/linux/core.env.example` (comment).

- [x] Table D1; envelope and record validation D2; files, id map, merge, blocked time, purge, fail closed D3
- [x] Day summary D4; GET / POST with limits, rate and counts D5; wired in role prod only
- [x] Tests: repeat = no change; update that moves a file; delete by id after a restart; window removes, empty
  window too; refused by switch, by cut, across the edge, future plan, undated medical; bad record counted;
  phone + watch steps not doubled; day with a blocked part; night over a month's end; crash after each delete
  step; corrupt or missing settings = all off; every status code; no value in any log line

### 2. Core: frames - Status: [x]

Files: `core/src/protocol.ts`, `session.ts`, `index.ts` (feature), `core/test/protocol-examples.ts`,
`protocol/examples.json` (generated), docs/02 ("Health").

- [x] `health_list` / `health_set` / `health_delete` / `health`, feature `health`
- [x] Tests: `canManage`, `not_allowed`, unknown type, unavailable store, set and delete reach the store; no
  tool or router rule names them. The UI contract test may fail until task 4: run it, report it

### 3. Core: vault line and model tool - Status: [x]

Files: `core/src/health/{vault,tool,names}.ts`, `index.ts` (timer, shutdown order before the sync), `core/prompts/system.md`
only if needed, docs/18, `external-text.test.ts`, `core/test/health-{vault,tool}.test.ts`.

- [x] D8 with `dirty`, 10:00 run, run after a delete; Turkish names of exercise kinds, sleep stages, symptoms D9
- [x] Tests: exact line; no medical, text or coordinate in it; unchanged month not written; late day; empty month;
  ranges, trend, today, off type, size limit; hostile title is wrapped; no `set` / `delete` in the tool

### 4. UI: "Sağlık" - Status: [x]

Files: `ui/src/ui/HealthSection.tsx` + test, `strings.ts`, `Panels.tsx`, `App.tsx`, `assistant/{state,controller}.ts`,
`protocol/types.ts`, `platform/{types,android}.ts`, CSS, docs/03 (section 1).

- [x] Frames as for jobs (one request at a time, timeout, stale ids); section D6; `platform.health` D7
  Beyond D6: a failed switch or delete is said in its row; "son:" has the year when it is not this one; the route
  hint has the settings button; the list is asked again when a sync of this phone ends
- [x] Tests: hidden without the feature; browser, old app, unsupported phone, missing permissions; delete only after
  "Sil"; disabled without `canManage`; contract test passes; 360 px without overflow

### 5. Android: types, permissions, bridge - Status: [x]

Files: `HealthTypes.kt` (table, no Android classes), `HealthRecords.kt` (record classes and mapper, loaded on Android 14+
only), `HealthJson.kt` (D2 and its limits), `HealthPermissions.kt`, `ShadowBridge.kt`, `BridgeJs.kt`, `MainActivity.kt`,
`src/main/AndroidManifest.xml`, unit tests, docs/03 (4.1, 4.3, 4.4).

- [x] Table id -> classes, permissions, ext, mapper to D2 JSON; status, four batches, HC settings, alias; `healthSync()`
  calls an empty hook until task 6
- [x] Tests: ids and permissions equal D1 and the manifest; ext filter; batches; status JSON; down-sampling limits

### 6. Android: sync, trial removed - Status: [x]

Files: `HealthSync.kt` (decisions, no Android classes), `HealthStore.kt` (state), `HealthReader.kt`, `HealthWorker.kt`, `AppStorage.kt`, `CoreHttp.kt`
(timeout as a parameter, 30 s here), `MainActivity.kt`; removed: `src/debug/.../t101/`, `strings_t101.xml`, the T101
parts of the debug manifest (`git checkout -- android/app/src/debug/AndroidManifest.xml`).

- [x] Algorithm D5, hourly and on-open work, limits, `lastOk` / `error`, event
- [x] Tests with a fake HC and Core: token stored only after 200; crash between any two steps; expired token; new
  epoch; type off and on; permission revoked; halving; 404 / 403 / 409 / 429; two classes in one window; route removed
- [x] `testDebugUnitTest lintDebug assembleDebug`; nothing of T101 left in `src/debug`

### 7. Live check by the user - Status: [ ]

- [ ] The list "To check on the phone"; first back-fill; switch off and on; delete one type (Pi, PC mirror, vault);
  one question by voice; app killed and one hour later still in sync
