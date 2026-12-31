# Shadow Assistant tray app

`ShadowTray.exe` (C#, .NET 10, WinForms) is the PC side of Shadow Assistant in your
Windows session: it shows the state of the Shadow service (`ShadowAgent`) and of the
Pi in the notification area and carries out what needs the desktop (docs/13 §3).
The `\ShadowAssistant\Shadow Assistant Core` scheduled task starts it at sign-in
(`..\install-core-task.ps1`). Full guide: [docs/05-deploy.md](../../../docs/05-deploy.md).

## What it does

Since T16.1 the production Core runs on the Pi. The tray has **no connection of its
own to a production Core** and carries no chat:

- **Service pipe** (`\\.\pipe\ShadowAssistant.Agent`, docs/13 §3.1-§3.2): all tray
  traffic goes through it. Before anything is written the tray checks that the pipe
  server is the installed service. It reconnects by itself (1 s doubling to 30 s;
  5 min after a pipe protocol mismatch).
- **Desktop commands** (`pc_request` -> `pc_response`, T16.2), the **desktop state**
  (`tray_state`: locked, full screen, game mode) and the **mirror** (T16.3) run over
  that pipe. The mirror target is logged at every start (`mirror target: rehearsal
  (...)`, docs/13 §7.5; setting `SHADOW_MIRROR_TARGET`).
- **Vault pull** (T102): the Pi pushes its notes to the vault's remote, and the tray
  brings the vault clone on this PC up to date: one minute after the start, then every
  hour, not while the development switch is on. Only with the mirror target `live`, and
  only if `SHADOW_VAULT_DIR` is the top folder of a git clone whose branch has an
  upstream; otherwise one log line says why it is off. A round fetches, tries the merge
  in memory (`git merge-tree`) and, when that is clean, merges exactly that commit
  (fast-forward where possible). It is skipped while another git operation is in progress
  or a file to update is open in another program. It never stashes, rebases, resets,
  checks out, cleans or pushes, and git never asks for a sign-in. A conflict,
  uncommitted changes in a file that comes in, or a file git does not track in its place
  (ignored ones too): nothing is changed and one balloon "Vault güncellenemedi: ..."
  names the files, again only after the problem was solved or changed. Network and
  sign-in failures are only logged, with one balloon when every round failed for 24
  hours. A merge that git started and could not finish is undone (`git merge --abort`),
  told, and not run again until there is a new commit on either side or the tray
  restarts. A leftover `.git\index.lock` makes every round wait (one log line). Needs git 2.41 or newer. Off with `SHADOW_VAULT_PULL=off`. Code: `VaultPull.cs`,
  `GitRunner.cs`.
- **Vault problems solved with Claude** (T103): with `SHADOW_VAULT_CLAUDE` on (default) a
  round first tries to solve what the vault pull above would tell. Local changes in the
  way are backed up and committed, only those files, with your hooks and signing; not
  while one was changed in the last 10 minutes. For a conflict the tray gives the merge
  base, the local and the remote text to the Claude Code CLI of this PC (`claude.exe`,
  your own sign-in, model `sonnet`, no tools, no API key, text over stdin only). It
  makes a merge commit from the answer beside the vault and moves to it with the checks
  above. **The conflicting notes go to Anthropic**: the whole three texts when they fit in
  96 KB, else the part that differs, and up to 3 commits a side that changed the note
  (time, subject, a small diff of that note; no names or addresses, no subject that says
  "Private" or belongs to a commit that also changed something there, and no diff at
  all when there is such a commit).
  - Yours alone, as before: anything below a top folder `Private` (never opened, backed
    up, committed or sent), files other than UTF-8 `.md .txt .json .csv .yml .yaml`,
    more than 200 KB a file, 400 KB in all or 96 KB to send, a file deleted or renamed
    on one side, ignored files, and a file staged and then changed again.
  - The tray compares the texts line by line and takes over what only one side changed;
    Claude answers only for the regions both sides changed. Where both added something,
    every line of both must stay. Where both replaced the same lines, Claude may also
    combine them (only words, numbers, dates and links of the two sides, none lost;
    not when both changed a number or a link) or choose one side, and must say which. A version with more lines than it replaced, or
    more than twice the words of the other plus 10, is never dropped.
  - An answer that breaks a rule, leaves conflict markers or invalid JSON, or that Claude
    calls a risk changes nothing, and you are told once. Of a change time like `updated:`
    that both sides added, the local line is enough. A pair of commits is asked about
    once, three times if there is no answer.
  - The balloon says how often one side was chosen. What was chosen or combined is in
    `claude-kararlar.md` in the backup folder, with both versions.
  - Backups: `%LOCALAPPDATA%\ShadowAssistant\vault-claude\backup`, the newest 20.
  - A merge commit made this way runs no commit hooks; `commit.gpgSign` is followed.
  - Conflicts need git 2.43 or newer; with an older one they are only told.
  - A file a stopped merge left is committed only when it is whole, else told.
  - An `index.lock` older than an hour is told once and never deleted.
  - Code: `VaultPull.Claude.cs`, `VaultMerge.cs` and `VaultMergeFile.cs` (the
    rules), `ClaudeCli.cs`.
- **O5**: without the service or without the Pi link the tray sends nothing and only
  shows the state; the PC functions (desktop commands, mirror, PC speech, development
  switch on) are unavailable. The UI in the browser talks to the Pi directly and is
  not affected (docs/13 §3.4).
- **Development Core**: the tray still has its Core supervisor, but it runs the Core
  from the repo root (`node core\dist\index.js`) **only while the development switch
  is on** (below). Supervision is as before: restart after a crash with backoff (5 s
  doubling to 5 min, reset after 10 min of uptime), give up after 20 short runs in a
  row, no restart after a clean exit (code 0); a Core that already answers the
  configured address is watched instead of started twice; the Core runs in a job
  object with *kill on close*, so it ends with the tray.
- Writes its own `[tray]` lines and the development Core's output to
  `%LOCALAPPDATA%\ShadowAssistant\logs\core.log`, rotated at 10 MB, keeping 5
  old files (`core.1.log` ... `core.5.log`).
- One instance per sign-in session: a second start shows "Shadow Tray zaten
  çalışıyor" (a message box; one click) and exits with code 0, starting
  nothing (named mutex `Local\ShadowAssistantCoreRunner`, shared with `run-core.ps1`).

## Icon and menu

States (docs/13 §3.3):

| Icon | State | Meaning |
| --- | --- | --- |
| grey | "Shadow servisi çalışmıyor" | no pipe to the service (also: the service speaks another pipe protocol) |
| red | "Pi'ye ulaşılamıyor" | pipe up, but the service's channel to the Pi is not connected (or the Pi refused it: "Pi bağlantıyı reddetti") |
| yellow | connected, with a problem | Pi link up, but a service the Core reports is not `ok`, or no `core_status` yet |
| green | connected | Pi link up and every service the Core reports is `ok` (or disabled) |
| blue | development | the development switch is on or turning on, or the service talks to the development Core (`link.target:"dev"`); the tooltip starts with "Shadow Assistant (GELİŞTİRME):" |

With **Oyun modu** on, the icon of every colour carries a dark pause mark
and the tooltip starts with "Shadow Assistant (oyun modu):". A white dot (top right)
means unread notifications.

Menu (right click):

- status lines: Servis (with its version), Pi (or Geliştirme Core'u while the service
  talks to it), the local development Core while the switch is on, then every service
  of the last `core_status` (e.g. "whisper-svc: kapalı (timeout)"; whisper-svc idle is
  "hazır (boşta, model kaldırıldı)"). Counts and service lines that are not current
  (service or Pi down) stay visible and are marked "güncel değil", never reset to 0.
  Version notices (T16.6): another `X.Y` between tray and service, `link.warnings`
  (`version_base`: the service and its Core differ), and the refusal on a pipe
  protocol mismatch. "PC işlevleri kapalı" while O5 holds.
- **Arayüzü aç** (also double click): opens the Pi's UI (`SHADOW_PI_UI_URL`,
  `https://<pi-lan-ip>:<tls-port>/`) in the default browser. The tray knows the Pi's
  address only for this. Unset or not an `https://` address: the item is disabled and
  a status line says why. The browser is opened **through explorer.exe** (the shell's
  ShellExecute, see `ShellLauncher.cs`), not as a child of the tray: Task Scheduler
  runs the tray inside a job object and kills the whole job when the task ends; a
  browser started by the tray would die with it. Without a desktop shell the tray
  starts the browser itself (logged).
