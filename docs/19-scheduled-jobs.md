# 19 - Scheduled jobs and one card per topic

Status: T72.2, T72.3 and T76 a, b built (2026-12-23), every job off by default; T72.4 / T76.3 (live check) open.
T84.1 (office days for the morning summary, [D16](#d16-office-days-t841)) built (2026-12-24), not installed.
Builds on the notification store and producers ([`08`](08-learning-fast-path.md#t7w5-notification-store),
[`09`](09-notification-producers.md)), the usage-limit run of T73
([`04`](04-router.md#waiting-for-the-usage-limit)), the external text rule
([`18`](18-external-text.md)) and the weather formatter ([`16`](16-current-info.md)).
All room and device names here are invented.

## Scope

- **In:** a scheduler in the Core, two read-only jobs (morning summary, evening
  check), their switches on the settings page; one card per topic for what waits for
  the user; one sentence per card for speech (`spoken`).
- **Out:** any action in the home or on the PC, confirm cards, waking the PC, phone
  push, jobs the user writes, calendar / memory / vault content, a model tool for cards.

## Current state

- `NotificationStore.raise()` replaces an item with the same `source` + `key`;
  `resolve()` removes it. Only **urgent** items are spoken, once, on one device,
  outside quiet hours (`NotificationCenter.canSpeak`).
- The sentence is built in the UI (`announce()` in `ui/src/assistant/controller.ts`:
  title + body). The Android app runs the same UI from its APK. **The tray speaks
  nothing**: it shows counts and opens the UI.
- `limit-retry-run.ts` runs one read-only model turn in a session of its own;
  `LimitRetryQueue.start` holds its time limit.
- Tier 0 reads the home without a model: `McpDirectClient.callTool` with
  `homeassistant__GetLiveContext`, then `parseLiveContext`. Weather text for a
  model-free caller comes from the `weather` tool (`userTextOf`).
- Settings kept by the Core and changed from the UI exist in two places: PC
  permissions (`CORE_PC_PERMISSION_DEVICES`) and learned rules (`CORE_DEV_DEVICES`).
  Both: unset = nobody, the device comes from the token, only a frame can change them.

## Decisions: scheduled jobs (T72)

### D1. Both jobs run without a model; the runner also supports a model job

The content is a weather sentence and lists of names that the Core already formats. A
model would only reword it, at the price of quota, a run that fails at the usage limit,
and device names from outside in a text that goes to every device.

T72.2 in the plan asks for a one-off sub-query with a limited tool list, a time limit
and skipping at the usage limit. That is the approved acceptance line, so the runner
gets this second kind of job ([model jobs](#model-jobs)) with tests, although neither
built-in job uses it: [user decision 1](#user-decisions).

### D2. Job definition

```ts
// core/src/jobs/types.ts
interface ReadJobDef {                          // the model kind: "Model jobs" below
  kind: "read";
  id: "morning-summary" | "evening-check";      // also the notification key
  title: string; hint: string;                  // Turkish, sent to the settings page
  defaultTime: string;                          // "HH:MM", Core host local time
  officeTime?: string;                          // set = the job can have office days (D16)
  timeoutMs: number;                            // 60_000 for both
  reads: Record<string, { service: string; tool: string; args: Record<string, unknown> }>;
  run(read: (name: string) => Promise<string>, ctx: { now: Date; signal: AbortSignal }): Promise<JobResult>;
}
type JobResult =
  | { kind: "card"; title: string; body: string; spoken: string; note: string }   // `spoken`: D15
  | { kind: "clear"; note: string };            // nothing to say: the old card is removed
```

`note` is a short text of fixed words and numbers for the settings page and the log.
A job that cannot do its work throws `JobFailure` with a fixed text: the body of the
failed card. The text of any other error is not shown, stored or logged.

### D3. Read only, enforced in code

1. A job gets only `read(name)`. It has no session, gateway, inbox, wake client or
   PC channel. Tool **and arguments** are constants of `reads`; an unknown name throws.
2. `createJobReader` (`jobs/reader.ts`) checks each call with
   `PermissionPolicy.levelFor(tool, args)` of a policy built with `readOnly: true`.
   Anything but `read` is refused. There is no `ConfirmBroker` on this path, so no
   confirm card can open.
3. `shadow-pc` and `shadow-wake` are refused by name, whatever their level.
4. A read that is refused or not configured (for example `services.yaml` turned the
   tool off) fails like an unreachable service; the job says so in its card. Only the
   weather part is left out silently when no weather entity is set.

Home Assistant is read through `McpDirectClient.callTool` (raw text, as tier 0),
weather through `gateway.call` with the gate of step 2 and `userTextOf`.

### D4. When a job runs

One check every 30 s (`setInterval`, unref'd) compares the wall clock; there is no
long timer. So sleep, a clock set by NTP after boot and a changed setting need no
special code.

- An **occurrence** is a local day plus the job's time on that weekday (D16):
  `new Date(year, month, day, hh, mm)`. Its identity is the local day.
- It runs when the job is on, `due <= now < due + 60 min`, `due >= since` and
  `last.day` is not that day. The check looks at today's and yesterday's occurrence, so
  the 60 minutes may cross midnight.
- **Missed time:** the Core comes up within 60 min → runs late, once. Later → that day
  is skipped, nothing is queued, no card.
- **Time zone:** the host's, as quiet hours and the usage day. DST: a time that does
  not exist runs at the shifted time (02:30 → 03:30), a repeated time runs at the first
  one; the day key prevents a second run. A changed host zone needs a Core restart.
- **Switched on or time changed:** `since` = now. Switching on at 23:20 a job of 23:00
  does not start it at once. A new time on a day that already ran waits for the next day.
  A change of other weekdays leaves `since` alone (D16).
- Jobs run one after another. Not started in role dev or with `CORE_REHEARSAL` (they
  would double the cards of the live Core); the feature is then not listed either.

### D5. Never twice a day: what is stored

`<state dir>/jobs/jobs.json`, `writeFileAtomic` + quarantine, written at once (not
coalesced):

```json
{"version":1,"jobs":{"evening-check":{"enabled":true,"time":"23:00","since":"…",
  "last":{"day":"2026-12-22","startedAt":"…","endedAt":"…","outcome":"done","note":"12 ışık, 3 kapı/pencere; 1 açık"}}}}
```

- `last {day, startedAt, outcome:"started"}` is written **before** the run. If the
  write fails, the job does not run (log line): at most once is the guarantee.
- After the run the outcome is written: `done`, `clear`, `failed`, `timeout`,
  `cancelled`, `suppressed`.
- **Crash or shutdown during a run:** the record still says `started` at the next
  startup. It becomes `interrupted`, is not run again, and within the 60 minutes the
  "yapılamadı" card is raised. In a rare case (crash after the card, before the
  outcome) this replaces a good card; it errs on the safe side.
- No file = every job off. A corrupt file is moved aside = every job off, one warning.
  An unreadable file = every job off, `jobs_list` / `job_set` answer `internal`.

### D6. While it runs

- **Switched off:** the run is aborted, its result dropped, outcome `cancelled`.
  Switching off also calls `resolve("job", id)`, so the old card and a "Tekrar
  gösterme" record go away.
- **Time changed:** the run ends normally; the new time counts from the next day.
- **Time limit:** abort after `timeoutMs`; a read that ignores the signal does not
  hold the job (`untilAborted`). A late result is dropped.

### D7. The card

Source `job`, key = job id, `normal`, `renotify: true`: each day replaces the last
one. Failed, timed out and interrupted runs raise a card under the same key ("Akşam
kontrolü yapılamadı", "Ev durumu okunamadı."), because a missing card would read as
"all closed". "Tekrar gösterme" hides the job's card until it is resolved: the
evening check at the next all-closed evening, both when switched off. The settings
page then says "Kart gizli".

### D8. Morning summary (`morning-summary`, 09:00; on office days 07:45)

Two reads, each part on its own line; a part that fails says so, both failed = failed card.

1. `weather {when:"today"}`: the tool's own sentence. Service not configured: no line.
2. Live context: what is open now, with the rules of D9. Nothing open: no line.
   Nothing to say in either part: `clear`.

> **Sabah özeti** — Bugün parçalı bulutlu, en yüksek 14 derece. Açık kalanlar: Atölye
> Penceresi, Hol Lambası.

**Claude login (both jobs, `jobs/login-line.ts`; user decision 2026-12-29).** While the card is
made, one tiny Haiku call asks whether the login still works. Rejected: the card's body and
`spoken` begin with "Claude oturumu kapanmış, Pi'de yeniden giriş yapman gerekiyor.", every
day until it is back, also when there is nothing else to say (no `clear`). The card of a job
that could not read its data has it in the body only; one that ran out of time has not. A login that works is not mentioned. No answer (network, usage limit, 25 s) says
nothing new: the last known state counts.

Titles never name devices: titles go into the daily summary in the vault
(`assistant-content.ts`). No calendar, memory, vault text or message content, because
the inbox is the same on every device in the home.

### D9. Evening check (`evening-check`, 23:00)

One read of the live context, sorted by a pure function (`jobs/open-things.ts`):

| Group | Entity | Open when |
|---|---|---|
| Light | `light`; `switch` with a light word (`router.yaml` `learning.keywords.light`) in its name (`CORE_ROUTER=off`: `light` only) | `on` |
| Door / window | `binary_sensor` with `device_class` door, window, garage_door, opening | `on` |
| | `binary_sensor` with `device_class` lock | `on` (= unlocked) |
| | `cover` with `device_class` door, garage, gate, window (not curtains or blinds) | `open`, `opening`, `closing` |
| | `lock` | `unlocked`, `unlocking`, `open`, `opening`, `locking`, `jammed` |

- Closed is only an arrived state: `closing`, `locking` and `jammed` are not (T82.2).
- A door, window or lock that is `unavailable` / `unknown` is listed as "Okunamadı",
  never as closed. A light in that state is ignored (its wall switch is off).
- When **no** light can be read, the note says "ışıklar okunamadı" instead of "hepsi
  kapalı" (T82.2), and an evening card that comes for another reason has the line "Işıklar
  okunamadı." That alone makes no card.
- **An unknown shape is never closed** (the real `GetLiveContext` output is not verified):
  a state this table does not know, or none (also of a light), is "Okunamadı". Without
  `device_class`: a `binary_sensor` with a door-like name is "Okunamadı", a `cover` with
  one counts as a door by its state; for any other such sensor, and any other such cover
  that is not closed (a curtain-like name excepted), the card has one line "türü belirsiz
  sensör ya da kapılar". An entry without a usable name or domain gives "tanınmayan
  cihaz kayıtları". So a home that exposes a sensor without a kind gets a card every
  evening until that sensor gets a kind or is hidden from Assist ([user decision 10](#user-decisions)).
- Something open or unreadable → card. All closed → `clear`: no card, the old one goes
  (unless the Claude login is closed, D8).
- No light and no door in the context → failed card ("Home Assistant'ta görebildiğim
  ışık ya da kapı yok"). Only exposed entities are visible, so the note counts both
  groups ("12 ışık, 0 kapı/pencere"): 0 doors must be visible to the user.
- At most 6 names per group, then "ve 3 tane daha". Names: control characters
  removed, cut with `clipText` (exported by `ha-producer.ts`).

> **Akşam kontrolü: 2 şey açık** — Saat 23:00 itibarıyla:
> Açık ışıklar: Hol Lambası.
> Açık kapı ve pencereler: Atölye Penceresi.

The card is a snapshot with its time; it does not follow the lights afterwards.

### D10. What is shared with T73

Shared now, because both use it: the time limit in `LimitRetryQueue.start` moves to
`core/src/timed-run.ts`:

```ts
/** Runs `fn`; aborts `abort` after `ms`. undefined when it threw (name logged) or was aborted. */
export async function timedRun<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, abort: AbortController, log?: (m: string) => void): Promise<T | undefined>;
```

`limit-retry.ts` calls it with `LIMIT_RETRY_RUN_MS`, the job runner with `timeoutMs`.
No behaviour change in T73; its tests stay as they are. The waiting queue is not
shared: it is in memory and per request, a job is on disk and per day.

### Model jobs

Built and tested in T72.2 as a second kind of job definition (prompt + tool list instead
of `reads` + `run`); no built-in job is of this kind.

- `runDelayedRequest` splits: its session part becomes
  `runReadOnlyTurn(deps, {device, client, text, note, services}, signal)`;
  `runDelayedRequest` keeps its note, device name and service filter and calls it.
  Not a second copy.
- `services` holds only the job's tools as exact `read` rules with service default
  `confirm`; with `readOnly: true` everything else is denied. Read-only alone is not
  enough: `read_note` and `memory_list` are `read` too. A tool that is not `read` in the
  Core's own rules, a glob, or a PC / wake tool fails the job.
- The turn goes straight to the tier-2 model, past the router: a rule could answer the
  prompt from another tool.
- `memory` is **not** passed (otherwise personal entries reach the shared inbox), nor
  `limitRetry` (a job never waits for the limit). Log device `job#<id>`.
- `usage_limit`, or the daily threshold reached (`tier3Open()` false): outcome
  `skipped`, no card, next try the next day. Never queued.
- The prompt is a constant, so no text from outside is in it; tool results are wrapped by
  the gateway as in every turn (docs/18 has a row). A job that ever puts names or states
  into its prompt has to use `externalText`.

### D11. Settings page and protocol (additive, protocol stays 1; feature `jobs`)

| Direction | Frame | Fields |
|---|---|---|
| client → Core | `jobs_list` | `id` |
| client → Core | `job_set` | `id`, `jobId`, `enabled` (boolean), `time` (`HH:MM`), `office?` (D16); explicit values, a repeat is harmless |
| Core → client | `jobs` | `id`, `canManage`, `items[]`: `jobId`, `title`, `hint`, `enabled`, `time`, `office?` (D16), `last?: {day, outcome, note?}` |

- Listing: every device. `job_set`: only `CORE_DEV_DEVICES`, else `not_allowed`; unknown
  job → `unknown_item`; bad time → `bad_request`; not written → `internal`, nothing changed.
- `job_set` is a frame, not a turn: no router rule, tool or learned rule produces it,
  and `JobStore.set()` has this one caller (as docs/11 D3).
- UI: section "Zamanlanmış işler" in `SettingsPanel` (own component): switch with
  title, hint, `<input type="time">` (a new time is sent with "Saati kaydet" or with the
  switch, not on every keystroke), last run ("Son çalışma: 22.12, 12 ışık, 3
  kapı/pencere; 1 açık"). Hidden without the feature. Without `canManage` disabled with the hint
  "Bu cihaz zamanlanmış işleri değiştiremez." Rows wrap; no overflow at 360 px.
- Titles come from the Core, so a new job needs no new APK.
- **Everything is off** until a listed device switches it on. No setting in `.env`.

### D16. Office days (T84.1)

The morning summary has two times: one for the weekdays marked as office days, one for the
others. The days are marked by hand; a week that differs is a change of the marks. Not here:
one-off changes ("only this Thursday"), a calendar, two times for the evening check.

```json
"morning-summary":{"enabled":true,"time":"09:00","office":{"time":"07:45","days":[1,3,5]},"since":"…"}
```

- `time` stays what it was and is the time of the **other** days. `office.days`: 1 = Monday …
  7 = Sunday. No `office`, or no day in it = `time` every day.
- **Old records** are not rewritten: `office` appears in the file only when a client sets it.
  Until then the page shows no day marked and the default 07:45.
- **Once a day:** a day has one occurrence, at one of the two times, and its identity is still
  the local day. So nothing changes in D5. The 60 minutes after midnight belong to the weekday
  of the occurrence. Missed by more than 60 minutes on an office day = skipped, also at 09:00.
- **Changed on the same day:** after the run, nothing more that day. Before it, today moves to its
  new time. Is that already past (today marked at 08:00 with 07:45), there is no summary today:
  the rule of D4 for a new time. Unmarked again before 09:00, today is at 09:00 again.
- `since` moves only with the switch, when today's time changes, or when the change decides whether
  yesterday's occurrence is due (just after midnight). Otherwise marking Thursday on a
  Tuesday, in the seconds between 07:45 and the next look at the clock, would lose Tuesday's summary.
  Not covered, as before T84.1: today's time changed in the seconds after midnight while a time of
  23:59 still waits for that look loses yesterday's run.
- **Older client, this Core:** it shows and saves `time` only. `job_set` without `office` keeps the
  marks and the office time; the switch works for both. It does not show that office days exist.
- **This UI, older Core:** no `office` in the item, so the row looks as before and `office` is
  not sent. The UI also sends `office` only when it was changed, so a switch pressed on one device
  does not take back marks just set on another.
- **Rollback to an older Core:** it loads the file (no quarantine), ignores `office` and runs at
  `time` every day. Its next write (a run, a change on the page, or a start that finds a run cut off) **drops `office`**: after
  upgrading again the days have to be marked again. Until such a write they are still there.
  Checked with the store of the commit before T84.1. A file of its own would survive this, but a
  change of both times would then be two writes; seven checkmarks are not worth that.
- A malformed `office` makes the file corrupt, as any other field (D5).
- UI: seven boxes in one line at 360 px (Pzt … Paz), "Ofis günü saati", "Diğer günlerin saati", one
  "Kaydet" for all of it (or the switch, which sends the edit along, as with the time).

**Quiet hours.** A 07:45 card falls into the default quiet hours (00:00-09:00). They only stop
speech and nothing here changes them:

- The card is stored and sent to every connected client at 07:45, as at any other time.
- It is not spoken, but not because of the hour: only urgent items are spoken (`NotificationCenter`
  in `core/src/session.ts`), and a job's card is `normal` (`JobRunner.raise`).
- Phone, app in front: only the inbox badge. Otherwise a system notification on the channel
  "Bildirimler", without sound or vibration (`Notifier.kt`), at any hour. With the app closed or in the background it comes as a push while that is
  configured ([docs/02](02-core-protocol.md#push-notifications)); without push it appears when the
  app is next opened (`catchUp` in `ui/src/assistant/controller.ts`).
- Browser: only the inbox badge.

## Decisions: one card per topic (T76)

### D12. Which cards wait for the user

| Topic | Producer, key | Today | Change |
|---|---|---|---|
| Log in to Claude again | `claude-login` / `login` | keyed, resolved when back | `spoken` |
| Vault push stopped, look at the Pi | `vault-sync` / `push-refused` | keyed, resolved after a push | `spoken` |
| Backup failed | `backup` / per backup | keyed, resolved by a good run | `spoken` |
| Service down | `service` / per service | keyed, resolved when back | `spoken` |
| HA alerts and repairs | `ha` / per alert | keyed, resolved with HA | none (HA's own text) |
| **Learned rules and urgency suggestions waiting for approval** | none, only the "Geliştirme" badge | **no card** | **new: `decision` / `suggestions`** |
| Open things in the evening | `job` / `evening-check` | - | new (D7) |

No existing card of this kind lacks a key or shares one between topics. Left alone:

- `turn` items (late answers): each is another question, not one topic.
- `usage` / `tier3-off`, `pc-wake`: information, nothing to decide.
- PC permission rows: docs/11 D3 says no notification, ever.
- Developer notes in the "Geliştirme" tab: not a decision of the user.

**When the topic is over** the producer calls `resolve`: the card disappears on every
device, without a "çözüldü" card (docs/09). Reading or deleting a card settles nothing.

### D13. The suggestions card

`core/src/decision-producer.ts`. `DevelopmentTab` gets an optional `onView(items)`
called after each `view()`. The producer counts rules with status `candidate` or
`suspended` and `ha_urgency` items.

- Text: "Onayını bekleyen öneri var" / "Geliştirme sayfasında kararını bekleyen 2 öneri
  var." A count only: the suggestions quote what someone said.
- A new item id → raise with `renotify`. Fewer items → text update with
  `onlyIfExists`, so a deleted card stays deleted and an unread one is not shown again on a
  phone in the background. None left → `resolve`.
- After a restart a deleted card may come once more (common rule of docs/09). The ids are
  in memory only, so the first look compares with the number in the card that is there: a
  higher one is news, the same one is not.
- While `ha-urgency.json` cannot be read (T82.6), what is known is a lower bound: more
  rules than the card says still raise it, but its number never goes down and neither the
  card nor a "Tekrar gösterme" of it ends. The next view after the file is back decides.
- `normal`, never spoken. Not in role dev or rehearsal.

This narrows "Development items are not notifications" (docs/08) for the items that
wait for a decision; [user decision 7](#user-decisions).

### D14. No model tool for cards

A question of the model belongs in its answer, where the user is. A tool would let a
web page or a device name put a card on every screen in the home, and nobody could
say when such a card is resolved. Every card here has a producer in code that knows
when its topic is over.

### D15. `spoken`

- Optional on `RaiseInput`, `NotificationItem`, `NotificationInfo`: one line, at most
  200 characters (longer or multi-line input is made one line and cut).
- Stored without a file version bump; an invalid value in the file is dropped, the
  item stays (as `origin`). A keyed raise without `spoken` removes the old one, so an
  old sentence never goes with a new text.
- UI `announce()`: `item.spoken` if not blank, else title + body as today. The phone
  notification keeps title and body.
- **Who speaks does not change:** only `speak: true`, so only urgent items, once, one
  device, outside quiet hours. On a `normal` card the field is there but not heard.
- Older clients ignore the field and read title + body. **No Kotlin or C# change**;
  the phone gets the new sentence with the next APK, because the UI is in the APK.
- The sentences hold counts and fixed words, no device name; the morning one names what
  failed or is open, not the weather itself.
- `dev_notify` stays `title`, `body`, `key`: the Pi refuses unknown fields.

## User decisions

Each default is reversible; building goes ahead with it.

1. **No model in either job** (D1); the model job kind exists but is unused. Alternatives:
   a model-written morning summary, or removing the unused kind.
2. **Times:** 09:00 (end of quiet hours) and 23:00. Changeable on the settings page.
3. **Late start:** at most 60 minutes.
4. **Content:** weather and open things; device names are visible on every device,
   also on a phone's lock screen. Alternative: counts only.
5. **Evening, all closed: no card.** Alternative: a daily "her şey kapalı" card.
6. **Not spoken** (`normal`). Alternative: evening check `urgent` (would be spoken).
7. **Suggestions card on** (D13). Alternative: badge only, as today.
8. **Who may switch:** `CORE_DEV_DEVICES`. Alternative: a list of its own.
9. **Every light counts**, also one left on on purpose. No exception list; hiding it from
   Assist in Home Assistant also hides it from the assistant.
10. **A sensor without a kind is reported** every evening (D9), so that a door is never
   taken for closed. Alternative: ignore it when its name does not sound like a door.
11. **Office days** (D16, T84.1): 07:45 is only the first value offered. Today marked after its office
   time has passed = no summary today. Alternative: run it at once within the 60 minutes.
12. **A 07:45 card makes no sound** and usually shows on the phone when the app is opened (D16).
   Alternative: a push or a sound, which would be a task of its own.

Nothing here is irreversible, so nothing is held back. Switching the jobs on is the
user's own step (T72.4).

## Not verified

- That `GetLiveContext` on the installed HA version returns raw states (`on`, `open`,
  `unlocked`) and `device_class` for `binary_sensor` and `cover`; the tests in the repo
  have no real sample. Check first in T72.4: an unknown shape must end as "Okunamadı" or failed.
- Which doors and windows are exposed to Assist.

## Implementation tasks

Boxes: `[ ]` not started, `[~]` started, `[x]` done. Order: T76 a, then T72.2, T72.3, T76 b.

- [x] **T76 a — `spoken` field.** `core/src/notifications.ts`, `core/src/session.ts`
  (`notificationInfo`), `core/src/protocol.ts`, `core/test/protocol-examples.ts`,
  `protocol/examples.json` (generated), `ui/src/protocol/types.ts`,
  `ui/src/assistant/controller.ts`; sentences in `backup-producer.ts`,
  `service-producer.ts`, `claude-login.ts`, `vault-sync.ts`, both jobs and the failed-job card
  (`JobResult.spoken`); docs/02, docs/08
- **T72.2 — Scheduler and runner** — Durum: Tamamlandı
  - [x] `core/src/timed-run.ts` (new), `limit-retry.ts` uses it
  - [x] `core/src/jobs/types.ts`, `schedule.ts` (pure: which occurrence is due),
    `store.ts`, `reader.ts`, `runner.ts` (new)
  - [x] Model job kind (`jobs/model.ts`): `runReadOnlyTurn` out of `limit-retry-run.ts` into
    `read-only-turn.ts`, exact tool list,
    skipped at the usage limit and the daily threshold; docs/18 row
- **T72.3 — Two jobs and the settings page** — Durum: Tamamlandı
  - [x] `core/src/jobs/open-things.ts`, `morning.ts`, `evening.ts` (new)
  - [x] Protocol: `core/src/protocol.ts`, `core/src/session.ts` (`jobs_list`, `job_set`),
    `core/test/protocol-examples.ts`, `protocol/examples.json`, `ui/src/protocol/types.ts`, docs/02
  - [x] `core/src/index.ts`: wiring, feature, start after the producers, close as the first shutdown step
  - [x] UI: `ui/src/ui/JobsSection.tsx` (new), `Panels.tsx`, `App.tsx`,
    `assistant/state.ts`, `assistant/controller.ts`, `strings.ts` (source names `job`,
    `decision`, `claude-login`, `vault-sync`), `index.css`
  - [x] docs/05 (what `CORE_DEV_DEVICES` now also allows), docs/09 (sources `job`, `decision`),
    docs/18 (jobs do not reach a model)
- [x] **T76 b — Suggestions card.** `core/src/decision-producer.ts` (new),
  `core/src/session.ts` (`onView`), `core/src/index.ts`, `core/src/rehearsal.ts`, docs/08, docs/09
- [ ] **T72.4 / T76.3 — Live check** with the user: the two items of *Not verified*, one
  evening with a window open, one all closed, a Core restart after the run, 360 px on the phone
- **T84.1 — Office days** — Durum: Tamamlandı (not installed)
  - [x] Core: `jobs/schedule.ts`, `store.ts`, `runner.ts`, `types.ts`, `morning.ts`, `protocol.ts`, `session.ts`, `index.ts`
  - [x] UI: `JobsSection.tsx`, `strings.ts`, `index.css`, `controller.ts`, `state.ts`, `protocol/types.ts`; `scripts/mock-core.mjs`
  - [x] docs/02, `protocol/examples.json`; 360 px checked in a headless browser with the mock Core
  - [ ] Live check with the user: one office day, one other day

No new `LocalTool`. If the inventory test of docs/18 asks for an entry for the model job
kind, add it.

## Tests

- **schedule:** before, at, 59 and 60 min after the time; across midnight; `since`;
  same day not twice; clock set back; `Europe/Istanbul`, and `Europe/Berlin` on both DST days.
- **store:** missing, corrupt, unreadable file = all off; `started` on disk before the
  first read; write failure = no run; `started` found at startup = `interrupted`, no run,
  card only within 60 min.
- **reader:** unknown name, `write` / `confirm` / denied / unclassified tool, `shadow-pc`,
  `shadow-wake` all refused, nothing reaches the client; `jobs/morning.ts` and
  `evening.ts` import no session, gateway or wake module.
- **runner:** time limit with a read that ignores the signal; switched off during the
  run = no card, old card gone; time changed during the run; two jobs due at once run
  in turn; `suppressed`; inbox unavailable = `failed`; off by default = no read at all.
- **model job (test definition):** only the listed tools run, other `read` tools
  (`read_note`, `memory_list`) are denied; no memory in the prompt; usage limit or
  threshold = `skipped`, no card, not queued; time limit; the T73 path keeps its tools.
- **timed-run:** the T73 tests pass unchanged.
- **evening / morning:** each row of the D9 table; curtain not listed; unreadable door
  is; empty context = failed; name limit; hostile name (line breaks, 500 characters);
  weather failed, home failed, both failed; no device name in a title.
- **protocol and session:** `job_set` from an unlisted device, bad time, unknown job,
  unwritable file; "sabah özetini aç" as text changes nothing; both contract tests.
- **spoken:** stored, replaced, removed by a raise without it, invalid value dropped;
  an old file loads; a `normal` item with `spoken` is not spoken, quiet hours hold; UI
  reads `spoken`, without it title + body; `dev_notify` does not carry it.
- **suggestions card:** new, fewer, same count but another item, none; deleted card not
  recreated by a decrease; no quoted text in it; not in role dev or rehearsal.
- **office days:** every weekday at its own time only; across midnight; both DST Sundays; restart within
  and after the 60 minutes; marks and times changed before and after the run, and just after today's
  time; an old record and an old client's save; malformed, repeated, refused on the evening check.
- **UI:** section hidden without the feature, disabled without `canManage`; 360 px
  by hand (T72.4).
