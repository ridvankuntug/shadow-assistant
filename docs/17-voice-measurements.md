# 17 - Voice measurements: speech services before sign-in, and the Android recognizer

Status: measurement plan (T7.1 and T8.1 in the vault plan). **T7.5 is decided** (user,
2026-12-26): the speech services run as children of the PC service, without Docker
([docs/13 section 5.4](13-pi-core-and-agents.md)). The trials without a sign-in passed, sleep
and wake were not tried, and the T7.4 table was not filled in. The T8 measurements
(T8.2-T8.3) have not started (the T8 test screen is built); T8.4 is decided with the user
after them. Builds on whisper-svc
([`services/whisper-svc/README.md`](../services/whisper-svc/README.md)), tts-svc
([`services/tts-svc/README.md`](../services/tts-svc/README.md)), the router
([`04-router.md`](04-router.md), [`router.yaml`](../router.yaml)), the Core without
a session ([`12-wake-and-headless-core.md`](12-wake-and-headless-core.md)) and the
voice proxy ([`13-pi-core-and-agents.md`](13-pi-core-and-agents.md)).

**All thresholds in this document are suggested, not final** (vault plan M1 and
M2). Results are presented under these headings; T8.4 is decided with the
user after the measurement.

**Since T97.1** the release app uses the on-device recognizer for the talk button while whisper
is not available ([03 §4.7](03-platform-adapter.md#47-on-device-speech-recognition-t971)). It was
tried on the user's phone with this test screen, in airplane mode; the tables below are still not filled in.

Nothing here may hold hosts, addresses, MACs, tokens, account names or the
user's real room or device names. The T8 set uses placeholders (`{ROOM_1}`,
`{PLUG_1}`, ...); they are filled in with the user at the measurement site and
the filled copy stays local.

## Privacy: recordings stay local

- Voice recordings are personal data. **No recording (`t7-*.wav`, `t8-*.wav`) and
  no filled-in T8 set enters this repo or the vault.** Keep them in a local folder
  outside the repo (below: `<measure-dir>`), and delete them when T8.4 is decided
  (the T7 ones now: T7.5 is decided) unless the user wants to keep them.
- What may be committed later (T7.4, T8.3): the aggregate tables below, with
  placeholder ids instead of real names and no transcripts that contain real names.

## Common scoring rules (T7 and T8)

### Text normalization (applied to the reference and the hypothesis)

1. Turkish lowercase: `I` → `ı`, `İ` → `i`, then lowercase (the same first step as
   `normalize()` in `services/whisper-svc/scripts/bench.py`).
2. Unicode NFC.
3. `%N` → `yüzde N`.
4. Delete apostrophes (`'` and `’`): `Steam'i` → `steami`, `YouTube'da` → `youtubeda`.
5. Replace every other punctuation mark (`.`, `,`, `?`, `!`, `-`, `:`, quotes) with a
   space; collapse whitespace.
6. Apply the sample's **accepted variants** (listed per sample): a variant found in
   the hypothesis is replaced with the reference form before scoring. This is how
   numbers are handled (`yüzde otuz` = `yüzde 30`); there is no general number
   converter.

Turkish letters are **not** folded: `ışık` vs `isik` is an error, because the
transcript is shown and logged as written. As an informational second count,
the same comparison may be repeated with Turkish letters folded (`ı→i`, `ş→s`,
`ğ→g`, `ç→c`, `ö→o`, `ü→u`), which is how the router matches text; it tells
spelling-only errors apart from wrong words.

### Accuracy figures

- **WER** (word error rate) over the whole set: `(S + D + I) / N`, summed over all
  samples (substitutions, deletions, insertions against `N` reference words), from
  a word-level edit distance on the normalized text.
- **Exact sentences**: number of samples whose normalized hypothesis equals the
  normalized reference.
- **Percentiles**: nearest rank, no interpolation (as `percentile()` in
  `bench.py`): sort the `n` values; p50 is value number `ceil(0.50 n)`, p95 is
  value number `ceil(0.95 n)`.

## T7.1 - Set: 20 Turkish samples

The set is fixed (no placeholders), so both options are measured on the same
audio. It uses generic room words (salon, mutfak, yatak odası, çalışma odası),
never the user's own device names; those belong to T8. The route column is
informational only (T7 measures recognition and readiness, not routing); it
shows where the sentence would go with today's `router.yaml`.

| File | Reference transcript | Accepted variants | Kind | Route today (informational) |
|---|---|---|---|---|
| `t7-01.wav` | Salon ışığını aç. | - | short command | tier 0 `light-on` |
| `t7-02.wav` | Mutfak lambasını söndür. | - | short command | tier 0 `light-off` |
| `t7-03.wav` | Yatak odası ışığını yüzde otuz yap. | `yüzde 30`, `%30` → `yüzde otuz` | number | tier 0 `light-level` |
| `t7-04.wav` | Bilgisayarı uyut. | - | short command | tier 0 `pc-sleep` |
| `t7-05.wav` | Ekranı kilitle. | - | short command | tier 0 `pc-lock` |
| `t7-06.wav` | Steam'i aç. | - | English name + suffix | tier 0 `pc-open` (only if Steam has a permission row; else model) |
| `t7-07.wav` | Hava nasıl? | - | short question | tier 0 `weather-now` |
| `t7-08.wav` | Yarın yağmur yağacak mı? | - | question, ğ | tier 0 `weather-rain-tomorrow` |
| `t7-09.wav` | Evde sıcaklık kaç derece? | - | question | tier 0 `temperature-home` |
| `t7-10.wav` | Çalışma odası nemi ne kadar? | - | question, ç | tier 0 `humidity-place` |
| `t7-11.wav` | Yarın sabah yedi buçukta beni uyandır. | `7 buçukta`, `7 30da` ("7.30'da" / "7:30'da" after steps 4-5) → `yedi buçukta` | time | model |
| `t7-12.wav` | Yirmi beş dakikalık zamanlayıcı kur. | `25 dakikalık` → `yirmi beş dakikalık` | number | model |
| `t7-13.wav` | Alışveriş listesine iki litre süt ve yumurta ekle. | `2 litre` → `iki litre` | number, ş, ü | model |
| `t7-14.wav` | YouTube'da Lo-fi Girl yayınını aç. | `lofi` → `lo fi` | English names | model |
| `t7-15.wav` | Baldur's Gate 3'ü başlat. | `baldurs gate üçü` → `baldurs gate 3ü` | English game name, number | tier 0 `pc-open` (only with a permission row; else model) |
| `t7-16.wav` | Visual Studio Code'u aç ve son projeyi göster. | `vs code` → `visual studio code` | English app name, two clauses | model |
| `t7-17.wav` | Salondaki klimayı yirmi iki dereceye ayarla. | `22 dereceye` → `yirmi iki dereceye` | number | model |
| `t7-18.wav` | Geçen haftaki elektrik tüketimini önceki haftayla karşılaştırır mısın? | - | longer request, ğ, ü | tier 2 `long-form` |
| `t7-19.wav` | Bu hafta sonu İstanbul'da yağmur bekleniyor mu, dışarı çıkarken şemsiye almam gerekir mi? | - | long question, İ, ş, ı | model |
| `t7-20.wav` | Önümüzdeki ay için adım adım bir taşınma planı hazırla. | - | planning request, ö, ü | tier 3 `deep-analysis` |

Totals: 11 tier-0 sentences (9 always, 2 only with a PC permission row), 9 for
the model (one of them by the tier-2 rule `long-form`, one by the tier-3 rule
`deep-analysis`); 6 with numbers or a time; 4 with English names.

### Recording

- Format: WAV, 16 kHz, mono, 16-bit PCM (`audio/wav`; whisper-svc decodes it
  through PyAV). About 0.3 s of silence before and after the sentence; no
  trimming beyond that.
- One speaker (the user), normal speaking pace, the room and the microphone used
  for push-to-talk in daily use. Record each file once; the same files are used
  for both options and for all repetitions.
- Files: `t7-01.wav` ... `t7-20.wav` in `<measure-dir>/t7/`, plus
  `<measure-dir>/t7/expected.json` (`{"t7-01.wav": "Salon ışığını aç.", ...}`, the
  format `bench.py` reads).
- Not in the repo (see "Privacy").

## T7 - Measurement steps

### Fixed conditions (both options)

- Same PC, same NVIDIA driver, same whisper model and settings (`WHISPER_MODEL`,
  `WHISPER_DEVICE=cuda`, compute type, beam, VAD) and the same tts-svc voice
  (`TTS_VOICE`). Write the values down for each option.
- `WHISPER_IDLE_UNLOAD_MIN=0` during the warm latency and idle-memory runs (no
  unload in the middle of a run); the default (`10`) during readiness runs, as in
  daily use. Record which value each run used.
- No game or other GPU application running. Record whether Windows Fast Startup
  is on: with it on, "shut down" is a hibernate of the kernel session, not a cold
  boot. A cold boot below means a full shutdown (`shutdown /s /t 0`) or Fast
  Startup turned off.
- All HTTP calls are made on the PC itself (both services listen only on the
  loopback address).

### Option 2 as built (T95.3)

Not two new Windows services: the existing `ShadowAgent` service starts whisper-svc
and tts-svc as child processes from an administrator-owned copy of Python, their
packages and the models ([docs/13 section 5.4](13-pi-core-and-agents.md); install
and undo: [docs/05 section 8](05-deploy.md#speech-services-without-docker-t953)).
It is off until installed; chosen and live since 2026-12-26 (T7.5). For the runs: stop the containers first (a taken port is
left alone), change `WHISPER_IDLE_UNLOAD_MIN` in `.env` and run `install-speech.ps1`
again, and read start and ready times in
`%ProgramData%\ShadowAssistant\logs\agent.log` (`ready after N s`).

### Readiness: what "ready" means

Health endpoints (from `services.yaml` and the services' READMEs):

| Service | Health | Ready when | Not ready |
|---|---|---|---|
| whisper-svc | `GET http://127.0.0.1:8701/health` | `200` with `"status":"ok"` (`"idle"` also counts as up: the model is unloaded and the next request reloads it) | `503 {"status":"loading"}` (startup load), `503 {"status":"error",...}`, no connection |
| tts-svc | `GET http://127.0.0.1:8702/health` | `200` with `"status":"ok"` | `503 {"status":"loading"}`, `503 {"status":"error",...}`, no connection |

"Ready" for M1 = both health endpoints answer 200 **and** a first
`POST http://127.0.0.1:8701/transcribe?language=tr` with `t7-01.wav` returns 200
**and** a first `POST http://127.0.0.1:8702/synthesize` with
`{"text":"Merhaba."}` returns 200 `audio/wav`. Report the health time and the
first-request times separately.

### Readiness poller (local helper, not in the repo)

Before sign-in nothing can be watched by hand, and the services are not
reachable from another device. A local poller started by the Task Scheduler at
startup writes one line per second:

```powershell
# <measure-dir>\ready-poll.ps1 - local only; remove the task after T7.3.
$dir = 'C:\measure'                       # <measure-dir>
$log = Join-Path $dir 'ready.log'
$done = $false
while ($true) {
  $t = Get-Date -Format o
  $ok = 0
  foreach ($u in 'http://127.0.0.1:8701/health', 'http://127.0.0.1:8702/health') {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $u
      $s = "$($r.StatusCode) $($r.Content)"
      if ($r.StatusCode -eq 200) { $ok++ }
    } catch { $s = "down $($_.Exception.Message)" }
    Add-Content $log "$t $u $s"
  }
  if ($ok -eq 2 -and -not $done) {
    $a = curl.exe -s -o NUL -w '%{http_code} %{time_total}' -H 'Content-Type: audio/wav' `
      --data-binary "@$dir\t7\t7-01.wav" 'http://127.0.0.1:8701/transcribe?language=tr'
    $b = curl.exe -s -o NUL -w '%{http_code} %{time_total}' -H 'Content-Type: application/json' `
      --data '{\"text\":\"Merhaba.\"}' 'http://127.0.0.1:8702/synthesize'
    Add-Content $log "$(Get-Date -Format o) first-transcribe $a first-synthesize $b"
    $done = $true
  }
  Start-Sleep -Seconds 1
}
```

```powershell
schtasks /create /tn ShadowReadyPoll /sc onstart /ru SYSTEM /rl HIGHEST `
  /tr "powershell -NoProfile -ExecutionPolicy Bypass -File C:\measure\ready-poll.ps1"
# after T7.3:
schtasks /delete /tn ShadowReadyPoll /f
```

For sleep runs, restart the task after resume (or keep it running: the log shows
the gap and the first lines after resume). Check the log for `first-transcribe`
returning `200`; a `503` there means the model was still loading.

Time references:

- **OS start**: `Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=12} -MaxEvents 1`.
- **Resume**: `Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Power-Troubleshooter'; Id=1} -MaxEvents 1` (the event holds sleep and wake times).
- **Power-on / WoL sent**: the wall-clock time the button was pressed or the
  `pc_wake` / WoL packet was sent (note it on the phone; clocks synced by NTP).
  Report both "from power-on" (includes firmware/POST) and "from OS start".

### Scenarios (identical for T7.2 and T7.3)

| Id | Scenario | How | Repeats | Result recorded |
|---|---|---|---|---|
| S1 | Cold boot, no sign-in | full shutdown, power on, do not sign in; read `ready.log` | 3 | seconds from power-on and from OS start to "ready" (health, first transcribe, first synthesize) |
| S2 | WoL, no sign-in | full shutdown, wake from the phone (`bilgisayarı aç` → `pc-wake`), do not sign in | 3 | as S1 |
| S3 | Resume from sleep | sleep the PC (with and without a signed-in user, at least once each), wake it | 3 | seconds from the resume event to "ready"; whether `/health` still shows `"device":"cuda"` and `processing_ms` of the first transcribe is in the warm range (no CPU fallback after resume) |
| S4 | Sign-in | services ready before sign-in; run the continuity loop (below), sign in | 3 | failed or slow requests during the change (count, longest gap) |
| S5 | Sign-out | as S4, sign out | 3 | as S4 |
| S6 | Switch user (optional) | as S4, sign in a second account and back | 1 | as S4 |
| S7 | GPU, no CPU fallback | after ready | 1 per boot | whisper `/health` `device`/`compute_type`; `nvidia-smi` memory with the model loaded; tts-svc `/health` `device` |
| S8 | Loopback only | after ready | 1 | listening addresses (below) |
| S9 | Warm latency and accuracy | after ready, `WHISPER_IDLE_UNLOAD_MIN=0` | 1 run (1 warm-up + 5 × 20) | p50/p95 end-to-end, p50 `processing_ms`, WER, exact sentences |
| S10 | Idle RAM and VRAM | 5 min without requests after S9 | 1 | RAM, VRAM (model loaded; and once more after an idle unload with the default setting) |
| S11 | Setup and update steps | write every step from a clean state to "ready before sign-in", then for an update to a new service version | 1 | step counts, steps listed locally |
| S12 | Docker image reuse | - | - | yes / no; what had to change |

**Continuity loop** (S4-S6), run from a context that survives the sign-in change
(an SSH session to the PC or a SYSTEM scheduled task, not a user's terminal):

```sh
while true; do
  curl -s -o /dev/null -w "$(date +%T) %{http_code} %{time_total}\n" \
    -H "Content-Type: audio/wav" --data-binary @t7-01.wav \
    "http://127.0.0.1:8701/transcribe?language=tr"
  curl -s -o /dev/null -w "$(date +%T) tts %{http_code} %{time_total}\n" \
    -H "Content-Type: application/json" --data '{"text":"Deneme."}' \
    http://127.0.0.1:8702/synthesize
  sleep 2
done >> continuity.log
```

Pass (suggested): no non-200 answer and no gap above ~5 s around the change.

**GPU check** (S7): whisper `/health` must report `"device":"cuda"` (and the
configured `compute_type`, e.g. `float16`). `nvidia-smi --query-gpu=memory.used,memory.total --format=csv`
before the services start and after ready; the difference is the services'
VRAM. `nvidia-smi` does not show per-process VRAM for WSL containers (see the
whisper-svc README), so use the whole-GPU difference for both options.
Note: tts-svc today runs Piper on the CPU by design (`use_cuda=False` in
`tts_svc/engine.py`; `/health` reports `"device":"cpu"`). M1 condition 4 asks
for whisper and TTS on the GPU; record tts-svc's device as found and raise the
reading of condition 4 for TTS with the user (T7.5), see "Decisions for the
user".

**Loopback check** (S8):

- Windows: `Get-NetTCPConnection -State Listen -LocalPort 8701,8702 | Select LocalAddress,LocalPort,OwningProcess`
  must show only `127.0.0.1` (or `::1`), never `0.0.0.0` / `::`.
- Option 1 also inside WSL: `ss -ltnp | grep -E ':870[12]'`; the Docker publish
  must be `127.0.0.1:8701:8701` / `127.0.0.1:8702:8702`. Note the WSL networking
  mode (NAT or mirrored), since it changes how ports reach Windows.
- From another device on the LAN: `curl -m 3 http://<pc-lan-address>:8701/health`
  must fail (connection refused or timeout). Do not write the address down.

**Warm latency and accuracy** (S9), from `<measure-dir>/t7` on the PC:

```sh
for f in t7-*.wav; do   # warm-up pass, not counted
  curl -s -o /dev/null -H "Content-Type: audio/wav" --data-binary "@$f" \
    "http://127.0.0.1:8701/transcribe?language=tr"
done
for rep in 1 2 3 4 5; do for f in t7-*.wav; do
  curl -s -o "out/${f%.wav}.$rep.json" -w "$f,$rep,%{http_code},%{time_total}\n" \
    -H "Content-Type: audio/wav" --data-binary "@$f" \
    "http://127.0.0.1:8701/transcribe?language=tr"
done; done > lat.csv
```

- 100 timed requests per option. p50 and p95 (nearest rank) of `time_total`
  (client end-to-end); p50 of `processing_ms` from the JSON answers (server time).
- Transcripts for WER and exact sentences: repetition 1; note any sample whose
  text differs between repetitions.
- `python services/whisper-svc/scripts/bench.py --clips <measure-dir>/t7 --reps 5 --json-out <file>`
  can run as a cross-check (median, p90 and exact matches with its own
  normalization); it does not report p95, so p95 comes from `lat.csv`.
- Optional, informational: tts-svc warm synthesis time with
  `python services/tts-svc/scripts/smoke.py`.

**Idle RAM and VRAM** (S10):

- VRAM: `nvidia-smi` as in S7, model loaded and (default setting) after the idle
  unload.
- RAM, Option 1: the WSL VM (`Get-Process vmmem*` working set) and per container
  (`docker stats --no-stream`). Option 2: the service processes' working set
  (`Get-Process -Id <pid>`, both services).

**Setup and update steps** (S11): count user-visible steps (one command, one
installer, one setting each) from a Windows install with the NVIDIA driver to
"ready before sign-in", and for moving both services to a new version. Keep the
step lists locally; they feed the T15.1 install guide.

### T7.4 result table (to fill in)

One table for both options; "Pass" uses the suggested thresholds.

| M1 heading | Suggested threshold (not final) | Option 1: Docker engine in WSL | Option 2: Windows services | Notes |
|---|---|---|---|---|
| 1. Ready after cold boot / WoL, no sign-in | ~120 s | | | S1, S2: worst of 3, median |
| 2. Ready after resume from sleep | ~30 s | | | S3 |
| 3. Not interrupted by sign-in / sign-out | no failed request | | | S4-S6 |
| 4. GPU, no CPU fallback (8 GB VRAM, both) | whisper `cuda`; fits | | | S7; tts-svc device |
| 5. Listens on 127.0.0.1 only | yes | | | S8 |
| Warm recognition latency p50 / p95 (20 samples × 5) | - | | | S9; p95 difference in % |
| WER / exact sentences | - | | | S9 |
| Idle RAM / VRAM | - | | | S10 |
| Setup / update steps | - | | | S11 |
| Reuses the existing Docker images | - | | | S12 |
| Suggested leaning (M1) | both pass and p95 within ~15 % → the option that keeps the existing images | | | |

Per-sample sheet (local): `file | option | rep | http | time_total | processing_ms | text | normalized | errors (S/D/I)`.

## T8.1 - Set: 30 commands

Thirty daily commands, each spoken twice (T8.2). Device and room names are
placeholders. **Real names are not written into this repo or the vault: the
placeholders are filled in with the user at the measurement site, in a local copy
of the table.** When filling, write the full spoken sentence with its natural
suffix (e.g. the accusative after a name) as the reference transcript; the
expected action does not change.

### Placeholders

| Placeholder | Kind (Home Assistant) | Requirement |
|---|---|---|
| `{ROOM_1}` | area with lights and a temperature sensor | a room the user names daily |
| `{ROOM_2}` | area with lights and a humidity sensor | different from `{ROOM_1}` |
| `{ROOM_3}` | area with lights | different from the two above |
| `{LIGHT_1}` | light (`light`) | named on its own; preferably a name without "ışık" / "lamba" (otherwise `light-on` matches first, which is still a correct action) |
| `{PLUG_1}` | smart plug (`switch` with `device_class: outlet`) | not a deny-name device (no "kapı", "kombi", ...) |
| `{TV_1}` | TV (`media_player`) | |
| `{AC_1}` | air conditioner (`climate`) | |

### Commands

Expected action: a tier-0 rule id from `router.yaml`, or "model" with the tool
or service the model should call. "→ fallback" means a tier-0 rule matches the
words but cannot carry it out (wrong domain, no permission row) and hands the
request to the model, as `direct.on_tool_error: fallback` says.

| # | Command | Expected action | Device names |
|---|---|---|---|
| 1 | {ROOM_1} ışığını aç | tier 0 `light-on` | ROOM_1 |
| 2 | {ROOM_1} ışığını kapat | tier 0 `light-off` | ROOM_1 |
| 3 | {ROOM_2} lambasını yak | tier 0 `light-on` | ROOM_2 |
| 4 | {ROOM_3} ışıklarını söndür | tier 0 `light-off` | ROOM_3 |
| 5 | {LIGHT_1} aç | tier 0 `device-on` | LIGHT_1 |
| 6 | {LIGHT_1} kapat | tier 0 `device-off` | LIGHT_1 |
| 7 | {ROOM_1} ışığını yüzde kırk yap | tier 0 `light-level` | ROOM_1 |
| 8 | {ROOM_2} ışığının parlaklığını yüzde yetmişe ayarla | tier 0 `light-level` | ROOM_2 |
| 9 | {PLUG_1} aç | tier 0 `device-on` | PLUG_1 |
| 10 | {PLUG_1} kapat | tier 0 `device-off` | PLUG_1 |
| 11 | {ROOM_1} kaç derece | tier 0 `temperature-place` | ROOM_1 |
| 12 | evde sıcaklık kaç | tier 0 `temperature-home` | - |
| 13 | {ROOM_2} nemi ne kadar | tier 0 `humidity-place` | ROOM_2 |
| 14 | hava nasıl | tier 0 `weather-now` | - |
| 15 | yarın yağmur yağacak mı | tier 0 `weather-rain-tomorrow` | - |
| 16 | bilgisayarı aç | tier 0 `pc-wake` (wakes the PC if it is off) | - |
| 17 | bilgisayarı uyut | tier 0 `pc-sleep` (power: asks every time) | - |
| 18 | ekranı kilitle | tier 0 `pc-lock` | - |
| 19 | Steam'i aç | tier 0 `pc-open` if Steam has a permission row; else `device-on` → fallback → model (`shadow-pc` `pc_open_app`) | - |
| 20 | {TV_1} aç | `device-on` → fallback → model (`home-assistant` `intent__HassTurnOn`, media player) | TV_1 |
| 21 | {TV_1} sesini kıs | model (`home-assistant`, media player volume) | TV_1 |
| 22 | {AC_1} yirmi iki dereceye ayarla | model (`home-assistant`, climate temperature) | AC_1 |
| 23 | {AC_1} kapat | `device-off` → fallback → model (`home-assistant` `intent__HassTurnOff`, climate) | AC_1 |
| 24 | {ROOM_1} ışığını yüzde on azalt | model (`light__HassLightSet`; relative verbs are not tier 0) | ROOM_1 |
| 25 | tüm ışıkları kapat | model (`tüm` is a name stop word; `intent__HassTurnOff`) | - |
| 26 | {ROOM_1} ve {ROOM_2} ışıklarını kapat | model (`ve` is a name stop word; two `intent__HassTurnOff` calls) | ROOM_1, ROOM_2 |
| 27 | {ROOM_3} ışığı açık mı | model (question; `homeassistant__GetLiveContext`) | ROOM_3 |
| 28 | alışveriş listesine süt ekle | model (`home-assistant` `todo__HassListAddItem`) | - |
| 29 | on dakikalık zamanlayıcı kur | model (`home-assistant` timer intent) | - |
| 30 | YouTube'da lofi müzik aç | model (`shadow-pc` `pc_youtube`) | - |

Totals: 19 tier 0 (18 always, #19 only with a permission row), 11 to the model
(#20 and #23 via a tier-0 fallback); 19 commands name a device or room, with 20
device-name occurrences per pass (40 per recognizer over the two passes).

Accepted variants (as in T7): #7 `yüzde 40`, `%40` → `yüzde kırk`; #8 `yüzde 70e`,
`%70e` → `yüzde yetmişe`; #22 `22 dereceye` → `yirmi iki dereceye`; #24
`yüzde 10`, `%10` → `yüzde on`; #29 `10 dakikalık` → `on dakikalık`; #30
`lo fi` → `lofi`; and the spoken-form variants of each device name written into
the local table when filling it in (e.g. a known alias).

## T8 - Measurement steps

### Recognizer harness: a debug-only test screen (option A)

**Decided 2026-12-12: A; built as described in "Using the test screen" below.** The
background of the decision: the Android app had no `SpeechRecognizer` client (it has one since T97.1);
speech-to-text ran only on the Core (whisper), and the app's `ShadowRecognitionService`
(`android/app/src/main/java/app/shadowassistant/android/assist/AssistServices.kt`)
refuses every recognition request. T8.2 therefore needed a way to run the
Android recognizer:

- **A (suggested): a small debug-only test screen** in the Android app using
  `SpeechRecognizer.createSpeechRecognizer` with
  `RecognizerIntent.EXTRA_LANGUAGE = "tr-TR"`, logging the timestamps of
  `onEndOfSpeech` and `onResults`. (The first draft also sent the top result to the
  Core as a typed turn; the built screen does **not**: the user pastes the text into
  Shadow, see below.) For the offline run, `EXTRA_PREFER_OFFLINE = true` (or the
  on-device recognizer, API 31+).
- **B (no code): Gboard voice typing** into Shadow's text box, then send. Close
  to the system recognizer but not the same API path; latency can only be timed
  from a screen recording. Results would be marked "approximate".

### Using the test screen

Code: `android/app/src/debug/` (`t8/RecognizerTestActivity.kt`, `t8/RecognizerLog.kt`).
It exists **only in debug builds**; a release APK has neither the screen nor its
manifest entries. The recognized text is shown and stored on the phone only: it is
not sent to the assistant and runs no action. (With online recognition the *audio*
goes to the chosen recognition service's provider, e.g. Google, as with any app that
uses it.)

1. **Install** a debug build ([`android/README.md`](../android/README.md), "Build" and
   "Install"). It is a separate app, "Shadow Debug", with its own package name: the
   release app stays installed and keeps its token and settings. The test screen needs
   no token and no connection to the Core; do not make "Shadow Debug" the default
   assistant.
2. **Fill in the placeholders outside the app.** Copy the table of T8.1 to a file in
   `<measure-dir>` (not in the repo), write the real names and reference sentences
   there and read the commands from it. The screen shows only the command number
   and the pass, and holds no names.
3. Open the second launcher icon, **"Shadow T8 testi"**; allow the microphone at
   the first "Dinle", then tap "Dinle" again.
4. **Tanıyıcı**: keep one choice for the whole measurement. The list leaves out Shadow's
   own services (release and debug; they refuse every request) and puts Google's services first; "Cihaz
   üstü (sistem)" is the on-device recognizer and appears only if the phone has one.
   If the first choice only gives errors, try the next; once one works, tap "Kayıtları
   sil" and **Başa dön**, so the trial rows do not count.
5. Per utterance: check "Komut N · Tur P", tap **Dinle**, speak after "Konuşun" appears.
   The screen shows the text, the other candidates and the latency, or the error
   code, and below it "İnternet var" or "İnternet yok" (the row's `online` value). **Sonraki** goes to the next command (after #30 to pass 2). The screen remembers
   the position, the recognizer and the offline box when the app is closed, so check the
   line "Komut N · Tur P", the recognizer and the box before going on; **Başa dön** goes
   to command 1, pass 1 and changes only the position.
   Speaking a command again adds another row. Suggested: **the first row that is not
   `cancelled`** counts, also when it is `empty` or `error`.
6. For the action part: **Metni kopyala** (puts the text on the phone's clipboard), then paste the text into Shadow (the release app) and send it
   as a text turn, exactly as recognized. This can also be done afterwards from the
   exported file.
7. **Offline record**: airplane mode on, Wi-Fi off, VPN (e.g. Tailscale) off; tick
   "Çevrimdışı tanımayı tercih et" (or choose "Cihaz üstü (sistem)"), tap **Başa dön** and
   speak #1-#10. Check that the first result says "İnternet yok" (`online` = `no` in the
   file). These rows have the same `command` and
   `pass` as the online pass 1; tell them apart by `prefer_offline`, `online` and
   `recognizer`, and apply the first-row rule to each run separately.
8. **Get the results**: "Kayıtları dosyaya aktar" opens the system file dialog; choose a
   folder on the phone (e.g. Downloads) and copy `t8-android.tsv` over USB to
   `<measure-dir>/t8/`. It can hold real names: not into the repo or the vault.
9. When T8.4 is decided, tap "Kayıtları sil" and delete the exported file too.
   Uninstalling "Shadow Debug" also deletes the stored rows, so export first.

Columns of the file (tab-separated, one row per utterance): `at` (UTC) | `command` |
`pass` | `recognizer` (`on-device` or the service) | `prefer_offline` | `online` (the
phone had a working connection at the start) | `outcome` (`result`,
`empty` = the recognizer answered without a text, `error`, `cancelled`) |
`error` (code and name) | `text` | `alternatives` | `end_of_speech_ms` | `finished_ms`
(both after the start of listening) | `latency_ms`. `latency_ms` is filled only for `result`,
and stays empty there too when the recognizer reported no end of speech; count those utterances separately.
Cancelling, or leaving the screen while it listens, also adds a row. The other columns
of the local sheet below (`normalized`, `exact`, device names, `tier`, `tools`, action)
are filled in by hand.

### Preparation

1. With the user, fill the placeholders in a local copy of the table (real names,
   reference sentences with suffixes, accepted variants for aliases).
2. Check that each named device exists in Home Assistant under that name (or
   alias) and that `{PLUG_1}` is an outlet switch. Note whether Steam has a PC
   permission row (#19).
3. The Core and Home Assistant reachable from the phone; the PC on for #17-#19
   and #30, off for #16 (one of the two passes is enough to wake it).
4. Safety: decline the confirmation card of power commands (#17) and of anything
   unexpected. A declined card counts as a correct action if it shows the
   expected tool and target. Lights and the plug may really switch (choose a
   plug whose load is harmless to toggle).

### Procedure

- **Two utterances per command**: pass 1 speaks #1-#30 in order, pass 2 speaks
  them again (not back to back with pass 1), 60 utterances in total. Normal
  pace, phone at the usual distance, the usual room noise.
- **Whisper comparison (same utterances)**: a second recorder (a second phone or
  the PC microphone) records each utterance at the same time as WAV
  `t8-NN-a.wav` (pass 1) / `t8-NN-b.wav` (pass 2), 16 kHz mono, in
  `<measure-dir>/t8/`. Afterwards each file goes to
  `POST http://127.0.0.1:8701/transcribe?language=tr`; the transcript is typed (or
  pasted) into Shadow as a text turn so its action is recorded the same way. If a
  second recorder is not possible, a separate pass through Shadow's own voice
  input (whisper path) is the fallback; mark it "not the same utterance".
- **Offline (extra record)**: airplane mode with Wi-Fi off, the tr-TR offline pack
  installed (note whether it was), `EXTRA_PREFER_OFFLINE` / on-device recognizer;
  speak #1-#10 once. Record whether recognition works at all and the
  transcripts; actions are not measured offline (the Core is not reachable).

### What is recorded per utterance (local sheet)

`# | pass | recognizer (android / whisper) | text | normalized | exact | device names correct (n/m) | latency ms | tier | tools | action correct | note`

- **Correct action**: from the Core's usage record
  (`<SHADOW_DATA_DIR>/usage/YYYY-MM-DD.jsonl`, fields `tier`, `tools`, `outcome`;
  [04 §Usage records](04-router.md#usage-records)), the conversation log and the
  device state in Home Assistant. Tier-0 match = a `tier: 0` line with the
  expected rule's tool (the usage record has no rule id; the tool and the reply
  identify the rule). Model path = the expected tool called on the expected
  target, or the expected answer for questions. A fallback line followed by the
  correct model action counts as correct.
- **Device names**: per device-name occurrence (commands #1-#11, #13, #20-#24,
  #26 (two names), #27: 20 occurrences per pass, 40 per recognizer). Correct when the
  normalized transcript holds the name in its reference spoken form or an
  accepted variant.
- **Latency**: Android: `onEndOfSpeech` → `onResults` (harness A); whisper:
  `processing_ms` plus the client request time for the WAV (informational, the
  whisper path also includes the upload in real use). p50, p95 and the share of
  utterances under ~1.5 s.

### T8.3 result table (to fill in)

| M2 heading | Suggested threshold (not final) | Android `SpeechRecognizer` (tr-TR) | whisper (same utterances) | Notes |
|---|---|---|---|---|
| Correct action (tier-0 match or the Core's correct action), 60 utterances | ~90 % | | | per pass too |
| Device names written correctly, 40 occurrences | ~85 % | | | |
| Result time p50 / p95; share under threshold | ~1.5 s | | | Android: end of speech → result |
| WER / exact sentences (informational) | - | | | |
| Offline recognition works (extra record) | yes / no | | - | #1-#10, offline pack installed? |
| Harness used | - | A / B | - | B = approximate |

If the decision is negative (M2): with the PC off, the phone keeps typed
commands only (the behaviour before T97.1); T40.1 is cancelled and T40.2 reconsidered
(T8.4).

## Decisions for the user (kullanıcı kararı gerekebilir)

1. **T8 harness** (before T8.2): A (debug test screen, small code task) or B
   (Gboard voice typing, no code, approximate). **Decided 2026-12-12: A.**
2. **M1 condition 4 for TTS** (T7.5): tts-svc runs on the CPU by design today
   (Piper, ~85-300 ms for a short reply per its README). Suggested reading:
   condition 4 applies to whisper; TTS on the CPU is accepted unless the user
   wants a GPU voice. Either way the measurement records tts-svc's device.
   **Decided 2026-12-12: as suggested** (condition 4 for whisper only).
3. **Real names** for the T8 placeholders, filled in at the measurement site.

## Before the measurement (not verified here)

- The Windows event ids above (Kernel-General 12, Power-Troubleshooter 1) are the
  usual ones; check them on the PC before relying on them.
- `pc_open_app`, `pc_youtube`, the todo and timer tool names are the expected
  model calls; the measurement records the tool actually used.