- **Shadow'a konuş** (T41.2), also with the global hotkey shown next to it
  (`SHADOW_TALK_HOTKEY`, default Alt+Shift+Space): the first press listens, the next
  one sends. The **mini window** opens at the bottom right of the main monitor, on top
  of everything and without taking the keyboard: the Pi's UI at `?mini` in a WebView2.
  It closes 8 s after the answer (up to a minute for a long one that a call kept silent; not while the pointer is over it or a card waits);
  Esc cancels while it listens; "Büyüt" opens the full UI. The page records, sends and
  speaks; the tray has no token, and audio only for "Hey Shadow" (below).
  - *First use:* the window asks for the device token once. It is kept in the window's
    own browser profile, `%LOCALAPPDATA%\ShadowAssistant\webview` (separate from the
    browser's, so voice settings made in the browser do not apply here). Delete that
    folder while the tray is closed to forget it. Windows' microphone privacy setting
    must allow desktop apps.
  - It is closed completely after 10 minutes without use and in game mode (there a
    press only shows a balloon).
  - It needs the Microsoft Edge WebView2 Runtime (part of Windows 11); without it a
    balloon says so and the rest of the tray works.
- **"Hey Shadow" ile uyandır** (T42, on by default; kept per PC): say "Hey Shadow" and the
  command, in one breath or after a pause. The mini window opens as for the hotkey and
  sends by itself after 1.5 s of silence. A press of the hotkey sends what was said at once
  (nothing yet: it closes), Esc cancels; if nothing is said for 8 s it closes silently.
  While Shadow speaks in the mini window it cuts in: the answer stops, and goes on if nothing
  is said (switch "Konuşurken de dinle" in the UI's settings,
  [docs/20](../../../docs/20-wake-word.md#while-shadow-speaks)). Clicks and sound much quieter
  than the voice (a television further away) do not count as speech; with one that is
  about as loud it may take up to 30 s, so press the hotkey.
  - The item says whether it listens: "dinliyor", or why not (no microphone, refused by
    Windows, game mode, the Pi's UI is too old, "model yok"). It uses the default microphone and
    follows a change of it; without one it tries again every 5 s (one log line per cause).
  - **"Mikrofon açılamıyor"** (a balloon, once): for 12 s the microphone gave neither audio nor
    an error. An antivirus that asks about every new program does that, and each release is a new
    program to it: until its window is answered, the audio of the whole PC may wait. Over a
    fullscreen program the window is not seen, and Windows may keep the balloon back there too.
    It is shown again only after there was audio in between. Norton is named when its service runs.
    The same balloon comes when the mini window's own recording (after the hotkey) gets nothing for
    as long, also with this item off; one balloon when both wait. A quiet microphone gives audio
    too, so silence in the room does not bring it. It needs a UI on the Pi that reports its microphone (T97.4).
  - **The microphone is open all the time it listens**, so Windows shows its microphone
    sign, and an open microphone can keep the PC from going to sleep by itself. A
    Bluetooth headset that is the default microphone stays in its call mode (poorer
    sound). It is closed when the item is off, in game mode and while the session is locked.
  - **In a call it pauses** ("duraklatıldı: Discord mikrofonu kullanıyor"), see the next item.
  - **The model is not part of the tray.** It is installed on the Core
    ([docs/20](../../../docs/20-wake-word.md#the-model)); the tray gets it through the mini
    window's page, checks its sha256 and keeps it in
    `%LOCALAPPDATA%\ShadowAssistant\wakeword\`. Without one the item says "model yok", the
    microphone stays closed and everything else works.
  - The sound is checked on this PC (onnxruntime on the CPU, one thread; the two general
    models are in `wakeword\` next to the exe) and kept in memory for three seconds. Nothing is stored, sent or logged
    before the phrase; then the command goes to the page, and the log gets one line
    (`talk: WakeWord`).
  - **It woke by itself?** The small red dot in the top right corner of the mini window ("Yanlış
    uyandı") closes it and stores the 3.5 s that woke it in
    `%LOCALAPPDATA%\ShadowAssistant\wakeword\false-wakes\` (the newest 300, only on this PC,
    [docs/20](../../../docs/20-wake-word.md#false-wakes)). Delete the files there whenever you like.
  - The personal training and the sensitivity are made in the UI's settings. The tray gets
    them from the mini window's page whenever it is open, and loads it hidden a minute after
    its own start (without an answer or a model again after 5 and 30 minutes, then every 4
    hours; so it also notices that a Pi whose UI was too old has been updated, or that a
    model was installed). It keeps them in
    `%LOCALAPPDATA%\ShadowAssistant\wake.json` with the switch.
- **Mikrofonu başka program kullanırken** (T105): while another program records from any
  microphone (Discord, a meeting), "Hey Shadow" is paused with the tray's microphone closed,
  and the mini window shows its answers without speaking them. The hotkey works as always, a
  command that is being recorded and an answer that is being spoken end first, and urgent notifications are
  still spoken. It starts after about 2 s and ends about 3 s after the program stops.
  - "Dinlemeyi duraklat, yanıtları seslendirme" switches it off (on by default).
  - "… programını yok say" is there for the program that has the microphone now: for one that
    always keeps it open. Ignored programs stay in the list with a check mark; a click takes
    them off again. The switch and the list (`pauseInCall`, `ignoredPrograms`) are in `wake.json` too.
  - **It pauses and resumes again and again?** A virtual microphone (NVIDIA Broadcast and the
    like) may record the real one only while some program uses the virtual one. If that is the
    default microphone, the tray's own listening makes it record, the pause ends that, and so
    on. The log has a line with the program's name for each pause and its end. Remedy: "… programını yok
    say" for the virtual microphone's program, there while it is paused; the calls themselves still count.
  - Windows' audio sessions say who records; looking opens no microphone. If they cannot be
    read, or give no answer for 10 s, the log says so and it goes on as without a call.
  - Without speech needs a UI on the Pi that knows it; an older one goes on speaking.
- **Geliştirme (N)** / **Bildirimler (M)** / **İzinler (K)**: open the Pi's UI at
  `#dev` / `#notifications` / `#permissions`. N, M, K are the `core_status` counts
  the service forwards (docs/13 §1.8: numbers only, no titles or contents). When M
  rises, one balloon says "K yeni bildirim" (a count, never a text; the first count
  is only the baseline; stale and development counts never show one). In
  development mode (blue icon) the three items read e.g. "Bildirimler (2)
  (geliştirme)" and their tooltip says so; a click still opens the Pi's UI (plan 8.5).
- **Geliştirme anahtarını aç / kapat** (T16.4, docs/13 §2.3): on starts the
  development Core and the development UI, then sends `dev_switch {on:true}`; the
  service asks the Pi and switches its channel to the development Core. A refusal
  (`no_ack`, `not_configured`, `no_session`, `failed`), no answer within 20 s, a lost
  pipe or the service giving up on an unreachable development Core
  (`dev_unreachable`) turns the switch off again and stops what the tray started, so
  a failed switch leaves nothing running; the reason is a status line. Off sends
  `dev_switch {on:false}`, then stops the development Core and UI; Çıkış does the
  same. On needs the service and the Pi link (O5); off is always possible while on.
- **Geliştirme arayüzü** (only while the switch is on): the development Core's UI,
  served by the tray from `ui\dist` at `http://localhost:8703/` (Kestrel, loopback
  only, static files, GET/HEAD, Host header limited to loopback names; port
  `SHADOW_UI_PORT`), opened with the development Core's address (`?core=`, see
  Settings). Build the UI first (`npm run build` in `ui\`).
- **Konuşma servisleri (Docker)**: `docker compose --env-file ..\.env up -d`
  / `down` in `deploy\` (docker.exe started directly; output goes to
  `core.log`). Disabled when docker.exe is not found (PATH, else Docker
  Desktop's default folder). When the service runs the speech services itself
  (`speech\speech-host.json` beside the tray's `current\`, docs/13 §5.4) the item reads
  "Konuşma servisleri (Shadow servisi çalıştırıyor)" and is disabled, and game mode
  below only changes the setting; the service closes or starts them. Turning it on also
  stops containers left from before (30 s at most, only while Docker is running). A
  failure is told, game mode is on all the same, and three more tries follow in the background
  (after 15, 30 and 60 s) unless game mode is turned off or the tray ends. A balloon says how
  they ended; when they failed, the Core also raises a notification
  (`tray_state.pc.speechContainersLeft`, docs/09 (e)). No container is started.
- **Oyun modunu aç / Oyun modunu kapat** (the label names the action a click
  performs): frees the GPU, CPU and memory for a game. On runs
  `docker compose --env-file ..\.env stop whisper-svc tts-svc`, off runs
  `... up -d whisper-svc tts-svc` (`up -d`, not `start`: it also recreates a
  container that `down` removed meanwhile, and does nothing to a running
  one). One docker command at a time, each with a time limit (90 s; 15 min for
  the menu's `up -d`, which may build an image): one that hangs is ended with
  its child processes and a balloon says that the outcome is unknown. If the
  images are gone, turning game mode off may need longer than 90 s to build
  them: use "Başlat" once. The check only moves when docker
  succeeded; on failure a balloon says so (details in `core.log`) and nothing
  changes. While game mode is on, both being down is expected: their lines
  read "whisper-svc: oyun modu" and "tts-svc: oyun modu" and they never turn the icon yellow. The change
  is reported to the service at once (`tray_state.pc.gameMode`). The Core can
  ask for the same switch (`pc_game_mode_on` / `pc_game_mode_off`, docs/11 T91);
  the tray says so with `tray_state.pc.gameModeControl: true`.
  The setting is kept in `%LOCALAPPDATA%\ShadowAssistant\tray-state.json`
  (`{"gameMode": true}`; missing or unreadable = off, logged). A tray started
  with game mode on shows a balloon, the pause mark and the menu check, and
  runs the stop command once more in case a container was started in
  between. Turning game mode off without docker.exe only clears the setting.
- **Logları aç**: the log folder (`core.log`, `backup.log`).
- **Çıkış**: turns the development switch off (if on), stops the development Core
  cleanly, then exits.

### Clean stop

This applies to the development Core (the only Core the tray starts).


The Core shuts down gracefully on SIGINT (closes the WebSocket server and
sessions, flushes the usage log, exits 0). On Windows a SIGINT is a Ctrl+C
console event. The tray does not raise it itself: it starts its own exe once
more as a short-lived helper (`ShadowTray.exe --send-ctrl-c <pid>`, no
window) that attaches to the Core's (window-less) console, ignores Ctrl+C
itself, raises it there and exits. That way a late event can never reach
the tray, and the tray never has to change its own Ctrl+C handling (which
the next Core would inherit). If the helper fails, or the Core has not
exited after 10 s (5 s at sign-out / shutdown) the tray kills the job, i.e.
the Core and everything it started. SIGTERM cannot be delivered on Windows.

Right after a start the Core may not have registered its handler yet (it
does so right after it starts listening), and a Ctrl+C then ends node
without the clean shutdown. So a stop first waits for the Core's first
`/health` answer of that run, at most until 5 s after its start; a Core
running longer is signalled at once. Then Ctrl+C, then the kill fallback.
At sign-out / shutdown the whole stop (this wait, the helper, the 5 s
grace) fits in 6 s: the wait is cut to leave the grace, a helper still
running at the deadline is given up on, and the Core is killed by then.
A stop never signals or kills a Core that has already exited, and Başlat
pressed while a stop is still finishing starts the Core once it has.

Why Ctrl+C and not Ctrl+Break (the Core also shuts down cleanly on SIGBREAK
from this version on): Ctrl+Break would change nothing that matters here.
The tray has no console, so a helper attached to the Core's console is
needed either way; Ctrl+Break cannot be ignored the way the helper ignores
Ctrl+C, so the helper would need a real handler; and targeting only the
Core's process group would need `CREATE_NEW_PROCESS_GROUP`, which
`Process.Start` cannot set. And an older Core build (no SIGBREAK handler)
is ended at once by Ctrl+Break, while Ctrl+C stops every build cleanly.

`dotnet ShadowTray.dll` (e.g. from the build folder) works too: the helper
is then started as `dotnet ShadowTray.dll --send-ctrl-c <pid>`. The
scheduled task uses the installed `ShadowTray.exe` (see Build below).

## Settings

Each value: command-line argument, else environment variable, else default.
An unknown argument is logged as a warning and ignored (the Core still
starts); a known one without its value keeps the Core from starting.

| Argument | Environment | Default |
| --- | --- | --- |
| `--repo-root <dir>` | `SHADOW_REPO_ROOT` | first folder above the exe that has `core\` and `services.yaml` |
| `--node-path <exe>` | `SHADOW_NODE_PATH` | `node.exe` from PATH |
| `--log-dir <dir>` | `SHADOW_CORE_LOG_DIR` | `%LOCALAPPDATA%\ShadowAssistant\logs` |

The installer writes the resolved repo root and node path into the task's
arguments. The development Core's port is `SHADOW_DEV_CORE_PORT` from the
environment, else the repo-root `.env` (or `SHADOW_ENV_FILE`), else **8710**; an
invalid value (not a port 1024-65535) is logged as a warning and 8710 is used. `SHADOW_UI_PORT` (default
8703) the same way. `CORE_HOST` / `CORE_PORT` are not read by the tray (they may
still name the production Core this PC ran before T16.1).
`SHADOW_REPO_ROOT`, `SHADOW_NODE_PATH` and `SHADOW_CORE_LOG_DIR` are read
from the environment only, never from `.env` (see `.env.example`).

Read the same way (environment, else `.env`):

| Setting | Meaning |
| --- | --- |
| `SHADOW_PI_UI_URL` | The Pi's UI for "Arayüzü aç" and the count items, e.g. `https://pi.example:8443/`. Only an absolute `https://` address with a host, without user info or `#fragment`; anything else disables the items (status line and log say why). |
| `SHADOW_TALK_HOTKEY` | Global key of "Shadow'a konuş", default `Alt+Shift+Space`; `off` = none. Ctrl, Alt, Shift, Win and one key: a letter, a digit, F1-F24, Space, Pause, Insert, Delete, Home, End, PageUp, PageDown or an arrow. Only F keys and Pause work without Ctrl, Alt or Win. AltGr counts as Ctrl+Alt, so avoid Ctrl+Alt with a key that types a character. An invalid value gives a warning in the log and no hotkey; a key another program has gives a balloon. The menu item always works. Read at start. |
| `SHADOW_WAKE_WORD` | `off`: never listen for "Hey Shadow", whatever the menu says. Default `on`: the menu switch decides. Anything else counts as `off`, with a warning in the log. Read at start. |
| `SHADOW_MIRROR_TARGET` | Mirror target `rehearsal` (default) or `live` (docs/13 §7.5, changed by hand in T23.2). |
| `SHADOW_VAULT_PULL` | `off`: the vault clone is not pulled (see "Vault pull" above). Default `on`. Anything else counts as `off`, with a warning in the log. Read at start. |
| `SHADOW_VAULT_CLAUDE` | `off`: problems of the vault pull are only told, nothing is committed or sent to Claude (see "Vault problems solved with Claude" above). Default `on`. Anything else counts as `off`, with a warning in the log. Read at start. |

The tray starts the development Core with `SHADOW_ROLE=dev`, `CORE_HOST=127.0.0.1`,
`CORE_PORT=<SHADOW_DEV_CORE_PORT>` and `SHADOW_DATA_DIR=<mirror data root>` in its
process environment (they win over `.env`; the "starting Core" log line lists them).
The data root follows `SHADOW_MIRROR_TARGET`, so the development Core reads the folder
the mirror writes to: rehearsal `%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\data`,
live `<SHADOW_VAULT_DIR>\.shadow-assistant` (docs/13 §7.5, T21.2). A `SHADOW_DATA_DIR`
in `.env` is not used for it. The tray does not create the folder; the Core reads a
missing one as empty and writes only below its `dev\`. With `live` and no usable
`SHADOW_VAULT_DIR` the development Core does not start (start problem in the menu). The Core then marks its log lines,
its UI ("dev" band) and its own notifications with "[dev]" and speaks no urgent
notification (docs/13 §7.7, T21.1, T21.7).

The service's `agent.json` `dev.port` must be the same number as
`SHADOW_DEV_CORE_PORT` (8710 unless you change both), or the service cannot reach
the development Core after the switch (it then returns to the Pi after 60 s,
`dev_unreachable`). The tray cannot read `agent.json` (docs/13 §8.3), so this is
the one rule to keep. If the port is taken, the Core stops with a `fatal:` line in
`core.log` naming the address and the setting (T21.6).

"Geliştirme arayüzü" opens the development UI with the development Core's address in
its query: `http://localhost:8703/?core=ws%3A%2F%2F127.0.0.1%3A8710%2Fws` (with the
default ports), so the address need not be typed in (plan 8.5). The UI takes `core`
only on a page served over `http://` from localhost / 127.0.0.1 / [::1], and only as a
`ws://` address written exactly as `ws://<host>:<port>/ws` with one of those hosts
and a port 1024-65535 (the same range `SHADOW_DEV_CORE_PORT` accepts);
anything else is ignored and the stored address (or the connect screen) is used as
before. The passed address is used for that page only and never stored: the stored
address changes only when you press "Bağlan" on the connect screen. The device token
is still entered once on the connect screen (it is kept for that page's origin).

### Decisions taken for T16.1 / T16.4 (team lead, 2026-12-05)

1. `UiServer` and `CoreSupervisor` run only while the development switch is on: on =
   start the development Core and UI, then `dev_switch {on:true}`; off, a refusal,
   `dev_unreachable`, a lost pipe, no answer in 20 s or Çıkış = `dev_switch
   {on:false}` where something was sent, then both stop. A normal start starts no Core.
2. "Arayüzü aç" uses `SHADOW_PI_UI_URL` (https only); unset or invalid disables it.
3. The tray's own `/health` polling of the production Core is gone; counts and
   service lines come from the service's `core_status`.
4. Without the service or the Pi link the tray sends nothing; turning the switch off
   stays possible while it is on.

## Build and test

Needs the .NET 10 SDK to build; running needs the .NET 10 Desktop Runtime and
ASP.NET Core Runtime (both come with the SDK). "Hey Shadow" also needs the Microsoft
Visual C++ Redistributable 2015-2022 (x64), for `onnxruntime.dll`; it is not part of the
package, most PCs have it. Without it the menu item says "çalışmıyor, loga bakın", the log
names it, and the rest of the tray works. From this folder:

```powershell
dotnet build ShadowTray.slnx
dotnet test ShadowTray.slnx
dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish
```

`..\install-agent.ps1` (elevated) copies `publish\` into
`%ProgramFiles%\ShadowAssistant\releases\<version>\` next to the PC agent
service, and `..\install-core-task.ps1` starts
`%ProgramFiles%\ShadowAssistant\current\ShadowTray.exe` with `--repo-root` and
`--node-path` by default: the service accepts only a tray from there on its
pipe (docs/13 3.1, 8.4), and the installed exe cannot find the repository on
its own. `publish\ShadowTray.exe` started by hand runs the Core, but gets no
pipe. The tray app locks its files while running: stop it (menu → Çıkış, or
`Stop-ScheduledTask`) before publishing or installing again.

If `dotnet` on PATH is a runtime-only install without the SDK, call the SDK's
`dotnet.exe` by its full path.

Layout: `src\ShadowTray\` (the app; pipe client, supervisor, backoff, log
rotation, status logic (`TrayStatus.cs`), the development switch (`DevSwitch.cs`)
and settings are plain classes without WinForms), `tests\ShadowTray.Tests\`
(xUnit).
