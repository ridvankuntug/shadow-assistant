# 05 - Running Shadow Assistant at home

How to run the pieces on a Windows PC: the speech services (in the PC service or in Docker), the Core
as a scheduled task in your own session, and an encrypted daily backup of the
Core's data folder to Google Drive. One piece runs on the always-on Linux box: the
Wake-on-LAN endpoint (section 5).

> **v0.2 (current setup):** the Core runs on the always-on Linux box (section 7)
> and serves the UI; its data is backed up there to Google Drive (section 7,
> "Backups on the Pi"). On the PC only the agent service `ShadowAgent` and the
> tray `ShadowTray` run (section 8), updated by `update-pc.ps1`. Since 2026-12-26 the
> service also runs the speech services, without Docker (section 8, "Speech services
> without Docker"); the containers of section 2 are the alternative. wake-svc listens
> on loopback only and is called by the Core (section 5, "Current setup").
> Section 3 (Core on the PC) and the PC backup in section 4 describe the v0.1
> setup and are kept for history; the PC backup task is disabled (T19.4).
> Section headings keep their v0.1 names because other documents link to them.

Steps you have to do or approve yourself are marked **[USER ACTION]**. Nothing
in this repo registers tasks, creates rclone remotes or starts containers on
its own.

| Piece | Runs as | Files |
| --- | --- | --- |
| whisper-svc, tts-svc (current) | Children of the PC agent service, ports on 127.0.0.1 only, no sign-in needed (section 8) | `deploy/windows/install-speech.ps1` |
| whisper-svc, tts-svc (alternative) | Docker containers, ports on 127.0.0.1 only (section 2) | `deploy/docker-compose.yml` |
| Core (v0.1, history; now on the Linux box) | Tray app started by a scheduled task at sign-in, your user, not elevated | `deploy/windows/` |
| Backup (v0.1 PC backup, task disabled; now on the Linux box, section 7) | Script (optionally a daily scheduled task), your user | `deploy/backup/` |
| wake-svc | systemd unit on the always-on Linux box, throw-away user (`DynamicUser`), loopback only, called by the Core (T65) | `deploy/linux/` |
| Core on the Pi (current, docs/13) | systemd unit, the account that owns the Claude login (section 7) | `deploy/linux/` |
| PC agent service (current, docs/13) | Windows service `ShadowAgent`, account `NT AUTHORITY\LocalService` with the service SID `NT SERVICE\ShadowAgent`, no sign-in needed (section 8) | `deploy/windows/agent/`, `deploy/windows/install-agent.ps1` |

## 1. Prerequisites

- Windows 10 1803+ / Windows 11 (`tar.exe` and Task Scheduler are built in).
- Node.js 22+ (`node --version`).
- .NET 10 SDK to build the tray app (`dotnet --list-sdks`); running it needs
  the .NET 10 Desktop Runtime and ASP.NET Core Runtime, which the SDK includes.
- Only for the speech services in Docker (section 2): Docker Desktop with the WSL 2 backend; for whisper-svc on the GPU, an NVIDIA
  driver with WSL CUDA support (`docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi` must work).
- Claude Code installed and signed in as the same Windows user that will run
  the Core (`claude` works in a normal terminal).
- For backups: rclone (`winget install Rclone.Rclone`) and a Google account.
- **[USER ACTION]** Copy `.env.example` to `.env` in the repo root and fill it
  in (device tokens, Home Assistant, `SHADOW_VAULT_DIR` / `SHADOW_DATA_DIR`).
- **[USER ACTION]** Build the Core once:

  ```powershell
  cd core
  npm ci
  npm run build
  ```

## 2. Speech services (Docker Compose)

The alternative to running them in the PC service (section 8, ["Speech services without
Docker"](#speech-services-without-docker-t953)), which also works before a sign-in.

From `deploy/`:

```powershell
docker compose --env-file ../.env up -d --build   # first time: builds images, downloads models
docker compose --env-file ../.env ps              # both should become "healthy"
docker compose --env-file ../.env down            # stop; model/voice volumes are kept
```

- The first start downloads the Whisper model (~3 GB, volume `whisper-models`)
  and the Piper voice (~63 MB, volume `tts-voices`). Later starts take about
  15-20 s until both `/health` endpoints answer.
- whisper-svc `large-v3` (float16) uses about 4 GB of GPU memory while running.
- By default the containers do not come back after a reboot. To make them
  start with Docker Desktop, set `SHADOW_RESTART=unless-stopped` in `.env` and
  run `up -d` once. **[USER ACTION]** decide whether you want this.
- Quick check:

  ```powershell
  curl.exe -s http://127.0.0.1:8701/health
  curl.exe -s http://127.0.0.1:8702/health
  ```

### Voices

tts-svc offers `tr_TR-dfki-medium` (default, CC BY-NC-SA 4.0: non-commercial
use only), `tr_TR-fahrettin-medium` and `tr_TR-fettah-medium` (both CC0), and the
five female Supertonic 3 voices `tr_TR-f1-supertonic` … `tr_TR-f5-supertonic`
(OpenRAIL-M). The others are downloaded into the `tts-voices` volume on first use
(~63 MB per Piper voice, ~400 MB once for all Supertonic voices).
The first request for a new Piper voice may answer `tts_unavailable` while it
downloads (`TTS_VOICE_LOAD_WAIT_S`, default 20 s); a Supertonic voice answers so
until its model is there (minutes), so fetch it first. To fetch them ahead of time,
from `deploy/`:

```powershell
docker compose run --rm tts-svc python -m tts_svc.voices tr_TR-fahrettin-medium tr_TR-fettah-medium
docker compose run --rm tts-svc python -m tts_svc.voices tr_TR-f2-supertonic   # model of all Supertonic voices
```

`TTS_SUPERTONIC_THREADS` (default 4) sets the CPU threads of the Supertonic model.

The choice is per device in the UI (Ayarlar → Ses, "Dene" plays a sample), as are
"Konuşma hızı" and, for Supertonic voices, "Kalite".
Licences are listed in `THIRD_PARTY_NOTICES.md`.

### Pronunciation

`pronunciations.yaml` in the repo root maps written words to how they should be
spoken (e.g. `Shadow: Şadov`). The Core applies it only to text sent to
tts-svc, never to what is shown. Matching is whole word and case-insensitive,
and a suffix after an apostrophe is kept. Edit the file and restart the Core.

### Idle GPU release (whisper-svc)

After `WHISPER_IDLE_UNLOAD_MIN` minutes (default 10) without transcription
requests, whisper-svc unloads its model and returns ~90 % of its VRAM (only the
CUDA context, ~60-90 MiB, stays; measured with the small model). The first
voice command afterwards reloads the model and waits for it (a few seconds).
Meanwhile `/health` answers `200 {"status":"idle",...}`, so the service still
counts as up (Core detail `idle`, tray "hazır (boşta, model kaldırıldı)", UI
hint). `0` keeps the model loaded. After a failed reload `/health` returns
`503 error`; the next request tries again.

### Oyun modu (tray)

Tray menu → *Oyun modunu aç* stops the whisper-svc and tts-svc containers (the item then
reads *Oyun modunu kapat*)
(`docker compose --env-file ..\.env stop whisper-svc tts-svc` in `deploy\`) to free
the GPU, CPU and memory; unchecking runs
`docker compose --env-file ..\.env up -d whisper-svc tts-svc`.
While on, the tray icon shows a pause mark, the tooltip starts with
"(oyun modu)", and both services read "oyun modu" instead of turning the icon
yellow. The setting survives restarts
(`%LOCALAPPDATA%\ShadowAssistant\tray-state.json`); a tray started with game
mode on says so (balloon) and stops them again. When the PC service runs the speech
services itself (section 8, "Speech services without Docker"), the service closes and
starts them; turning game mode on then only stops containers that still run (tried again for a
few minutes; if they stay, a balloon and a notification say so). If a docker command
fails, the check does not move (see `core.log`), and the next *aç* or *kapat* runs
docker again, also after the tray restarted in the middle of the command. *Konuşma
servisleri → Başlat* starts the services and so ends game mode. Shadow can switch it too (T91,
docs/11): "oyun modunu aç / kapat" by voice or typing, and the "Oyun modunu
kapat" button on the web and phone while it is on; this needs the new tray and
PC service. The web UI disables the mic
with a note while whisper-svc is down; typing still works. Replies are text only,
except on the phone, which reads them with Android's own voice.

### Redeploy after this change

From `deploy/`: `docker compose --env-file ../.env up -d --build tts-svc whisper-svc`
(rebuilds both images). Then rebuild the Core (`core/dist`) and restart it,
rebuild `ui`, and re-publish the tray app.

## 3. Core: tray app started by a scheduled task

*v0.1 setup, kept for history: the Core now runs on the Linux box (section 7);
the tray on the PC is `ShadowTray` of section 8.*

### Why a task in your own session

The Core uses the Claude Agent SDK, which signs in with the Claude Code login
stored in your Windows profile. A Windows service, SYSTEM or another account
would not see that login (and would need an API key instead). So the task
runs as **you**, in your interactive session, started when you sign in, with
normal (not elevated) rights. The consequence: the Core runs only while you
are signed in. Locking the screen is fine; signing out stops it.

### What runs

The task starts the tray app installed next to the PC agent service,
`%ProgramFiles%\ShadowAssistant\current\ShadowTray.exe` (copied there from
`deploy/windows/tray/publish/` by `install-agent.ps1`, section 8; the service
talks only to a tray from there), with `--repo-root` and `--node-path`
([README](../deploy/windows/tray/README.md)). It:

- runs `node core/dist/index.js` from the repo root **directly**: no
  PowerShell or cmd.exe in between and no console window (the Core reads
  `.env`, `services.yaml`, `router.yaml` there);
- restarts the Core after a crash with exponential backoff (5 s doubling to
  5 min; the delay resets after 10 min of uptime) and gives up after 20 short
  runs in a row, so a broken setup does not loop forever;
- does not restart after a clean exit (code 0);
- writes the Core's output to `%LOCALAPPDATA%\ShadowAssistant\logs\core.log`,
  rotated at 10 MB, keeping 5 old files (`core.1.log` ...);
- allows only one instance per session (a second start says "Shadow Tray
  zaten çalışıyor" and exits);
- does not start a second Core when one started by hand already answers
  `GET /health`: it shows "Core dışarıda çalışıyor" (blue icon), watches it,
  and starts and supervises its own Core once that one has stopped answering
  for about 10 s;
- keeps the Core in a job object, so the Core ends when the tray app ends;
- shows a green / yellow / red (blue: external Core) icon in the notification
  area with a menu: status of the Core and of each service (from the Core's
  `GET /health`, with its short `detail` code such as "kapalı (timeout)"),
  **Arayüzü aç** (serves `ui/dist` at `http://localhost:8703/`, port
  `SHADOW_UI_PORT`; the browser is opened through explorer.exe so that it is
  not killed with the task's job), **Yeniden başlat / Durdur / Başlat**,
  start/stop of the speech containers (`docker compose up -d` / `down`),
  **Logları aç** and **Çıkış**.

Stopping (menu or Çıkış) is graceful: the tray sends the Core Ctrl+C, which
the Core handles like SIGINT (closes connections, flushes logs, exits 0); after
10 s it is killed. A Core started moments ago is first given up to 5 s from
its start to answer `/health` (its handler is in place by then). Ctrl+C
rather than Ctrl+Break (SIGBREAK) because it stops older Core builds cleanly
too; details in the tray README.

The task itself has no time limit, ignores a second start while running, and
has Task Scheduler's own "restart on failure" (3 times, every 5 min) as a
second line of defence for when the tray app itself fails.

Paths are not hard-coded: the repo root defaults to the first folder above
the exe that contains `core\` and `services.yaml`, `node` comes from PATH.
Override with `--repo-root`, `--node-path`, `--log-dir` or the environment
variables `SHADOW_REPO_ROOT`, `SHADOW_NODE_PATH`, `SHADOW_CORE_LOG_DIR` (real
environment only, not `.env`). The installer writes the resolved repo root
and node path into the task's arguments, so the task does not depend on
those variables later. An unknown argument is logged as a warning and
ignored.

`deploy/windows/run-core.ps1` (the PowerShell supervisor the task used before)
stays as a **manual fallback**, e.g. when the .NET runtime is missing:
`.\run-core.ps1 -DryRun`, then `.\run-core.ps1`. It shares the tray app's
single-instance lock, so the two never run a Core at the same time.

### Build the tray app

From `deploy/windows/tray/` (if `dotnet` on PATH is a runtime-only install,
call the SDK's `dotnet.exe` by its full path):

```powershell
dotnet test ShadowTray.slnx                                            # unit tests
dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish  # framework-dependent build
```

Output: `deploy/windows/tray/publish/ShadowTray.exe` (git-ignored). Stop the
tray app (menu → Çıkış) before publishing again: a running exe is locked.
This is not the copy the task starts: `install-agent.ps1` (section 8, elevated)
copies it with the service to `%ProgramFiles%\ShadowAssistant\releases\<version>\`.
A tray started from `publish` runs the Core, but the PC agent service refuses
it on its pipe.

### Install

First install the tray with the service (section 8, `install-agent.ps1`). Then,
from `deploy/windows/` in a normal (non-admin) PowerShell:

```powershell
.\install-core-task.ps1 -WhatIf      # checks the tray exe, node, core\dist and .env; shows the task, registers nothing
.\install-core-task.ps1 -StartNow    # [USER ACTION] registers \ShadowAssistant\Shadow Assistant Core and starts it
```

If the scripts are blocked by the execution policy, run them with
`powershell -ExecutionPolicy Bypass -File .\install-core-task.ps1 ...`. The task
itself starts `ShadowTray.exe` directly; PowerShell is not involved at sign-in.

Options: `-TrayPath`, `-NodePath`, `-RepoRoot`, `-LogDir`, `-LogonDelaySeconds`
(default 30), `-Force` (replace an existing task). Re-run with `-Force` after
moving the repo or changing Node.js.

The installer also creates a **Shadow Assistant** shortcut in your Start menu
(skip with `-NoShortcut`). It starts the task, so after **Çıkış** you can bring
the tray app back without signing out; a click while it already runs does
nothing. `.\install-core-task.ps1 -ShortcutOnly` adds just the shortcut to an
existing task; the uninstaller removes it.

**Switching from the earlier run-core.ps1 task:** `-Force` replaces the task
definition but not a running instance. Run `.\uninstall-core-task.ps1` first
(stops the old task and its Core), then publish and install as above.

Check it: the tray icon, `Get-ScheduledTask -TaskPath \ShadowAssistant\` and
`Get-Content $env:LOCALAPPDATA\ShadowAssistant\logs\core.log -Tail 50 -Wait`.

### Uninstall

```powershell
.\uninstall-core-task.ps1 -WhatIf
.\uninstall-core-task.ps1            # [USER ACTION] stops and removes the task, a tray app started from this repo and a leftover Core process
```

Logs are kept; delete `%LOCALAPPDATA%\ShadowAssistant\logs` by hand if wanted.

### Data folder

Everything the Core keeps (conversations, memory, notifications, sessions,
usage, the backup status) lives in one data folder. One rule decides where;
the Core defines it (`resolveDataDir` in `core/src/config.ts`) and the backup
script mirrors it (`Resolve-ShadowDataDir` in
`deploy/backup/backup-common.ps1`), so `backup\status.json` is written where
the Core reads it. Change the code on both sides and this section together.

1. `SHADOW_DATA_DIR`, if not blank: an absolute path is used as written; a
   relative one is resolved against the repo root.
2. Else `<SHADOW_VAULT_DIR>\.shadow-assistant`, if `SHADOW_VAULT_DIR` names an
   existing folder when the Core starts.
3. Else `<repo root>\.shadow-assistant`.

Details:

- A variable set in the real environment wins over `.env`, even when it is
  blank (blank then means "not set", and `.env` is not read for it). Values
  are trimmed. `SHADOW_ENV_FILE` picks another `.env`; a relative one is
  resolved against the repo root. If it names a missing file, the backup
  scripts stop with an error instead of falling back to the default folder.
- Relative paths are resolved against the repo root, never the caller's
  working directory. The Core resolves a relative `SHADOW_VAULT_DIR` against
  its working directory, which the tray and `run-core.ps1` set to the repo
  root; started elsewhere (e.g. `npm start` in `core\`), it logs a warning.
  Prefer absolute paths.
- No expansion: `~` and `%USERPROFILE%` are taken literally (a relative path
  under the repo root). A trailing `\` changes nothing. Avoid `\data`
  (root-relative) and `D:data` (drive-relative): their folder depends on the
  process's current drive and folder, so both sides log a warning.
- Write Windows paths unquoted or in single quotes in `.env`: in double quotes
  Node turns `\n` into a line break (`"C:\new"`).
- Both sides decide when they run: the Core at startup, the backup at each
  run. Changing the folder needs a Core restart, and moving the data there is
  up to you.

Checking it: the Core logs `data folder: <path> (from ...)` at startup
(`core.log`), and every backup run logs `data folder: <path> (from ...);
status file: ...` first (`backup.log`, also printed with `-WhatIf`). The two
paths must match. When the status file is missing, the Core logs its path once
(`backup producer: no status file at ...`): either backups are not set up or
the two sides disagree. `backup-data.ps1 -DataDir` overrides the rule; the Core
then does not see that run's status.

### Optional Core settings: sessions, memory, notifications, rehearsal

All optional, set in `.env` (defaults in `.env.example`; details in
[07-speed.md](07-speed.md) and [06-memory.md](06-memory.md)):

- Sessions: `CORE_AGENT_PERSISTENT` (one long-lived model session per device),
  `CORE_AGENT_PREWARM`, `CORE_AGENT_IDLE_MIN` (each open session holds about
  250 MB), `CORE_TURN_TIMEOUT_MS`, `CORE_CONTINUITY_MIN`.
- `CORE_AGENT_SKIP_TURN_SUMMARY=1` is opt-in and relies on an undocumented
  Claude Code CLI variable: an SDK update may silently stop it working. Leave
  it off unless you measured a gain.
- Memory: `CORE_MEMORY` (`off` disables it completely), `CORE_MEMORY_MODEL`,
  `CORE_MEMORY_IDLE_MIN`, `CORE_MEMORY_EVERY_TURNS`, `CORE_MEMORY_MAX_RUNS_DAY`,
  `CORE_COMPACT_AT_TOKENS`.
- Usage ([04-router.md](04-router.md)): `CORE_DAILY_BUDGET_USD` (default off):
  near this estimated cost per day, tier-3 requests run on tier 2;
  `CORE_LIMIT_RETRY` (default on): a request at the usage limit is tried once
  more, read only, after the reset.
- `CORE_WAKE_CHECK` is gone (docs/20); a line with it in `core.env` does nothing.
- `CORE_PC_LEARNING` (default off): learn phrasings that open an app, a game or a site
  on the PC (docs/11 T37). Leave it off until the gate T37.0 there is met.
- Notifications: `CORE_QUIET_HOURS` (default `00:00-09:00`, `off` disables):
  urgent notifications are shown but not spoken in this window (docs/09).
- `CORE_DEV_DEVICES` (default unset = no device): comma-separated device names
  that may add or remove learned rules in the "Geliştirme" tab (docs/08) **and**
  switch the scheduled jobs and set their times in the settings (docs/19) **and**
  send health data and switch or delete its types (docs/21; the phone must be listed). The
  jobs themselves have no setting in `.env`: all are off until such a device
  switches one on; the choice is kept in `<data folder>/jobs/jobs.json`. A listed
  device can make the names of open doors and lights appear on every device.
- Rehearsal: `CORE_REHEARSAL` (default off; T11.5, docs/13): on = the
  notification producers are not started and no urgent notification is
  spoken (one startup warn line says so); the inbox still works. The Claude
  login check (T20, "Claude login") still runs. An invalid
  value stops the Core.
- `SHADOW_PRONUNCIATIONS_FILE`: alternative pronunciation lexicon.
- Weather (T43.2, [16-current-info.md](16-current-info.md)):
  `HA_WEATHER_ENTITY=weather.<id>`, the Home Assistant weather entity (the
  default Met.no integration; its id is in HA under Settings → Entities). With
  `HA_URL` and `HA_CORE_TOKEN` set, the assistant gets the read-only `weather`
  tool (outdoor weather and forecast for the home's location, no confirmation).
  Empty = the tool is off and the startup log has one info line
  (`shadow-weather off: HA_WEATHER_ENTITY not set`); a value that is not
  `weather.<a-z0-9_>` turns it off with one warning. Not a secret: on the Pi it
  goes into `/etc/shadow-assistant/core.env` (section 7), followed by a Core
  restart.

Data lives in the data folder (see "Data folder" above):
`sessions/devices.json`, `memory/brief.md`, `memory/notes/*.md` (the lessons
of T5 included, `memory/notes/dersler.md`), `memory/index.json`,
`memory/state.json`, `memory/forget-pending.json`. All of it is inside the
encrypted backup (on the Pi: section 7, "Backups on the Pi"; the PC backup of
section 4 is disabled); nothing extra to configure.

View or delete memory in the UI (Ayarlar → Hafıza), or by voice/text: "neyi
hatırlıyorsun" lists it, "bunu unut" deletes an entry, "not al" / "bunu
hatırla" stores one at once. A mistake the user corrects ("bunu bir daha
yapma") is stored as a lesson that only makes the assistant more careful
(shown under "Dersler"; docs/06 §Behaviour lessons).

Redeploy: `npm run build` in `core/` (rebuilds `core/dist`), restart the Core
(tray → Yeniden başlat), then rebuild `ui`.

## 4. Backups

*v0.1 PC backup, kept for history: the scheduled task is disabled (T19.4); the
Core's data is backed up on the Linux box (section 7, "Backups on the Pi").*

`deploy/backup/backup-data.ps1` packs the Core's data folder (resolved by the
Core's rule, section 3 "Data folder": conversation logs, memory, usage
records, ...) into
`shadow-assistant-data-YYYYMMDD-HHMMSS.tar.gz`, uploads it to an rclone
**crypt** remote on top of a Google Drive remote, and prunes:

- on Drive: archives older than 60 days (`SHADOW_BACKUP_REMOTE_DAYS`, 0 = keep all);
- locally (`%LOCALAPPDATA%\ShadowAssistant\backups`): all but the newest 3
  (`SHADOW_BACKUP_LOCAL_KEEP`).

File contents **and** file names are encrypted on Drive. The Drive remote uses
the `drive.file` scope, so rclone can only see files it created itself, not the
rest of your Drive. Log: `%LOCALAPPDATA%\ShadowAssistant\logs\backup.log`.

Status: each run also writes `<data folder>\backup\status.json` (atomically,
at start and at the end): `result` (`running` / `ok` / `failed`), the failed
`stage` (`setup` / `archive` / `upload` / `prune`), `lastSuccessAt` and the
run's timestamps (UTC). The Core reads this file to raise "backup failed" and
"no backup" notifications; no file means backups are not set up, so no
notification. It holds no error text (that is in `backup.log`), is not written
under `-WhatIf` or when the data folder is missing, and is left out of the
archive, so a restore never brings back an old status.

All settings (parameter, else environment variable, else `.env`, else
default) are listed in `.env.example` under "Backups" and in
`Get-Help .\backup-data.ps1 -Full`. rclone is found on PATH, else in the winget
install folder, else set `SHADOW_BACKUP_RCLONE_PATH`.

### Where the crypt passwords live

The crypt remote is **not** stored in `rclone.conf`. The scripts define it for
their own process only, through rclone's environment-variable config
(`RCLONE_CONFIG_SHADOWCRYPT_*`), from `SHADOW_BACKUP_CRYPT_PASSWORD` and
`SHADOW_BACKUP_CRYPT_SALT`, and remove those variables again when they finish.
`rclone.conf` then holds only the Drive OAuth token.

Reason: rclone.conf keeps passwords "obscured", which is a reversible encoding,
not encryption, in a well-known file that every rclone command and tool reads.
Keeping the two secrets only in `.env` (git-ignored, already holding the other
secrets) or in your user environment keeps them in one place you control. The
scripts pass them to rclone over stdin, never on a command line, and never
write them to the log.

If `SHADOW_BACKUP_CRYPT_PASSWORD` is empty and `rclone.conf` already contains a
crypt remote named `shadowcrypt` (`SHADOW_BACKUP_CRYPT_REMOTE`), that one is
used as-is.

> **Warning.** Without the exact two passwords the backups cannot be
> decrypted by anyone, including you. There is no recovery. Store both in your
> password manager before the first backup.

### One-time setup

1. **[USER ACTION]** Create the Drive remote (opens a browser for Google sign-in):

   ```powershell
   rclone config create gdrive drive scope=drive.file
   rclone lsd gdrive:            # must work without errors
   ```

   Optional but recommended: create your own Google OAuth client ID (rclone
   docs, "Making your own client_id") and add `client_id=... client_secret=...`
   to the command; the shared rclone client ID is rate-limited.
   Another remote name works too: set `SHADOW_BACKUP_DRIVE_REMOTE`.

2. **[USER ACTION]** Generate two random secrets and store them in your
   password manager:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

3. **[USER ACTION]** Put them into `.env`:

   ```
   SHADOW_BACKUP_CRYPT_PASSWORD=<first value>
   SHADOW_BACKUP_CRYPT_SALT=<second value>
   ```

4. Test and run once, from `deploy/backup/`:

   ```powershell
   .\backup-data.ps1 -WhatIf     # checks rclone and the remotes, writes nothing
   .\backup-data.ps1             # [USER ACTION] first real backup
   .\restore-data.ps1 -List      # the archive name, decrypted
   ```

   On Drive you will see a folder `shadow-assistant-backup` containing files
   with random-looking names.

5. Optional: **[USER ACTION]** schedule it daily (your user, not elevated;
   runs at the next opportunity if the PC was off):

   ```powershell
   .\install-backup-task.ps1 -At 03:30 -WhatIf
   .\install-backup-task.ps1 -At 03:30
   .\install-backup-task.ps1 -Uninstall     # to remove it
   ```

### Restore

```powershell
.\restore-data.ps1 -List
.\restore-data.ps1 -Destination $env:TEMP\shadow-restore                 # newest archive
.\restore-data.ps1 -Archive shadow-assistant-data-YYYYMMDD-HHMMSS.tar.gz -Destination D:\restore
```

The archive is downloaded, decrypted and unpacked into the (new or empty)
destination folder as `.shadow-assistant\`. The live data folder is never
overwritten: stop the Core, copy the files you need, start the Core again.

PC permission list (`pc/permissions.json`, `pc/permissions-focus.json`, docs/11 D3/D9): an older copy
brings back the switches as they were then, so a row switched off since that
backup can be on again. After restoring it, open "İzinler" and switch off
what should stay off. The same holds for the Pi's restore (section 7).

On a new PC: install rclone, create the Drive remote again (step 1) and set
the same two secrets (step 3) before restoring.

The Pi Core has its own backup with the same remote and passwords: section 7
"Backups on the Pi" (T19).

Without the scripts, the same remote can be defined in plain rclone:
`rclone config create shadowcrypt crypt remote=gdrive:shadow-assistant-backup password=<first> password2=<second> filename_encryption=standard directory_name_encryption=true`
(rclone obscures the values; this stores them in rclone.conf).

## 5. Wake endpoint on the always-on Linux box

`wake-svc` ([services/wake-svc](../services/wake-svc/README.md), design:
[docs/12](12-wake-and-headless-core.md) D1/D6) runs on the always-on Linux box
(systemd, e.g. a Raspberry Pi) and sends a Wake-on-LAN packet to the PC's
**one** configured MAC when the phone asks with the wake token. It is a single
Python 3.10+ file using only the standard library: nothing to install besides
`python3` (and `curl` for the checks).

> **Current setup (T65, v0.2): the phone no longer calls wake-svc.** Clients
> and the assistant ask the **Core** (the `pc_wake` tool and the client wake
> request, authenticated by the device token); the Core calls wake-svc on
> loopback (`CORE_WAKE_URL=http://127.0.0.1:8704` in `core.env`). wake-svc
> therefore listens on `127.0.0.1` only (`WAKE_BIND=127.0.0.1`) and sends the
> magic packet from the LAN address (`WAKE_SOURCE_ADDR=<box-lan-ip>`; without
> it the packet would leave from loopback and never reach the PC). There is no
> ufw rule for 8704 and no `tailscale serve` entry on 8443; the phone has no
> wake address or wake token any more. The LAN/tailnet steps below (step 7,
> "HTTPS addresses through Tailscale", "Home addresses") describe the older
> direct setup and are kept for reference. To move an existing box over:
>
> ```sh
> sudo cp -p /etc/shadow-assistant/wake-svc.env{,.bak}; sudo cp -p /etc/shadow-assistant/core.env{,.bak}
> # wake-svc.env: WAKE_BIND=127.0.0.1 and WAKE_SOURCE_ADDR=<box-lan-ip>
> # core.env:     CORE_WAKE_URL=http://127.0.0.1:8704
> sudo tailscale serve --https=8443 off
> sudo ufw delete allow from <lan-cidr> to any port 8704 proto tcp   # the rule as it was added
> sudo systemctl restart wake-svc shadow-core
> ```
>
> Undo: restore the two `.bak` files, add the ufw rule and the 8443 `serve`
> entry again, restart both services.

Rules that do not change:

- It listens on the box's **LAN address only**. It is **never** added to the
  Cloudflare tunnel or any other public route. The phone reaches it, like the
  Core, only through the box's tailnet-only HTTPS address ("HTTPS addresses
  through Tailscale" below), at home and away.
- The wake token is **separate** from every Core device token and only allows
  "send the magic packet". It lives in one root-only file and reaches the
  service through systemd `LoadCredential=`, never through the environment, a
  command line or a tracked file.
- The MAC, the addresses and the token are set only on the box. The tracked
  files (`deploy/linux/`) hold placeholders and paths only.

| Path on the box | What | Owner, mode |
| --- | --- | --- |
| `/opt/shadow-assistant/wake-svc/server.py` | The code (`services/wake-svc/wake_svc/server.py`) | `root:root 0644` (folders `0755`) |
| `/etc/systemd/system/wake-svc.service` | The unit (`deploy/linux/wake-svc.service`) | `root:root 0644` |
| `/etc/shadow-assistant/wake-svc.env` | Settings: MAC, LAN address, broadcast (from `deploy/linux/wake-svc.env.example`) | `root:root 0600` |
| `/etc/credstore/wake-svc.token` | The wake token | `root:root 0600` (folder `0700`) |

The unit runs the service as a throw-away user (`DynamicUser=yes`) with no
capabilities, a read-only system, no home and a system-call filter; only root
and the service itself can read the token. If you change any of these paths,
change them in the unit too.

Placeholders below: `<user>@<box>` is your SSH login on the box,
`<box-lan-ip>` its LAN address (the same value as `WAKE_BIND`), `<lan-cidr>`
the home LAN range.

### Install

1. **[USER ACTION]** Check that the box has Python 3.10 or newer and systemd:

   ```sh
   python3 --version
   systemctl --version | head -1
   ```

2. **[USER ACTION]** Copy the three files to a private folder in your home
   on the box (not `/tmp`, where other local users could swap them before root
   installs them). From the repo root on the PC (PowerShell or Git Bash):

   ```sh
   ssh <user>@<box> "mkdir -p -m 0700 wake-svc-install"
   scp services/wake-svc/wake_svc/server.py deploy/linux/wake-svc.service deploy/linux/wake-svc.env.example <user>@<box>:wake-svc-install/
   ```

   (Or `git pull` a clone on the box and use the same files from there.)

3. **[USER ACTION]** On the box, install the code and the unit:

   ```sh
   sudo install -d -m 0755 -o root -g root /opt/shadow-assistant /opt/shadow-assistant/wake-svc
   sudo install -m 0644 -o root -g root ~/wake-svc-install/server.py /opt/shadow-assistant/wake-svc/server.py
   sudo install -m 0644 -o root -g root ~/wake-svc-install/wake-svc.service /etc/systemd/system/wake-svc.service
   ```

4. **[USER ACTION]** Create the env file and fill it in. `WAKE_MAC` is the
   PC's **wired** adapter MAC (`Get-NetAdapter` on the PC, `MacAddress` of the
   Ethernet adapter), `WAKE_BIND` the box's LAN IPv4 address (`ip -4 addr` on
   the box), `WAKE_BROADCASTS` the LAN's broadcast address (the `brd` value in
   the same output). Give the box a fixed LAN address (a DHCP reservation in
   the router, or a static address on the box): if it changes, wake-svc can no
   longer listen.

   ```sh
   sudo install -d -m 0755 -o root -g root /etc/shadow-assistant
   sudo install -m 0600 -o root -g root ~/wake-svc-install/wake-svc.env.example /etc/shadow-assistant/wake-svc.env
   sudoedit /etc/shadow-assistant/wake-svc.env
   ```

   Do not add `WAKE_TOKEN` (refused at startup) or `WAKE_TOKEN_FILE` (it would
   bypass the credential).

5. **[USER ACTION]** Generate the wake token **on the box**. It goes straight
   into a root-only file and never appears on a command line:

   ```sh
   sudo install -d -m 0700 -o root -g root /etc/credstore
   sudo sh -c 'umask 077; python3 -I -c "import secrets; print(secrets.token_urlsafe(32))" > /etc/credstore/wake-svc.token.new && mv /etc/credstore/wake-svc.token.new /etc/credstore/wake-svc.token'
   sudo ls -l /etc/credstore/wake-svc.token      # -rw------- root root
   ```

   You need the value once, to enter it in the phone (docs/12, D2):
   `sudo cat /etc/credstore/wake-svc.token`. Copy it from the terminal into
   your password manager or straight into the phone; never paste it into
   chats, issues, files in the repo or a command line.

6. **[USER ACTION]** Remove the copies and start the service:

   ```sh
   rm -r ~/wake-svc-install
   sudo systemctl daemon-reload
   sudo systemctl enable --now wake-svc
   systemctl status wake-svc --no-pager
   ```

   A configuration error (bad MAC, short token, wildcard address, ...)
   stops it with exit code 1; `journalctl -u wake-svc -n 20` names the setting
   (never its value). A missing token file stops it before it runs, with
   `status=243/CREDENTIALS`. The unit keeps retrying every 15 s; fix the
   cause, then `sudo systemctl restart wake-svc`.

7. **[USER ACTION]** (Older direct setup only; skip with the T65 loopback
   setup above.) If a firewall is active on the box, open the port
   (default `8704/tcp`) for the LAN and the tailnet only, e.g. with ufw:

   ```sh
   sudo ufw allow from <lan-cidr> to any port 8704 proto tcp
   sudo ufw allow in on tailscale0 to any port 8704 proto tcp
   ```

### Verify

From the box and from the PC (or a browser on the phone, on the home Wi-Fi):

```sh
curl -i http://<box-lan-ip>:8704/health
# 200 {"status":"ok","service":"wake-svc","version":"0.1.0"}
curl -i -X POST http://<box-lan-ip>:8704/wake
# 401 {"error":"unauthorized"}   (no token)
```

A full wake test, on the box, with the token passed through a pipe so it is
not on a command line (if the PC is on, the packet does nothing):

```sh
sudo sh -c 'printf "Authorization: Bearer %s\n" "$(cat /etc/credstore/wake-svc.token)"' \
  | curl -i -X POST -H @- http://<box-lan-ip>:8704/wake
# 202 {"sent":true}; a second call within 10 s gives 429
journalctl -u wake-svc -n 5 --no-pager      # a "wake_sent" line, no token, no MAC
```

`202` means the packets left the box, not that the PC woke: test a real wake
with the PC shut down (docs/12, D3). Optional: `systemd-analyze security
wake-svc` rates the unit's sandbox.

### HTTPS addresses through Tailscale (recommended; required by the Android app)

Since T65 only the Core entry (443) is needed; the wake-svc entry on 8443 is
not used any more (see "Current setup" at the top of this section).

Away from home the Android app talks to the Core over `wss://` and to
wake-svc over `https://`; it has no built-in address (android/README.md,
"Network: home and away"). At home it can use plain LAN addresses instead
(see "Home addresses" below). Tailscale `serve` on
the box gives both a tailnet-only HTTPS address with a valid certificate, on
the box's one ts.net name:

| Address (tailnet only) | Proxied to | Entered in the phone as |
| --- | --- | --- |
| `https://<box>.<tailnet>.ts.net` (port 443) | the Core, `http://<pc-lan-ip>:8700` (incl. the WebSocket) | Core address `wss://<box>.<tailnet>.ts.net/ws` |
| `https://<box>.<tailnet>.ts.net:8443` | wake-svc, `http://<box-lan-ip>:8704` | wake address `https://<box>.<tailnet>.ts.net:8443` |

Costs of this path:

- The name resolves only on the tailnet, so **away** the phone needs
  Tailscale connected (at home not, if the home addresses are entered, see
  below).
- **If the box is off** (or loses the LAN), the phone cannot reach the Core
  at all, and cannot wake the PC either.
- The box's machine name and your tailnet name appear in the public
  **certificate transparency** logs.
- Every request reaches wake-svc from the box itself, so the **wrong-token
  lockout is shared by all callers**: a few wrong tokens from any tailnet
  device lock out the phone too until the lockout ends.
- The Core sees every phone connection as coming from the box's LAN address.
  That is fine: the device token still decides, the `/health` `inbox` stays
  loopback-only (the box is not loopback), and the Core never reads
  `X-Forwarded-For`.

1. **[USER ACTION]** In the Tailscale admin console, DNS page: enable
   **MagicDNS** and **HTTPS Certificates** (once per tailnet).

2. **[USER ACTION]** On the PC, let the Core accept connections from the box:
   `CORE_HOST=0.0.0.0` (or `<pc-lan-ip>`) in `.env`, and allow inbound TCP
   8700 in the Windows firewall from `<box-lan-ip>` (android/README.md, "Core
   setup"). Restart the Core.

3. **[USER ACTION]** On the box, proxy tailnet HTTPS to the Core and to
   wake-svc. Use `serve` (tailnet only), never `funnel` (public internet):

   ```sh
   sudo tailscale serve --bg --https=443 http://<pc-lan-ip>:8700
   sudo tailscale serve --bg --https=8443 http://<box-lan-ip>:8704
   tailscale serve status      # shows both https://<box>.<tailnet>.ts.net entries
   ```

   `--bg` keeps the settings across reboots. Undo:
   `sudo tailscale serve --https=443 off` and
   `sudo tailscale serve --https=8443 off`.

4. **[USER ACTION]** Check from a device on the tailnet (the first request
   may take a few seconds while the certificate is issued):

   ```sh
   curl -i https://<box>.<tailnet>.ts.net/health
   # 200 {"status":"ok","service":"core",...}   (no "inbox": the Core sees the box, not loopback)
   curl -i https://<box>.<tailnet>.ts.net:8443/health
   # 200 {"status":"ok","service":"wake-svc","version":"0.1.0"}
   ```

   While the PC is off the first answers `502` (the box is up, the Core is
   not); the app then shows "Çekirdeğe ulaşılamıyor" with the wake button.

5. **[USER ACTION]** In the phone: Core address
   `wss://<box>.<tailnet>.ts.net/ws` (connect screen), wake away address
   `https://<box>.<tailnet>.ts.net:8443` (**Adresler**).

### Home addresses (no Tailscale at home)

The app tries a **home** address first (Core: its proof that it knows the
device token, docs/22, with a 1.5 s timeout; so update the Core before the app; wake: first `POST`) and falls back to the away address above
(T21.3.3). Plain `ws://` / `http://` is accepted only to a private IPv4
address (10.0.0.0/8, 172.16.0.0/12, 192.168/16), never to a name.

1. **[USER ACTION]** Give the PC and the box fixed LAN addresses (DHCP
   reservation on the router), so the entered addresses stay valid.
2. **[USER ACTION]** The Core already listens on the LAN (step 2 above); allow
   inbound TCP 8700 in the Windows firewall from the phone's Wi-Fi subnet as
   well, not only from `<box-lan-ip>`. wake-svc listens on `<box-lan-ip>:8704`
   (section "Install").
3. **[USER ACTION]** In the phone, **Adresler**: Core home address
   `ws://<pc-lan-ip>:8700/ws`, wake home address `http://<box-lan-ip>:8704`.

On the home Wi-Fi this traffic (including the device token in `hello` and
the wake token) is not encrypted; anyone on that network can read it. Use it
only on a network you trust.

### Rotate the token

When the phone is lost, the token was shown somewhere it should not be, or
just from time to time:

```sh
sudo sh -c 'umask 077; python3 -I -c "import secrets; print(secrets.token_urlsafe(32))" > /etc/credstore/wake-svc.token.new && mv /etc/credstore/wake-svc.token.new /etc/credstore/wake-svc.token'
sudo systemctl restart wake-svc
```

The old token stops working with the restart (the service reads the token only
at start); the restart also clears the in-memory rate limits. Then enter the
new token in the phone (`sudo cat /etc/credstore/wake-svc.token`).

### Update or remove

- Update: copy the new `server.py` (step 2), install it (the second line of
  step 3), `sudo systemctl restart wake-svc`, then `rm -r ~/wake-svc-install`.
  If the unit changed, install it again and run `sudo systemctl daemon-reload`
  before the restart.
- Remove: `sudo systemctl disable --now wake-svc`, delete the four paths in
  the table above, `sudo systemctl daemon-reload`.

## 6. Troubleshooting

| Symptom | Check |
| --- | --- |
| `install-core-task.ps1`: "Access is denied" | Some managed PCs block per-user task creation. Run the installer once from an elevated PowerShell; the task still runs as you, not elevated. |
| Tray icon red, menu says "vazgeçildi" | `core.log`: a config error (e.g. no device tokens) makes the Core exit; after 20 quick failures the tray gives up. Fix the cause, then **Başlat** in the tray menu. |
| No tray icon after sign-in | Task last result in Task Scheduler; `ShadowTray.exe` missing (publish it) or the .NET 10 runtime missing. Start it by hand to see. While one (or `run-core.ps1`) is running, a second start shows "Shadow Tray zaten çalışıyor" and exits. |
| Tray icon blue, "Core dışarıda çalışıyor" | A Core the tray did not start answers on the development Core's port (`SHADOW_DEV_CORE_PORT`, default 8710; started by hand or `npm run dev`). The tray starts its own about 10 s after that one stops. |
| Tray menu: "Arayüz: port 8703 kullanılamıyor" | Another program uses the port: set `SHADOW_UI_PORT` in `.env`, then restart the tray app. |
| "Core derlenmemiş" in the tray menu, or `run-core.ps1 -DryRun` warns "Core is not built" | `npm ci` and `npm run build` in `core/`, then **Başlat**. |
| Core answers "not logged in" / auth errors | Sign in to Claude Code as the same Windows user (`claude` in a terminal), then restart the task. |
| A console window opens at sign-in | The task still runs the old `run-core.ps1` (Windows Terminal ignores `-WindowStyle Hidden`). Re-install the task (see "Switching from the earlier run-core.ps1 task"). |
| whisper-svc stays "starting" | First start downloads ~3 GB; see `docker compose logs whisper-svc`. GPU errors: check the CUDA test in Prerequisites. |
| `curl` from Git Bash to `/synthesize` returns 400 for Turkish text | Bash on Windows may re-encode command-line arguments. Send the JSON from a UTF-8 file: `curl --data-binary @body.json ...`. |
| Backup: "rclone remote 'gdrive' not found" | Step 1 of the backup setup, or set `SHADOW_BACKUP_DRIVE_REMOTE` / `SHADOW_BACKUP_RCLONE_CONFIG`. |
| Backup: "SHADOW_BACKUP_CRYPT_PASSWORD is not set" | Step 3. The scheduled task reads the repo-root `.env`; user environment variables only reach new processes after signing in again. |
| Restore: "could not be decrypted" warning | The two secrets differ from the ones used when the backup was made. |
| Drive OAuth token expired | `rclone config reconnect gdrive:` **[USER ACTION]** |
| wake-svc: `/health` answers on the box but times out from the PC | The box's firewall (section 5, step 7), or `WAKE_BIND` is not the address you are calling. |
| wake-svc does not start, journal: "cannot listen on ..." | `WAKE_BIND` is not an address of the box, or the port is in use (`ss -ltnp`). At boot the LAN address may come up late; the unit retries every 15 s. Give the box a fixed address (section 5, step 4). |
| wake-svc fails with `status=243/CREDENTIALS` | `/etc/credstore/wake-svc.token` is missing or not at the path in the unit's `LoadCredential=` (section 5, step 5). |
| wake-svc answers `202` but the PC stays off | Wake-on-LAN enabled in the PC's BIOS/UEFI and on the wired adapter, the wired MAC in `WAKE_MAC`, packet seen on the PC (docs/12, D3 checklist). |

## 7. Core on the Pi (in progress)

Design: [docs/13](13-pi-core-and-agents.md) K1 and section 7.1. The install
script `deploy/linux/install-core.sh` (T11.1) does the steps below. *Status
(v0.2): done and running; this is the production Core (the heading keeps "in
progress" for existing links). The PC Core of section 3 is history.*

| Path on the Pi | What | Owner, mode |
| --- | --- | --- |
| `/etc/systemd/system/shadow-core.service` | The unit (`deploy/linux/shadow-core.service`) | `root:root 0644` |
| `/etc/systemd/system/shadow-core.service.d/local.conf` | Machine-specific drop-in, written by the script: `User=`, one `LoadCredential=` per device or agent token | `root:root 0644` |
| `/etc/shadow-assistant/core.env` | Settings, no secret (`deploy/linux/core.env.example`); created once, never overwritten | `root:root 0644` |
| `/etc/credstore/shadow-core.<VARIABLE>` | One secret per file: `HA_CORE_TOKEN`, `DEVICE_TOKEN_<NAME>`, `CORE_AGENT_TOKEN` (the `/agent` channel; with `CORE_AGENT_SOURCE` in `core.env`, see `core.env.example`) | `root:root 0600` (folder `0700`) |
| `/opt/shadow-assistant/core/releases/<version>/`, `current` | Core releases (repository layout, `core/dist/index.js`); `current` is a symlink to one of them | root, read-only for the service |
| `/var/lib/shadow-assistant/` | `StateDirectory`: `data/` (`SHADOW_DATA_DIR`), `vault/` (`SHADOW_VAULT_DIR`), `claude/` (`CLAUDE_CONFIG_DIR`: the Claude login and the CLI's state, see "Claude login") | `<user>`, `0700` |
| `/usr/local/sbin/shadow-core-tls` | The TLS script (`deploy/linux/shadow-core-tls.sh`), see "HTTPS certificate" | `root:root 0755` |
| `/etc/systemd/system/shadow-core-tls-renew.{service,timer}` | Weekly renewal of the server certificate | `root:root 0644` |
| `/etc/shadow-assistant/tls/` | `ca.key` (CA key, never leaves the Pi), `ca.crt` (public, the file the PC imports), `core.crt` (server certificate); created by `shadow-core-tls init` | folder `root 0755`; `ca.key` `0600`, the certificates `0644` |
| `/etc/credstore/shadow-core.tls-key` | The server certificate's key (credential `tls-key`) | `root:root 0600` |
| `/etc/credstore/shadow-core.fcm-key` | Optional: the Firebase service account key (credential `fcm-key`), see "Push notifications" | `root:root 0600` |
| `/etc/credstore/shadow-core.youtube-key` | Optional: the YouTube Data API key (credential `youtube-key`), see "Song search" | `root:root 0600` |
| `/etc/shadow-assistant/google-services.json` | Optional: Firebase's client values for the phone, see "Push notifications" | `root:root 0644` |
| `/usr/local/sbin/shadow-core-update` | The updater (`deploy/linux/shadow-core-update.sh`), see "Automatic updates" | `root:root 0755` |
| `/etc/systemd/system/shadow-core-update.{service,timer}` | The updater's run about every 30 minutes | `root:root 0644` |
| `/usr/local/lib/shadow-assistant/install-core.sh` | A copy of the install script; the updater runs its `release` and `switch` | `root:root 0755` (folder `0755`) |
| `/etc/shadow-assistant/core-release.pub` | The release public key (`deploy/linux/core-release.pub`) the updater verifies with | `root:root 0644` |
| `/etc/shadow-assistant/core-update.disabled` | Present only while automatic updates are off (`--no-auto-update`) | `root:root 0644` |
| `/var/lib/shadow-assistant-updater/` | The updater's state: `failed` (versions never tried again), `lock`, `pending`, downloads | `root:root 0700` |

Placeholders below: `<user>` is the account on the Pi that owns (or will own)
the Claude login, `<pi>` the Pi's SSH address, `<release>` the release file.

### Install

1. **[USER ACTION]** On the Pi: Node.js 22 or newer at `/usr/bin/node` (the
   unit runs that path; `/usr/bin/node --version`) and systemd 247 or newer
   (`systemctl --version | head -1`). The script checks both and installs
   neither.

2. **[USER ACTION]** Build a release on the PC: the repository layout with a
   built Core and its production modules: `VERSION`, `services.yaml`,
   `router.yaml`, `pronunciations.yaml`, `core/package.json`, `core/dist/`,
   `core/prompts/`, `core/node_modules/` (`npm ci && npm run build`, then
   `npm prune --omit=dev` in `core/`; modules with native parts must be
   installed for the Pi's architecture). **No `.env`** in it: the Core would
   read it, and the script refuses such a release, as well as one with a
   symlink pointing outside it. Pack it as a `.tar.gz`
   (the release at the top or in one folder) or copy the folder. Or take the
   package of a GitHub Release (`core-v<X.Y>.<n>`, "Release packages" below)
   and verify it first. The script only installs a local release; after the
   first install the updater ("Automatic updates" below) downloads new ones.

3. **[USER ACTION]** Copy the release and `deploy/linux/` (the script takes
   the unit and `core.env.example` from its own folder) to a private folder
   on the Pi (not `/tmp`):

   ```sh
   ssh <user>@<pi> "mkdir -p -m 0700 core-install"
   scp -r deploy/linux <release>.tar.gz <user>@<pi>:core-install/
   ```

4. **[USER ACTION]** On the Pi, look first, then install:

   ```sh
   sudo bash ~/core-install/linux/install-core.sh install --user <user> --release ~/core-install/<release>.tar.gz --dry-run
   sudo bash ~/core-install/linux/install-core.sh install --user <user> --release ~/core-install/<release>.tar.gz
   ```

   It copies the release to `/opt/shadow-assistant/core/releases/<VERSION>/`
   (root-owned, nobody else can write, no setuid bits), switches `current` to
   it atomically (old releases stay), installs the unit, creates `core.env`
   from the example if it does not exist (with `CORE_REHEARSAL=1`, T11.5),
   creates `/var/lib/shadow-assistant/{data,vault,claude}` for `<user>`, writes
   `local.conf`, runs `systemctl daemon-reload` and `enable`. It does **not
   start** the Core (only with `--start`): the Claude login (T11.3, "Claude
   login" below) comes first. It ends with the next steps.

   A `core.env` that sets a secret (`DEVICE_TOKEN_*`, `HA_CORE_TOKEN`,
   `CORE_AGENT_TOKEN`) stops the script: move the value to the credstore
   (step 6) and delete the line.

5. **[USER ACTION]** Fill in every `<placeholder>` of `core.env`
   (`sudoedit /etc/shadow-assistant/core.env`). Leave `CORE_REHEARSAL=1`
   until the move (T23.2); the script never changes it, it only warns when it
   is not set.

6. **[USER ACTION]** Secrets, one at a time. The script asks twice without
   echo (or reads one line from a pipe), checks the name and the length the
   Core needs (printable ASCII without spaces; device token 16 to 1024
   characters, agent token 32 or more),
   writes `/etc/credstore/shadow-core.<NAME>` with mode `0600` from the start
   and adds the `LoadCredential=` line to `local.conf`:

   ```sh
   sudo bash ~/core-install/linux/install-core.sh set-secret HA_CORE_TOKEN
   sudo bash ~/core-install/linux/install-core.sh set-secret DEVICE_TOKEN_<NAME>
   ```

   A new random device token, generated on the Pi and piped in (read it once
   for the phone with `sudo cat /etc/credstore/shadow-core.DEVICE_TOKEN_<NAME>`):

   ```sh
   python3 -I -c "import secrets; print(secrets.token_urlsafe(32))" | sudo bash ~/core-install/linux/install-core.sh set-secret DEVICE_TOKEN_<NAME>
   ```

   From a Windows PC, PowerShell ends a piped value with CR LF; the CR is
   refused ("printable ASCII only"). Strip it on the Pi side, e.g. for a
   value held in a user environment variable:

   ```powershell
   [Environment]::GetEnvironmentVariable('HA_CORE_TOKEN','User') | ssh <user>@<pi> "tr -d '\r' | sudo bash ~/core-install/linux/install-core.sh set-secret HA_CORE_TOKEN"
   ```

   An existing secret is changed only with `--replace`. Restart the Core
   after a change (`sudo systemctl restart shadow-core`).

7. **[USER ACTION]** The Claude login (T11.3, "Claude login" below), then
   start and look:

   ```sh
   sudo systemctl start shadow-core
   systemctl status shadow-core --no-pager
   journalctl -u shadow-core -n 50
   rm -r ~/core-install
   ```

Running the script again is safe: an identical release, the unit and
`local.conf` are left as they are; `core.env` and existing secrets are never
overwritten. Options: `--dry-run` (print, change nothing), `--start` (start
or restart at the end), `--build <suffix>` (a second build of the same
`VERSION`, e.g. `--build 20261127`; without it a different build with the
same `VERSION` is refused), `--root <dir>` (install under a test folder,
skips `systemctl`; for testing the script only).

`local.conf` is rewritten on every run (`User=`, `LoadCredential=` lines).
A `local.conf` from before the `CLAUDE_CONFIG_DIR` decision still holds a
block between `# BEGIN claude-login` and `# END claude-login`; the next run
drops it (a warning names any setting in it, without its value). On such an
install run `install` before `set-secret`: `set-secret` refuses to drop the
block while the installed unit does not set `CLAUDE_CONFIG_DIR` yet.
Every run also installs the TLS script and its renewal units and enables the
timer (`systemctl enable --now
shadow-core-tls-renew.timer`); the timer does nothing until the CA exists
("HTTPS certificate" below). It also installs the updater, its units, the
release public key and a copy of itself, and enables the updater timer
unless automatic updates are off ("Automatic updates" below: `--no-auto-update`,
`--auto-update`). Other local settings (limits measured in the
rehearsal, T11.5) go into `sudo systemctl edit shadow-core` (`override.conf`).

### Update or remove

- Update: automatic ("Automatic updates" below). By hand: copy the new
  release (step 3), run step 4 with it, then
  `sudo systemctl restart shadow-core` (or add `--start`). Back to an older
  release: run step 4 with that release again and restart, or
  `sudo bash /usr/local/lib/shadow-assistant/install-core.sh switch <version>`
  for one still in `releases/`, then restart. A release installed by hand
  that is older than the newest `core-v<X.Y>.<n>` is replaced by the next
  updater run; to stay on it, turn automatic updates off first.
- Remove: `sudo systemctl disable --now shadow-core`; delete
  `/etc/systemd/system/shadow-core.service`, the folder
  `/etc/systemd/system/shadow-core.service.d/`, `/opt/shadow-assistant/core/`,
  `/etc/shadow-assistant/core.env` and `/etc/credstore/shadow-core.*`; for
  the HTTPS listener also `sudo systemctl disable --now
  shadow-core-tls-renew.timer`, the two `shadow-core-tls-renew.*` units,
  `/usr/local/sbin/shadow-core-tls` and `/etc/shadow-assistant/tls/` (and
  remove the CA on the PC, "HTTPS certificate"); for the updater
  `sudo systemctl disable --now shadow-core-update.timer`, the two
  `shadow-core-update.*` units, `/usr/local/sbin/shadow-core-update`,
  `/usr/local/lib/shadow-assistant/`, `/etc/shadow-assistant/core-release.pub`,
  `/etc/shadow-assistant/core-update.disabled` and
  `/var/lib/shadow-assistant-updater/`; then
  `sudo systemctl daemon-reload`. `/var/lib/shadow-assistant/` holds the data
  folder and the vault clone: back it up or keep it.

### Release packages (T12.1)

The workflow `.github/workflows/core.yml` builds the package of step 2 on an
arm64 runner with Node 24 (the Pi's): it runs the Core and UI tests, builds
both, installs `core/node_modules` with `npm ci --omit=dev` from the lock
file (so `@anthropic-ai/claude-agent-sdk-linux-arm64` is the Pi's binary),
and checks the layout the way `install-core.sh` does. A push to `main` that
changes `core/`, `ui/`, `VERSION` or one of the packed deploy files (below),
or a manual run on `main` (Actions → Core → Run workflow), publishes the
GitHub Release `core-v<X.Y>.<n>`
(`X.Y` from `VERSION`, `<n>` the workflow's run number; Android's tags are
`v<X.Y>.<n>`). The UI in the package is built with `UI_VERSION=<X.Y>.<n>`,
so it sends the release's exact version as `hello.clientVersion` (the Android
workflow does the same with the APK's `versionName`); a local build sends
only `X.Y`. Assets:

| File | What |
| --- | --- |
| `shadow-core-v<X.Y>.<n>-linux-arm64.tar.gz` | The release in one top-level folder; its `VERSION` holds `<X.Y>.<n>`, which the Core reports in `GET /health` and `install-core.sh` uses for `releases/<X.Y>.<n>/` |
| `SHA256SUMS` | SHA-256 of the package |
| `SHA256SUMS.sig` | ECDSA P-256 signature of `SHA256SUMS` (SHA-256, DER) |

The package holds `VERSION`, `services.yaml`, `router.yaml`,
`pronunciations.yaml`, `core/` (built, with production `node_modules`),
`ui/dist/` and (releases after 0.2.4) `deploy/linux/`: `install-core.sh`,
`shadow-core-update.sh`, `shadow-core-tls.sh`, the units
`shadow-core.service`, `shadow-core-tls-renew.{service,timer}`,
`shadow-core-update.{service,timer}`, plus `core.env.example` and
`core-release.pub` (so the folder can also run a first `install`; the
updater never installs those two). They are inside the package, so the
signed `SHA256SUMS` covers them (`.github/scripts/core-package-deploy.sh`,
tests in `.github/scripts/tests/core-package-deploy.test.sh`). The updater
installs the scripts and units from there after an update ("Automatic
updates" step 7).

A Core release is never marked "latest" (the Android app reads the latest
release). The workflow never publishes unsigned: without the signing key
secret a release run fails before the build.

**[USER ACTION] Signing key, once.** On the PC, in a folder outside the
repository (Git for Windows ships `openssl`):

```sh
openssl ecparam -name prime256v1 -genkey -noout -out ec.pem
openssl pkey -in ec.pem -out core-release.key
openssl pkey -in core-release.key -pubout -out core-release.pub
rm ec.pem
```

Then, from the repository folder:

```sh
gh secret set CORE_RELEASE_SIGNING_KEY < ../<folder>/core-release.key
cp ../<folder>/core-release.pub deploy/linux/core-release.pub
git add deploy/linux/core-release.pub
git commit -m "chore(deploy): Core release public key"
```

Keep `core-release.key` offline (a password manager or an encrypted backup),
never in the repository. The workflow checks that the secret is an
unencrypted P-256 PEM key and, once `deploy/linux/core-release.pub` is
committed, that it matches that file (the Pi updater, T12.2, verifies with
it). A new key: repeat both steps; older releases then verify only with the
old public key. The Pi keeps its own copy
(`/etc/shadow-assistant/core-release.pub`), and no update replaces it (a
signed release must not be able to swap its own trust root): after a key
change, install the new public key on the Pi by hand **before** the first
release signed with the new key, by running step 4 of "Install" again from a
checkout that has the new `deploy/linux/core-release.pub`
(`sudo bash ~/core-install/linux/install-core.sh install --user <user>`).
Until then the updater rejects the new releases ("signature ... does not
verify").

**Verify a release by hand**, in a folder holding the three assets and
`core-release.pub`:

```sh
openssl dgst -sha256 -verify core-release.pub -signature SHA256SUMS.sig SHA256SUMS
sha256sum -c SHA256SUMS
```

Both must answer `Verified OK` and `<package>: OK`. Then install it with
step 4 of "Install" (`--release shadow-core-v<X.Y>.<n>-linux-arm64.tar.gz`).

### Automatic updates (T12.2)

Design: [docs/13](13-pi-core-and-agents.md) section 6.2. `shadow-core-update`
(installed by `install-core.sh`) is run as root by
`shadow-core-update.timer`, 15 minutes after boot and then about every 30
minutes (up to 10 minutes random delay). A run:

1. Reads the installed version from `current/VERSION`. A CI release
   `<X.Y>.<n>` is updated to `core-v<X.Y>.<m>` with the same `X.Y` and a
   larger `m`; a local build (`VERSION` holds only `X.Y`) is replaced by the
   newest `core-v<X.Y>.<m>` (user decision 2026-11-28: every CI release is
   installed). A new `X.Y` series is installed by hand (step 4 of "Install").
   To test a local build on the Pi, turn automatic updates off first
   (`install-core.sh install --user <user> --no-auto-update`), and on again
   afterwards (`--auto-update`).
2. Lists the releases of the public repository on GitHub (no token; Core
   releases are never "latest", so it reads the list, newest first). It skips
   drafts and pre-releases, versions in the `failed` list, and every version
   from the first one whose release notes contain `data-format-change` (see
   below). It takes the newest one left.
3. Updates only while `shadow-core` is running and answers `GET /health` on
   `127.0.0.1:<CORE_PORT>` with the installed version (`CORE_EXTRA_HOSTS=127.0.0.1`
   in `core.env`, the default of the example; `core.env` must not set
   `CORE_VERSION`). Otherwise a failed health check after the update could not
   be told from a setup problem: with the Core stopped the run just ends, with
   a Core that answers wrongly it fails.
4. Downloads `SHA256SUMS` and `SHA256SUMS.sig` and verifies the signature with
   `/etc/shadow-assistant/core-release.pub` first; then downloads the package
   and compares its SHA-256 with the signed list, and checks that the
   package's `VERSION` is the release's version. A bad or missing signature,
   a wrong checksum or a wrong `VERSION`: nothing is installed, the run fails.
5. Installs the package with `install-core.sh release` (the same copy into
   `releases/<X.Y>.<n>/` and atomic `current` switch as step 4 of "Install";
   unit, `core.env`, secrets and `local.conf` are not touched), restarts
   `shadow-core` and waits up to 90 s for `GET /health` with the new version.
6. On failure: writes the version to `/var/lib/shadow-assistant-updater/failed`
   (never tried again), switches `current` back (`install-core.sh switch`),
   restarts and waits for the old version. A run killed between the switch
   and the health check is rolled back the same way by the next run (the
   `pending` file; a rollback that cannot complete keeps it, so the next run
   tries again). It keeps `current` and the two newest other releases (the
   previous one always) and deletes older ones from `releases/`.
7. After a successful update only (health check passed): installs the
   scripts and units of the new release from its `deploy/linux/` with that
   release's own `install-core.sh deploy-files`: `/usr/local/sbin/shadow-core-update`
   (the updater itself), the copy `/usr/local/lib/shadow-assistant/install-core.sh`,
   `/usr/local/sbin/shadow-core-tls` and the five units in
   `/etc/systemd/system/`. Everything is checked first (sources and
   destinations regular files, no symlinks, sources and every folder on the
   destination paths root's and not writable by others, the folders exist);
   then each file is replaced atomically (temporary file + rename, so the
   running updater keeps reading its old file). Then `systemctl
   daemon-reload` and the two timers are re-enabled if they were enabled
   (the updater's timer never while automatic updates are off); both on
   every refresh, so a refresh interrupted after the copy is completed by
   the next one. Never touched: the public key, `core.env`,
   `local.conf`, the credstore. A release without `deploy/linux/` (up to
   0.2.4): one journal line, nothing refreshed. A failure here keeps the
   Core update (it passed its health check) but leaves the unit failed;
   repeat by hand with
   `sudo bash /opt/shadow-assistant/core/current/deploy/linux/install-core.sh deploy-files`.

   Rollback: a release that fails its health check never gets this far, so
   its deploy files are never installed. **A change to `shadow-core.service`**
   is not applied by the update's restart (that happened before step 7): it
   takes effect at the Core's next restart (the next update, a reboot, or
   `sudo systemctl restart shadow-core`). A unit change must therefore work
   with the previous Core as well; a release whose Core needs the new unit
   at its first start is installed by hand (step 4 of "Install"). To make
   room for step 7, the updater's sandbox may also write `/usr/local/sbin`,
   `/usr/local/lib/shadow-assistant` and `/etc/systemd/system`: with write
   access to the units it can change what runs as root, so a release signed
   with the key can too (it could already replace the Core code). The
   signing key protects all of it.

No network, GitHub down or rate-limited, or a release whose files are not
all uploaded yet: one journal line, the run ends without error and the next
one tries again. Another run in progress (timer and a manual one): the second
ends at once; `install-core.sh install`, `release` and `switch` take the same
lock and stop with "in progress" while an update runs. If the newest 500
releases do not reach the installed version, the run fails instead of
deciding on a partial list (install the newest release by hand). A run killed
before the switch is simply repeated; one killed after it is rolled back. The updater never touches the data folder, the vault clone,
`core.env` or the credstore. Its state is in a root-owned folder (not in the
Core's `/var/lib/shadow-assistant/`), so the Core's account cannot clear the
`failed` list. Every run checks it first: the folder and its files (`lock`,
`failed`, `pending`, `download`, ...) must be root's and not symlinks, or the
run fails without touching anything (check the content, then `chown
root:root`); looser modes of root's own files are tightened to `0600`. The
lock is held for the whole run; `install-core.sh` started by the updater
inherits it and checks that it really holds it (the
`SHADOW_CORE_UPDATE_LOCK_HELD` variable alone does not skip the lock). An
install killed half-way leaves `releases/.staging.<random>`; the next `--now`
run removes such folders (only real folders with that name pattern directly
in `releases/`).

Look at it:

```sh
systemctl list-timers shadow-core-update.timer
journalctl -u shadow-core-update -n 50
sudo shadow-core-update --check     # what it would install; changes nothing
sudo shadow-core-update --dry-run   # also downloads and verifies; installs nothing
sudo shadow-core-update --now       # update now (ignores the off switch below)
sudo cat /var/lib/shadow-assistant-updater/failed
```

A rejected download, a pre-check that fails or a rollback leaves the unit
failed (`systemctl --failed`). To allow a failed version again, delete its
line from `failed`.

**[USER ACTION] Once, for an updater installed before step 7.** An older
updater neither refreshes itself nor may its sandbox write the deploy
folders. Run step 4 of "Install" once from a checkout with step 7
(`sudo bash ~/core-install/linux/install-core.sh install --user <user>`,
without `--release`: it keeps the installed Core and installs the new
updater, its units and the installer copy); from then on the updater keeps
them current itself.

**Off and on.** `sudo bash ~/core-install/linux/install-core.sh install --user <user> --no-auto-update`
disables the timer and writes `/etc/shadow-assistant/core-update.disabled`;
later installs keep it off (the service also skips while the file exists),
until `install ... --auto-update`. `shadow-core-update --now` by hand still
works while it is off.

**Data-format change.** A release that changes the format of the data
folder must not be installed by the timer. The updater skips a release whose
GitHub release notes contain `data-format-change` (any case) **and every
later release** (they carry the change too) until the marked release has
been installed by hand: verify it ("Verify a release by hand" above), back
up, then step 4 of "Install".

The workflow writes that marker itself from a commit trailer. Put this line
in the trailer block of the commit (the last paragraph, next to
`Co-Authored-By:`):

```text
Data-Format-Change: <short reason, e.g. conversations move to data/conv>
```

Every commit since the previous `core-v*` tag counts (merged branches too),
so a marked commit pushed together with others, or one whose own run did not
publish, still marks the next release. Each one adds a line
`data-format-change: <reason> (<commit>)` to the notes
(`.github/scripts/core-release-notes.sh`, tests in
`.github/scripts/tests/core-release-notes.test.sh`; the first release, with
no earlier tag, checks only its own commit). A line in the commit body that
is not in the trailer block does not count (git's trailer rules). A marker
can also be typed into the notes of a published release by hand, but a
timer run can come first; with the trailer the release is marked from the
start.

**Rollback notification (open).** docs/13 section 6.2 asks for a Core
notification "güncelleme geri alındı (<version>)" after a rollback. The Core
has no local way in for one yet (no endpoint, and the updater does not write
the data folder), so for now the rollback is only in the journal (`NOTICE:
güncelleme geri alındı (<version>)`) and the unit is left failed.

**Tests.** `deploy/linux/tests/shadow-core-update.test.sh` runs offline
scenarios (fake `curl` and `systemctl`, a test root, a throw-away key pair):
update, same version, other series, signature and checksum rejects, failed
and data-format skips, health failure with rollback, interrupted run, prune,
offline, lock, state-folder ownership, `.staging` cleanup, `--check`, `--dry-run`, the
deploy-file refresh (refreshed after success, skipped for a release without
them, kept on rollback, planted symlinks refused, daemon-reload only on a
change, a disabled timer stays disabled), and the installer's `release`,
`switch`, `deploy-files` and timer options. It needs Linux with `openssl`, `node` and `flock`
(the header shows a Docker command). Not yet run on the Pi.

### Listeners and the HTTPS listener (T11.6)

Design: [docs/13](13-pi-core-and-agents.md) section 4. All settings are
optional; without them the Core binds `CORE_HOST:CORE_PORT` only, as on the PC.

| Setting | Meaning |
| --- | --- |
| `CORE_EXTRA_HOSTS` | Further IP addresses of the plain listener on `CORE_PORT`, comma-separated. The Pi: `127.0.0.1` (Tailscale `serve`, the updater's health check) next to `CORE_HOST=<pi-lan-ip>`. No `0.0.0.0` / `::`, and `CORE_HOST` must then be a specific address too. |
| `CORE_TLS_HOST`, `CORE_TLS_PORT` | The TLS listener `https://<CORE_TLS_HOST>:<CORE_TLS_PORT>/`: the UI files, `/ws`, `GET /health`. An IP address, not `0.0.0.0` / `::`; with it, `CORE_HOST` must not be a wildcard either. |
| `CORE_TLS_HOSTNAME` | Optional: one LAN host name of the same listener (placeholder `shadow.lan`): one lower-case DNS name with at least two labels (letters, digits, inner `-`), no wildcard, no trailing dot, not an IP. Its origin is allowed on `/ws` too; the certificate must name it (`subjectAltName DNS:`). The name must resolve to the Pi on the LAN (router DNS or the PC's hosts file; set up by the user). It is part of the CA ("HTTPS certificate"). |
| `CORE_TLS_CERT_FILE` | PEM certificate (chain) naming `CORE_TLS_HOST` (`subjectAltName IP:`) and, when set, `CORE_TLS_HOSTNAME` (`DNS:`). On the Pi: `/etc/shadow-assistant/tls/core.crt` (root, readable). |
| credential `tls-key` | The PEM private key: `LoadCredential=tls-key:/etc/credstore/shadow-core.tls-key` (also accepted as the ID `shadow-core.tls-key`). Read by the listener code, not as a variable (`credentials.ts` leaves IDs that are not variable names alone). |
| `CORE_TLS_KEY_FILE` | The key as a file path, for development and tests only; never together with the credential. |
| `CORE_UI_FRAME_ORIGIN` | Optional, off by default: the one origin whose pages may show the UI in a frame ("Shadow in a Home Assistant dashboard" below). An invalid value does not stop the Core: framing stays refused and one warning is logged. |
| `CORE_UI_DIR` | The built UI; default `<release root>/ui/dist` (in the Core release package from T12.1). A relative path is taken from the release root. |

What the Core refuses at start (one `[shadow-core] fatal:` line, never key
material): a partial TLS setting (any of the TLS settings or the `tls-key`
credential without the others; `CORE_TLS_HOSTNAME` alone is one too), a host
that is not an IP address, an invalid `CORE_TLS_HOSTNAME`, a wildcard
address in the places above, the TLS port equal to `CORE_PORT` on the same
address, a missing, empty, unreadable or oversized (64 KiB) certificate or
key, an encrypted key, or a key that does not belong to the certificate. It
warns (and starts) when the certificate expires within 14 days or has
expired, is not yet valid, or does not name `CORE_TLS_HOST` (or the set
`CORE_TLS_HOSTNAME`), and when the UI
folder has no `index.html` (the listener then answers 404 for the UI but
`/ws` works).

On the TLS listener:

- Static files: GET/HEAD only (405 otherwise), `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Content-Security-Policy: frame-ancestors 'none'` (with
  `CORE_UI_FRAME_ORIGIN`, HTML files name that origin instead and leave
  `X-Frame-Options` out); no directory listing, no
  dot files, no unknown file types, no fallback page; `index.html` for `/`
  (revalidated on every load, assets cached for an hour), like the tray's
  `UiServer`. A path with `..`, `\`, `:` or NUL (also percent-encoded) is not
  served, and a file reached through a symlink must still lie in the UI
  folder.
- `/ws` accepts only an `Origin` equal to one of the listener's own origins
  (`https://<CORE_TLS_HOST>:<CORE_TLS_PORT>` and, when set,
  `https://<CORE_TLS_HOSTNAME>:<CORE_TLS_PORT>`; compared after normalising
  case and default port) or no `Origin` (non-browser clients); anything else gets
  `403` before the WebSocket handshake. Device tokens, sessions and shutdown
  are the same as on the plain listener.
- Not served: the `/device/…` routes and (from T13) `/agent`, which stay on the
  plain listener.
- TLS 1.2 or newer.

A renewed certificate takes effect at the next Core start: the renewal
("HTTPS certificate" below) restarts the Core (`systemctl restart
shadow-core`); there is no reload of the TLS context while it runs.

Keep the TLS lines of `core.env` commented until the certificate exists
(next section). Not yet verified on the Pi or in a browser.

### HTTPS certificate (T11.6)

Design: [docs/13](13-pi-core-and-agents.md) section 4.3. A small CA on the Pi
signs the Core's server certificate; the PC trusts the CA once, so the yearly
renewal never touches the PC. `shadow-core-tls` (installed by
`install-core.sh`) does the Pi side:

| | CA (`ca.crt`) | Server certificate (`core.crt`) |
| --- | --- | --- |
| Key | EC P-256, `/etc/shadow-assistant/tls/ca.key` (root `0600`) | EC P-256, `/etc/credstore/shadow-core.tls-key` (root `0600`, credential `tls-key`); no other copy |
| Valid | 10 years | 1 year, renewed 30 days before expiry |
| Extensions | `basicConstraints` critical `CA:TRUE, pathlen:0`; `keyUsage` critical `keyCertSign, cRLSign`; `nameConstraints` critical, permitted `IP:<pi-lan-ip>/255.255.255.255` and `DNS:invalid`; with a host name instead permitted `IP:<pi-lan-ip>/255.255.255.255` and `DNS:<name>`, excluded `DNS:.<name>` | `basicConstraints` `CA:FALSE`; `keyUsage` `digitalSignature`; `extendedKeyUsage` `serverAuth`; `subjectAltName` `IP:<pi-lan-ip>` only, or `IP:<pi-lan-ip>, DNS:<name>` with a host name; random serial |

The name constraint limits the CA to the Pi's one address (and the optional
host name): IP names to that address; DNS names to the reserved `.invalid`
domain (RFC 6761, never resolves) or, with a host name, to exactly that name.
An IP subtree alone does not limit DNS names, so without a DNS entry a leaked
CA key could vouch for any web site. A permitted DNS name also covers its
subdomains, so the excluded `.<name>` removes them again (`x.<name>` is
refused, `<name>` itself is not). IPv4 only. The subject names are plain
labels (`Shadow Assistant local CA`, `Shadow Assistant Core`), not addresses.

The host name is part of the CA: adding, changing or removing it needs a new
CA (`init ... --recreate-ca`) and a new import on every PC. `renew` refuses
(nothing changed) while `CORE_TLS_HOSTNAME` in `core.env` does not match the
CA, and says which command to run.

**On the Pi** (after "Install" above):

1. **[USER ACTION]** Create the CA and the server certificate:

   ```sh
   sudo shadow-core-tls init --ip <pi-lan-ip>
   # or, with the optional LAN host name (placeholder):
   sudo shadow-core-tls init --ip <pi-lan-ip> --hostname shadow.lan
   ```

   Once `core.env` has a TLS line, `--hostname` must match its
   `CORE_TLS_HOSTNAME` (or both be absent); `init` refuses a mismatch. It
   prints the CA's SHA-1 hash (compare it on the PC below). Running it again
   changes nothing. An existing CA is never replaced, except with
   `--recreate-ca`, which prints a warning: every PC then has to import the
   new `ca.crt`.

2. **[USER ACTION]** Enable the listener in `core.env`
   (`sudoedit /etc/shadow-assistant/core.env`): uncomment `CORE_TLS_HOST=<pi-lan-ip>`
   (the same address), `CORE_TLS_PORT=<tls-port>` and
   `CORE_TLS_CERT_FILE=/etc/shadow-assistant/tls/core.crt` (the only path
   the script writes; it refuses to run while core.env names another); with a
   host name also `CORE_TLS_HOSTNAME=<name>` (the same as `--hostname`).

3. **[USER ACTION]** Add the key's `LoadCredential=` line and restart:

   ```sh
   sudo bash ~/core-install/linux/install-core.sh install --user <user>
   sudo systemctl restart shadow-core
   journalctl -u shadow-core -n 50
   ```

   `install-core.sh` lists `LoadCredential=tls-key:/etc/credstore/shadow-core.tls-key`
   in `local.conf` only while `core.env` sets `CORE_TLS_HOST`: the Core
   refuses to start with the key but without the other TLS settings.

**On the PC, once per CA** (by the user; nothing is automated on Windows):

1. **[USER ACTION]** Copy the public CA certificate (never `ca.key`) and check
   it is the Pi's: the `Cert Hash(sha1)` line must hold the same hex digits
   as the SHA-1 printed by `init` (ignore colons and case; on the Pi again:
   `openssl x509 -in /etc/shadow-assistant/tls/ca.crt -noout -fingerprint
   -sha1`):

   ```powershell
   scp <user>@<pi>:/etc/shadow-assistant/tls/ca.crt .
   certutil -dump ca.crt
   ```

2. **[USER ACTION]** Import it into the current user's "Trusted Root
   Certification Authorities" (Windows asks for confirmation; no
   administrator rights needed). Edge and Chrome use this store:

   ```powershell
   certutil -user -addstore Root ca.crt
   ```

3. **[USER ACTION]** Verify: open `https://<pi-lan-ip>:<tls-port>/` (and,
   with a host name, `https://<name>:<tls-port>/`) in Edge or Chrome; the page
   loads without a certificate warning. The CA is listed
   by `certutil -user -store Root "Shadow Assistant local CA"`.

4. Remove (when the CA is replaced, or to stop trusting it): find its serial
   number with the `-store` command above, then

   ```powershell
   certutil -user -delstore Root <serial>
   ```

   The serial rather than the name: a recreated CA has the same name.

Repeat the PC steps only when the CA is recreated: after 10 years, when the
Pi's address changes (`sudo shadow-core-tls init --ip <new-address>
--recreate-ca`, with `CORE_TLS_HOST` changed to the new address first), or
when the host name is added, changed or removed (`CORE_TLS_HOSTNAME` changed
first, then `sudo shadow-core-tls init --ip <pi-lan-ip> [--hostname <name>]
--recreate-ca`). Then remove the old CA on the PC and import the new one.

**Renewal.** `shadow-core-tls-renew.timer` runs `shadow-core-tls renew`
weekly (`Persistent=true`: a run missed while the Pi was off follows the next
boot; up to 6 hours random delay). It issues a new server certificate when the
current one expires within 30 days, names other names than `CORE_TLS_HOST`
(and `CORE_TLS_HOSTNAME`), does not verify against the CA, or its key in the credstore
is missing or does not match; otherwise it exits without changing anything.
After a new certificate it restarts `shadow-core` if the Core is running and
`core.env` enables the TLS listener. The address and host name come from
`CORE_TLS_HOST` and `CORE_TLS_HOSTNAME` in `core.env` (one setting; while
both lines are commented, the CA's own). The service runs as root with a read-only file system except
`/etc/shadow-assistant/tls` and `/etc/credstore`, without network and without
capabilities.

```sh
systemctl list-timers shadow-core-tls-renew.timer
sudo systemctl start shadow-core-tls-renew       # run it now
journalctl -u shadow-core-tls-renew -n 20
sudo shadow-core-tls renew --force               # new certificate now
```

A failed renewal leaves the unit failed (`systemctl --failed`,
`journalctl -u shadow-core-tls-renew`); the Core itself warns in its journal
14 days before the certificate expires. Typical causes: `CORE_TLS_HOST` or
`CORE_TLS_HOSTNAME` changed to a name the CA is not constrained to (recreate
the CA, see above), or the CA expires within a year (recreate it). No phone or Core
notification about an expiring certificate yet (open).

**Backup.** The CA key is not in the backup (docs/13 section 7.6). Losing it
means a new CA (`init --ip <pi-lan-ip> --recreate-ca`) and a new import on
the PC.

**Turning the listener off:** comment the TLS lines of `core.env`, run
`install-core.sh install --user <user>` again (it drops the `tls-key` line)
and restart the Core.

Not yet verified on the Pi or on the PC: the commands above, the renewal unit
under systemd (its sandbox and `systemctl restart` from it), and that Edge
and Chrome accept a user-imported root with this name constraint and a
certificate that names only an IP address, and that they honour the DNS
constraints (`DNS:invalid`; with a host name `DNS:<name>` and the excluded
`.<name>`) as OpenSSL does (docs/13 section 4.3, "Not verified").

### Secrets

The Core reads them from systemd's `$CREDENTIALS_DIRECTORY`
(`core/src/credentials.ts`), only when systemd sets that variable:

- The credential ID is the variable name (`LoadCredential=HA_CORE_TOKEN:/etc/credstore/shadow-core.HA_CORE_TOKEN`);
  an ID starting with `shadow-core.` has the prefix removed (the IDs
  `ImportCredential=shadow-core.*` would give, systemd 254 or newer).
- One trailing newline is removed. An empty file, a second line, a file over
  4096 bytes or an unreadable file stops the Core at start (the message names
  the credential, never its value).
- A variable set in `core.env` (or the environment) **and** as a credential
  stops the Core at start: one source per secret.
- IDs that are not upper-case variable names (a TLS key, a deploy key) are
  left to their own readers; the Core logs their names once. The script lists
  only `tls-key` among them in `local.conf` (while `core.env` sets
  `CORE_TLS_HOST`, see "HTTPS certificate"). `fcm-key` and `youtube-key` have
  their lines in the unit, with a stand-in (`SetCredential=`), so their files may be missing.
- Secret values never enter the process environment; the Claude CLI and its
  tools also do not get `CREDENTIALS_DIRECTORY`.

The unit uses `LoadCredential=` (systemd 247 or newer), not
`ImportCredential=` (254 or newer; Raspberry Pi OS bookworm ships 252). So a
new device token needs a file **and** a `LoadCredential=` line in
`local.conf` (`set-secret` adds both), then a restart. `HA_CORE_TOKEN` has its
line in the unit itself; the unit does not start while that file is missing
(`status=243/CREDENTIALS`). Not yet verified on the Pi.

By hand, without the script (`read -rs` does not echo; `printf` is a shell
builtin, so the value never appears on a command line):

```sh
sudo install -d -m 0700 -o root -g root /etc/credstore
read -rs TOKEN && printf '%s' "$TOKEN" | sudo sh -c 'umask 077; cat > /etc/credstore/shadow-core.HA_CORE_TOKEN'; unset TOKEN
sudo ls -l /etc/credstore/shadow-core.HA_CORE_TOKEN      # -rw------- root root
```

A device token added by hand also needs its `LoadCredential=` line: run
`install-core.sh install --user <user>` again (without `--release`), which
regenerates `local.conf` from the files in `/etc/credstore`.

### Shadow in a Home Assistant dashboard (T81.2)

Optional. By default no page can show the UI in a frame. `CORE_UI_FRAME_ORIGIN` allows
exactly one origin, meant for Home Assistant's webpage card:

- The value is `http(s)://<host>[:<port>]`: the scheme, host and port the browser's address
  bar shows when the dashboard is open. If you open Home Assistant under several addresses
  (name, IP, external), only the one named here works. No path (not even a final `/`), no
  wildcard, no list, no IPv6 address. Anything else leaves framing off with one warning in
  the log.
- Only the UI's HTML changes: `frame-ancestors <origin>` and no `X-Frame-Options`, which
  cannot name an origin. All other answers keep the refusing headers. By the CSP rules an
  `http://` origin also covers `https://` on the same host.
- `/ws` is unchanged: the framed page still connects from the Core's own origin, and Home
  Assistant's origin is refused there. Home Assistant cannot read the framed page or its
  device token.

**Remaining risk.** A page that frames the UI can lay something over it and trick you into
pressing a button, also "approve" on a confirmation card. The setting limits that to pages of
the Home Assistant origin, which includes its custom cards, files under `/local/` and add-on
pages opened through Home Assistant. Leave it off if you do not trust all of them.

In the frame:

- **Writing only** when Home Assistant is opened over `http://`: browsers give no microphone
  to a page inside an insecure one, so the UI shows no talk button. Keep a button that opens
  `https://<shadow-host>:<tls-port>/` in the browser for talking. (With Home Assistant over
  `https://`, the card also needs `allow: microphone`; without it the talk button reports a
  refused permission.)
- **The device token is entered once more**: browsers keep the storage of a framed page apart
  from the same page in its own tab.
- **The browser must already trust the Shadow CA** ("HTTPS certificate" above): a frame shows
  no certificate prompt, it just stays empty. Open the address in a tab first to check.

Steps:

1. **[USER ACTION]** On the Pi, with a Core release that has this setting, add to
   `/etc/shadow-assistant/core.env`:

   ```sh
   CORE_UI_FRAME_ORIGIN=http://<home-assistant-host>:8123
   ```

   then `sudo systemctl restart shadow-core`.
2. `journalctl -u shadow-core | grep CORE_UI_FRAME_ORIGIN` shows
   `UI may be framed by http://…`; a line with `ignored` means the value is not valid.
3. **[USER ACTION]** In the dashboard's raw configuration editor add a view below `views:`.
   The back button is a card because kiosk mode hides the header with its back arrow:

   ```yaml
   - title: Shadow
     path: shadow
     subview: true
     back_path: /<dashboard>/<view>
     type: panel
     cards:
       - type: vertical-stack
         cards:
           - type: button
             name: Geri
             icon: mdi:arrow-left
             show_state: false
             icon_height: 32px
             tap_action:
               action: navigate
               navigation_path: /<dashboard>/<view>
           - type: iframe
             url: https://<shadow-host>:<tls-port>/
             aspect_ratio: 150%   # height / width; larger = taller
   ```

4. **[USER ACTION]** On the main view add a button that opens it:

   ```yaml
   type: button
   name: Shadow
   icon: mdi:message-text
   tap_action:
     action: navigate
     navigation_path: /<dashboard>/shadow
   ```

To turn it off, comment the setting and restart. Not yet tried in Home Assistant.

### Push notifications (T60)

Optional. What is sent and what Google can see: [docs/02 "Push
notifications"](02-core-protocol.md#push-notifications). Two files from the Firebase
console, neither of which belongs in the repository, are needed on the Pi:

| File | From | On the Pi |
| --- | --- | --- |
| Service account key (**secret**) | Project settings, Service accounts, "Generate new private key" | `/etc/credstore/shadow-core.fcm-key`, `root:root 0600` |
| `google-services.json` (client values, not secret) | Project settings, General, the Android app `app.shadowassistant.android` | `/etc/shadow-assistant/google-services.json`, `root:root 0644` |

1. **[USER ACTION]** The Core release with this feature runs and its unit is installed
   (the updater does both): `grep fcm-key /etc/systemd/system/shadow-core.service`
   shows two lines.
2. **[USER ACTION]** Copy the client file from the PC and put it in place:

   ```sh
   scp google-services.json <pi>:/tmp/
   ssh <pi>
   sudo install -m 0644 -o root -g root /tmp/google-services.json /etc/shadow-assistant/google-services.json
   rm /tmp/google-services.json
   ```

3. **[USER ACTION]** The key file, unless it is there already
   (`sudo ls -l /etc/credstore/shadow-core.fcm-key`): copy it in the same way with
   `sudo install -m 0600 -o root -g root` and delete the other copies.
4. **[USER ACTION]** In `/etc/shadow-assistant/core.env` add
   `CORE_FCM_CLIENT_FILE=/etc/shadow-assistant/google-services.json`, then
   `sudo systemctl restart shadow-core`.
5. `journalctl -u shadow-core | grep "push notifications"` shows
   `push notifications: on (0 device(s) registered)`. `off (…)` names the reason; the
   Core runs either way.
6. **[USER ACTION]** On the phone: install the app version with this feature, open it
   once while the Core is reachable, and allow notifications. The Core logs the
   registration. The phone's own setting decides about the lock screen: set to hide
   sensitive content, "Yeni bildirim" stands in for the text there until the phone is
   unlocked. **The text is readable on the lock screen** if the phone is set to show
   everything, or while Smart Lock keeps it unlocked.

The Core needs outbound HTTPS to `oauth2.googleapis.com` and `fcm.googleapis.com`. The
app must have Google Play services. To turn push off, comment the line of step 4 and
restart; to revoke it, delete the key in the Firebase console too.

### Song search (T35.3)

Optional. With a YouTube Data API key "Barış Manço Gülpembe çal" opens the song itself on
the PC in YouTube Music; without one the search page opens
([docs/11 D6](11-pc-control.md#d6-searches-youtube-youtube-music-prime-video-hbo-max-anizium)
"Playing a song"). Free: about 100 searches a day.

1. **[USER ACTION]** In the [Google Cloud console](https://console.cloud.google.com/):
   create a project (or take an existing one), then "APIs & Services", "Library",
   "YouTube Data API v3", "Enable". No billing account is needed.
2. **[USER ACTION]** "APIs & Services", "Credentials", "Create credentials", "API key".
   Open the key, "API restrictions", "Restrict key", choose only **YouTube Data API v3**,
   save. Leave the application restriction at "None" (the Pi's public address may change).
3. **[USER ACTION]** The Core release with this feature runs and its unit is installed (the
   updater does both): `grep youtube-key /etc/systemd/system/shadow-core.service` shows
   two lines.
4. **[USER ACTION]** Store the key on the Pi. Do this in your own terminal, not through an
   assistant, and do not paste the key into a chat. Log in with `ssh <pi>` first, then run
   the line below and paste the key at the prompt: nothing is shown, and it does not get
   into the shell history or a command line.

   ```bash
   read -rsp 'YouTube API key: ' K && printf '%s\n' "$K" | sudo install -m 0600 -o root -g root /dev/stdin /etc/credstore/shadow-core.youtube-key; unset K; echo
   ```

   Check without showing it: `sudo ls -l /etc/credstore/shadow-core.youtube-key`.
5. **[USER ACTION]** `sudo systemctl restart shadow-core`, then
   `journalctl -u shadow-core | grep "song search"` shows `song search: on`. `off (…)`
   names the reason; the Core runs either way.
6. **[USER ACTION]** The PC service and tray must be of the same release or newer (with older ones
   the search page opens). Ask for a song; if the answer is "bu komut izinli değil",
   allow "YouTube Music araması" there or on the "İzinler" page.

`song search: HTTP 403 accessNotConfigured` in the log: the API is not enabled in the key's
project. `HTTP 400` with `badRequest` or `API_KEY_INVALID`: the key is wrong or was deleted.
The Core needs outbound HTTPS to `www.googleapis.com`. To turn it off, delete the file and
restart; to revoke it, delete the key in the console.

### Hey Shadow model

Optional ([docs/20](20-wake-word.md#the-model)). No package brings a model: without these
files "Hey Shadow" is not available and everything else works. `<user>` is the Core's
account; the folder with `hey_shadow.onnx`, `hey_shadow.json` and `negatives.i8` is on the PC:

```bash
# PC
ssh <user>@<pi> "mkdir -p -m 0700 wake-model"
scp hey_shadow.onnx hey_shadow.json negatives.i8 <user>@<pi>:wake-model/
# Pi
D=/var/lib/shadow-assistant/data/wakeword
sudo install -d -o <user> -m 0700 "$D" "$D/model"
sudo install -o <user> -m 0600 ~/wake-model/* "$D/model/"
rm -r ~/wake-model
sudo systemctl restart shadow-core
journalctl -u shadow-core -n 50 | grep "wake word"   # wake word: model <version> (sha256 …)
```

`the model in … is not used: …` names what is wrong. The files are read only at the start:
restart after every change. The app and the page know it as soon as they are connected again,
the PC tray usually within 5 minutes; opening its mini window once ("Shadow'a konuş") updates it
at once. To remove the model, delete the folder `model` and restart. It is
in the Core's backup and survives updates.

### Claude login

The Core's model sessions run the Claude CLI, which needs a Claude login and
rewrites it (through a temporary file and `rename()`) when it refreshes the
token, so the login cannot live in the credstore, nor in the home, which the
unit keeps read-only (`ProtectHome=read-only`). The unit sets
`CLAUDE_CONFIG_DIR=/var/lib/shadow-assistant/claude` (user decision
2026-11-27): one writable folder in the StateDirectory, owned by `<user>`,
`0700`, created by the script. The CLI keeps both its login
(`.credentials.json`) and its state file (`.claude.json`) there, and its
session files too. It lies outside `data/`, so the backup (docs/13 section
7.6) does not carry the login; after a restore of the Pi it is made again.

**[USER ACTION] T11.3, once on the Pi:** log in as `<user>` with the same
`CLAUDE_CONFIG_DIR`, then start the Core (step 7):

```sh
ssh <user>@<pi>
CLAUDE_CONFIG_DIR=/var/lib/shadow-assistant/claude claude
# in the CLI: /login, follow the browser link, then /exit
ls -l /var/lib/shadow-assistant/claude/.credentials.json   # -rw------- <user>
```

`claude` is the CLI installed for `<user>` (T9.1). Without one, the CLI of the
installed release does the same:
`/opt/shadow-assistant/core/current/core/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude`
(the folder name follows the Pi's platform). The earlier login in the home
(`~<user>/.claude/`, T9.1) is not used by the Core; it may stay for using
`claude` over SSH. The script lists this step under "Next steps" until
`.credentials.json` exists. Without it the Core starts, but its model
sessions are not logged in (see the journal).

**When the login drops (T20).** The Core checks `.credentials.json` every 5
minutes (missing, unreadable or without a refresh token) and watches model
turns for a rejected login. While it is down the inbox holds one item
"Claude oturumu yenilenmeli", and a turn that fails on the login answers in
the chat with that reason (`model_login`) instead of a generic error. Only
apps that are open see it; there is no push (decision K6). Repeat the T11.3
step above; the item closes by itself once the login works (the file is
rewritten, or the next turn succeeds). The morning summary and the evening check (when
switched on) ask Haiku once and repeat the warning daily (docs/19 D8). The journal shows
`claude login: down (…)` / `claude login: ok`. The check runs in rehearsal
too.

The unit also sets `DISABLE_AUTOUPDATER=1`: the CLI comes with the release,
and its self-updater would write under `~/.local` and `~/.cache`. A few CLI
features that the Core does not use keep fixed paths under the home (for
example `~/.claude/state/`); they would fail there. Not yet verified on the
Pi: a token refresh by the running Core (watch the journal for `EROFS` or
`claude login: down` after the first day).

Without `local.conf` the unit refuses to start (`status=217/USER`: its
placeholder account does not exist), so it never runs as root.

### Reading the data from the PC (T17.3)

The data folder (`SHADOW_DATA_DIR`, `/var/lib/shadow-assistant/data/`) belongs
to `<user>` (`0700`, files `0600`), the same account the SSH key logs in as
(T9), so Claude Code (or a person) reads it over SSH with no extra service,
share or mount. Claude Code runs the same commands through its shell tool.

```sh
ssh <user>@<pi> ls /var/lib/shadow-assistant/data
ssh <user>@<pi> cat /var/lib/shadow-assistant/data/memory/state.json | python -m json.tool
ssh <user>@<pi> ls /var/lib/shadow-assistant/data/conversations/<YYYY-MM-DD>
ssh <user>@<pi> cat /var/lib/shadow-assistant/data/conversations/<YYYY-MM-DD>/<id>.jsonl
ssh <user>@<pi> journalctl -u shadow-core --since today --no-pager
ssh <user>@<pi> curl -s http://127.0.0.1:8700/health
```

The layout is the same as on the PC (`conversations/<date>/<id>.jsonl`,
`memory/state.json`, `dev-notes/`, `sessions/`, `backup/status.json`, …).
The Pi has no `jq`; pretty-print on the PC (`python -m json.tool`) or with
`node -e` on the Pi.

Rules:

- **Read only.** The Core keeps this state in memory and rewrites the files
  itself; a file edited over SSH while the unit runs is overwritten or read
  back half-written. Changes go through the Core (the UI, the protocol), or
  with the unit stopped (`sudo systemctl stop shadow-core`, then start it).
- **Copies stay off git.** For a longer analysis, copy the folder to a scratch
  place outside the repo and the vault, and delete it afterwards: it holds
  conversations and memory.

  ```sh
  ssh <user>@<pi> tar -C /var/lib/shadow-assistant -cz data | tar -xz -C <scratch>
  ```

- **Not `claude/`.** `/var/lib/shadow-assistant/claude/` holds the Claude
  login (see "Claude login"); it is not data and is not read or copied.

### Copying the PC data to the Pi (T17.2, T23.2 step 3)

`deploy/windows/copy-data-to-pi.ps1` puts a copy of the PC Core's data folder
into the Pi Core's data folder and checks it. The rehearsal (T17.2) runs it
while the PC Core keeps running; the move (T23.2 step 3) runs it again after
the PC Core is stopped. Run it from the repository on the PC, with `node`,
`ssh`/`scp` to the Pi and an account there that may `sudo`:

```powershell
.\deploy\windows\copy-data-to-pi.ps1 -PiHost <pi> -DryRun
.\deploy\windows\copy-data-to-pi.ps1 -PiHost <pi>
```

What it does:

1. **Snapshot on the PC.** The data folder (the Core's rule, "Data folder" in
   section 3; `-DataDir` overrides) is read twice and copied into a new
   folder under `%TEMP%` only when both reads agree, so a write by the running
   Core cannot give a mixed copy (retried up to 5 times). The PC folder is
   only read. Atomic-write temp files (`*.tmp-<pid>-<hex>`) are skipped, and
   by default the top-level folders `android-signing` (a signing key, not Core
   data) and `dev` (the development Core's state); `-Exclude` changes the list.
2. **Transfer.** The snapshot is packed as a `.tar.gz` and copied with
   `deploy/linux/import-data.sh` and `deploy/linux/data-manifest.mjs` into a
   new `0700` folder in the SSH account's home on the Pi.
3. **Import on the Pi** (`sudo bash import-data.sh`): checks the archive
   (relative names only, regular files and folders only), stops
   `shadow-core`, renames `/var/lib/shadow-assistant/data` to
   `data.bak-<UTC stamp>` (the backup; nothing in it changes), puts the copy
   in its place owned by the Core's account (folders `0700`, files `0600`)
   and starts the Core. It prints the rehearsal flag (`CORE_REHEARSAL`), never
   changes it, then the Core's journal lines since the stop that name the data
   folder or a load problem (quarantine, corrupt file) and the `/health`
   answer. If anything fails before the copy is in place, the old folder is
   renamed back and the Core started again.
4. **Comparison.** The same `data-manifest.mjs` counts records on both sides
   from the Core's own files: conversations (`conversations/<day>/*.jsonl`)
   and their lines, memory entries (bullet lines of `memory/brief.md` and
   `memory/notes/*.md`) and `memory/index.json`, dev-notes (`tools.json`,
   `turns.json`), inbox items, usage lines, session devices; plus the
   sha256 of every file. It prints them side by side for the copy as placed
   (must be `RESULT: MATCH`; the exit code is 0 only then) and after the Core
   started (for information: the running Core writes, e.g. a device that
   reconnects starts a new conversation).
5. **Cleanup.** The temporary folders on both sides are removed (they hold
   conversations and memory; `-KeepCopy` keeps the local one). The Pi backup
   stays: delete `data.bak-*` by hand once the copy is accepted.

`-DryRun` does steps 1 and 2 and checks the archive on the Pi in a temporary
folder, compares it, and changes nothing there. `-NoStart` leaves the Pi Core
stopped after the copy. Back to the previous Pi data: `sudo systemctl stop
shadow-core`, rename `data` away, rename `data.bak-<stamp>` to `data`, start.

Files only the Pi had (written by the rehearsal Core) are not carried over;
they stay in the backup. The script first prints the snapshot against the
Pi's previous folder (for information), so the lines `only in Pi` there name
them.

**In T23.2 step 3:** stop the PC Core first (step 1) and take the last
encrypted backup (step 2); then run the script. With the PC Core stopped the
snapshot is the final state, and the placed copy must match it before step 4
(the rehearsal flag is turned off only there, by hand, as in "Install" step
5). Keep the `RESULT: MATCH` output with the move notes (T23.1 gate: counts
and file digests equal).

### Phone addresses through the Pi (T22.1, T23.2 step 5)

Design: [docs/13](13-pi-core-and-agents.md) sections 4.2 and 4.4. The Pi is
the always-on box of section 5: Tailscale `serve` and wake-svc already run
there. Moving the phone to the Pi Core changes two things only:

| | Before (PC Core) | After T23.2 step 5 (Pi Core) |
| --- | --- | --- |
| `serve` on port 443 | proxy to `http://<pc-lan-ip>:8700` | proxy to `http://127.0.0.1:8700` (the Pi Core's loopback listener, `CORE_EXTRA_HOSTS`) |
| Core **home** address (phone, **Adresler**) | `ws://<pc-lan-ip>:8700/ws` | `ws://<pi-lan-ip>:8700/ws` |
| Core **away** address (phone, connect screen) | `wss://<box>.<tailnet>.ts.net/ws` | unchanged (same name, same port) |
| wake addresses and token | `http://<box-lan-ip>:8704`, `https://<box>.<tailnet>.ts.net:8443` | unchanged (wake-svc stays on the Pi) |
| `serve` on port 8443 (wake-svc) | | unchanged |

No app change is needed: both new addresses already pass the app's gates
(plain `ws://` to a private IPv4 literal at home; `wss://` with Tailscale's
publicly trusted certificate away; the app trusts system CAs only, so it does
not use the Pi's own TLS listener `CORE_TLS_PORT`, docs/13 4.4). The Core
port stays 8700. The home address keeps the plain-LAN caveat of "Home
addresses" (section 5).

**Test address (T22.1, before the move).** A separate `serve` port proxies to
the Pi Core while port 443 still points to the PC Core. Placeholder port
`<test-port>` (T22.1 used a free port above 10000):

```sh
mkdir -p -m 700 ~/shadow-serve-backup &&
  tailscale serve status --json > ~/shadow-serve-backup/serve-status-before-<stamp>.json &&
  sudo tailscale serve --bg --https=<test-port> http://127.0.0.1:8700     # only after the backup
tailscale serve status        # 443 and 8443 unchanged, one new entry
curl -i https://<box>.<tailnet>.ts.net:<test-port>/health
# 200 {"status":"ok","service":"core",...}
```

In the phone this can be tried as the away address
`wss://<box>.<tailnet>.ts.net:<test-port>/ws` (connect screen; the app
accepts any port with `wss://`). Try it on mobile data with Tailscale (or
with the Core home address cleared in **Adresler**): the app asks the home
address first, so on the home Wi-Fi it would still use the PC Core. The Pi
Core shows the "prova" band while `CORE_REHEARSAL=1`, which tells the two
apart. Put the production away address (and the home address) back
afterwards. Remove the test entry with
`sudo tailscale serve --https=<test-port> off` (at the latest in T23.2 step 5).

Note: through `serve` on the Pi every tailnet request reaches the Core from
`127.0.0.1`, so `/health` includes the loopback-only `inbox` counts (numbers
only, no titles) for any tailnet device; on the PC the Core saw the box's LAN
address instead (section 5). Device tokens, `/agent` and the dev role
(both `CORE_AGENT_SOURCE`, the PC's address) do not trust loopback.

**T23.2 step 5: switch the production addresses.** After steps 1 to 4 (PC
Core stopped, data copied, Pi Core started without the rehearsal flag):

1. **[USER ACTION]** On the Pi, check the Pi Core on loopback and keep a
   copy of the current `serve` settings:

   ```sh
   curl -s http://127.0.0.1:8700/health     # 200, "service":"core"
   mkdir -p -m 700 ~/shadow-serve-backup &&
     tailscale serve status --json > ~/shadow-serve-backup/serve-status-before-T23.2.json
   ```

   Go on only when the backup was written.

2. **[USER ACTION]** Point port 443 at the Pi Core (one command; it replaces
   the PC target of that port only, 8443 stays):

   ```sh
   sudo tailscale serve --bg --https=443 http://127.0.0.1:8700
   tailscale serve status
   # https://<box>.<tailnet>.ts.net        |-- / proxy http://127.0.0.1:8700
   # https://<box>.<tailnet>.ts.net:8443   |-- / proxy http://<box-lan-ip>:8704
   ```

   If `serve` refuses to replace the entry, turn it off first
   (`sudo tailscale serve --https=443 off`) and run the command again.

3. **[USER ACTION]** Remove the T22.1 test entry, if it is still there:
   `sudo tailscale serve --https=<test-port> off`.

4. **[USER ACTION]** From a tailnet device:
   `curl -i https://<box>.<tailnet>.ts.net/health` gives `200` with
   `"service":"core"` and the Pi Core's version, also while the PC is off
   (before the move a PC that was off gave `502`).

5. **[USER ACTION]** In the phone, **Adresler**: Core home address
   `ws://<pi-lan-ip>:8700/ws` (was `<pc-lan-ip>`). Leave the wake addresses,
   the wake token and the Core away address (connect screen) as they are.
   The token stored in the phone stays: the Pi's
   `/etc/credstore/shadow-core.DEVICE_TOKEN_<NAME>` must hold the same value
   as the PC's `.env` (section 7, "Secrets"; check it before step 1 of T23.2,
   without printing it).

6. **[USER ACTION]** Check on the phone: on the home Wi-Fi without
   Tailscale the app connects (home address), with mobile data and
   Tailscale it connects (away address); the "prova" band is gone.

7. **[USER ACTION]** On the PC, the firewall rule that let the box and the
   phone reach TCP 8700 (section 5, step 2 and "Home addresses" step 2) is no
   longer needed for the phone once the PC Core is removed (T23.2).

The move is one way (plan R8): once the Pi Core runs without the rehearsal
flag it writes the live data, and nothing copies that back to the PC. Turning
`serve` back to the PC (`sudo tailscale serve --bg --https=443
http://<pc-lan-ip>:8700`) and the old home address in the phone is therefore
only an emergency path while the PC Core still exists: the PC Core has to be
started again first (otherwise `serve` answers `502`), and everything the Pi
Core wrote since step 4 stays on the Pi only.

### Vault clone (T18.1)

Design: [docs/13](13-pi-core-and-agents.md) section 7.3 (K7, R6).
`deploy/linux/setup-vault.sh` clones the vault repository into
`SHADOW_VAULT_DIR` (`core.env`) as the Core's account: partial
(`--filter=blob:none`) and sparse with the non-cone pattern `/*`, `!/Private/`,
so neither the files nor the blobs of `Private/` reach the Pi. Pushes go
through a deploy key that may write to that one repository and through the
push guard. Run it as root from a copy of `deploy/linux/`, after
`install-core.sh install`; every command can run again.

| Path on the Pi | What | Owner, mode |
| --- | --- | --- |
| `/etc/credstore/shadow-core.vault-deploy-key` | The deploy key (ed25519, private half; never printed). The Core ignores this credential ID itself; git uses it | `root:root 0600` |
| `/etc/shadow-assistant/vault-deploy-key.pub` | Its public half | `root:root 0644` |
| `/etc/systemd/system/shadow-core.service.d/vault.conf` | `LoadCredential=vault-deploy-key:...` for the Core (not in `local.conf`, which `install-core.sh` regenerates) | `root:root 0644` |
| `/etc/shadow-assistant/vault-known_hosts` | The pinned host key of the git server (GitHub's ed25519 key unless `--known-hosts`) | `root:root 0644` |
| `/usr/local/lib/shadow-assistant/vault-ssh` | git's `core.sshCommand` (`deploy/linux/vault-ssh.sh`) | `root:root 0755` |
| `/usr/local/lib/shadow-assistant/vault-push-guard`, `vault-hooks/pre-push` | The push rule (`deploy/linux/vault-push-guard.sh`) and the hook that runs it (`core.hooksPath`) | `root:root 0755` |

Steps (placeholders: `<owner>/<repo>` the vault repository, `<companion>` the
companion folder relative to the vault root):

1. `sudo bash setup-vault.sh keygen`: creates the key once (an existing key
   is kept) and writes the public half.
2. Add the public key to the vault repository as a deploy key **with write
   access**, e.g. from a machine with `gh`: `gh repo deploy-key add
   vault-deploy-key.pub --repo <owner>/<repo> --allow-write --title
   "shadow-core vault (Pi)"`.
3. `sudo bash setup-vault.sh install --companion '<companion>' --repo
   git@github.com:<owner>/<repo>.git`: installs the files above, reloads
   systemd, clones (a non-empty folder that is not a clone is renamed to
   `vault.bak-<UTC stamp>` first; a clone of another repository stops the
   script), sets the clone's configuration and runs `check`. Later runs need
   no `--repo` (taken from the clone's `origin`).
4. `sudo systemctl restart shadow-core`, so the Core gets the key (used from
   T18.3; the Core logs `credentials not read by the Core ...:
   vault-deploy-key`, which is expected).

`sudo bash setup-vault.sh check` repeats the checks: partial clone, the exact
sparse pattern, no `Private/` in the working tree (`git ls-files -t Private`
still lists the index entry, marked `S` for skip-worktree), and the blobs of
the tracked `Private/` files missing from the object database (`git cat-file
-e` fails), plus the files and configuration of `install`.

**How git reaches the key.** The key file is root's; the Core's account never
reads it directly. It reaches git only as a systemd credential,
`$CREDENTIALS_DIRECTORY/vault-deploy-key`, which `vault-ssh` uses (only that
key, no agent, no `~/.ssh`, pinned host key, `BatchMode`):

- in the Core: through `vault.conf`;
- by hand: `sudo bash setup-vault.sh git <arguments>`, which runs git in the
  clone as the Core's account in a transient unit with the same
  `LoadCredential=` line (`git fetch`, `git status`, ...). Plain `git` as the
  account fails at the network step (`vault-ssh: no vault-deploy-key
  credential`).

**Lazy fetching.** A partial clone downloads a missing blob whenever a command
needs it; `GIT_NO_LAZY_FETCH=1` (git 2.45 or newer; the Pi has 2.47) turns that
off. Verified on the Pi: with it, `git show HEAD:Private/README.md` and `git
cat-file -e <blob>` fail and download nothing. `setup-vault.sh git` and the
push guard always set it. A checkout or merge that brings new files of the
sparse set needs lazy fetching (`setup-vault.sh git --lazy-fetch ...`); the
sparse pattern keeps it from asking for `Private/` files, but other commands
(`log -p`, `show`, `diff` of old commits) would, so they must run with
`GIT_NO_LAZY_FETCH=1`. `diff.renames=false` is set in the clone (rename
detection reads file contents; it also turns off `merge.renames`).

**Push guard (R6).** `vault-push-guard.sh` holds the rule, written once in its
header: only fast-forward updates of existing branches; every path the push
changes (net change, each commit in the range, a merge's own changes; a
rename counts as both ends) must be under `<companion>/Assistant/` (exact
bytes) and not in `<companion>/Assistant/daily/` (any case); no symlinks or
submodules there. `<companion>` is the clone's `git config
shadow.companionDir`; without it every push is refused. The pre-push hook is
the second line; the Core's own check before a push (T18.3) runs the same
rule (`vault-push-guard check <base> <tip>`: exit 0 allowed, 1 refused, 2
error). A refused push sends nothing; the reasons are printed one per line.

**Tests.** `deploy/linux/tests/vault-push-guard.test.sh` runs offline against a
local bare repository (the guard as a real hook; a refused push leaves the
remote unchanged), with emoji and Turkish path names, renames, deletions,
merges, refs, and a partial sparse clone whose `Private/` blob must stay
missing. Needs bash and git 2.45 or newer.

**Note for T18.6.** The vault's root `.gitignore` line
`/<companion>/Assistant/daily/` is added from the PC (docs/13 section 7.3);
the clone gets it with the next pull after that commit is pushed.

### Vault sync (T18.3, T18.4)

Design and behaviour: [docs/13](13-pi-core-and-agents.md) section 7.3
("Implementation"). The Core commits its own notes below
`<companion>/Assistant/` (never `daily/`), pulls and pushes the clone of
"Vault clone" above. Settings in `/etc/shadow-assistant/core.env`:

| Setting | Value on the Pi |
| --- | --- |
| `SHADOW_ASSISTANT_DIR` | The companion folder, exactly as `setup-vault.sh --companion` (`git config shadow.companionDir`) |
| `CORE_VAULT_SYNC` | `on` (default off; keep it off on the PC) |
| `CORE_VAULT_SYNC_MIN` | Minutes between cycles, default 15 |
| `CORE_VAULT_PUSH_GUARD` | Default `/usr/local/lib/shadow-assistant/vault-push-guard` |

The sync also needs the `vault-deploy-key` credential (`vault.conf`, "Vault
clone" step 4). After a change: `sudo systemctl restart shadow-core`. The
start log says `vault sync: on, every <n> min ...` or `vault sync: off
(<reason>)`; with `CORE_VAULT_SYNC=on` and a failed condition (not a clone,
another `shadow.companionDir`, role dev) there is a warning line as well.
The first cycle runs one minute after the start.

Journal lines (`journalctl -u shadow-core | grep vault-sync`):

- `cycle: <n> file(s) committed, pull <none|fast-forward|replayed>, ...,
  pushed`: a cycle that changed something (quiet cycles log nothing).
- `cycle stopped, retried next cycle: <stage>: <git text>`: network down, git
  error, a missing guard; nothing is lost, the commit stays local.
- `push refused by the push guard; nothing was pushed` and one line per
  reason, plus the inbox item "Vault gönderimi durduruldu": an outgoing
  commit touches a path outside `<companion>/Assistant/` or in `daily/`.
  Find it with `sudo bash setup-vault.sh git log --stat <remote>/<branch>..HEAD`,
  remove it by hand (e.g. `git reset --keep <remote>/<branch>` after saving
  what should stay); the next cycle then resolves the item. Until then it alerts
  once, also when newer commits are refused and over a Core restart; an item you deleted
  can come back once after a restart.
- `conflict on <path>: the user's version is kept, the assistant's is in
  <path>.assistant-<date>.md`: the user edited the same note on the PC.

"Hafızanı güncelle" (tool `vault_refresh`) runs the commit and the pull at
once, without a push.

**Assistant/ contents (T18.5).** With the sync on (and only then), the Core
renders `Notlar.md`, `Hafiza.md`, `Gelistirme-Notlari.md` and
`daily/<YYYY-MM-DD>.md` from its data folder 30 s after the start and then
every `CORE_VAULT_SYNC_MIN` minutes; a file whose content did not change is
not written, so a quiet day makes no commit. The start log says `assistant
content: on, every <n> min` or `off (vault sync off)`. A file that cannot be
written logs `assistant content: <file> not written (<reason>); retried next
run` once, and `<file> written again` when it works again. These files are
copies: deleting one in the vault is harmless (it comes back), and a hand
edit is overwritten on the next run. Check after enabling: the four files
appear in the Pi clone under `<companion>/Assistant/`, the next cycle commits
the three tracked ones, and `git -C <clone> status --short` never lists
`daily/`.

### Backups on the Pi (T19)

Design: [docs/13](13-pi-core-and-agents.md) section 7.6 (K8). The Pi backs up
its own data with the same rclone Drive remote and the same crypt passwords as
the PC (section 4); the PC's backup task keeps running until T19.4 (after the
move, T23).

| Path on the Pi | What | Owner, mode |
| --- | --- | --- |
| `/usr/local/lib/shadow-assistant/shadow-backup` | The backup script (`deploy/linux/shadow-backup.sh`) | `root:root 0755` |
| `/usr/local/lib/shadow-assistant/data-manifest.mjs` | File list + sha256 for the consistent copy and the restore test (`deploy/linux/data-manifest.mjs`) | `root:root 0644` |
| `/usr/local/lib/shadow-assistant/setup-backup` | Copy of `deploy/linux/setup-backup.sh` (secrets, check, run, restore) | `root:root 0755` |
| `/etc/systemd/system/shadow-backup@.service`, `shadow-backup.timer` | The unit (instances `run`, `list`, `restore`, `restore-test`) and the daily timer (03:30, like the PC task) | `root:root 0644` |
| `/etc/systemd/system/shadow-backup@.service.d/local.conf` | `User=` the Core's account, `ReadWritePaths=-<SHADOW_DATA_DIR>/backup`; rewritten by every install | `root:root 0644` |
| `/etc/credstore/shadow-backup.rclone.conf` | The rclone config with the Drive remote (OAuth token) | `root:root 0600` |
| `/etc/credstore/shadow-backup.crypt-password`, `…crypt-salt` | The two crypt passwords (`SHADOW_BACKUP_CRYPT_PASSWORD` / `_SALT` of the PC) | `root:root 0600` |
| `/var/lib/shadow-assistant-backup/` | `archives/` (newest 3), `restore/`, the lock | the Core's account, `0700` |

What a run does (`journalctl -u 'shadow-backup@*'`):

- Settings come from `/etc/shadow-assistant/core.env` (the Core's file, one
  source for the folders): `SHADOW_DATA_DIR`, `SHADOW_VAULT_DIR`,
  `SHADOW_ASSISTANT_DIR`, and optionally `SHADOW_BACKUP_DRIVE_REMOTE`,
  `SHADOW_BACKUP_DRIVE_PATH`, `SHADOW_BACKUP_CRYPT_REMOTE`,
  `SHADOW_BACKUP_REMOTE_DAYS`, `SHADOW_BACKUP_LOCAL_KEEP` (names and defaults
  as on the PC; set them only if the PC's `.env` changes them). Secrets only
  from the credstore (`ImportCredential=shadow-backup.*`, systemd 254 or
  newer); a `SHADOW_BACKUP_CRYPT_*` line in `core.env` is ignored and
  `setup-backup` warns about it.
- The archive `shadow-assistant-pi-YYYYMMDD-HHMMSS.tar.gz` (UTC) holds
  `data/` (the data folder without `backup/`, i.e. without `status.json`),
  `daily/` (`<SHADOW_VAULT_DIR>/<SHADOW_ASSISTANT_DIR>/Assistant/daily/`, the
  only copy of the daily summaries, T19.5; left out with a journal line when
  `SHADOW_ASSISTANT_DIR` is unset or the folder does not exist yet, never
  followed through a link) and `manifest/data.json`, `manifest/daily.json`
  (every file's size and sha256 at backup time). Both folders are copied
  consistently first (`data-manifest.mjs snapshot`, retried while the Core
  writes). The vault itself is in git; the TLS CA key and the Claude login are
  not in the backup.
- It goes to the same crypt remote as the PC's archives; the different name
  prefix keeps the two apart: the Pi prunes only `shadow-assistant-pi-*`
  older than 60 days, the PC only its `shadow-assistant-data-*`, and the PC's
  `restore-data.ps1 -List` does not show the Pi's archives.
- Status: `<SHADOW_DATA_DIR>/backup/status.json`, the PC's format (section 4),
  written atomically at the start and the end of a run, where the Core reads
  it. A setup failure caused by missing or unusable secrets or remotes adds
  `"reason": "not_configured"` (the Core shows it as a failed backup, stage
  "hazırlık"). A run stopped by its 2 h limit or `systemctl stop` ends as
  `failed` with its stage. While the Core runs with `CORE_REHEARSAL` on, it
  raises no backup notification; the PC's development Core reads the same file
  from the mirror (section 7.4 of docs/13) and may raise it there.
- Warnings (T19.8): a finished run also writes `"warnings": [codes]`, `[]` when
  there are none. The Core shows them as one item, "Yedekleme uyarısı", again
  only when the set of codes changes (docs/09 (a)). The text is in the journal.

  | Code | Meaning | What to do |
  | --- | --- | --- |
  | `rclone_deprecation` | rclone says that something this setup uses goes away, e.g. its shared Google Drive `client_id` ("is being retired and will stop working during 2026") | Read the line in the journal. For the `client_id`: make your own (rclone.org/drive, "Making your own client_id"), set it in the PC's rclone config, reconnect the remote, then `set-secret rclone-conf --replace` |
  | `undecryptable_remote` | Files in the remote folder that these passwords do not open | Look for foreign files in the Drive folder; if `list` misses archives you expect, check the two passwords |
  | `daily_not_plain` | The daily summaries are left out: the folder is a link, or not a folder | Make `<companion>/Assistant/daily` a plain folder |
  | `daily_bad_setting` | The daily summaries are left out: `SHADOW_VAULT_DIR` is not absolute, or `SHADOW_ASSISTANT_DIR` is not a relative folder without `..` | Correct `core.env` |

  Not warnings (journal only): `SHADOW_VAULT_DIR` or `SHADOW_ASSISTANT_DIR`
  unset (switched off), and no daily folder yet.
- Until `/etc/credstore/shadow-backup.rclone.conf` exists, the timer's runs
  are **skipped** (`ConditionPathExists=`): no status, no notification,
  nothing in `systemctl --failed`. With the config but without both passwords
  (and no crypt remote in the config) each run fails as `not_configured`.

#### Install (T19.1, T19.2)

1. rclone on the Pi, the same version as on the PC (`rclone version` on both).
   The Debian package is older; the official arm64 package, checked against
   the signed checksum list:

   ```sh
   v=1.75.1   # the PC's version
   d=$(mktemp -d) && cd "$d"
   curl -fsSLO https://downloads.rclone.org/v$v/rclone-v$v-linux-arm64.deb
   curl -fsSLO https://downloads.rclone.org/v$v/SHA256SUMS
   grep " rclone-v$v-linux-arm64.deb\$" SHA256SUMS | sha256sum -c -
   sudo dpkg -i rclone-v$v-linux-arm64.deb && cd / && rm -rf "$d"
   ```

   (`SHA256SUMS` is PGP-signed by the rclone author; `gpg --verify SHA256SUMS`
   after importing key `FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA`.)

2. From a copy of `deploy/linux/` on the Pi (as in "Install" step 3 above):

   ```sh
   sudo bash ~/core-install/linux/setup-backup.sh install
   ```

   It installs the files of the table, creates `<SHADOW_DATA_DIR>/backup` as
   the Core's account, enables the timer and lists the missing secrets. Safe
   to run again (after an update of these files: run it again; the Core
   updater does not install them).

   **[USER ACTION] Updating the script** (e.g. to T19.8), from the repo on the
   PC; secrets, settings and archives stay as they are:

   ```sh
   ssh <pi> "mkdir -p -m 0700 core-install"
   scp -r deploy/linux <pi>:core-install/
   ssh -t <pi> "sudo bash core-install/linux/setup-backup.sh install"
   ssh -t <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup run"
   ssh -t <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup check"   # status.json: ... warnings=none or the codes
   ssh <pi> "rm -r core-install"
   ```

   The order of the Core and the script does not matter: an older Core ignores
   `warnings`, a newer Core takes a missing list as "no warnings".

3. **[USER ACTION]** The secrets, from the PC. Nothing is printed, nothing
   goes on a command line. `<pi>` is the Pi's SSH address; `-t` lets `sudo`
   ask for its password.

   a. The rclone config. Its path on the PC: `rclone config file` (prints the
      path only). Copy it to the private folder of step 2, move it into the
      credstore and delete the copy:

      ```powershell
      scp "<path from rclone config file>" <pi>:core-install/rclone.conf
      ssh -t <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup set-secret rclone-conf < core-install/rclone.conf; shred -u core-install/rclone.conf"
      ```

      It must hold the Drive remote (`gdrive`, or `SHADOW_BACKUP_DRIVE_REMOTE`
      in `core.env`). Both machines then use the same OAuth token; that is
      fine for rclone. A refreshed token is written to a temporary copy only,
      so the credstore file never changes.

   b. The two crypt passwords, typed twice each from your password manager
      (no echo):

      ```powershell
      ssh -t <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup set-secret crypt-password"
      ssh -t <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup set-secret crypt-salt"
      ```

      If they are in your Windows user environment instead (and `sudo` on the
      Pi needs no password), pipe them; first set UTF-8 for the pipe (Windows
      PowerShell 5.1 sends ASCII, which turns non-ASCII characters into `?`
      and so a different key):
      `$OutputEncoding = New-Object Text.UTF8Encoding($false)`, then
      `[Environment]::GetEnvironmentVariable('SHADOW_BACKUP_CRYPT_PASSWORD','User') | ssh <pi> "sudo /usr/local/lib/shadow-assistant/setup-backup set-secret crypt-password"`
      (the same for `SHADOW_BACKUP_CRYPT_SALT` / `crypt-salt`; a CR is removed).
      They must be exactly the PC's: the Pi's restore test and `list` prove it
      (the PC's archives decrypt).

   c. Check, back up once, prove the restore, clean up:

      ```sh
      sudo /usr/local/lib/shadow-assistant/setup-backup check
      sudo /usr/local/lib/shadow-assistant/setup-backup run
      sudo /usr/local/lib/shadow-assistant/setup-backup list           # the Pi's and the PC's archives
      sudo /usr/local/lib/shadow-assistant/setup-backup restore-test   # T19.3: must end "RESTORE TEST: PASS"
      rm -r ~/core-install
      ```

   A secret is changed with `set-secret <name> --replace`.

#### Restore and the restore test (T19.3)

- `setup-backup restore-test [<archive>]` downloads an archive of the Pi
  (default the newest) into a temporary folder, checks that it equals the
  local copy (sha256, while one of the newest three is kept), unpacks it and
  compares every file of `data/` and `daily/` with the manifest written at
  backup time (file list, size, sha256, record counts: `RESULT: MATCH`), then
  shows, for information, the restored data against the live data folder
  (differences since the backup are expected). Exit 0 and `RESTORE TEST: PASS`
  only when everything matches. The live data is only read; nothing is left
  behind. T23.1 needs one PASS with a real backup.
- `setup-backup restore [<archive>]` unpacks an archive (default the newest
  of the Pi; a PC archive by name, see `list`) into
  `/var/lib/shadow-assistant-backup/restore/<archive>/` (must not exist). To
  bring data back: `sudo systemctl stop shadow-core`, copy the files you need
  from `restore/<archive>/data/` into `SHADOW_DATA_DIR` (and `daily/` into
  `<vault>/<companion>/Assistant/daily/`) as the Core's account, start the
  Core. Delete the restore folder afterwards.
  A restored `pc/permissions.json` brings back the switches of the backup's
  day: check "İzinler" afterwards (section 4 "Restore").
- On a new Pi: install the Core (above), rclone (step 1), `setup-backup
  install`, the three secrets (step 3), then `restore`.

Remove: `sudo systemctl disable --now shadow-backup.timer`, delete the units,
the drop-in folder, the three files in `/usr/local/lib/shadow-assistant/`,
`/etc/credstore/shadow-backup.*` and `/var/lib/shadow-assistant-backup/`
(local archives), `sudo systemctl daemon-reload`.

## 8. PC agent service (in progress)

*Status (v0.2): installed and running on the PC (service + tray, signed `pc-v*`
releases); the heading keeps "in progress" for existing links.*

Design: [docs/13](13-pi-core-and-agents.md) sections 1, 6.4 and 8. The service
connects the PC to the Core on the Pi (`ws://<pi-lan-ip>:<core-port>/agent`),
runs the power commands (T14.3), opens the tray pipe
`\\.\pipe\ShadowAssistant.Agent` and reports the session and tray state
(T14.4); the tray side of the pipe comes with T16. Details of its behaviour:
[deploy/windows/agent/README.md](../deploy/windows/agent/README.md). The PC
Core of section 3 still runs in the tray, but the tray is now started from the
installed copy next to the service (below). First real install: T14.8
(2026-12-08); it moved the service from the virtual account
`NT SERVICE\ShadowAgent` to LocalService (docs/13 8.2).

**Account:** the service logs on as `NT AUTHORITY\LocalService` with the
restricted per-service SID `NT SERVICE\ShadowAgent` in its token; "service" in
the table below means that SID (LocalService itself is given nothing). Not the
virtual account: Windows lets a virtual account not query the console session
(`WTSQuerySessionInformation`: "Access is denied"), so the service could not
tell who is signed in and opened its pipe for nobody.

| Path on the PC | What | Access (inheritance off) |
| --- | --- | --- |
| `C:\Program Files\ShadowAssistant\releases\<version>\`, `current` | The service (`ShadowAgent.exe` and its DLLs) and the tray (`ShadowTray.exe` and its DLLs) in one folder; `current` is a directory junction, the service's image path is `current\ShadowAgent.exe`, the tray's sign-in task starts `current\ShadowTray.exe`. The service accepts only a tray from here on its pipe | Administrators, SYSTEM: full; Users, service: read and execute |
| `C:\Program Files\ShadowAssistant\speech\` | Only with "Speech services without Docker" below: Python, the speech services and their models | Administrators, SYSTEM: full; Users, service: read and execute |
| `%ProgramData%\ShadowAssistant\agent\agent.json` | Pi LAN address and Core port | Administrators, SYSTEM: full; service: read |
| `%ProgramData%\ShadowAssistant\agent\agent.token` | Agent token, DPAPI (LocalMachine) | Administrators, SYSTEM: full; service: read |
| `%ProgramData%\ShadowAssistant\logs\agent.log` | Service log, 10 MB x 5 | Administrators, SYSTEM: full; service: modify; Users: read |
| Event log, Application, source `ShadowAgent` | Channel connected / dropped / refused, pipe client refused, power actions, rejected commands | |

### Install

1. **[USER ACTION]** On the Pi: `CORE_AGENT_TOKEN` (credstore) and
   `CORE_AGENT_SOURCE=<pc-lan-ip>` (`core.env`) are set (section 7). Keep the
   token at hand; it is typed into the PC below, never passed as an argument.
2. Build and publish (no admin rights needed):

   ```powershell
   cd deploy\windows\agent
   dotnet test ShadowAgent.slnx
   dotnet publish src\ShadowAgent -c Release -o publish
   cd ..\tray
   dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish   # the tray is installed with the service
   cd ..
   powershell -NoProfile -File .\test-agent-scripts.ps1   # installer tests, no admin rights
   ```

   Publish both from the same commit: the installer stops if their versions
   differ or a file both hold (`Shadow.Pipe.dll`) is not identical.

3. Check what the installer would do (no admin rights needed, changes nothing):

   ```powershell
   .\install-agent.ps1 -PiAddress <pi-lan-ip> -PiPort <core-port> -WhatIf
   ```

4. **[USER ACTION]** From an elevated PowerShell (Run as administrator):

   ```powershell
   .\install-agent.ps1 -PiAddress <pi-lan-ip> -PiPort <core-port>
   ```

   It asks for the token (hidden input). Alternatives: `-TokenFile <file>`
   (first line; delete the file afterwards) or the token piped in with
   `-TokenFromStdin` (first line; never printed, not even with `-WhatIf`):

   ```powershell
   Get-Content .\token.txt | .\install-agent.ps1 -TokenFromStdin -PiAddress <pi-lan-ip> -PiPort <core-port>
   ```

   The token is never a command-line argument. The data folder is always
   `%ProgramData%\ShadowAssistant` (no parameter for it). Each folder and file
   ACL is written whole (owner Administrators, nothing inherited, exactly the
   entries in the table above), read back, and the install stops on any
   difference. It copies the
   release (service and tray, from `agent\publish` and `tray\publish`;
   `-TrayPublishDir` for another folder, `-NoTray` for the service alone),
   creates the service (automatic start, `NT AUTHORITY\LocalService`,
   `sc privs` SeShutdownPrivilege + SeChangeNotifyPrivilege, `sc sidtype
   restricted`, restart after 5 s / 10 s / 60 s with the counter reset after a
   day), grants the account right SeShutdownPrivilege to the service SID, sets
   the folder ACLs, writes `agent.json` and the encrypted token, registers the
   event source and starts the service. An existing service under the virtual
   account is switched to LocalService (it says so).

5. **[USER ACTION]** Point the tray's sign-in task at the installed tray (normal
   PowerShell, not elevated; section 3 "Install"):

   ```powershell
   .\install-core-task.ps1 -Force
   ```

   Its default tray is now `%ProgramFiles%\ShadowAssistant\current\ShadowTray.exe`,
   started with `--repo-root <repo>` and `--node-path <node>` (the installed exe
   is not under the repository, so it cannot find the repository on its own).

6. Check: `Get-Content $env:ProgramData\ShadowAssistant\logs\agent.log -Tail 20`
   shows `agent channel connected to ws://<pi-lan-ip>:<core-port>/agent (role
   prod, ...)` and the pipe listening for the console user; on the Pi the Core
   logs `agent connected`.

A later run of `install-agent.ps1` (new publish) stops the service (it says
goodbye to the Core), copies the new version beside the old one, switches
`current` and starts it again; `agent.json` and the token are kept unless
`-PiAddress` / `-SetToken` are given. A version already installed is not
copied again (`-Force` overwrites it; exit the tray first, a running exe
cannot be deleted). A version installed before the tray was part of the
release has no `ShadowTray.exe`: the installer then stops and asks for
`-Force`.

### Change the address or the token

```powershell
.\install-agent.ps1 -PiAddress <pi-lan-ip> -PiPort <core-port>   # new agent.json
.\install-agent.ps1 -SetToken                                    # new token
```

Both stop the service, rewrite the file and start it again. A token refused
by the Pi shows in the log as `Core refused the agent (4401 unauthorized)`; the
service then tries again every 5 minutes only.

### Remove

```powershell
.\uninstall-agent.ps1 -WhatIf
.\uninstall-agent.ps1 [-RemoveFiles] [-RemoveData] [-RemoveLogs]
```

Without switches it removes the service, the account right and the event
source, and keeps the files, the settings, the token and the logs.
`-RemoveFiles` also removes the installed tray: exit it first and remove or
re-point its sign-in task (`uninstall-core-task.ps1`, or
`install-core-task.ps1 -Force -TrayPath <exe>`). In packages built before
`update-launcher.ps1` was added to the removal, `uninstall-agent.ps1
-RemoveFiles` does not know the launcher; if the root folder remains, delete
the launcher by hand.

### Speech services without Docker (T95.3)

The setup in use since 2026-12-26 (T7.5): the service runs whisper-svc and tts-svc
itself, no Docker Desktop, no sign-in needed (decision and design:
[docs/13 section 5.4](13-pi-core-and-agents.md)). It is a separate step; until it is
installed the containers of section 2 are used and nothing changes.

1. **Prepare a folder** `<source>` (downloads packages; not elevated), with Python 3.11
   from python.org:

   ```powershell
   py -3.11 -m venv <source>\whisper
   <source>\whisper\Scripts\python -m pip install -r services\whisper-svc\requirements.txt -r services\whisper-svc\requirements-cuda.txt
   py -3.11 -m venv <source>\tts
   <source>\tts\Scripts\python -m pip install -r services\tts-svc\requirements.txt
   ```

   and the models: `<source>\models\whisper\` (`config.json`, `model.bin`,
   `tokenizer.json`, ... of the faster-whisper model) and `<source>\models\voices\` (the
   content of the `tts-voices` volume).
2. **Update the PC service** to a release that has the speech host
   (`update-pc.ps1 -Now`, below); the installer refuses an older one.
3. **Dry run**, not elevated: `.\install-speech.ps1 -Source <source> -WhatIf`
4. **[USER ACTION] Install**, from an elevated PowerShell in `deploy\windows`:

   ```powershell
   .\install-speech.ps1 -Source <source> -Restart
   ```

   It copies everything to `%ProgramFiles%\ShadowAssistant\speech\` (about 6 GB;
   Administrators and SYSTEM write, the service and Users read), takes over the speech
   settings of `.env` and restarts the service. Without `-Restart` a running service finds
   it within a minute. Exit and start the tray once if it was started before step 2.
5. **Stop the containers.** While they hold ports 8701 and 8702 the service starts
   nothing; afterwards it takes over within a minute:

   ```powershell
   cd <repo>\deploy
   docker compose --env-file ../.env stop whisper-svc tts-svc
   ```

6. **Check:** `agent.log` says `whisper-svc ready` and `tts-svc ready`; `/health` of both
   answers as in section 2. The services' own logs: `logs\whisper-svc.log`,
   `logs\tts-svc.log`.

After a change of the speech settings in `.env`, of `services/` or of a model, run step 4
again. Updates of the service leave `speech\` alone.

*Oyun modu* then closes both services and starts them again, without Docker; the tray's
*Konuşma servisleri* has no start and stop any more ("Shadow servisi çalıştırıyor").
This needs the tray installed with the service. Containers that still run are stopped
when game mode is turned on, but keep the ports until then, so do step 5.

**Undo** (elevated; without `-Restart` nothing more is started, but running services go
on and keep their files), then start the containers as the script prints:

```powershell
.\uninstall-speech.ps1 -Restart
cd ..
docker compose --env-file ../.env up -d whisper-svc tts-svc
```

`uninstall-agent.ps1 -RemoveFiles` removes `speech\` too.

Script tests (no admin rights, fake service and files):
`powershell -NoProfile -File .\test-speech-scripts.ps1`. `ci.yml` (job "Windows scripts")
runs this one, `test-agent-scripts.ps1` and `test-pc-update.ps1` with both PowerShells.

### Release packages (T12.4)

The workflow `.github/workflows/pc.yml` builds the service and the tray on a
Windows runner from the same commit with one version `<X.Y>.<n>` (`X.Y` from
`VERSION`, `<n>` the workflow's run number; `-p:ShadowVersion=<X.Y>.<n>` for
both), runs both test suites (the service's Core integration test included:
the job installs `core/node_modules`; these tests are not in `ci.yml`) and
packs the two `dotnet publish` outputs (`.github/scripts/pc-package.ps1`). A
push to `main` that changes `deploy/windows/` (Markdown files excepted; the
shared pipe library `Shadow.Pipe` is under `deploy/windows/agent/src/`),
`VERSION`, the package script or the workflow, or a manual run on `main`
(Actions → PC → Run workflow), publishes the GitHub Release `pc-v<X.Y>.<n>`
(the Core's tags are `core-v…`, Android's `v…`). A PC release is never marked
"latest" (the Android app reads the latest release). Assets:

| File | What |
| --- | --- |
| `shadow-pc-<X.Y>.<n>.zip` | The release in one top-level folder `shadow-pc-<X.Y>.<n>\` (below) |
| `SHA256SUMS` | SHA-256 of the zip (`sha256sum` format) |
| `SHA256SUMS.sig` | ECDSA P-256 signature of `SHA256SUMS` (SHA-256, DER) |

| In `shadow-pc-<X.Y>.<n>\` | What |
| --- | --- |
| `VERSION` | `<X.Y>.<n>`, one line |
| `service\` | `dotnet publish` of `agent\src\ShadowAgent` (`ShadowAgent.exe`, `ShadowAgent.dll`, `Shadow.Pipe.dll`, ...); its `ProductVersion` is `<X.Y>.<n>` |
| `tray\` | `dotnet publish` of `tray\src\ShadowTray` (`ShadowTray.exe`, `ShadowTray.dll`, ...); same version |
| `scripts\` | `agent-common.ps1`, `install-agent.ps1`, `uninstall-agent.ps1`, `install-core-task.ps1`, `uninstall-core-task.ps1`, `pc-release-common.ps1`, `update-pc.ps1` (T12.5). Not the public key: the PC must never take its trust root from the package it checks |

`service\` and `tray\` are what `install-agent.ps1` takes as `-PublishDir` and
`-TrayPublishDir`; the workflow checks the package with the installer's own
checks (both versions, no differing shared file). Install from an unpacked,
verified package (step 4 of "Install"; give absolute paths, the script
resolves relative ones against the process folder, not the PowerShell
location):

```powershell
cd <folder>\shadow-pc-<X.Y>.<n>
.\scripts\install-agent.ps1 -PublishDir "$PWD\service" -TrayPublishDir "$PWD\tray" -WhatIf
```

`install-core-task.ps1` and `uninstall-core-task.ps1` look for the repository
two folders above themselves; run from the package they need `-RepoRoot <repo>`
(the tray still runs the development Core from the repository).

The workflow never publishes unsigned, and never with a key the PC cannot
check: without the secret `PC_RELEASE_SIGNING_KEY` or the committed public key
`deploy/windows/pc-release.pub`, a release run still builds, tests and keeps
the package as the run artifact `pc-package` (7 days), then fails; no tag, no
release. Until the steps below are done, every release run on `main` ends
red that way.

**[USER ACTION] Signing key, once.** A key of its own, not the Core's. On the
PC, in a folder outside the repository (Git for Windows ships `openssl`):

```sh
openssl ecparam -name prime256v1 -genkey -noout -out ec.pem
openssl pkey -in ec.pem -out pc-release.key
openssl pkey -in pc-release.key -pubout -out pc-release.pub
rm ec.pem
```

Then, from the repository folder:

```sh
gh secret set PC_RELEASE_SIGNING_KEY < ../<folder>/pc-release.key
cp ../<folder>/pc-release.pub deploy/windows/pc-release.pub
git add deploy/windows/pc-release.pub
git commit -m "chore(deploy): PC release public key"
git push
```

The push of `deploy/windows/pc-release.pub` starts the first release run by
itself; otherwise start it by hand: `gh workflow run pc.yml --ref main` (or
Actions → PC → Run workflow on `main`).

Keep `pc-release.key` offline (a password manager or an encrypted backup),
never in the repository. The workflow's Sign job (a separate Linux runner that
runs no build code) checks that the committed file is a PEM public key (a
private key there stops the run), that the secret is an unencrypted P-256 PEM
key, and that the two match; the PC updater (T12.5) verifies with that file.
A new key: repeat both steps; older releases then verify only with the old
public key.

**Verify a release by hand**, in a folder holding the three assets and
`pc-release.pub` (Git Bash):

```sh
openssl dgst -sha256 -verify pc-release.pub -signature SHA256SUMS.sig SHA256SUMS
sha256sum -c SHA256SUMS
```

Both must answer `Verified OK` and `shadow-pc-<X.Y>.<n>.zip: OK`.

### Development code signing (T12.7e)

A trial until a real code signing certificate (SignPath) replaces it: the
workflow's job "Code-sign and pack" signs our own files (`ShadowAgent.exe`,
`ShadowAgent.dll`, `ShadowTray.exe`, `ShadowTray.dll`, `Shadow.Pipe.dll`;
third-party DLLs are left as they are) with Authenticode (SHA-256, DigiCert
timestamp) before they are packed, so `SHA256SUMS` covers the signed files.
The certificate is self-signed; only a PC that trusts it (below) sees the
signature as valid. The updater and `install-pc.ps1` do not check Authenticode
signatures; nothing about installing or updating changes. Without the secrets
`PC_CODESIGN_PFX` and `PC_CODESIGN_PASSWORD` the files are packed unsigned and
the run shows a warning; with them, a missing committed
`deploy/windows/pc-codesign-dev.cer` or a PFX that is not that certificate
fails the run. The job runs only the repository's scripts and signtool (the
build with NuGet code runs in the job before it); the PFX is written to the
runner's temporary folder, imported into the runner user's store, used by
thumbprint (the password is never on a command line) and removed with its key
afterwards. Signing happens only in runs on `main` of this repository (the same
condition as the release key); other runs pack unsigned. For a stronger
boundary the two secrets can be moved to a GitHub Environment that allows only
`main` (the owner's decision).

**[USER ACTION] Create the certificate, once** (normal PowerShell, no
elevation; it asks twice for a password for the PFX):

```powershell
cd <repo>\deploy\windows
.\new-dev-codesign-cert.ps1
```

It writes `pc-codesign-dev.pfx` and `pc-codesign-dev.pfx.base64` to
`%USERPROFILE%\.shadow-assistant-signing\pc-codesign\` (`-OutDir` for another
folder; one inside the repository is refused), the public certificate to
`deploy\windows\pc-codesign-dev.cer`, removes the certificate from your
certificate store and shows the thumbprint. Then, from the repository folder:

```powershell
Get-Content "$env:USERPROFILE\.shadow-assistant-signing\pc-codesign\pc-codesign-dev.pfx.base64" -Raw | gh secret set PC_CODESIGN_PFX
gh secret set PC_CODESIGN_PASSWORD      # asks for the password
git add deploy/windows/pc-codesign-dev.cer
git commit -m "chore(deploy): PC development code signing certificate"
```

(Git Bash: `gh secret set PC_CODESIGN_PFX < ~/.shadow-assistant-signing/pc-codesign/pc-codesign-dev.pfx.base64`.)
Keep the PFX offline like `pc-release.key`; the `.base64` file can be deleted
once the secret is set.

**[USER ACTION] Trust it on this PC** (elevated PowerShell):

```powershell
cd <repo>\deploy\windows
.\trust-dev-codesign-cert.ps1
```

It checks that `pc-codesign-dev.cer` is a code signing only certificate and not
a certification authority, adds it to LocalMachine `Root` and
`TrustedPublisher` and shows the thumbprint. Check a signed release file:
`Get-AuthenticodeSignature "$env:ProgramFiles\ShadowAssistant\current\ShadowAgent.exe"`
(`Valid`, signer `CN=Shadow Assistant Dev Code Signing`).

**Undo:** `.\trust-dev-codesign-cert.ps1 -Remove` (elevated) takes it out of
both stores; `gh secret delete PC_CODESIGN_PFX` and
`gh secret delete PC_CODESIGN_PASSWORD` stop the signing (later releases are
unsigned again); delete the PFX folder.

**Risk:** the certificate sits in this PC's trusted root store and its private
key is the CI secret `PC_CODESIGN_PFX` (plus the offline PFX). Whoever gets
both the secret and the password can sign code this PC then trusts as
coming from a trusted publisher. It is limited to code signing (its only
enhanced key usage; not a CA, so it cannot issue other certificates) and
expires after 5 years. Remove it (`-Remove`) when it is not needed, and at once
if the secret may have leaked.

### Automatic updates (T12.5)

`deploy/windows/update-pc.ps1` (packed into every release, installed as
`releases\<version>\scripts\update-pc.ps1`) installs the newest
`pc-v<X.Y>.<n>` of the installed `X.Y`, after verifying `SHA256SUMS.sig` with
`%ProgramData%\ShadowAssistant\updater\pc-release.pub` (Administrators and
SYSTEM only; never taken from a package) and the package's SHA-256. It switches
`current` and starts the service. When Windows refuses that start (seen right
after an update: "access denied", System log event 7000, while the antivirus
still scans the new, unsigned executable), it tries again after 5, 10, 20, 40
and 60 s (6 attempts, at most 135 s of waiting; each logged as `starting the
service failed (attempt n/6), retrying in X s`). Once the service has started,
the updater waits up to 60 s for it to write
`%ProgramData%\ShadowAssistant\agent\health.json` with the new version, and
rolls back otherwise (the version goes into `updater\failed`, event 1101). A
start refused on all 6 attempts is rolled back the same way; a service that
starts but fails the health check is not started again.
Modes, full behaviour and exit codes: `Get-Help .\update-pc.ps1 -Full`. Log:
`%ProgramData%\ShadowAssistant\logs\updater.log`. The scheduled task and the
first install come from `install-pc.ps1` (below).

Tests (no admin rights, temporary folders and a fake service only; they also
cover `install-pc.ps1`):

```powershell
powershell -NoProfile -File .\test-pc-update.ps1
pwsh -NoProfile -File .\test-pc-update.ps1
```

### First install from a release (T12.6)

`deploy/windows/install-pc.ps1` runs from the repository clone (it is not in
the package) and trusts only the repository's `deploy/windows/pc-release.pub`:
without that file, or with anything but one P-256 public key in it, it stops
before downloading anything. It picks the newest `pc-v<X.Y>.<n>` (`X.Y` from
`VERSION`; `-Version X.Y` for another series, `-Version X.Y.Z` for exactly
one release), downloads and verifies it with the updater's own code, then:
runs the package's `scripts\install-agent.ps1` (service and tray, absolute
paths), copies the package's `scripts\` into `releases\<version>\scripts\`,
writes the public key to `%ProgramData%\ShadowAssistant\updater\pc-release.pub`
(Administrators and SYSTEM only), copies the repository's
`deploy/windows/update-launcher.ps1` to
`%ProgramFiles%\ShadowAssistant\update-launcher.ps1` (Administrators and
SYSTEM write, users read; ACL and content checked), registers the task
`\ShadowAssistant\Shadow Assistant PC update` (SYSTEM, daily at 04:00 plus up
to an hour; a missed run starts once the PC is on, and there is no start-up
trigger because Norton blocked it as a start-up item, T12.7f; it runs `powershell.exe -File` on
that launcher, which starts `current`'s `update-pc.ps1 -Scheduled`, else the
newest release's) and runs the package's
`scripts\install-core-task.ps1 -Force -RepoRoot <this clone>` (the tray's
sign-in task). It holds the updater's lock while it runs and stops if an
interrupted update left `updater\pending`. An existing
`%ProgramData%\ShadowAssistant` or `updater\` is used only when no
non-administrator can change it (owner Administrators or SYSTEM; no entry
letting a user, Users, Authenticated Users or Everyone write, delete, change
its ACL or take it over; the service's own grants from `install-agent.ps1` are
fine); otherwise it stops before writing anything: check the folder, remove it
and run the script again. The same applies to a leftover `updater\install-*`
folder of an interrupted install: it is removed only when safe, otherwise
remove it by hand.

**[USER ACTION] Install**, once the public key is committed and the first
release `pc-v<X.Y>.<n>` is published (section "Release packages" above),
signed in as the account that uses the tray. First the dry run from a
**normal (not elevated)** PowerShell: it downloads and verifies the release
into your temporary folder and runs every step with `-WhatIf` (an elevated
dry run works too, but then runs the package's `install-agent.ps1` with
administrator rights from a folder under your user's temporary folder, so
prefer the unelevated one):

```powershell
cd <repo>
git pull
cd deploy\windows
.\install-pc.ps1 -WhatIf      # unelevated: downloads and verifies, changes nothing
```

Then the install from an **elevated** PowerShell (Run as administrator):

```powershell
cd <repo>\deploy\windows
.\install-pc.ps1              # this PC already has agent.json and the token
```

On a PC without the agent yet add `-PiAddress <pi-lan-ip> -PiPort <core-port>`
(it asks for the token, or `-TokenFile <file>`). `-SetToken` and `-Force` are
passed to `install-agent.ps1`. The tray task is registered again with
`-Force`: if it was installed with `-NodePath` or `-LogDir`, give them again;
`-NoCoreTask` leaves it alone (e.g. when the elevated account is not the one
that signs in: then run `install-core-task.ps1 -Force -RepoRoot <repo>` from
that account). Check afterwards:

```powershell
Get-ScheduledTask -TaskPath '\ShadowAssistant\' | Format-Table TaskName, State
& "$env:ProgramFiles\ShadowAssistant\current\scripts\update-pc.ps1" -Check
```

**Using the updater by hand** (elevated PowerShell):

```powershell
$u = "$env:ProgramFiles\ShadowAssistant\current\scripts\update-pc.ps1"
& $u -Check      # what would be installed; changes nothing
& $u -DryRun     # download and verify only
& $u -Now        # update now (also while automatic updates are off)
& $u -Disable    # the task then does nothing
& $u -Enable
Start-ScheduledTask -TaskPath '\ShadowAssistant\' -TaskName 'Shadow Assistant PC update'
Get-Content "$env:ProgramData\ShadowAssistant\logs\updater.log" -Tail 30
```

A release that failed its health check is listed in
`%ProgramData%\ShadowAssistant\updater\failed` and never tried again; to allow
it, delete its line (or the file) from an elevated editor:
`notepad "$env:ProgramData\ShadowAssistant\updater\failed"`. A new `X.Y`
series is never installed by the updater: run `install-pc.ps1 -Version X.Y`.

**Re-register the updater task** (e.g. one registered before T12.7 with an
`-EncodedCommand`, or one an antivirus removed): from an elevated PowerShell,
`.\install-pc.ps1 -Version <installed X.Y.Z> -NoCoreTask` (the installed
version is the folder `current` points to:
`(Get-Item "$env:ProgramFiles\ShadowAssistant\current").Target`).
It keeps the installed files, rewrites the launcher and replaces the task.

**Remove:** `uninstall-agent.ps1` also removes the updater task (section
"Remove" above). The folder `%ProgramData%\ShadowAssistant\updater\` (key,
failed list) stays; remove it by hand if wanted.
