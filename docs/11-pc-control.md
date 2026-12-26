# 11 - PC control (`pc-svc`) and the switched permission list

Status: design (T17.1 in the vault plan). Builds on the protocol
([`02-core-protocol.md`](02-core-protocol.md)), the router and tier 0
([`04-router.md`](04-router.md)), the tray app
([`05-deploy.md`](05-deploy.md#3-core-tray-app-started-by-a-scheduled-task)), the
Development tab and learned rules ([`08-learning-fast-path.md`](08-learning-fast-path.md))
and the notification producers ([`09-notification-producers.md`](09-notification-producers.md)).
Examples use generic names; nothing here or in the implementation may hold
hosts, addresses, tokens or account names.

> **v0.2 (T13/T14/T23, vault plan T24.2):** the Core no longer runs on the PC. It runs
> on the always-on Linux box (docs/13). On the PC only the Windows service `ShadowAgent`
> and the tray `ShadowTray` remain; the service dials the Core over the **agent
> channel** `/agent` (docs/13 §1, frames §5.2) and passes desktop requests to the tray
> over a local pipe. The sections "Core without a session" and "Transport and
> authentication" below (loopback `/pc`, token file in the user profile) describe the
> v0.1 design and are kept for history; the action catalogue (D2), the permission list
> (D3), the request flow (D4, with `/agent` in place of `/pc`) and target resolution
> (D5–D8) still apply. PC tools are hidden while the PC is off (T13.2); `pc_status`
> (T68.1) and `pc_wake` (T65) stay visible.

## Problem

Shadow controls the home through Home Assistant but cannot touch the PC it runs
on: open an app or a site, search, change the volume, pause music, lock the
screen, sleep or shut down, start a game. The user wants this from the phone and
from the PC, by voice or typing, under a permission list the user alone
controls.

## Fixed user decisions (2026-11-13; not reopened here)

1. A **"İzinler"** page in the UI (under the ⋮ menu): one row per action + one
   switch. Everything is **off** by default.
2. A request that is not allowed: Shadow says "bu komut izinli değil" and does
   nothing; the row is **added by itself, switched off**.
3. Rows are per **action + target** ("Steam'i aç", "youtube.com'u aç", "ses
   düzeyini değiştir", "ekranı kilitle"), not per sentence; synonyms land on the
   same row.
4. Only the user flips a switch, **by tapping the screen**, only from **trusted
   devices**. Neither voice nor the model can.
5. Risky actions (shut down, restart, force-close an app) **ask every time**,
   even with the switch on.
6. A new row makes **no sound**; the page has a count badge.
7. A target that does not exist on the PC is **not added**; Shadow says
   "bulamadım".
8. The model cannot run free commands; only defined actions.
9. The Core stays on the PC. Sleep / shut down warn that **Shadow goes down too**.
10. First targets: series/films on Prime Video first, HBO Max (Turkey) when the
    title is not on Prime; music on YouTube Music; games: World of Warcraft
    through Battle.net, Steam and Epic installed.

## Current state (what the design relies on)

- **Core process.** The tray app (`deploy/windows/tray`, C#/.NET 10 WinForms,
  non-elevated, in the user's interactive session) starts `node core/dist/index.js`
  ([`NodeLauncher.cs`](../deploy/windows/tray/src/ShadowTray/NodeLauncher.cs)). The
  Core lives in the tray's job object (`KILL_ON_JOB_CLOSE`,
  [`Native.cs`](../deploy/windows/tray/src/ShadowTray/Native.cs)), and the tray
  itself in Task Scheduler's job. Later the Core runs as a task **without a
  user sign-in** (vault plan T21.4), so it will not be the tray's child. **Anything the Core or the tray starts directly
  dies with that job.** The tray already solves this for the browser:
  [`ShellLauncher.cs`](../deploy/windows/tray/src/ShadowTray/ShellLauncher.cs) asks
  explorer.exe to `ShellExecute`, so the started process is in none of the jobs.
- **Tray HTTP.** The tray hosts Kestrel for the UI
  ([`UiServer.cs`](../deploy/windows/tray/src/ShadowTray/UiServer.cs): `localhost`
  only, loopback `AllowedHosts`, GET/HEAD only). Game mode
  ([`GameMode.cs`](../deploy/windows/tray/src/ShadowTray/GameMode.cs)) stops
  whisper-svc and tts-svc; state in `%LOCALAPPDATA%\ShadowAssistant\tray-state.json`.
- **Gateway.** Every model tool goes through the Core MCP gateway
  ([`mcp-gateway.ts`](../core/src/mcp-gateway.ts)). For a local tool it validates
  the arguments (line ~454), runs the **gate** (line ~474: read / write /
  confirm, cancel, read-only, tier services) and only **then** calls
  `local.handler` (line ~502). Built-in local services exist:
  `shadow-device` ([`device-state.ts`](../core/src/device-state.ts),
  `deviceServiceDef()`: code-defined levels, not in `services.yaml`).
- **Gate.** [`permissions.ts`](../core/src/permissions.ts): exact rule → glob →
  service default; `confirm_inputs` only raises; built-ins denied; the confirm
  dialog text is `summarizeToolCall()` (generic "… çalıştırılsın mı?").
- **Authorization precedent.** Development "Kuralı ekle" is limited to
  `CORE_DEV_DEVICES` (unset = nobody), device taken from the token, never from
  `hello.client` ([docs/08 Authorization](08-learning-fast-path.md#authorization)).
- **Tier 0** ([docs/04](04-router.md#tier-0-direct-calls-without-a-model)) and
  learned rules are HA-specific (`service: home-assistant`, four intent tools,
  `LEARNABLE_TOOLS` / `LEARNABLE_DOMAINS`).
- **Persistent data.** `writeFileAtomic` / `readJsonOrQuarantine`
  ([`atomic-file.ts`](../core/src/atomic-file.ts)); everything under
  `<SHADOW_DATA_DIR>` is in the nightly backup.
- **Voice.** Both the browser and the phone send audio to whisper-svc on the PC
  ([docs/03](03-platform-adapter.md)). In game mode **no client has voice input**;
  typing still works.

## Decisions

### D1. Where `pc-svc` runs: inside the tray app; the Core decides, the tray executes

`pc-svc` is a component of the tray app (new files under
`deploy/windows/tray/src/ShadowTray/Pc/`). It is a **dumb, typed executor**:
it enumerates what is installed, reports PC state and runs one of a fixed set
of actions. All policy (target resolution, permission list, risk, confirmation,
log) lives in the Core.

| Option | For | Against |
|---|---|---|
| **Tray (chosen)** | C# reaches Core Audio (volume), `SendInput` (media keys), `LockWorkStation`, power APIs, session lock events, fullscreen state and the shell (AppsFolder) without native Node modules; `ShellLauncher` already escapes the job; runs in the user's session whenever someone is signed in. | A tray crash takes PC control down until it restarts; the Core keeps running. |
| Core (Node) | One language for policy and execution. | Needs PowerShell per action (slow, a command line is exactly the "free command" surface we forbid) or native addons (build/deploy cost); processes it starts die with the job; once the Core runs without a sign-in (T21.4) it cannot reach the interactive session at all. |
| Separate process | Crash isolation. | Another lifecycle, install step and secret; no benefit today. |

Split of work: **enumeration and execution in C#**, **matching in TypeScript**
(the Core already has Turkish normalization in [`turkish.ts`](../core/src/turkish.ts),
and tier 0 needs the same matcher).

#### Core without a session (user decision 2026-11-13, vault plan T21.4)

*v0.1 design; superseded in v0.2 by the Core on the Linux box and the agent channel (see the note at the top).*

The Core will later run as a scheduled task that starts **without a user
sign-in** (no automatic sign-in). Consequences, all part of this design:

1. `pc-svc` cannot live in the Core: launching apps, the shell, media keys,
   lock state and fullscreen state exist only in the user's **interactive
   session**. It stays in the tray app (or a process the tray starts), and it
   **connects to the Core** once the user signs in. The Core never starts it
   and never depends on it to start.
2. While no `pc-svc` is connected, the Core runs normally (home devices,
   typed chat). A PC action then gets "**Bilgisayarda oturum açık değil;
   bilgisayar komutları şu an çalışmıyor.**" and **no row is added** (nothing
   was resolved, see D4).
3. Without a session there is no speech recognition either (Docker Desktop,
   and with it whisper-svc, starts with the session): typed commands only.
   This is existing behaviour (whisper `down` disables the mic in the UI).
4. Target resolution (installed apps, games) needs `pc-svc`: the inventory is
   fetched when it connects and dropped when it disconnects.

Today the tray still starts the Core; the design below works the same in both
set-ups, because the connection goes from `pc-svc` to the Core.

#### Transport and authentication: `pc-svc` dials the Core

*v0.1 design; in v0.2 the service dials `/agent` on the Core (docs/13 §1), not a loopback `/pc`.*

- The Core opens a second WebSocket endpoint **`/pc`** on its existing port,
  separate from the client endpoint `/ws`, so the client protocol of docs/02
  does not change. `/pc` accepts **loopback connections only**
  (`127.0.0.1` / `::1`; anything else gets 403 before the upgrade) and refuses
  requests that carry an `Origin` header (no browser page may open it).
- **Secret:** at every start the Core writes a fresh 32-byte random token to
  `%LOCALAPPDATA%\ShadowAssistant\pc-svc.token` (atomic write; outside the data
  dir, which may sit in a synced vault). The tray reads it before each connect.
  Both run as the same Windows user, so the user's profile ACL is the boundary;
  the token is never in `.env`, logs or tool texts. A Core restart rotates it;
  the tray's reconnect picks up the new one. (Assumption to verify with T21.4:
  the background Core task runs as the same user. If it runs as another account,
  the file needs a shared location with an explicit ACL.)
- **Handshake:** `pc-svc` sends `{"type":"pc_hello","token":"…","version":"…"}`
  within 5 s; the Core answers `pc_welcome` or closes (4401). One `pc-svc` at a
  time: a new authenticated connection replaces the old one.
- **Liveness:** ping every 15 s; a `pc-svc` that misses two is treated as gone.
  The tray reconnects with backoff (1 s doubling to 30 s) for as long as the
  session lasts, so a Core that starts later or restarts is found again.
- **Health:** the Core lists a Core-internal service `pc-svc` in the `services`
  frame and `/health`: `ok` while connected, `down` with detail `no_session`
  otherwise. The UI's service indicator then explains why PC commands do not
  work. No `services.yaml` entry.
- Alternatives considered: (a) the Core calls an HTTP listener in the tray with
  a secret the tray passes in the Core's environment: works only while the tray
  starts the Core, so it breaks with T21.4; (b) a named pipe with a per-user
  ACL: no stronger than loopback + token against same-user code, and a second
  transport in Node and C#; (c) `pc-svc` as an MCP server that the gateway
  mirrors: the gateway would dial the tray (same problem as (a)) and the policy
  would have to wrap a foreign tool list.

#### `pc-svc` messages (over `/pc`, JSON text frames)

| Direction | Frame | Purpose |
|---|---|---|
| pc-svc → Core | `pc_state` | `{locked, fullscreen, gameMode}`; sent after `pc_welcome` and on every change. `locked` from session lock notifications (WTS), `fullscreen` from `SHQueryUserNotificationState` (D3D full screen / busy). |
| Core → pc-svc | `pc_request` `op:"apps"` | Installed apps from the shell's AppsFolder: `[{id, name, kind: "win32"\|"store", exe?}]`. Asked on connect and at most every 10 min, or once more when a name is not found. |
| Core → pc-svc | `pc_request` `op:"games"` | Installed games from launcher manifests: `{games: [{launcher: "steam"\|"battlenet", id, name}]}` (see D5; T33: installed games only, never a path; Epic not yet). |
| Core → pc-svc | `pc_request` `op:"run"` | `{requestId, action, target, params}`. |
| pc-svc → Core | `pc_response` | `{requestId, ok, code, data?}`; `code` one of `done`, `not_found`, `locked`, `unsupported`, `failed`. Timeout 10 s on the Core side (then `failed`, no retry). |

`requestId` is remembered by `pc-svc` for 10 min: a repeat returns the first
answer and runs nothing (no double launch after a reconnect). Frames are at
most 256 KB (app lists), `run` at most 16 KB.

`pc-svc` **re-validates** every `run`: the action is in its own enum, an app id
is in its current inventory and not on its deny list, a URL is `https:` and
was built by `pc-svc` from a host + template (never passed through), a game id
is in its manifest list. Defence in depth: a Core bug cannot turn into a free
command.

### D2. Action catalogue (v1)

Model tools live in one built-in gateway service **`shadow-pc`** (like
`shadow-device`). One tool per action: clearer schemas, strict enums, per-tool
levels. The **level** is fixed in code (`pcServiceDef()`); a `services.yaml`
entry named `shadow-pc` is a **startup error** (unlike `shadow-device`, config
must not be able to lower a level). The **row** is the permission-list key
(D3); "system" means a fixed target.

| Tool | Parameters | Level | Row (action · target) | Notes |
|---|---|---|---|---|
| `pc_find` | `query` (≤ 64 chars), `kind?` (`app`\|`game`\|`site`) | read | none | Candidates (names only, ≤ 5) for asking back; never creates rows. |
| `pc_status` | – | read | none | Is the PC on (agent connected) or off/asleep, last seen, agent version, locked / fullscreen / game mode. Lives in `shadow-wake` (T68.1), not `shadow-pc`: it stays visible while the PC is off. |
| `pc_open_app` | `app` (name) | write | `open_app · app:<id>` | Through `ShellLauncher` (`shell:AppsFolder\<id>`); its window is then brought to the front ([T92](#t92-windows-to-the-front-as-built-2026-12-23)). |
| `pc_focus_app` | `app` | write | `focus_app · app:<id>` | T92: the window of an app that is already open, to the front. Opens nothing. |
| `pc_close_app` | `app` | write | `close_app · app:<id>` | Graceful `WM_CLOSE` to the app's top-level windows; Win32 apps with a known exe only. |
| `pc_force_close_app` | `app` | **confirm** | `force_close_app · app:<id>` | Terminates the app's processes. Separate row from `close_app`. |
| `pc_open_site` | `site` (name or host) | write | `open_site · site:<host>` | Opens `https://<host>/` only; see D5. |
| `pc_web_search` | `query` (≤ 200) | write | `web_search · search:web` | Default engine's results page (decision Q12). |
| `pc_youtube` | `query`, `service` (`youtube`\|`youtube_music`), `play?`, `genre?` | write | `media_search · search:youtube` / `search:youtube-music` | Opens the search results page (D6). `play` (YouTube Music only, T35.3): the found song itself, D6 "Playing a song". |
| `pc_watch` | `query` (≤ 200, the title), `service?` (`prime_video`\|`hbo_max`\|`anizium`), `season?`, `episode?` (1-999), `resume?` | write | `media_search · search:prime-video` / `search:hbo-max` / `search:anizium` | The page of a title in the series list, else the search page (D6 "Series list", T35.2). T35: `query` instead of `title` + `season?` / `episode?` (season and episode go in the text, like the other search tools); since T35.2 `season?` / `episode?` are arguments again and the Core adds them to the search text. T35.1: with no service named, the model uses only the open services (row on and template on), given read-only in the user message of each model turn (`<dizi_film>` block, D3 "Who may switch"). |
| `pc_volume` | `op` (`set`\|`up`\|`down`\|`mute`\|`unmute`), `percent?` (0–100, `set` only) | write; `up`/`down` **confirm** (T77) | `volume · system:volume` | Core Audio on the default output; `up`/`down` = ±10. T77: relative asks (T38 rule). **As built (T77.2).** |
| `pc_media` | `op` (`pause`\|`play`\|`next`\|`previous`) (T77; the original `play_pause` / `stop` were dropped) | write | `media · system:media` | SMTC, no media keys ([T77](#t77-pc-media-and-volume-pc_media-pc_volume--design)). **As built (T77.2).** |
| `pc_game_mode_on` / `pc_game_mode_off` | – | write | `game_mode_on · system:game_mode_on` / `game_mode_off · system:game_mode_off` | T91: the tray's game mode (docker stop / up of whisper-svc and tts-svc). Two rows, **on by default** (D3 "Rows that start on"). "On" answers first and stops the services after the reply was spoken ([T91](#t91-game-mode-from-shadow-as-built-2026-12-23)). |
| `pc_lock` | – | write | `lock · system:lock` | `LockWorkStation`. Already locked: "zaten kilitli", nothing run. |
| `pc_sleep` | – | **confirm** (Q1) | `sleep · system:sleep` | Confirm text "Bilgisayar uyku moduna alınsın mı?" (T34; v0.2: the Core runs on the Pi, so Shadow stays up and the former "Shadow da kapanacak" warning is gone). |
| `pc_shutdown` | – | **confirm** | `shutdown · system:shutdown` | "Bilgisayar kapatılsın mı? Açık programlar kapanır; kaydedilmemiş işler kaybolabilir." (the service closes the user's apps without asking them, docs/13 §1.7). |
| `pc_restart` | – | **confirm** | `restart · system:restart` | "Bilgisayar yeniden başlatılsın mı?" + the same unsaved-work sentence. Power and lock come back with the service at boot; desktop actions after sign-in. |
| `pc_play_game` | `game` (name) | write | `play_game · <launcher>:<id>` | Launcher URI / command per D5. T33: `pc_request.target` `steam:<appid>` / `battlenet:<code>`; tried while locked like apps (D8; 2026-12-12, before: refused). |

Out of v1 (on purpose): typing text into windows, window management (except
bringing an app's window to the front, T92), file
access, clipboard, arbitrary URLs with paths, killing system processes, any
"run" or "command" tool. A missing capability shows up as a Development
`missing_capability` note as today.

Never targets (deny list in **both** Core and tray, by exe name and AppsFolder
id): command interpreters and shells (`cmd`, `powershell`, `pwsh`, `wt`,
`wsl`, `bash`), script hosts (`wscript`, `cscript`, `mshta`), `regedit`,
`mmc` and `.msc` consoles, `control`, uninstallers and installers
(name or exe containing `uninstall`, `kaldır`, `setup`, `install`), and Shadow's
own processes (`node`, `ShadowTray`, `explorer` for close). Shortcuts whose
target is a `.bat` / `.cmd` / `.ps1` / `.vbs` / `.js` are dropped from the
inventory.

### D3. Permission list: store, row identity, protocol, who may switch

#### Row identity

A row is **(action, target kind, canonical target id)**, never the spoken text.
Synonyms ("Steam aç", "Steam'i başlat", "steami çalıştır") resolve to the same
target and therefore the same row; verbs are synonyms by construction (one
tool per action).

| Target kind | Canonical id | Example label |
|---|---|---|
| `app` | AppsFolder parsing name, lower-cased (an AUMID, or the known-folder path of a Win32 exe) | "Steam · aç" |
| `steam` / `epic` / `battlenet` | Steam app id, Epic app name, Battle.net product code; trimmed, case kept (store ids are case-sensitive) | "World of Warcraft · başlat" |
| `site` | exact host (`music.youtube.com` and `youtube.com` are two rows): trimmed, lower-cased, one trailing `.` dropped, IDNA ASCII form, every leading `www.` removed; a value that would still change on a second pass is refused | "youtube.com · aç" |
| `search` | `web`, `youtube`, `youtube-music`, `prime-video`, `hbo-max`, `anizium` | "YouTube Music · ara" |
| `system` | `volume`, `media`, `lock`, `sleep`, `shutdown`, `restart` | "Ses düzeyi · değiştir" |

`rowId` = `p-` + the first 16 hex digits of `sha256(action|kind|id)`:
deterministic, so a repeated refused request finds its row instead of adding
another. Labels are "**‹target› · ‹verb›**" so the Core never has to build
Turkish case suffixes ("Steam'i", "YouTube'u") from arbitrary names.

A target whose id changes (an app reinstalled to another folder) is a new
row, off; the old row stays until the user deletes it ("Kaldır", T39; Q6).
Permission never moves from a display name to a different program. A deleted
row is not remembered: the next refused request for its target adds it again,
off and unseen.

#### Store

`<SHADOW_DATA_DIR>/pc/permissions.json`, read once at startup, kept in memory,
written through:

```json
{"version":1,
 "rows":[{"id":"p-3f9a1c2e5b7d0a11","action":"open_app",
          "target":{"kind":"app","id":"<appsfolder id>","label":"Steam"},
          "aliases":["steam"],
          "enabled":false,"seen":false,
          "createdAt":"2026-11-14T18:00:00.000Z","lastRequestedAt":"…","requests":1,
          "changedAt":null,"changedBy":null}]}
```

- `aliases`: normalized spoken names that resolved to this target (at most 10,
  newest kept). Used by tier 0 (D7) and to show "denildiği gibi" forms.
- `seen: false` = added by a refused request and not yet seen on the page; the
  badge counts these.
- One in-process mutex around every read-modify-write; `writeFileAtomic` then
  publishes. Memory changes only after the write succeeded.
- **Unreadable or corrupt file**: `readJsonOrQuarantine` moves it aside; the
  store is then **unavailable**: every PC action is refused with "İzin listesi
  okunamadı; bilgisayar komutları kapalı", **nothing is written** (an
  auto-added row must not overwrite the grants that are still in the
  quarantined copy), and the page shows the problem
  (`available: false`). Fail closed. Recovery is by hand (quarantine copy or
  backup) and a Core restart.
- At most 300 rows; at the limit no new row is added (the request is still
  refused, a log line says why).
- **Rows that start on (T91, user decision):** the game mode rows exist from the
  start and are on, also in an installation that already has a
  `permissions.json`. Which of them were already added is kept beside it, in
  `pc/permissions-defaults.json` (`{version, rows, removed}`), so an older Core
  still reads `permissions.json` as it is. A row the user switched off (or
  removed) never comes back on by itself. If that file cannot be read, the rows
  start **off**.
- **Newer actions (T92):** `focus_app` rows are ordinary rows (off until switched
  on) but are kept in `pc/permissions-focus.json`: an older Core would move
  `permissions.json` aside over an action it does not know and refuse every PC
  command. If that file cannot be read, only "öne getir" is refused.
- Backup: the nightly backup already covers `<SHADOW_DATA_DIR>`. A restore can
  bring back a switch the user had turned off since; the restore section of
  docs/05 gets one line: "after a restore, check the İzinler page".

#### Protocol (additive, protocol stays 1; feature `pc_permissions`)

| Direction | Frame | Fields |
|---|---|---|
| client → Core | `pc_permissions_list` | `id` |
| client → Core | `pc_permission_set` | `id`, `rowId`, `enabled` (boolean; an explicit value, never "toggle", so a repeat is harmless) |
| client → Core | `pc_permission_delete` | `id`, `rowId` (T39, feature `pc_permissions_delete`: deletes the row, "Kaldır") |
| client → Core | `pc_permissions_seen` | `id` (marks every row seen; the badge goes to 0) |
| Core → client | `pc_permissions` | `id`, `rows[]`, `unseen`, `canManage`, `available` |
| Core → every authenticated socket | `pc_permissions_count` | `unseen` (sent when it changes) |

`rows[]`: `{rowId, action, kind, group, label, enabled, seen, requests,
createdAt, lastRequestedAt, changedAt?}`; never ids of the target, aliases,
search texts or device names. `group` (T35.1, additive) is the page heading the
Core computes from the stored target: `power` (lock, sleep, shutdown,
restart), `apps`, `games` (Steam / Epic / Battle.net), `sites`, `search` (web,
YouTube, YouTube Music), `watch` (Prime Video, HBO Max, Anizium), `audio`
(volume, media); a client without it (older Core) guesses from `kind` /
`action`. Errors (with `id`): unknown `rowId` → `unknown_item`;
`pc_permission_set` / `pc_permission_delete` from a device that may not manage
→ `not_allowed`; store unavailable → new code `pc_permissions_unavailable`
(clients treat unknown codes as generic); malformed → `bad_request`. The
delete is a separate feature (`pc_permissions_delete`) so a client shows
"Kaldır" only to a Core that understands the frame (an older Core answers it
`bad_request`; the vault plan's T51 "Kaldır" error of an old UI on an old Core
is the same class of mismatch). `pc_permissions_list` and
`pc_permissions_seen` are open to every authenticated device (they do not change
what the PC does). Loopback `GET /health` `inbox` gets `pc: <unseen>` so the
tray can show "İzinler (N)" (same rule as `dev`).

#### Who may switch, and why voice and the model cannot

- `CORE_PC_PERMISSION_DEVICES`: comma-separated device names from
  `DEVICE_TOKEN_<NAME>`. **Unset = nobody** (fail closed, as `CORE_DEV_DEVICES`).
  The device is the token's, never `hello.client`. Every change is logged with
  the device (D9).
- **Structural separation** (the guarantee, not a convention):
  1. The only code that can set `enabled: true` is
     `PcPermissionStore.setEnabled()`, and the only callers are the WebSocket
     handlers of `pc_permission_set` and `pc_permission_grant` ([T93](#t93-permission-buttons-in-the-chat-as-built-2026-12-24)). The same holds for deleting a row (T39):
     `PcPermissionStore.deleteRow()`, only from the `pc_permission_delete`
     handler. The PC coordinator (model tools and tier 0)
     receives a narrower interface, `PcPermissionView`: `lookup(row)` and
     `recordRefusal(row)` (creates a row **off** or bumps its counter). It has no
     way to switch or delete.
  2. `pc_permission_set`, `pc_permission_delete` and `pc_permission_grant` are frames, not words.
     `user_text` and `audio` only start turns; no router rule, tool or learned
     rule produces these frames.
  3. No gateway tool reads or changes the list (the model only sees "not
     allowed"). T35.1 exception, read-only: the Core puts the open series /
     film services (rows `search:prime-video` / `hbo-max` / `anizium` that
     exist and are on, with their search template on) into the user message of
     each model turn as a `<dizi_film>` block (through `PcPermissionView.lookup`,
     only while `pc_watch` is offered), so a service the user switched off
     (a lapsed subscription) is not offered when no service is named. The model
     cannot change that list; a closed service named explicitly still goes
     through the tool and is refused ("bu komut izinli değil").
  4. Tests pin this: a test walks every gateway tool and every tier-0 rule kind
     and asserts none reaches `setEnabled` or `deleteRow`; "Steam iznini aç" /
     "Steam iznini sil" as text and as audio leave the store unchanged.
- **Limit, stated plainly:** the Core cannot prove a physical tap. A stolen
  token of a trusted device can send `pc_permission_set`. That is the threat
  model's top item (D9), handled by keeping trusted devices few and tokens
  per device and revocable.

#### UI ("İzinler")

`ui/src/ui/PermissionsPanel.tsx` (same `Drawer` pattern as `DevPanel`), opened
from the ⋮ menu (`AppMenu` item "İzinler", with the `unseen` count) and from the
URL hash `#permissions` (tray). Shown only with feature `pc_permissions`.

- Headings by `rows[].group` (T35.1, replacing the old "Yeni" / "Açık" /
  "Kapalı" groups): "Güç ve kilit", "Uygulamalar", "Oyunlar", "Siteler",
  "Arama", "Dizi ve film", "Ses ve medya" (and "Diğer" for a value the client
  does not know); a heading without rows is not shown. Inside a heading the
  unseen rows first, marked "yeni" (they stay marked until the page closes),
  then the rows that are on, then the ones that are off, each most recently
  requested first. Each row: the label, "N kez istendi", the last request
  time and a switch.
- "Kaldır" on each row (T39) only with the feature `pc_permissions_delete`;
  disabled like the switch (`canManage: false`, list unavailable, offline, a
  request in flight); asks first ("Bu satır silinsin mi? Bir sonraki istekte
  kapalı olarak yeniden eklenir.", "Evet, kaldır" / "Vazgeç", the DevPanel
  pattern).
- Opening the page sends `pc_permissions_seen` after the list arrived.
- With `canManage: false` the switches are disabled with the hint "Bu cihaz
  izinleri değiştiremez. Çekirdekte CORE_PC_PERMISSION_DEVICES ayarına bu
  cihazın adı eklenmeli."
- Switching **on** a risky row (`force_close_app`, `shutdown`, `restart`,
  `sleep`) shows the note "Açık olsa da her seferinde onay sorulur."
- No sound, no `adapter.notify`, no balloon.

### D4. One flow for every PC request (model and tier 0)

The gateway gets an optional **`prepare`** step for local tools, run **before**
the gate. Resolution and the permission list must come first: otherwise a
refused or unknown target would still open a confirmation, and the confirm
text could not name the resolved target.

```
validate args (zod)
 → prepare (PC coordinator):
     pc-svc linked? ─ no → "Bilgisayarda oturum açık değil", no row, tool result (isError)
     resolve target ─ not found → "bulamadım", no row, tool result (isError)
                    ─ ambiguous → candidate names, no row, tool result (isError)
     status check   ─ locked / fullscreen policy (D8)
     permission row ─ missing or off → recordRefusal(); "bu komut izinli değil"; tool status denied
 → gate (code level: read / write / confirm; read-only, tier services, cancel)
     confirm summary from the PC catalogue (Turkish, names the resolved target;
     for power see D2: v0.2 drops "Shadow da kapanacak", T34)
 → re-check: row still on, same target id, turn still current
 → pc-svc `run` over /pc (requestId = toolUseID)
 → action log (D9) + conversation log (`tool_call`, `permission`, `tool_result`)
```

- A refusal is **terminal**: never a confirmation ("onaylarsan açarım" would
  bypass the switch by voice), never a fallback to another tier. The model gets:
  "The user's PC permission list does not allow this. A switched-off row was
  added. Tell the user 'bu komut izinli değil' and nothing about where to allow it: the app
  shows buttons under your answer when it can. Only if the user asks how, name those
  buttons or the 'İzinler' page. Do not retry now and do not
  try another tool for the same goal. If the user later says they gave the
  permission, call this tool again: the list is checked every time." ([T87](#t87-izin-verdim-runs-the-refused-command-once-as-built-2026-12-23)
  runs the usual case without the model.) For an app command the text names the app that
  was picked (T86.2): "Google Chrome için bu komut izinli değil."
- `LocalTool` gains `prepare?(args, ctx)` returning either a final result or a
  plan `{input, summary?}`; the gateway passes `summary` to the gate. The gate's
  `Session.gate()` uses it instead of `summarizeToolCall()` when present. Other
  local services are unchanged.
- **T7.y classification:** every `shadow-pc` tool is classified in code, so no
  "new tool: classify" note can arise for it. The read/write/confirm gate
  decides *whether to ask*; the list decides *whether the target is allowed at
  all*. Both apply; neither can lower the other.
- Power actions: after approval the Core sends the answer ("Tamam, kapatıyorum.
  Shadow da kapanıyor.") and its speech first; `run` takes `delayMs: 5000`
  and the tray waits before calling the power API, so the phone hears the
  answer. The log entry is written before the call ("submitted"); completion
  cannot be observed. **v0.2 (T34):** Shadow does not go down with the PC (the
  Core is on the Pi), so the answer is the tool's `done` text ("Bilgisayar
  birkaç saniye içinde kapanıyor.") with no Shadow warning; no `delayMs` is
  sent (docs/13 §8.5): the Windows service answers `done` at once and starts
  the action 2 s later, after its goodbye. The `submitted` line stays; a power
  action is not sent once its turn is cancelled or over or the PC left the
  channel while the line was written (`submitted` then `failed`).
- **No `pc-svc` connected** (nobody signed in, or the tray is not running):
  "Bilgisayarda oturum açık değil; bilgisayar komutları şu an çalışmıyor."
  Checked first in `prepare`, before resolution. **No row is added**, also for
  system targets (volume, lock) that need no resolution, so the list only holds
  rows for requests that could have run. A `pc-svc` that drops during a call:
  `failed`, no retry.
- ev cihazları are unchanged: they stay under HA's Assist exposure and the
  existing gate. The list is for PC actions only.

### D5. Target resolution

#### Apps

- **Source:** the shell's AppsFolder (what the Start menu's "All apps" shows:
  Win32 shortcuts from both Start Menu folders and Store apps), enumerated in
  the tray through the shell (`FOLDERID_AppsFolder`). It gives a display name
  and a parsing name (AUMID or known-folder path) that `shell:AppsFolder\<id>`
  launches. Win32 entries also give the target exe (needed for close).
- **Matching (Core):** the spoken name is normalized like router text
  (Turkish lower case, apostrophe suffix dropped, letters folded) and its last
  word tried with the case-suffix stems tier 0 already uses ("steami",
  "discordu"). Against each entry's normalized name and the row aliases:
  1. exact name or alias → that entry;
  2. the spoken words are the whole id of one entry whose name contains them
     (Google Chrome's id is `Chrome`) → that entry; otherwise they equal the
     leading words of exactly one name ("epic" → "Epic Games Launcher") and **no
     other name contains them** → that entry (T86: "chrome" used to pick "Chrome
     Uzaktan Masaüstü" although "Google Chrome" fits too);
  3. otherwise all entries containing every spoken word → **ambiguous** (≤ 5
     names back; the model asks), or none → **not found**.
  Rule 2/3 ties (several entries) are always ambiguous. No edit-distance
  guessing in v1: a near miss is "bulamadım", never a different program.
  Open, close and force-close match the same way. Steam games keep the plain
  leading-word rule 2.
- **The answer names the app that was picked** (T86.2), by its display name: "Chrome
  Uzaktan Masaüstü şu an açık değil; bir şey yapılmadı.", "Steam bilgisayarda
  açıldı."; so a wrong pick is heard.
- **An alias is only a memory of a match** (T86.3). Row aliases are recorded by the
  Core when a request is refused; the user never types them. When tier 0 claims an app
  row by an alias, the name as spoken is resolved again by the rules above; when it is
  not that row's app any more, or no allowed app's, nothing runs and the model takes the turn. A wrong alias in
  `permissions.json` is therefore harmless and is not rewritten.
- Game launchers and games (below) are matched first for `pc_play_game` and
  also for `pc_open_app` ("World of Warcraft'ı aç" → game row), so the same
  game is not reachable under two rows.
- Not found → the inventory is refreshed once (an app installed minutes ago)
  and matched again before answering "bulamadım".

#### Games (each launch template marked **verify** is checked in T17.7 before use)

| Launcher | Installed games from | Launch |
|---|---|---|
| Steam | `steamapps/libraryfolders.vdf` + `appmanifest_<id>.acf` per library (Steam path from the registry) | `steam://rungameid/<id>` (widely used; **verify**) |
| Epic | `%ProgramData%\Epic\EpicGamesLauncher\Data\Manifests\*.item` (JSON: display name, app name, catalog ids) | `com.epicgames.launcher://apps/<namespace>%3A<itemId>%3A<appName>?action=launch&silent=true` (**verify**) |
| Battle.net | No public game manifest. v1: a fixed code list of product codes (World of Warcraft retail first) checked against the Battle.net install (registry / install folder) | `Battle.net.exe --exec="launch <code>"` is the commonly reported way; `battlenet://<code>` may only open the game's page (**verify both**; Battle.net may also need to be running and signed in) |

A game that a launcher knows but is not installed is **not found**. WoW retail
and Classic are separate targets (separate product codes).

**As built (T33, 2026-12-11; Steam and Battle.net, Epic not yet):**

- **Nothing machine-specific in the repository.** The tray discovers each time
  it lists (`PcGames.cs` `LocalGameCatalog`): the Steam folder from
  `HKCU\Software\Valve\Steam\SteamPath` (else the `InstallPath` under HKLM),
  its libraries from `steamapps\libraryfolders.vdf` (new and old format), the
  games from each library's `appmanifest_<appid>.acf` (`appid` equal to the file
  name's, `name`, `StateFlags` with the "fully installed" bit when present);
  Battle.net's install list from its own `product.db` under `%ProgramData%`
  (`Battle.net\Agent`; protobuf, the fields community tools read:
  `product_installs` → `uid`, `product_code`, `settings.install_path`), and
  `Battle.net.exe` from that list's `battle.net` entry or Battle.net's uninstall
  entry. Only local, fully qualified paths are used (no UNC); no path ever goes
  to the Core. Steam tools are dropped (Steamworks Common Redistributables
  `228980`, names with "Redistributable" or starting "Steam Linux Runtime" /
  "Proton ").
- **Battle.net catalogue** (fixed codes, same table in Core `games.ts`
  `BATTLENET_GAMES` and tray `PcGameRules.BattleNetGames`):

  | Row label | Launch code | Installed when `product.db` has | Spoken names (whole, any case / punctuation) |
  |---|---|---|---|
  | World of Warcraft Retail | `WoW` | `wow` + `_retail_` folder with an exe | wow, world of warcraft, wow retail, world of warcraft retail |
  | World of Warcraft Classic | `WoWC` | `wow_classic_era` + `_classic_era_`, or `wow_classic` + `_classic_`, folder with an exe | wow classic, world of warcraft classic |
  | World of Warcraft Forever | `WoWF` | `wowf` + `_forever_` folder with an exe | wow forever, world of warcraft forever |
  | Overwatch | `Pro` | `pro` + its install folder | overwatch, overwatch 2 |

  A version folder without an exe (e.g. a `_classic_era_` left behind) is
  **not installed**: Battle.net's own list must name the product and the files
  must be there. Battle.net games are listed only while `Battle.net.exe` is
  found.
- **Matching (Core `matchGame`):** the app forms (`spokenAppForms`, a trailing
  "oyunu" dropped); first the catalogue names (whole: "World of Warcraft:
  Forever" = "wow forever"), then the Steam games by the app rules 1–3. A
  catalogue game the tray did not list: "‹ad› bilgisayarda kurulu değil." (no
  row, after one more list); anything else unknown: "Bu oyunu bilgisayarda
  bulamadım."
- **Games first:** `pc_open_app` for a catalogue name or the exact name of a
  listed Steam game answers the model "use `pc_play_game`" (no row, nothing
  run); so does an app the name resolves to (e.g. "World of" by leading words)
  whose own name is a game. So the Start menu's "World of Warcraft" shortcut
  (the old launcher, `--productcode=wow`, refused by Battle.net on the user's
  PC) is never opened as an app; it stays in the app list. Side effect: other
  software installed through Steam (a tool, not a game) is a `pc_play_game`
  target, not an app, when said by its exact Steam name. Tier 0 prefers a game
  row over an app row of the same name.
- **A catalogue game not on Battle.net:** the Steam games are tried by their
  exact or leading-word name before "kurulu değil" (Overwatch 2 is also sold on
  Steam: "Overwatch" then starts the Steam one, row `steam:<appid>`).
- **Launch (tray):** the target must be `steam:<1-10 digits>` or
  `battlenet:<code of the table>` (else `rejected`) and in the current list
  (read anew for each start, so a game removed since the cached list is
  `not_found`). Steam:
  `steam://rungameid/<appid>`; Battle.net: `Battle.net.exe` with
  `--exec="launch <code>"`, the code taken from the table. Both through
  `ShellLauncher` (explorer's ShellExecute, out of the tray's job; no fallback to
  starting from the tray). Tried while the session is locked too (D8, user
  decision 2026-12-12, as apps under T31.1); with `PcLockPolicy.OpenWhileLocked`
  off it is refused (`locked`) and the opener re-checks on the UI thread; a
  launch that fails while locked is answered `locked`.

#### Sites

- `pc_open_site` takes a name or a host. Order: (1) a committed alias catalogue
  of generic site names (`youtube`, `youtube music`, `prime video`, `hbo max`,
  `google`, `gmail`, `vikipedi`, …) in `core/src/pc/sites.ts`; (2) otherwise the
  text must be a syntactically valid host name.
- Rejected outright: IP literals, `localhost`, single-label names, `.local` /
  `.lan` / `.internal` / `.home.arpa`, ports, user info, paths, schemes other
  than https; anything resolving to a private, loopback or link-local address.
- **Existence check** before a row is added: the host must resolve in DNS
  (one lookup, 2 s). No answer → "bulamadım", no row. This keeps
  model-invented domains out of the list (decision 7).
- The tray opens `https://<host>/` built from the host; a model URL is never
  passed through. Paths come only from the server-owned search templates (D6).
- Row key = exact host without `www.` (`music.youtube.com` and `youtube.com`
  are separate rows). Stricter than grouping by registrable domain and needs no
  public-suffix list; Q13.
- IDN: the label shows the Unicode form **and** the ASCII form when they
  differ, so a look-alike domain is visible before the user switches it on.
- Abuse limits: at most 3 new rows per turn (a prompt-injected model cannot
  flood the list); further refusals in that turn add nothing.

### D6. Searches, YouTube, YouTube Music, Prime Video, HBO Max, Anizium

All of these open a page in the default browser through `ShellLauncher`; the
query is URL-encoded into a fixed template owned by the tray.

| Target | Template | Status |
|---|---|---|
| Web search | `https://www.google.com/search?q=<q>` | Known stable. |
| YouTube | `https://www.youtube.com/results?search_query=<q>` | Known stable. |
| YouTube Music | `https://music.youtube.com/search?q=<q>` | Verified 2026-12-10, enabled. |
| Prime Video | `https://www.primevideo.com/search?phrase=<q>` (no slash after `search`; the earlier candidate `/search/?phrase=` was wrong) | Verified 2026-12-10, enabled. |
| HBO Max (Turkey) | `https://www.hbomax.com/search/result?q=<q>` (site `www.hbomax.com`) | Verified 2026-12-10, enabled. |
| Anizium (user request, T35) | `https://anizium.co/search?value=<q>` (site `https://anizium.co/`) | Verified 2026-12-10, enabled. |

T35 state (2026-12-10, after the verification evening): YouTube Music, Prime
Video, HBO Max and Anizium are **enabled** on both sides (Core
`SEARCH_SERVICES`, tray `PcSites.SearchTemplates`) with the templates above,
checked in the browser with the query appended URL-encoded (`%20` spaces and
Turkish characters). The off path stays for any later service: a disabled
service, or one without a template (`hasTemplate: false` in the Core, a null
prefix in the tray), is refused (Core "arama adresi henüz doğrulanmadı", tray
`unsupported`). Anizium is not in the D5 site alias catalogue (`anizium.co`
was confirmed as its domain; an alias entry is a separate change, see the
checklist).

What is **not** known and must not be assumed:

- **Episode links.** Prime Video titles have detail pages (`/detail/<id>/`),
  historically per season; whether an episode can be opened or auto-played by
  URL, and with which parameters, is unverified. HBO Max episode URLs carry
  opaque ids. **No episode URL is ever built from a series name** (T35.2 uses only an id from
  a link the user gave, "Series list" below). v1 opens the
  search page with "‹dizi› ‹sezon› ‹bölüm›" text, and Shadow says "arama
  sayfasını açtım", never "oynatıyorum".
- **"Not on Prime" detection.** There is no public catalogue API. v1 does not
  detect absence: the model uses the user's stated service or asks ("Prime'da
  mı, HBO'da mı?"); a per-title preference can be remembered by the memory
  service. An automatic check waits for T19 (web search) and is a separate
  decision (Q9). Opening HBO Max needs its own row; a Prime grant never
  carries over.
- **YouTube "X'i aç".** Playing the first result needs a video id, which needs
  the YouTube Data API (a key) or a web search. v1 opens the results page
  (Q11); music is done since T35.3 ("Playing a song" below). A later step may add `youtube.com/watch?v=<id>` from an id that a
  T19 search returns, validated by its 11-character form.

**Verification step (T17.9, with the user, one evening):** for each service,
signed in on the PC's default browser: (1) open the search template with a
known title; does it show results from the Turkish catalogue? (2) open a
series, copy the share link of an episode; does that link open the episode, the
season, or the series page; does it start playing? (3) repeat after a browser
restart (session kept?). Results go into this section with the date; only
templates that passed are enabled. Episode links, if they work, can be stored
per title from a link the user shares (never constructed).

**Series list (T35.2, 2026-12-24).** The user's own list,
`<SHADOW_DATA_DIR>/series/list.json` (name, folded key, service, optional title
id; at most 200, nothing evicted; an invalid file is moved aside; names never
logged). The Core's own service `shadow-series` keeps it, also with the PC off:

| Tool | Arguments | Level |
|---|---|---|
| `series_save` | `name`, `service`, `link?` | write |
| `series_list` | none | read |
| `series_remove` | `name` | write |

- **Links.** Only `https://anizium.co/anime/<id>`, `https://anizium.co/watch/<id>…`
  and `https://www.primevideo.com/[region/…/][-/…/]detail/[<title>/]<id>[/ref=…]`
  (with or without `www.`, scheme and host in any case); the query part is ignored. Only the id is kept (`u=`, an
  account number, is dropped). HBO Max has no stable page address: search only.
- **Card.** Save and remove run without a card only when the user's current
  sentence is nothing but this command: the whole name, "(dizi / film) listeme" or
  "listemden", one add or remove verb and, for a save, the service of the call (or
  the user's link, which gives it). Any other word asks: another or a longer title,
  a number, a condition, another list, a negation, a quote (`seriesGate`, reason
  `not_own_words`). A suffix on the name counts only after an apostrophe:
  "Frieren'i" runs, "Karayı" asks. A save that changes the service says so, with the
  dropped page, in the card and in the result.
- **Opening** (`pc_watch`). Only exactly the whole name is found (a suffix is
  dropped only after an apostrophe: "Karadayı" never opens "Kara"); the answer names
  the entry that was opened. The permission
  row stays the service's own, so a closed service stays closed.

| Entry | Asked | Opened (addresses verified 2026-12-10) |
|---|---|---|
| Anizium with id | season and episode | `https://anizium.co/watch/<id>?season=S&episode=N` |
| Anizium with id | anything else ("son bölüm") | `https://anizium.co/anime/<id>` |
| Prime Video with id | `resume`, no season / episode | `https://www.primevideo.com/detail/<id>?autoplay=1` |
| Prime Video with id | anything else | `https://www.primevideo.com/detail/<id>` |
| no id, HBO Max, another service named, not listed | | the service's search page |
| not listed, no service named | | nothing; the model gets the open services |

- **PC side.** The Core sends `params` `{service, titleId, season?, episode?,
  resume?}`, never a URL; service and tray check the id's characters and the
  tray builds the address (`PcSites.TitleUrl`). A tray or service from before
  T35.2 answers the unknown param with `rejected` and opens nothing; the Core
  then sends the search once and says "arama sayfasını açtım".

**Playing a song (T35.3, 2026-12-25).** "Barış Manço Gülpembe çal", "biraz Pink
Floyd aç" go to the model, which calls `pc_youtube` with `service: youtube_music`
and `play: true`: same tool, level, permission row and D8 rules as the YouTube Music
search page. Only after the row (and a D8 question, if any) the Core asks the
YouTube Data API once ([`youtube.ts`](../core/src/youtube.ts)) and sends
`params {service, titleId}`; service and tray check the id and the tray opens
`https://music.youtube.com/watch?v=<id>&list=RDAMVM<id>` (the song, then an automatic
radio; the address was verified by hand on 2026-12-10).

- **Choice.** Ten results of the music category. Only a result with every asked word in
  title or channel is taken (a letter or two, spacing, accents and a suffix may differ);
  otherwise it counts as not found, so a misheard name never plays something else. For a
  genre or mood ("hafif caz") the model sets `genre`; then the words need not be there.
  Among the rest live, cover, karaoke, acoustic, remix, reaction and hour-long versions lose
  unless the user names that kind; then the label's own upload ("‹artist› - Topic"),
  VEVO / "official", then the API's order.
- **Fallback.** No API key: the search page, as before. Nothing found, the day's searches
  used up, the key refused, an error or 6 s without an answer: the reason in one
  sentence and the search page. A tray or service from before T35.3 refuses the id
  (`rejected`, nothing opened) and gets the search instead.
- **Quota.** 100 searches a day (10,000 free units, 100 each; Google's day starts at
  midnight Pacific time). One request per call, never repeated. The count and the cache (200
  songs, 7 days; a miss 10 minutes; an inexact or genre pick is not kept) are in memory;
  after a restart Google's `quotaExceeded` closes the day. After "too many requests" (429,
  `rateLimitExceeded`) nothing is asked for 5 minutes.
- **Untrusted text.** Title and channel are cleaned, cut and given to the model as
  `<dis_veri kaynak="youtube">`, so its answer names what was opened. An answer without
  the model (after a permission button) says "bulduğum şarkıyı": it reaches the model later
  as Shadow's own words. Neither they, the query nor the key is logged; the key
  goes only in a request header.
- **Not music / not here:** "alarmı çal", a named Home Assistant media device, "müzik
  çal" without a name (the model asks), "müziği durdur" / "müzik aç" (tier 0, T77).
- Key setup: [docs/05 "Song search"](05-deploy.md#song-search-t353).
- **What plays is paused first (T95.7).** Right before it opens the song the tray pauses every
  playing media session, as `pc_media pause` does; the search page pauses nothing. The song
  waits at most 1 s for that and is opened whatever comes of it; when the sessions
  could not be read by then, no pause is sent any more. One already sent to a program that does not
  answer could still arrive late. If the page cannot be opened, what played stays paused. Only programs that Windows lists as media sessions are
  paused, and a browser may list one session for all its tabs.
- Not verified: a real API answer, whether the page starts by itself when the tray
  opens it (by hand it did), and the pause with a real browser.

#### D6 verification checklist (T35 / T17.9, one evening with the user)

Per service, on the PC's default browser, signed in. Write the result and the
date on each service's "Sonuç" line. A service is switched on only when step 1
passed; steps 2 and 3 are recorded for later decisions (episode links,
session), they do not block the search page.

**When a service passes — the rows to switch on (one change, both sides
together; a flag on one side only is refused by the other):**
Core `core/src/pc/sites.ts` `SEARCH_SERVICES.<id>.enabled = true` (and, for a
service that had no template, `hasTemplate: true`) **and** tray
`deploy/windows/tray/src/ShadowTray/PcSites.cs` `SearchTemplates["<id>"]` →
`Enabled: true` (and the found prefix, `https://…=`, the query last). Update
the tests that pin the "disabled" state, then the table at the top of D6.
Ships with a new Core and a new tray release (the service already accepts the
ids).

**Prime Video** (`prime_video`, row `search:prime-video`; candidate template
`https://www.primevideo.com/search/?phrase=`)
- [x] 1. Open the candidate with a known title. Results from the Turkish
  catalogue? If not, search on the site and note the pattern in the address
  bar (domain, path, parameter name).
- [ ] 2. Open a series, copy an episode's share link: does it open the
  episode, the season or the series page? Does it start playing?
- [ ] 3. Restart the browser and repeat 1-2: is the session kept?
- Sonuç / tarih: 2026-12-10, step 1 passed with
  `https://www.primevideo.com/search?phrase=` (the candidate with
  `/search/?phrase=` was wrong); `%20` and Turkish characters work. Steps 2-3
  not checked (they do not block the search page). Enabled on both sides.
- If it passes: `prime_video` enabled on both sides (template changed if the
  pattern differs).

**HBO Max (Turkey)** (`hbo_max`, row `search:hbo-max`; no template yet)
- [x] 1. First find the search address: search on the site, note the pattern
  in the address bar (domain, path, parameter name). Then open that pattern
  with a known title: results from the Turkish catalogue?
- [ ] 2. Episode share link: episode, season or series page? Starts playing?
- [ ] 3. Restart the browser and repeat: is the session kept?
- [x] 4. Does the D5 alias catalogue's opening address `www.hbomax.com`
  ("hbo max", "hbo") open the Turkish service (or a redirect / another
  country's page)? If not, note the right host for the catalogue.
- Sonuç / tarih: 2026-12-10, step 1 passed with
  `https://www.hbomax.com/search/result?q=`; `%20` and Turkish characters
  work. Step 4: `www.hbomax.com` confirmed as the opening host (catalogue
  unchanged). Steps 2-3 not checked. Enabled on both sides.
- If it passes: `hbo_max` template added (tray prefix, Core `hasTemplate:
  true`) and enabled on both sides.

**Anizium** (`anizium`, row `search:anizium`; site `https://anizium.co/`, no
template yet)
- [x] 1. First find the search address: search on the site, note the pattern
  in the address bar (domain, path, parameter name; a search that has no own
  address cannot be a template). Then open that pattern with a known title:
  results shown?
- [ ] 2. Episode share link: episode, season or series page? Starts playing?
- [ ] 3. Restart the browser and repeat: is the session kept?
- [x] 4. Is `anizium.co` the site's real domain (for a later alias catalogue
  entry, a separate change)?
- Sonuç / tarih: 2026-12-10, step 1 passed with
  `https://anizium.co/search?value=`; `%20` and Turkish characters work.
  Step 4: `anizium.co` confirmed (no alias entry added; separate change).
  Steps 2-3 not checked. Enabled on both sides.
- If it passes: `anizium` template added (tray prefix, Core `hasTemplate:
  true`) and enabled on both sides.

**YouTube Music** (`youtube_music`, row `search:youtube-music`; template
`https://music.youtube.com/search?q=`, disabled since T32)
- [x] 1. Open the template with a known song, signed in: results shown?
- [ ] 2. A song's share link: does it open the song, does it start playing?
- [ ] 3. Restart the browser and repeat: is the session kept?
- Sonuç / tarih: 2026-12-10, step 1 passed with the template above; `%20`
  and Turkish characters work. Steps 2-3 not checked. Enabled on both sides.
- If it passes: `youtube_music` enabled on both sides.

### D7. Tier 0 (no model) and learning

**Static PC rules** in `router.yaml`, with `service: shadow-pc` and a new rule
family handled by a PC executor next to `direct.ts`. They call the same PC
coordinator (D4): resolution, list, gate, re-check, log. So a switched-off row
answers "bu komut izinli değil" without a model, and a refusal is never handed
to a model (as `declined` today).

| Rule | Examples | Tool |
|---|---|---|
| `pc-volume-set` | "sesi yüzde 30 yap", "ses düzeyini %50'ye ayarla" | `pc_volume set` |
| `pc-volume-down` / `pc-volume-up` (T77: one rule per fixed `op`) | "sesi kıs / azalt", "sesi aç / artır / yükselt" | `pc_volume down/up` (asks) |
| `pc-mute` / `pc-unmute` | "sesi kapat", "sessize al" / "sesi geri aç", "sessizden çıkar" | `pc_volume mute/unmute` |
| `pc-media-pause` / `-play` / `-next` / `-previous` | "müziği durdur / duraklat", "müziğe devam et", "müziği aç", "sonraki şarkı", "önceki parça" | `pc_media` |
| `pc-lock` | "ekranı kilitle", "bilgisayarı kilitle" | `pc_lock` |
| `pc-power` | "bilgisayarı uyut / kapat / yeniden başlat" | `pc_sleep` / `pc_shutdown` / `pc_restart` (confirm as always) |
| `pc-wake` | "bilgisayarı / PC'yi aç", "bilgisayarı açar mısın" | `pc_wake` (service `shadow-wake`, T36.1) |
| `pc-focus` (T92) | "‹hedef›'i öne getir / öne al / ön plana al / öne çıkar", "‹hedef› penceresini öne getir" | `pc_focus_app` |
| `pc-open` | "‹hedef› aç / başlat / çalıştır" | `pc_open_app` / `pc_play_game` / `pc_open_site` |

- `‹hedef›` is a new slot: it matches only a target that **already has a row**
  (on or off), by its label or aliases. Anything else is not claimed by the
  rule and the router goes on (to the HA `device-on` rule, then the model). So
  the first "Steam'i aç" goes to the model, which resolves it and adds the row;
  later ones are tier 0. PC rules come **before** HA `device-on`; a name that is
  both a row target and an HA entity goes to the PC (rare; Q5 covers the media
  wording).
- Free-text commands (web search, YouTube, series) stay with the model in v1.
- "sesi aç" means volume up, never "open something called ses": `ses` is in
  `direct.stop_names` for `pc-open`.
- **As built (T36, 2026-12-11):** `pc-power` is three rules (`pc-sleep`,
  `pc-shutdown`, `pc-restart`); the volume and media rules came with their tools
  in T77.2 (2026-12-12, [T77](#t77-pc-media-and-volume-pc_media-pc_volume--design):
  nine rules with a fixed `op`, before `pc-wake` / `pc-open`); `pc-open` claims app and
  site rows, and game rows since T33 (`pc_play_game`, a game row first when
  several rows fit). See the progress log.
- **As built (T36.1, 2026-12-11):** `pc-wake` ("bilgisayarı aç") comes before
  `pc-open` and HA `device-on` / `device-off`, so it is never taken as a plug
  or an app of that name. It runs `pc_wake` of `shadow-wake` (not `shadow-pc`:
  it must work while the PC is off) through the same session gate, with no
  permission row (code-fixed `write`; read-only mode refuses it). With the PC
  on it answers "Bilgisayar zaten açık." without sending a packet; after a
  `sent` it waits for the agent channel like the tool (T68.3, docs/13 §2.2).
  Without `/agent` configured it falls back to the model.

**Learning (T17.11, off by default):** `PC_LEARNABLE_TOOLS` holds `pc_open_app`,
`pc_play_game` and `pc_open_site` only (T37; `pc_volume` / `pc_media` would be a
later step); power, close and force-close are in the never-learnable ceiling. A learned PC rule runs through the same
coordinator, so **with the row off it matches but answers "izinli değil"**:
the rule never runs an action whose switch is off, without any extra check.
Observation only counts turns whose PC action ran (`done`). Approving a learned
rule in Development enables a phrasing, **never a permission row**. Design (T37):
[T37 / T17.11](#t37--t1711-learning-for-pc-phrasings--design).

### D8. Locked screen, game mode, fullscreen games

| State | Allowed | Refused (nothing queued for later) |
|---|---|---|
| Locked | `pc_volume` (Core Audio does not need the desktop), `pc_lock` (no-op), `pc_sleep` / `pc_shutdown` / `pc_restart` (with confirm), closing apps, reads; **opening apps, sites, searches (T31.1, user decision 2026-12-11) and games (T33, user decision 2026-12-12): tried anyway** on the signed-in user's desktop, the lock stays; `done` → "‹açtım› / ‹başlattım›. Bilgisayar kilitli; kilidi açınca görürsün." (**verify**, see "Not verified") | None since T77.2: `pc_media` (SMTC, not keys) runs while locked too (**verify**, T77.3); a failure while locked answers `locked` ("Bilgisayar kilitli; komut çalıştırılmadı."). The earlier key-based refusal is gone. |
| Fullscreen (D3D full screen or "busy") | volume, media, lock, power, reads | Window-opening actions **ask first** (Q3): "Oyun tam ekranda; açarsam öne gelir. Açayım mı?" through the normal confirmation. |
| No session (no `pc-svc` connected) | Nothing on the PC: "Bilgisayarda oturum açık değil"; home devices and chat work, **typed only** (no Docker, so no whisper-svc) | Every PC action; no row added |
| Game mode (whisper-svc and tts-svc stopped) | Everything, by **typing** on the phone or PC, and the "Oyun modunu kapat" button (T91) | Voice from any client (no speech-to-text; existing behaviour). Core speech too (T59, user decision 2026-12-23): replies are text only, the phone reads them with Android's own voice. |

- **Corrected by T92:** "açarsam öne gelir" was assumed, not guaranteed: Windows'
  foreground lock normally keeps a window opened by the tray behind the one the
  user last used. The tray now brings it forward and checks; when that fails the
  answer says so. The question stays, and `pc_focus_app` asks it in its own words
  ("Oyun tam ekranda; ‹hedef› penceresini öne getirirsem oyunun önüne geçer.
  Getireyim mi?"). While locked `pc_focus_app` answers `locked`.
- Shadow never unlocks the PC and never touches the secure desktop.
- **Opening while locked (T31.1, user decision 2026-12-11: "Kalsın, hatta kilitli
  iken açabiliyorsak açabilelim"):** the Core does not refuse a window-opening
  action (`opensWindow`) while locked; the permission row and the gate decide as
  usual, the tray starts it on the user's desktop (`ShellLauncher`), the lock is
  not opened. A `done` answer while the PC is still locked adds "Bilgisayar
  kilitli; kilidi açınca görürsün."; a launch that fails while locked is answered
  `locked` ("Bilgisayar kilitli; komut çalıştırılmadı."). Closing was already
  allowed while locked and is unchanged. **Games too (T33, user decision
  2026-12-12):** `pc_play_game` follows the same rule (it was refused while
  locked before; the separate game refusal is gone, so the switches below
  cover games as well): "Oyunu başlattım. Bilgisayar kilitli; kilidi açınca
  görürsün.". **Switch back** if the live check
  fails: `PC_OPEN_WHILE_LOCKED = false` in `core/src/pc/tools.ts` restores the
  earlier refusal ("Bilgisayar kilitli; açınca tekrar söyle.", nothing sent);
  `PcLockPolicy.OpenWhileLocked = false` in the tray restores the tray's own
  check behind it. Not a setting.
- Borderless-window games are not always reported as fullscreen; then the
  action just runs. Accepted.
- **Game mode voice (problem 2 of the vault plan):** v1 = typing only, no new
  work. Recommended follow-up (Q4): on Android, use the phone's own speech
  recognizer when the Core reports whisper `down` with game mode, sending
  `user_text`; it costs the PC nothing. A small CPU whisper model on the PC is
  **not** recommended: it competes with the game for CPU and adds a second
  speech stack.

### D9. Action log and threat model

**Action log:** `<SHADOW_DATA_DIR>/pc/actions/YYYY-MM-DD.jsonl` (self-ignoring
`.gitignore` like `usage/`), one line per decision:

```json
{"ts":1793793600000,"device":"android","sessionId":"…","turnId":"t1","tier":1,
 "tool":"pc_open_app","action":"open_app","row":"p-3f9a1c2e5b7d0a11","label":"Steam",
 "decision":"done","confirm":null,"state":{"locked":false,"fullscreen":false}}
```

`decision`: `done`, `failed`, `not_found`, `ambiguous`, `not_allowed`,
`declined`, `timeout`, `locked`, `unavailable`, `submitted` (power). Search
texts and titles are **not** written here (they are in the conversation log
already); `params` keeps only numbers and enums (`{"op":"set","percent":30}`).
Switch changes go to the same file: `{"ts":…,"device":"browser","kind":"switch","row":"p-…","enabled":true}`.
Kept 90 days (pruned at startup). The Core log gets one short line per action
(no texts).

**Threat model** (what changed: a device token now controls the PC):

| Threat | Mitigation | Residual |
|---|---|---|
| Stolen phone token | Executes only rows already on; risky ones still ask; every action logged with the device; network access stays LAN + Tailscale; token per device, revoke by removing `DEVICE_TOKEN_<NAME>` | Can run allowed actions; if the phone is in `CORE_PC_PERMISSION_DEVICES` it can also switch rows on. Keep that list short (Q2). |
| Prompt injection (vault notes, later web pages) makes the model open things | List default off; refusal terminal; ≤ 3 new rows per turn; no URL pass-through; no free commands | Can open sites/apps the user already allowed. |
| Model or voice tries to flip a switch | D3 structural separation and its tests | None known. |
| Malicious Start-menu shortcut (scripts, interpreters) | Deny list in Core and tray; script targets dropped from the inventory | A malicious *program* the user installed and switched on. |
| Another local process connects to `/pc` and poses as `pc-svc` (it would see run requests and could fake results) | Token file in the user's profile, rotated per Core start; loopback only; `Origin` refused; one link at a time, each new link logged | Same-user code can read the token file; out of scope (it could do anything anyway). |
| Duplicate execution on retry | `requestId` deduplication in the tray; no blind retries in the Core | – |
| Restored old backup re-enables a revoked row | Restore note in docs/05 | Manual. |

### Failure modes

| Situation | Behaviour |
|---|---|
| No `pc-svc` connected (no session, tray not running, tray cannot read the token) | Tools and tier-0 PC rules: "Bilgisayarda oturum açık değil"; no row added; `services` shows `pc-svc` `down` (`no_session`). |
| `pc-svc` answers `failed` | "Açamadım" + log; no retry, no fallback to another tier. |
| Inventory enumeration fails | `pc_find` / resolution answer "kullanılamıyor" (not "bulamadım": absence is unknown). |
| Store unavailable | Every PC action refused with the store message; page shows `available: false`. |
| Explorer not running (`ShellLauncher` throws) | Action fails; the tray does **not** fall back to starting the process itself (it would die with the job). |

**Which answers are `tool_error` development notes** (T98.5; docs/08). Decided by
tool and result code (`PC_EXPECTED_CODES` in `pc/tools.ts`), for model calls the
gate allowed. The model gets `isError` and the same text either way.

| Answer | Note |
|---|---|
| `no_media` of `pc_media` | no: nothing is playing |
| `not_found` of `pc_close_app`, `pc_force_close_app`, `pc_focus_app` | no: the app is not running |
| `not_found` of any other tool (`pc_open_app`, `pc_play_game`) | yes: the Core's list still had the target |
| `failed`, `timeout`, `interrupted`, `rejected`, `unsupported`, `locked`, `no_session` | yes |

## Tests

- **Core unit:** row id determinism and normalization (synonyms → one row;
  `www.` and case; IDN); store (atomic write, mutex, corrupt → unavailable and
  no write, cap, `seen`/badge); matcher (exact, leading words, ambiguous, not
  found, suffix stems, deny list); site validation table (IPs, ports,
  `localhost`, private DNS answers); coordinator flow (not found adds no row;
  off adds an off row and never opens a confirmation; confirm summary text;
  re-check after confirm; locked / fullscreen policy).
- **Core session/protocol:** `pc_permissions_list` / `set` / `seen`, `not_allowed`
  outside `CORE_PC_PERMISSION_DEVICES` and when unset, `pc_permissions_count`
  broadcast, feature flag, `/health` `inbox.pc` loopback only. The **negative
  tests** of D3 (no tool, no rule, no text or audio turn reaches `setEnabled`
  or, since T39, `deleteRow`).
- **Gateway:** `prepare` runs before the gate; a refusal never calls the gate;
  other local services unchanged; `services.yaml` `shadow-pc` fails startup.
- **Tier 0:** `‹hedef›` slot claims only row targets; off row answers without a
  model; HA rules unaffected (existing router tests stay green).
- **`/pc` link (Core):** loopback only, `Origin` refused, bad or late token →
  4401, a new link replaces the old one, ping timeout marks it gone, token
  rotated per start; no link → "oturum açık değil" and no row (model and tier 0).
- **Tray (xUnit, fakes for shell/audio/power):** token read before each connect,
  reconnect with backoff after a Core restart (new token), `requestId` dedupe,
  re-validation (unknown id, deny list, non-https), power `delayMs`,
  `pc_state` on lock / unlock.
- **Manual (user, live):** acceptance scenarios 7–10 and 12 of the vault plan;
  each verify item of D5/D6/D8.

## Kullanıcı kararı gerekli (open questions)

Each has a recommended default; the implementation uses the default until the
user decides.

**Onaylandı 2026-11-13:** the user approved Q1–Q13 with the defaults below.

| # | Question | Default |
|---|---|---|
| Q1 | Does **sleep** also ask every time? (Your risky list names shut down, restart, force-close; a warning without a confirmation cannot be acted on.) | Yes, sleep asks too; the confirm text carries "Shadow da kapanacak". (v0.2, T34: sleep still asks; the warning is dropped, see D2.) |
| Q2 | Which devices may switch rows (`CORE_PC_PERMISSION_DEVICES`)? | The PC browser and the phone (`browser`, `android`). |
| Q3 | Fullscreen game: should window-opening actions ask first? | Yes, ask. Volume and media never ask. (T77: relative volume `up` / `down` asks always, by the T38 level rule; not a fullscreen ask.) |
| Q4 | Voice during game mode: typing only, or later Android's own recognizer? | Typing only in T17; Android recognizer as a separate later task. No CPU whisper. |
| Q5 | "müziği durdur" without a device name: PC or an HA speaker? | The PC; HA speakers by name ("‹ad›'ı durdur") as today. |
| Q6 | Can rows be deleted on the page? | Not in v1 (switch only; cap 300). Add "Kaldır" later if the list gets long. **Done in T39 (2026-12-11):** "Kaldır" per row with a confirmation; a deleted row comes back off on its next request. |
| Q7 | One row for all volume changes and one for all media keys? | Yes (as in your example "ses düzeyini değiştir"). |
| Q8 | May every authenticated device *run* allowed actions, or only a list? | Every authenticated device (there are two); only switching is limited. |
| Q9 | Prime → HBO fallback: how is "not on Prime" decided? | v1: the service you name, or Shadow asks; remembered per title if you say so. Automatic check only with T19. |
| Q10 | Locked PC and "X'i aç": refuse, or open after unlock? | Refuse with "kilitli; açınca tekrar söyle"; nothing queued. **Changed by T31.1 (2026-12-11):** tried while locked (D8), nothing queued; the refusal comes back if the live check fails. **Games too since 2026-12-12 (T33).** |
| Q11 | "YouTube'da X aç": results page in v1, direct play only with T19? | Yes. |
| Q12 | Search engine for "web'de ara"? | Google. |
| Q13 | Site rows per exact host (`music.youtube.com` ≠ `youtube.com`) or per registrable domain? | Exact host. |

## Not verified (must be checked before the step that uses it)

- Steam `rungameid`, Epic launch URI format, Battle.net `--exec` / `battlenet://`
  behaviour and WoW product codes (T17.7). **T33 (code done, live checks with
  the user):** `Battle.net.exe --exec="launch WoW"` starts Retail and
  `--exec="launch WoWC"` the installed Classic (and which Classic: `WoWC` may
  be the progression `_classic_`, not Classic Era; then the Classic row needs
  another code); what `--exec` does while Battle.net is **closed** (starts it and
  then the game, or only opens Battle.net; signed out?); `--exec="launch Pro"`
  starts Overwatch; `steam://rungameid/<appid>` starts a Steam game (also with
  Steam closed); the `product.db` reading lists exactly the installed Battle.net
  games (a removed Classic not listed); the tray finds every Steam library;
  `ShellLauncher` passes the `--exec` argument through intact. WoWF with
  Battle.net open was checked live on 2026-12-11.
- Any episode deep link and the browser session after a restart for YouTube
  Music, Prime Video, HBO Max and Anizium (D6 checklist steps 2-3; the search
  templates and the `www.hbomax.com` opening address were verified on
  2026-12-10).
- **T77.3 (live, with the user):** SMTC `pause` / `play` / `next` / `previous`
  on YouTube Music in the browser, also while locked and while a fullscreen
  game has focus; Core Audio `set` / `up` / `down` / `mute` while locked. (Media
  keys via `SendInput` were dropped by T77, nothing to verify there.)
- **D8 verification (T31.1, with the user):** while the PC is locked, does a
  `ShellExecute` app (Win32), a Store app (`shell:AppsFolder`), a site /
  search page and a game (`steam://rungameid/<appid>` and `Battle.net.exe
  --exec`, added 2026-12-12) really open on the user's desktop (seen after
  unlocking), with nothing on the lock screen? If not: switch `PC_OPEN_WHILE_LOCKED` (Core) and
  `PcLockPolicy.OpenWhileLocked` (tray) back to `false`; the answer is then
  "Bilgisayar kilitli; açınca tekrar söyle." as before.
- `SetSuspendState` may hibernate instead of sleep when hibernation is on;
  pick the API after a test (T17.8).
- `SHQueryUserNotificationState` for borderless games (T17.5; the code reads it as in T30, `QUNS_BUSY` or
  D3D full screen; still to be checked live with a borderless game).
- The background Core task of T21.4 runs as the same Windows user, so both see
  the same `%LOCALAPPDATA%` and the token file (else: shared location + ACL).
- Enumerating AppsFolder from .NET without WinRT (shell COM) and that its
  parsing names launch through `ShellLauncher` (T17.5; implemented in T31 as
  `SHGetKnownFolderItem(FOLDERID_AppsFolder)` + `IEnumShellItems` and
  `shell:AppsFolder\<id>`, not yet run on the PC: Win32 and Store apps, the
  enumeration time, the link target of shortcuts whose exe is a launcher stub
  such as Discord's `Update.exe`, closing by `WM_CLOSE`).

## Out of scope and deferred

- Controlling other PCs; waking the PC (T21); hotkey / wake word (T18).
- Learning PC phrasings (T17.11): built, but switched off until the static rules are in daily use (T37.0).
- `pc-svc` without a user session (impossible by design: the session is what it controls).
- Proving a physical tap (device-bound user-presence checks).

## Implementation tasks

Boxes: `[ ]` not started, `[~]` started, `[x]` done. **Files** lists what a
task may touch. Tasks sharing a file are not run in parallel (**After**).
The open tasks carry their v0.2 plan number: T17.3 → T16, T17.4–T17.11 → T30–T37.

| Task | Files | After | Data |
|---|---|---|---|
| T17.2 | `core/src/pc/permissions.ts` (new), `core/src/protocol.ts`, `core/src/session.ts`, `core/src/server.ts` (`/health` inbox), `core/src/config.ts`, `core/src/index.ts`, `.env.example`, `docs/02-core-protocol.md`, `docs/README.md`, core tests; `ui/src/ui/PermissionsPanel.tsx` (new), `ui/src/App.tsx`, `ui/src/ui/AppMenu.tsx` / `menu.ts`, `ui/src/ui/strings.ts`, `ui/src/protocol/types.ts`, `ui/src/assistant/{state,controller}.ts`, ui tests | – | `pc/permissions.json` |
| T17.3 | `core/src/pc/link.ts` (new: `/pc` endpoint, token file, requests), `core/src/server.ts`, `core/src/health.ts` (`pc-svc` status), `core/src/index.ts`, `docs/02-core-protocol.md` (services list); `deploy/windows/tray/src/ShadowTray/Pc/*` (new: client, reconnect, `pc_state`), `TrayApp.cs`, tray tests | T17.2 (shares `server.ts`, `index.ts`) | `%LOCALAPPDATA%\ShadowAssistant\pc-svc.token` |
| T17.4 | `core/src/mcp-gateway.ts` (`prepare`), `core/src/session.ts` (summary), `core/src/pc/{catalog,coordinator,service,action-log}.ts` (new), `core/src/services.ts` (reserved name), `core/prompts/*`, `router.yaml` (tier services), `docs/02-core-protocol.md`; tray `Pc/` volume, media, lock | T17.2, T17.3 | `pc/actions/` |
| T17.5 | `core/src/pc/{resolve,coordinator}.ts`, tray `Pc/` AppsFolder inventory, deny list, close / force-close, fullscreen + lock state | T17.4 | – |
| T17.6 | `core/src/pc/sites.ts` (new), coordinator, tray `Pc/` URL templates | T17.4 | – |
| T17.7 | tray `Pc/` launcher manifests; `core/src/pc/resolve.ts` | T17.5 | – |
| T17.8 | tray `Pc/` power; coordinator (delay, summary); docs/05 restore note | T17.4 | – |
| T17.9 | this doc (results), tray templates | T17.6 | – |
| T17.10 | `router.yaml`, `core/src/router-config.ts`, `core/src/router.ts`, `core/src/pc/direct.ts` (new), `docs/04-router.md`, router tests | T17.5 | – |
| T17.11 | `core/src/learn/*`, `router-config.ts` ceilings, `docs/08` | T17.10 | `fast-path/rules.json` |

- [x] **T17.2 — Permission list without execution.** Store, protocol frames,
  `CORE_PC_PERMISSION_DEVICES`, İzinler page under ⋮, badge, tray inbox
  number. Acceptance: list / set / seen / count work; `not_allowed` outside the
  list and when unset; corrupt file → unavailable, nothing written; D3 negative
  tests green.
- [ ] **T17.3 — `pc-svc` link.** (v0.2 plan: T16) Core `/pc` endpoint and token file; tray
  client that dials the Core after sign-in and reconnects; `pc_state`;
  `pc-svc` in the services list. Acceptance: Core sees lock state; wrong or
  missing token and `Origin` refused; with the tray closed the Core keeps
  working and a PC request answers "oturum açık değil" without adding a row.
- [ ] **T17.4 — Coordinator, `shadow-pc` service, volume / media / lock.** (v0.2 plan: T30)
  Gateway `prepare`, code levels, Turkish confirm summaries, action log.
  Acceptance: "sesi yüzde 30 yap" with the row off → "izinli değil" + off row +
  badge; switched on → volume changes; log line present.
- [x] **T17.5 — Apps: inventory, resolution, open / close / force-close.** (v0.2 plan: T31)
  Acceptance: scenario 7; ambiguous asks back; unknown → "bulamadım", no row;
  force-close always asks; locked and fullscreen rules of D8.
- [ ] **T17.6 — Sites and searches.** (v0.2 plan: T32) Alias catalogue, host validation, DNS
  existence, web / YouTube / YouTube Music search pages. Acceptance: scenario 9
  (results page); invented domain → "bulamadım"; IP / localhost refused.
- [ ] **T17.7 — Games.** (v0.2 plan: T33) First verify the three launch mechanisms on the PC with
  the user, then Steam / Epic / Battle.net adapters. Acceptance: "WoW'u aç"
  starts World of Warcraft through Battle.net.
- [x] **T17.8 — Power.** (v0.2 plan: T34) Sleep / shut down / restart with confirmation, "Shadow
  da kapanacak", delayed execution, `submitted` log. Acceptance: scenario 10.
- [x] **T17.9 — Series and films.** (v0.2 plan: T35) The D6 verification evening, then Prime
  Video / HBO Max search (and episode links only if verified).
- [x] **T17.10 — Tier-0 PC rules.** (v0.2 plan: T36) D7 table, `‹hedef›` slot. Acceptance:
  scenario 8 path (typed) without a model call; off row answers without a model.
- [~] **T17.11 — Learning for PC phrasings.** (v0.2 plan: T37) Built and off by default
  (`CORE_PC_LEARNING`); to be switched on only after T17.10 has been in daily use (T37.0). Design: [T37 / T17.11](#t37--t1711-learning-for-pc-phrasings--design).
- [~] **T77 — PC media and volume.** (v0.2 plan: T77) Design:
  [T77](#t77-pc-media-and-volume-pc_media-pc_volume--design); build T77.2a–e
  (T77.2a–d built; the T77.2e live check is open).

## T37 / T17.11 learning for PC phrasings — design

Design of 2026-12-12, built 2026-12-25 behind the Core setting `CORE_PC_LEARNING`
(**default off**; see [As built](#as-built-t37-2026-12-25)). Builds on docs/08 T7.w.2
(pattern learning) and D7 above. **Precondition for switching it on:** T17.10 / T36
in daily use, the gate task T37.0, which is not met yet: the switch stays off until then.

### Decisions

1. **What is learned.** A model turn (`source: "default"`) that ran exactly one
   `shadow-pc` action, `pc_open_app`, `pc_play_game` or `pc_open_site` (K1),
   with answer `done`,
   teaches one phrasing: the utterance with the spoken target replaced by
   `<hedef>` ("‹hedef›" in the UI), e.g. "Steam'i başlatır mısın" →
   `[<hedef>, başlatır, mısın]` → `pc_open_app`. After `min_observations` (3)
   it is a `candidate`; it becomes active **only** with "Kuralı ekle" in the
   Development tab (docs/08 lifecycle unchanged). An active rule is tier 0.
2. **Learnable tools: `pc_open_app`, `pc_play_game`, `pc_open_site`** (sites added by the user's K1 decision, 2026-12-12). Code constant
   `PC_LEARNABLE_TOOLS`; router.yaml `learning.pc_tools` may narrow it, never
   widen (startup error). Never learnable, checked first in a separate constant
   (`NEVER_LEARNABLE_PC_TOOLS`): `pc_close_app`, `pc_force_close_app`,
   `pc_lock`, `pc_sleep`, `pc_shutdown`, `pc_restart`, `pc_wake`, `pc_status`,
   `pc_find`. A site phrasing is learned only from a turn whose
   `pc_open_site` call succeeded (answer `done`), with the spoken site name as
   `<hedef>`, under the same conditions as apps. Not in T37 (free text or no
   tool yet; T77 designs `pc_volume` / `pc_media`, [T77](#t77-pc-media-and-volume-pc_media-pc_volume--design)): `pc_web_search`, `pc_youtube`, `pc_watch`, `pc_volume`, `pc_media`; D7's
   wider list (`pc_volume`, `pc_media`) is a later step once those tools run
   (K1 decided 2026-12-12).
3. **The path never skips the gate or the row.** A learned PC rule runs through
   `runPcDirectPlan` like static `pc-open`: PC state, resolution, D8 (games
   tried while locked like apps since 2026-12-12, fullscreen asks), permission row (off or missing →
   "Bu komut izinli değil.", terminal), code level, confirmation, re-check, log.
   Learned rules have no `permission` key and never touch a row: "Kuralı ekle"
   enables a phrasing, never a permission row (D7).
4. **Observation conditions** (all must hold; otherwise no observation):
   `source: "default"`, every attempt settled, outcome `done`, PC answer `done`;
   **exactly one model tool call in the whole turn** (counted at the gateway,
   including calls that `prepare` ended before the gate, e.g. a refused
   `pc_open_app` followed by `pc_play_game`); gate level `write` with no
   confirmation asked (a fullscreen ask, even approved, is not learned);
   `CORE_READ_ONLY` off; text within `TIER0_MAX_CHARS`. No HA live-context read.
5. **Slot rule.** `<hedef>` uses the static claim (`claimPcTarget`, T36): the
   spoken name whole against labels and aliases of **existing** rows, on or
   off; exactly one row. Learn-time dry run: the claimed span must give the same
   tool **and the same row id** the model's call resolved (row id taken from the
   call's prepare result for that `toolUseID`, in memory for the turn only).
   Exactly one `<hedef>`; no `<ad>` / `<sayi>`; a literal word that is a word of
   any row label or alias, or a digit, refuses the pattern; round trip on the
   same prepared text. At run time the full claim is taken first and the
   claimed row's tool must equal the rule's tool (an app phrasing never opens a
   game or site); no claim → the rule does not match and the router goes on.
   `expectRowId` is passed as in T36.
6. **Storage: a second file, same store code.** `fast-path/pc-rules.json`
   (version 1), ids `lp-<8 hex>`; `LearnedRuleStore` gets the path, the record
   validator and the id prefix as parameters. PC records keep `tokens`,
   `normalizer`, `service: shadow-pc`, `tool`, `binding: {target: "hedef"}` and
   the lifecycle fields, no `domains` / `keywords`. Why not `rules.json`: its
   validator rejects `<hedef>` and empty `domains`, and one invalid record
   quarantines the whole file, so rolling the Core back would drop the HA
   rules. The file holds phrasing words only, never target names or row ids.
7. **Router order.** Static rules (PC rules before HA, as now) → active learned
   rules, HA and PC, in one list by activation time → `default`. Static
   behaviour is unchanged.
8. **Undo.** "Kaldır" (active → `rejected`, `CORE_DEV_DEVICES`) as in docs/08;
   it stops future matches, does not close anything and does not change a row.
   Suspension after `max_failures` own failures in a row: own = a claimed row
   whose resolution now differs (`expectRowId` mismatch) or a resolution error
   after the claim (not found, deny list). Neutral: row off, no session, PC
   off, locked, declined or cancelled confirmation, uncertain run (no retry).
   **T28.3 `misunderstood`:** no automatic failure or suspension (K3); a note
   whose `route` is a learned PC rule shows the rule id, so the user can press
   "Kaldır".

### Protocol, data, compatibility

- Protocol stays 1, no new frame or feature: candidates come over the existing
  Development items (`r-lp-…` item ids); the Core routes Development actions to
  the store by id prefix. UI: `DEV_SLOT` gains `"<hedef>": "‹hedef›"`; an older
  UI shows the raw token (harmless).
- New file only; `rules.json` and its validator are unchanged. An older Core
  ignores `pc-rules.json`. With `learning.enabled: false` or
  `learning.pc_tools: []` nothing is observed and no PC rule is used.

### Tests

- Ceilings: never-list tools refused whatever router.yaml says; `pc_tools`
  outside the ceiling fails startup.
- Observation: power / close / confirm / fullscreen-ask / two calls (also a
  prepare-refused first call) / `isError` / static-route turns → no observation;
  three `done` turns with different apps → one candidate.
- Slot: row id mismatch, label word as literal, digit, two targets → refused;
  round trip; app rule does not claim a game or site row.
- Run: off row → "Bu komut izinli değil." with no model; locked game started with the lock note;
  fullscreen asks; `expectRowId` mismatch → failure count; neutral outcomes
  leave the count; suspension after 3.
- Store: `pc-rules.json` corrupt → quarantined, HA rules still load; HA
  `rules.json` fixtures load unchanged; no target name in the file.
- Development: `lp-` candidate add / ignore / remove / reopen, device limit.

### Kullanıcı kararı (reversible defaults; not blocking the design)

| # | Question | Default (reversible) |
|---|---|---|
| K1 | Learn `pc_open_site` phrasings too? | **Decided 2026-12-12: yes**, from successful (`done`) site openings only, same conditions and threshold. |
| K2 | What counts as "in daily use" for the T36 gate? | **Decided 2026-12-12:** scenario 8 live-checked on the PC and about one week of use with no open T36 fault. |
| K3 | Should a `misunderstood` note suspend the learned rule it names? | **Decided 2026-12-12:** no; the note shows the rule, the user removes it. |
| K4 | `min_observations` for PC phrasings | **Decided 2026-12-12:** same as HA (3), one setting. |

### Tasks (T37)

| Task | Files | After |
|---|---|---|
| T37.0 | none (gate) | T36 live |
| T37.1 | `core/src/router-config.ts` (PC ceilings, `learning.pc_tools`, `<hedef>` in learned tokens), `router.yaml`, router-config tests | T37.0 |
| T37.2 | `core/src/learn/store.ts` (path / validator / id prefix), store tests | T37.1 |
| T37.3 | `core/src/learn/pc-extract.ts` (new), `core/src/mcp-gateway.ts` (count prepare-ended calls, row id per call), extract tests | T37.1 |
| T37.4 | `core/src/session.ts` (PC observation, outcome classes), `core/src/router.ts` (learned PC match, order), `core/src/pc/direct.ts`, `core/src/index.ts`, session / router tests | T37.2, T37.3 |
| T37.5 | Development: Core list and actions over both stores (`core/src/session.ts`), `ui/src/ui/strings.ts` (`‹hedef›`), ui tests | T37.4 |
| T37.6 | `docs/08` (PC section), `docs/04`, this doc (D7 "as built", log) | T37.5 |

- [ ] **T37.0 — Gate.** T36 in daily use (K2). Acceptance: K2 met and noted in
  the progress log. **Still open (2026-12-25):** T37.1–T37.6 were written before
  it on the user's request, so `CORE_PC_LEARNING` stays off until it is met.
- [x] **T37.1 — Ceilings and config.** Acceptance: never-list and narrowing
  tests green; HA learning config unchanged.
- [x] **T37.2 — Second store file.** Acceptance: `pc-rules.json` round trip;
  corrupt PC file leaves HA rules loaded.
- [x] **T37.3 — PC extraction.** Acceptance: decision 4 and 5 table tests green.
- [x] **T37.4 — Observe and run.** Acceptance: three typed "‹uygulama›'yı
  başlatır mısın" turns → candidate; after "Kuralı ekle" the fourth runs at
  tier 0; off row → "izinli değil" without a model.
- [x] **T37.5 — Development tab.** Acceptance: `lp-` rules listed as
  "‹hedef› başlatır mısın"; add / remove work under `CORE_DEV_DEVICES`.
- [x] **T37.6 — Docs.** Acceptance: docs/08 and docs/04 describe PC rules.

### As built (T37, 2026-12-25)

**The switch.** `CORE_PC_LEARNING` (Core environment, default **off**). Off: the PC
rule file is not read or written, no PC turn is observed, no PC rule is matched, the
Development tab shows none (an id of one is `unknown_item`), also when the file holds
approved rules from an earlier time. It needs `learning.enabled`, `direct.enabled`,
the tiered router, a non-empty `learning.pc_tools` and `/agent`; a startup warning
says so when one is missing. **It stays off until T37.0 is met.** The three limits
(`min_observations` 3, `max_failures` 3, results) are the HA ones; no second setting.

Decisions 1–8 are built as written, in `learn/pc-extract.ts` (turn check, slot),
`learn/pc-rules.ts` (the second file as a `kind` of the one `LearnedRuleStore`),
`router-config.ts` (ceilings, matching), `session.ts` and `pc/direct.ts`. The T75
result counters and the Development rows are the existing ones. What the design left
open, or what changed since 2026-12-12; always the more careful choice:

- **Wake word (T42):** a turn started by "Hey Shadow" is never evidence, because a
  false wake must not teach a rule. An approved rule does run for such a turn, as a
  static rule does.
- **Music and YouTube (T35.3):** `pc_youtube` / `pc_watch` / `pc_media` are outside the
  ceiling. In addition a turn is not learned when the opened row is YouTube or YouTube
  Music, or when a word of the phrasing is about playing or watching ("çal", "müzik",
  "şarkı", "izle", …): "Spotify'dan müzik çal" asked for more than an open window.
- **Questions and negations:** a question (`isQuestionTurn`) is no evidence and never
  runs a learned PC rule. A phrasing with a negated word (`learn/negation.ts`: "açma",
  "açmamalısın", "açmasın", "istemiyorum", …) or a word of `direct.name_stop_words`
  ("ve", "mı", "sonra": a second clause or a question) is refused. The negation check is
  broad on purpose and also refuses harmless wordings ("açmanı istiyorum"; "açmak
  istiyorum" is fine). It is repeated when a rule is approved, when the file is loaded (an
  edited rule is suspended, the others stay) and at every match. A rule matches whole
  sentences, so "Chrome'u açma" is never taken for a learned "Chrome'u aç…".
- **Order (decision 7):** the static rules all come first, the vacuum and HA ones included. Then
  HA and PC learned rules by activation time (at the same moment HA first), so a new
  PC rule never takes a phrasing from an older HA rule, and an older PC rule takes
  only names that are a row of its own tool.
- **One phrasing, one tool:** "‹hedef› açıver" learned for apps does not open a game;
  alternating apps and games counts as a conflict (two of them block the phrasing), as
  in docs/08. Kept, although games and apps are often opened with the same words.
- **No row is ever created:** the claim needs an existing row, and if that row is deleted
  before the call reaches it, nothing runs (`ToolCallOrigin.learnedRule`); a static
  rule would add it again, switched off. For a deletion still being written, the list
  itself decides, in turn with its other changes (`recordRefusal` with `existingOnly`).
- **Name words (decision 5):** checked against the rows that name an app, a game or a
  site. The labels of the fixed rows ("Bilgisayarı yeniden başlat") are ordinary words
  and would refuse most phrasings. An app that has **no** row and is mentioned next to
  the target can therefore still end up as a word of the pattern; the user sees the
  pattern before approving it.
- **Suspension:** own failures are `pc_target_gone` (the row leads to another app or none, a
  game that is not installed, the PC's `not_found`, a refused address; marked by the PC flow as
  `LocalUserText.targetGone`, never read from the text) and `pc_alias_moved` (T86.3; the model takes that turn). A renamed or
  removed app so suspends the phrasing after three in a row; a success with any other
  app starts the count again. A deleted row is no failure: the name is not claimed and
  the model handles the request.
- **Results (T75):** opening the same row again within the window counts as `mixed`, like
  the same device at home.
- **T37.4 acceptance phrase:** "‹uygulama›'yı başlatır mısın" is a static `pc-open`
  phrase by now; the tests use "‹uygulama›'yı açıver".
- **`learning.pc_tools`** is not in the shipped `router.yaml` (a comment explains it): a
  Core from before T37 refuses an unknown key at startup, which would break a roll-back.

Not checked live (the switch is off): speech recognition's spelling of the words, and
which phrasings are left over once the static `pc-open` rule took its own.

## T77 PC media and volume (`pc_media`, `pc_volume`) — design

Design 2026-12-12 (vault plan T77.1); built in T77.2 (see "As built" below; live check
T77.3 open). Trigger (live,
2026-12-12): YouTube Music played in the PC browser and "duraklat" / "müziği
durdur" had no tool (the tray answers `unsupported`). Home Assistant has no
media device, so the PC is the only target. Levels follow the T38 user
decision for HA media (docs/02 levels table): the simple controls `write`,
the relative volume `confirm`.

### Decisions

1. **Transport: SMTC only, no media keys.** The tray uses
   `GlobalSystemMediaTransportControlsSessionManager` (Windows.Media.Control):
   it reads the sessions and their `PlaybackStatus` and has separate
   `TryPauseAsync` / `TryPlayAsync` / `TrySkipNextAsync` /
   `TrySkipPreviousAsync`. So `pause` and `play` are **separate and
   idempotent**: nothing playing → `pause` answers `done` with
   `data.already: true` and sends nothing. Media keys are rejected:
   `VK_MEDIA_PLAY_PAUSE` is a stateless toggle ("duraklat" with nothing playing
   would *start* playback) and injected keys need the input desktop (lock).
   **No key fallback** either: it would bring the toggle risk back exactly when
   SMTC sees nothing. Chromium browsers (YouTube, YouTube Music) and the usual
   players register an SMTC session; an app without one answers `no_media`.
   - Session choice: `pause` pauses **every** session in `Playing` ("stop what
     plays"); `play` resumes the current session (`GetCurrentSession()`, the one
     the Windows media flyout shows), else the most recently paused one;
     `next` / `previous` act on the playing session, else the current one.
   - `stop` is dropped from the D2 ops: "müziği durdur" means pause (a browser
     stop can end the session; "devam et" would have nothing to resume).
     `play_pause` is dropped too (toggle). No Core ever sent either.
   - Cost: the tray target framework goes from `net10.0-windows` to
     `net10.0-windows10.0.19041.0` (the WinRT projection; adds
     `Microsoft.Windows.SDK.NET.dll`, a few MB; framework-dependent publish
     stays). No NuGet package. The agent (service) stays `net10.0-windows`:
     it only validates and forwards.
2. **Volume: Core Audio**, `IAudioEndpointVolume` on the default render
   endpoint (COM interop, no package): `SetMasterVolumeLevelScalar`, `SetMute`,
   and the current level for steps. Absolute and mute are idempotent and need
   no input desktop. Volume keys are rejected (2-point steps, no absolute
   level, need the input desktop). `up` / `down` = ±10 points, clamped 0–100
   (D2); `up` while muted also unmutes ("sesi aç" means "I want to hear it"),
   and so does `set` (user decision, T77.4): the level first, then the unmute, so
   the old level is never heard. `down` leaves mute alone.
3. **Tool shape: keep the two D2 tools, ops changed.**

   | Tool | Parameters | Level | Row |
   |---|---|---|---|
   | `pc_media` | `op` (`pause`\|`play`\|`next`\|`previous`) | write | `media · system:media` |
   | `pc_volume` | `op` (`set`\|`up`\|`down`\|`mute`\|`unmute`), `percent` (0–100, `set` only, then required) | write; **`up` / `down` confirm** | `volume · system:volume` |

   The relative ops ask through the existing per-call path: `pc_volume`'s
   `prepare` returns `plan.confirm: true` for `up` / `down` (as the fullscreen
   ask, D8) with "Bilgisayarın sesi 10 puan kısılsın mı?" / "… açılsın mı?";
   the action log records `confirm: "level"`. This is T38 one to one
   (Pause / Unpause / Next / Previous / SetVolume / Mute / Unmute `write`,
   SetVolumeRelative `confirm`; SearchAndPlay has no PC counterpart here, it is
   `pc_youtube`). Rejected: one tool with all nine ops (two rows behind one
   schema, row chosen by op); a separate `pc_volume_step` tool (a third tool
   and row for one confirm flag). Q7 (one row each) holds; Q3 ("volume and
   media never ask") changes for `up` / `down` only, by the T38 rule.
4. **Locked and fullscreen: both tools run.** `pc_volume` was already allowed
   while locked (D8). `pc_media`: SMTC is a per-user WinRT API of the signed-in
   session, not input, so it is expected to work while locked (**verify**,
   "Not verified"); D8's `pc_media` refusal (about injected keys) goes. An SMTC
   call that fails while locked answers `locked` ("Bilgisayar kilitli; komut
   çalıştırılmadı."). No "kilidi açınca görürsün" note: the effect is heard.
   Consistent with T31.1 (the user wants actions to run while locked where they
   can). Fullscreen game: runs, no ask (nothing opens, focus unchanged); the
   relative-volume confirm is the level, not a fullscreen ask.
5. **Tier 0** (router.yaml, with the PC rules, before `pc-open` and HA
   `device-on` / `device-off`; exact patterns in T77.2):

   | Rule | Examples | Call |
   |---|---|---|
   | `pc-media-pause` | "duraklat", "müziği / şarkıyı / videoyu durdur / duraklat"; T82.4: "müziği / müzik kapat / durdur" | `pc_media pause` |
   | `pc-media-play` | "müziğe / şarkıya devam et", "müziği devam ettir", "müziği oynat"; T77.5: "müziği / müzik aç / başlat / çalıştır"; T82.4: "müziği tekrar aç", "bana müzik aç", "şarkıyı aç" | `pc_media play` |
   | `pc-media-next` | "sonraki şarkı / parça", "şarkıyı geç" | `pc_media next` |
   | `pc-media-previous` | "önceki şarkı / parça", "önceki şarkıya dön" | `pc_media previous` |
   | `pc-volume-set` | "sesi yüzde 30 yap", "ses düzeyini %50'ye ayarla" | `pc_volume set` (`<sayi>` 0–100; outside: not claimed) |
   | `pc-volume-step` | "sesi kıs / azalt", "sesi aç / artır / yükselt" | `pc_volume down/up` (asks) |
   | `pc-mute` | "sesi kapat", "sessize al" | `pc_volume mute` |
   | `pc-unmute` | "sesi geri aç", "sessizden çıkar" | `pc_volume unmute` |

   - Bare "devam et" is **not** a rule (a chat continuation); the play rule
     needs a media word.
   - "müziği aç" (T77.5, user decision: the PC, not HA `device-on`): resumes the
     media session, as "müziğe devam et". Only the bare word `müziği` / `müzik`
     (optionally "bilgisayarda / bilgisayardaki / bilgisayardan" before it): a HA
     device whose name holds more words ("müzik setini aç") keeps `device-on`,
     "müzik ışığını aç" `light-on`; one named exactly "Müzik" is no longer
     reached by "müziği aç". "müzik çal" stays with the model (play something
     new).
     **No session (`no_media`): only the answer** "Bilgisayarda çalan bir şey
     yok."; nothing is opened. **Kullanıcı kararı: varsayılan** (reversible).
     Opening the YouTube Music site instead was not taken: the page does not
     start playing by itself, it opens a window (D8 lock / fullscreen rules) and
     needs a second tool call and row (`open_site`) behind one sentence.
   - A rule names fixed args (`op`) and, for `set`, `percent` from `<sayi>`:
     `router-config` gains a fixed-args field for PC rules
     (`PC_RULE_TOOLS` + `pc_media`, `pc_volume`).
   - Confirm at tier 0 works as for power: the same gate asks
     (`runPcDirectPlan`), a declined ask uses `direct.messages`.
   - HA overlap: Q5 stands (unnamed media wording → the PC; an HA speaker by
     name goes to the model as today). `ses` / `sesi` are already in
     `direct.stop_names`, so "sesi aç" is never `pc-open` or `device-on`.
   - PC off / agent not connected: the existing tier-0 PC path answers
     "Bilgisayar kapalı. Bu komut şu an çalışmıyor." without a model, no row.
     **Kullanıcı kararı: varsayılan** this (with no HA media device the model
     could do no better); revisit when an HA media player is added (then the
     unnamed phrases could fall back to the model while the PC is off).
   - Learning: not in T77 (T37 decision 2; a later step once these tools run).
6. **Contract.** `pc_request op:"run"` `{action: "pc_media", params: {op}}` /
   `{action: "pc_volume", params: {op, percent?}}`, no target. The agent
   routes both to the tray (desktop route, like `pc_lock`); agent and tray
   re-validate the new enums (D1). `pc_response` codes:

   | Code | When | Turkish (Core) |
   |---|---|---|
   | `done` | ran; `data` media `{already?}`, volume `{percent, muted}` after the call | "Duraklattım." / "Zaten duraklatılmış." · "Devam ettiriyorum." / "Zaten çalıyor." · "Sonraki parçaya geçtim." · "Önceki parçaya döndüm." · "Bilgisayarın sesi yüzde N." · "Bilgisayarın sesini kapattım." / "Ses zaten kapalı." · "Bilgisayarın sesini açtım." |
   | `no_media` (new) | no SMTC session fits | "Bilgisayarda çalan bir şey yok." |
   | `locked` | failed while locked | "Bilgisayar kilitli; komut çalıştırılmadı." |
   | `unsupported` | older tray, or no SMTC / audio endpoint | the existing `unsupported` text |
   | `failed` / `rejected` | SMTC returned false, COM error / validation | the existing texts |

   `no_session` is **not** reused: in the agent it already means "nobody
   signed in at the console". Version skew: an older agent answers `rejected`
   to the new ops; Core, agent and tray ship together.
7. **"No tool yet" lines** (D7 "As built", T37 decision 2) now point here.

### Tests

- Tray: rules accept the new enums only (`play_pause`, `stop` refused);
  session choice and idempotence against a fake session interface (pause with
  nothing playing, two playing sessions, play with none → `no_media`); volume
  clamp, `up` and `set` unmute (`set`: level before unmute), mute idempotent; `locked` mapping.
- Agent: enum, desktop route, `no_media` passes through.
- Core: levels (`up` / `down` ask, the rest not), confirm texts, code → text
  map, row ids, PC off answer; tier 0: each rule, "devam et" not claimed,
  `<sayi>` 101 not claimed, "sesi aç" not `pc-open` / `device-on`, step ask
  declined → `direct.messages`.

### Tasks (T77.2)

| Task | Files | After |
|---|---|---|
| T77.2a Tray | `deploy/windows/tray/src/ShadowTray/ShadowTray.csproj` (TFM), `PcMedia.cs` (new, SMTC behind an interface), `PcVolume.cs` (new, Core Audio), `PcRequestExecutor.cs` (enums, kinds, codes), `TrayApp.cs` (wiring); `tests/ShadowTray.Tests` | – |
| T77.2b Agent | `deploy/windows/agent/src/ShadowAgent/PcCommands.cs` (enum, desktop route), `deploy/windows/agent/src/Shadow.Pipe/PipeMessages.cs` (`no_media`); `PcCommandRulesTests.cs` | – |
| T77.2c Core tools | `core/src/pc/media.ts` (new: both specs, `prepare` confirm for `up` / `down`, texts), `core/src/pc/tools.ts` (registration, `no_media`), core tests | T77.2a-b contract |
| T77.2d Tier 0 | `core/src/router-config.ts` (`PC_RULE_TOOLS`, fixed args), `core/src/pc/direct.ts` (args), `router.yaml` (rules, vocabulary); router tests | T77.2c |
| T77.2e Docs + live | this doc (D2, D7, D8, Q3 "as built", log), docs/04 PC rules, docs/13 §8.5 enum; live: YouTube Music in the browser pause / play / next, locked, fullscreen game | T77.2d |

- [x] **T77.2a — Tray.** Acceptance: tray tests green; SMTC pause / play on a
  playing browser tab by hand (the by-hand part is T77.3).
- [x] **T77.2b — Agent.** Acceptance: new ops forwarded, old ones rejected.
- [x] **T77.2c — Core tools.** Acceptance: "sesi kıs" via the model asks,
  "duraklat" via the model does not.
- [x] **T77.2d — Tier 0.** Acceptance: the table above runs without a model;
  "devam et" goes to the model.
- [~] **T77.2e — Docs and live check.** Acceptance: the live items ticked
  in "Not verified". Docs done; live check open (T77.3).

### As built (T77.2, 2026-12-12)

- **Tray** (`PcMedia.cs`, `PcVolume.cs`, `PcRequestExecutor.cs`, `TrayApp.cs`):
  `PcMediaControl` over `IMediaTransport` (SMTC: `SmtcMediaTransport`) and
  `PcVolumeControl` over `IAudioEndpoints` (Core Audio COM interop:
  `CoreAudioEndpoints`, default render endpoint, multimedia role); both behind
  interfaces, tested with fakes. Each SMTC call has a 4 s limit (the service
  waits 9 s); several playing sessions are paused at once. `pause` with no
  session **at all** answers `no_media` (not `already`); with sessions but none
  playing `done` + `already`. `play`: something playing → `already`; else the
  current session if paused, else the last paused session in the manager's list
  (SMTC has no pause time), else the current one. The current session is the
  object `GetCurrentSession()` returns, never matched by app id (browser tabs
  share one). A state that cannot be read, a refused / failed / timed-out call,
  or an SMTC start failure other than "class not registered" → `locked` when the
  session is locked, else `failed`; `pause` over several
  sessions is `done` when one paused. Volume `data` is `{percent, muted}` plus
  `already: true` when `mute` / `unmute` changed nothing (the Core's "Ses zaten
  kapalı."); `set` while muted also unmutes, after the level is set (T77.4;
  until then it did not touch mute), and answers `muted: false`. Volume calls are serialized (read,
  change, answer in one step); only "no render endpoint" is `unsupported`. Target framework
  `net10.0-windows10.0.19041.0` for the tray and its tests (no package).
- **Agent:** the `pc_media` enum (`pause|play|next|previous`), desktop route as
  before; `no_media` added to the pipe codes (`Shadow.Pipe`), so the service
  passes it through.
- **Core** (`pc/media.ts`, `pc/tools.ts`): `PcResolution.confirm` (a `write`
  tool asks for one call, logged `confirm: "level"`) and `PcToolSpec.doneText`
  (the `done` text from `data` and the sent params). `pc_volume set` without
  `percent` is refused before the gate (decision `failed`, no user text);
  `percent` with another op is dropped. `no_media` → decision `not_found`. Row
  labels "Medya kontrolü" / "Bilgisayarın sesi" (heading `audio`).
- **Tier 0** (`router-config.ts`, `pc/direct.ts`, `router.yaml`): a PC rule
  field `op` (required and per tool on `pc_media` / `pc_volume`, refused
  elsewhere); `<sayi>` only in a `pc_volume` `op: set` rule (there required),
  carried as `percent`; the plan's `pcArgs`. `pc-volume-step` is two rules
  (`pc-volume-down`, `pc-volume-up`) since a rule has one fixed `op`. The nine
  rules sit after `pc-restart`, before `pc-wake` / `pc-open` / `device-on`.

## T91 Game mode from Shadow (as built, 2026-12-23)

User decisions: two permission rows (on, off), on by default, no question; the
spoken answer comes before the services stop; no model needed for the usual
phrases; a visible button turns game mode off.

- **Path:** Core -> service -> pipe -> tray `GameModeController` (the menu's
  own switch, one docker command at a time). Wire actions `pc_game_mode_on` /
  `pc_game_mode_off`, no target, no params. `done` data: `already` (nothing to
  change), `servicesNotStarted` (docker missing, so only the setting was
  cleared), `notSaved` (the setting file was not written). `failed` data:
  `reason` `docker_missing` | `docker_failed` | `busy` | `timeout`, `exitCode?`.
- **Waits, nested:** docker 90 s, tray 100 s, service 110 s, Core 120 s. The
  frames and the other commands keep their 9 s / 10 s.
- **docker that hangs (2026-12-24):** after 90 s (a normal stop or start took 1-7 s
  in the tray's log, the slowest 26 s) the tray ends the docker process it started,
  with its children, gives its docker lock back and answers `timeout`. The engine may
  still have done the work, so the outcome is unknown: the saved setting stays as it
  was, the next "aç" or "kapat" runs docker again instead of saying "zaten", and the
  user is told "Docker işlemi zamanında bitmedi; … henüz bilinmiyor. …". The menu's
  "Başlat" / "Durdur" share the lock and have a limit too (15 min / 90 s: "Başlat"
  may build an image).
- **Capability:** the new tray sends `gameModeControl: true` in
  `tray_state.pc`; a new service passes it on in `agent_state.pc`; an older
  service drops it. So the Core sees it only when both are new, and answers
  "Bilgisayardaki Shadow uygulaması güncellenmeli" otherwise, sending nothing.
- **Order of "on":** (1) the tool answers at once "Oyun modunu açıyorum…",
  with the note that it cannot be turned off by voice, only by typing or the
  button; (2) the Core waits until the turn has ended and its speech audio was
  produced and sent (`ToolCallOrigin.replied`); at most 30 s, so a TTS error or
  a lost client does not hold it; a turn without speech does not wait; a voice
  turn of an older client that sends its own `speak` gets 1.5 s to do so;
  (3) a `cancel` during that speech, or a message that arrives during it, does
  not release the request yet: clients send a `cancel` before every new message,
  push-to-talk included. The Core waits up to 8 s
  (`REPLY_NEXT_INPUT_GRACE_MS`) for the client's next message, then until that
  one is dealt with (transcription, turn and its speech), all of it at most 30 s
  more. "Kapat" withdraws the "on"; after anything else, or when nothing comes,
  it goes on; (4) the row, the PC state and
  `gameModeControl` are checked again and the request goes to the PC; when they
  no longer allow it, nothing is sent and a notification says why ("açılmadı:
  …"). A turn cancelled before its answer sends nothing. The Core does not know when the client has
  finished **playing**; the audio already delivered plays on without tts-svc.
- **"Durdur" (T91.5):** the client marks that cancel with `stop: true`
  (docs/02). For the answer of the "on", before the request has gone to the PC,
  it withdraws the "on" at once and the chat says "Oyun modunu açmaktan
  vazgeçtim; açılmadı." (shown and logged, not spoken). Once the request was
  sent it only stops the audio; the Core sends it when the answer's audio has
  been produced and sent, which is before the client has finished playing it.
  The UI shows "Durdur" for a finished answer only from its first clip on, so
  with a short answer the time in which it withdraws the "on" is short.
  "Durdur" on another answer, the end of the playback, a closed page and a lost
  connection withdraw nothing. An older client sends no `stop`: its "Durdur" is
  the ordinary cancel above.
- **A failure after the answer** (docker, PC gone, timeout) is raised as a
  notification (source `pc`, title "Oyun modu"); the next success resolves it.
  `interrupted`, `timeout` and a `failed` without `reason` (the service lost the
  tray or stopped waiting) say the outcome is unknown, not that it failed.
- **"Off"** is asked at once. The tool answers with the result when it comes
  within a short wait (`OFF_ANSWER_WAIT_MS`), else "kapatıyorum", and a later
  failure is raised as above; the button always waits for the real outcome.
  "Off" while "on" still waits for its speech withdraws the "on".
- **Button:** `pc.gameMode` + `pc_game_mode_off` (docs/02 *PC state*), shown
  also when game mode was turned on from the tray. It passes the same row; with
  the row off the answer says where to turn it on.
- **Tier 0:** `pc-game-mode-on` / `pc-game-mode-off` (docs/04).
- **Without Docker (T95.3, 2026-12-26):** when the service runs the speech services
  itself (docs/13 §5.4; the tray reads `speech\speech-host.json` of its installation at
  every change), game mode does not depend on docker: the tray saves the setting,
  reports it (`tray_state.pc.gameMode`) and the service closes or starts both. When it
  is turned on while Docker's engine runs, the tray also stops the two containers, which
  would keep the GPU (30 s at most). If that fails, the tray tries again in the background
  15, 30 and 60 s after the try before (T97.3), one docker command at a time; game mode off, a
  new "on" and the end of the tray cancel it, a running docker command included. A tray that starts with game mode on and
  the containers not known to be stopped (`servicesUnsure` in `tray-state.json`) goes on, after
  waiting up to 5 min for Docker's engine (at sign-in it starts later and may bring them back). When the last try fails
  too, a balloon says so and `tray_state.pc.speechContainersLeft: true` makes the Core raise a
  notification (docs/09 (e)). It becomes `false` when the containers stopped or Docker's engine
  ended (looked at every 30 s, without docker); containers stopped by hand are not seen, the
  notification then goes with game mode. No container is started. `done`
  then means the setting changed; none of the docker reasons can come. The answers of
  the Core, the button and the texts are the same, and speech fails as with stopped
  containers (`unreachable`). With the speech host off everything above holds as it was.
- Live check open (T91.4).

## T92 Windows to the front (as built, 2026-12-23)

**Problem.** Shadow said "açtım" and the window stayed behind. Nothing looked at
the window after the open.

**Experiment** (a background process, windows of our own; before every trial the
window in front had just received a key press, so the lock was in force; pass =
10 of 10, set in advance). Valid trials only: a trial counts when the last input
time of Windows (`GetLastInputInfo`) stayed at the test's own key press until the
end of the measurement, so nobody used the PC during it (repeated 2026-12-24):

| Method | Newly opened app | Running app, behind | Minimized app |
|---|---|---|---|
| Baseline: open through explorer.exe / `SetForegroundWindow` alone | 0/10 | 0/10 | not measured |
| **The tray's own class** (three steps, checked after each) | **10/10** | **10/10** | **10/10** |

The steps were chosen in a first run that did not record the user's input, so its
numbers are only an indication: input attached 10/10 (new) and 8/10 (running),
minimize and restore 10/10 and 10/10. This confirms the
foreground lock as the cause as far as it can be shown without changing the
setting: `SetForegroundWindow` was refused every time, and the same call passes
once the input is attached. `ForegroundLockTimeout` was
2147483647 ms on the test PC (it never runs out), so waiting does not help. A
simulated key or mouse event was not needed and is not used: it could reach the
user's window. No Windows setting is changed.

- **Tray** (`WindowFront.cs`): before the open it notes the windows and the one
  in front. Then a new window of the target is brought forward; when none comes
  within 1 s, the app was already running and its topmost window is taken (a
  browser opens the page there). "In front" is read back from Windows, and again
  150 ms later. If no step helps, the taskbar button flashes.
- **Which window:** the app's id on the window, then the app's exe, then a
  helper: an exe with the app's name in its folder or below (`Battle.net.exe`
  beside the launcher), or any exe in a subfolder of a folder named after the app
  (Steam's `steamwebhelper.exe`; not `steamapps`); for a launcher stub (Discord)
  an exe with the app's name.
  Never a window of another app in the list. Sites and searches: the default
  browser, without installed web apps. File Explorer: a folder window carries no
  app id, a Control Panel window (same process and window class) carries
  `Microsoft.Windows.ControlPanel` and is not taken for it.
- **Slow apps and splash screens:** the answer waits for a window at most until
  5.5 s after the start of the command, and no step starts after 7 s (the service
  waits 9 s). The tray watches up to 20 s after the open and still brings a new
  window of the app forward (a slow start, the main window after a splash),
  unless the user went to another window, the PC was locked, a full-screen app
  started or a newer command came. So "açıldı" can be about the splash.
- **Wire** (additive): `data.window` `front` | `behind` | `unknown` on the `done`
  of `pc_open_app`, `pc_open_site` and the searches; absent while locked. New
  action `pc_focus_app` (target = app id): `done` only with the window in front;
  `failed` with `window: "behind"` or `"none"` (runs, no window); `failed` alone
  (not decided in time); `not_found`
  (not running); `locked`.
- **Texts:** "Steam bilgisayarda açıldı." (in front), "… açıldı ama penceresi
  arkada kaldı; görev çubuğundaki düğmesi yanıp sönüyor.", "Steam için aç komutu
  gönderildi; penceresini henüz önde görmedim."; "Steam öne getirildi."
- **Versions:** an older tray sends no `data.window`: the texts are the old ones.
  An older service or tray answers `pc_focus_app` with `rejected`: "Bilgisayardaki
  Shadow uygulaması güncellenmeli…". An older Core ignores `data.window` and
  the new permission file.
- **Not covered:** games (`pc_play_game` is unchanged), a chosen browser tab,
  windows of programs run as administrator (Windows refuses; the answer is
  "arkada"), leaving full screen.

## T87 "İzin verdim" runs the refused command once (as built, 2026-12-23)

After "bu komut izinli değil" the user switches the row on and says "izin
verdim". The model sometimes answered that without calling the tool again, so the
Core does it (`pc/permission-retry.ts`, session.ts `takePcRetry`):

- **What is kept.** The PC flow tells the turn's gate which call it refused because
  the row is off or missing (`ToolCallOrigin.pcRefused`: tool, arguments, row id,
  label), for tier 0 and for the model alike; a later successful run of the same row
  and tool in that turn settles it (`pcRan`). The session keeps the one of its last
  turn, in memory only, so it belongs to that device and conversation. A turn
  with several different refused calls keeps none.
- **What runs it.** The whole utterance says only that the permission was given
  ("izin verdim", "izni açtım", "tamam, izin verdim tekrar dene", "izin verdim
  tekrardan", "izni tekrar açtım"); not a question, not with a target or another
  command in it. "Aç", "kapat", "çalıştır" and "devam et" after it go to the model:
  they can mean something else than the refused command. It must be the user's
  **next** words and come within **5 minutes** (`PC_RETRY_WINDOW_MS`) of the refused
  turn's end. Anything else said in between drops it. Words spoken before the refusal
  and transcribed after it go to the model.
- **How.** As a tier-0 plan (rule `pc-permission-retry`) through the same flow and
  gate: the row is looked up again, `confirm` actions ask again, and the call must
  resolve to the refused row (`expectRowId`). Still off: "Steam izni hâlâ kapalı
  görünüyor; komutu çalıştırmadım. …"; once it is on, saying it again works.
- **Once.** After the retry (also a declined one) the same words get "O komutu az
  önce yeniden denedim. Bir daha istersen komutu söyle." and run nothing. A retry that
  never reached the gate (cancelled first, the PC off) does not count: the refusal
  stays for the rest of its 5 minutes.
- **Otherwise the words go to the model** (nothing refused, too late, several
  refusals, a named target); the refusal text above lets it call the tool again.

## T93 Permission buttons in the chat (as built, 2026-12-24)

The answer of a refused PC command shows "Bir kez izin ver" and "Her zaman izin
ver", so the user need not leave the chat (session.ts `offerPcPermission`,
`handlePcGrant`, `runPcGrant`; frames in docs/02 *Permission buttons*).

- **When.** Exactly when T87 keeps a refused call, the turn ended with an answer
  and the device is in `CORE_PC_PERMISSION_DEVICES`. Several different refused
  calls: no buttons.
- **Bir kez izin ver.** The stored call runs once with a grant in its own call
  context (`LocalCallContext.grantOnce`). It counts only for the row the call was
  refused for (`expectRowId`), covers only the row check (`prepare` and the
  re-check in the handler), and is gone with the call: nothing is written, the
  counter does not move, and a later call, by the model or in words, is refused
  again. An unavailable list still refuses.
- **Her zaman izin ver.** `setEnabled` with the token's device, then the call. If
  the row cannot be switched on, nothing runs and the answer says so.
- **Unchanged:** PC state, target resolution, lock, fullscreen question (D8), the
  gate, `confirm` actions (they ask after either button), read-only mode, action
  log. The model never takes such a turn.
- **Touch only** (decision 2). No spoken or typed text reaches the grant; "bir kez
  izin ver" as words is an ordinary message. As for `pc_permission_set`, the Core
  cannot prove a physical tap (D3 "Limit").
- **What ends the offer:** a button was pressed (whatever came of it, also a
  declined confirmation or a PC that is off); 5 minutes after the refused turn
  (`PC_RETRY_WINDOW_MS`); "izin verdim" (still off: that answer gets new buttons);
  a newer refusal; a new conversation; the end of the session; and **any other
  message of the user**. The last one is T87's own rule: the offer and the kept
  call are one state, so a button never belongs to an older command than the last.
- After a press "izin verdim" answers as after a retry (T87 "Once").

## Progress log

- 2026-11-13: design written (software-architect, after a Codex review of the
  same code: tray executor, gateway `prepare` before the gate, structural
  separation of the switch).
- 2026-11-13: updated for the user decision that the Core will run without a
  sign-in (T21.4): `pc-svc` dials the Core over a loopback `/pc` WebSocket with a
  per-start token file; no link = "oturum açık değil", no row.
- 2026-11-13: T17.2 started (Q1–Q13 approved with the defaults): permission
  store `core/src/pc/permissions.ts`, protocol frames (feature `pc_permissions`),
  `CORE_PC_PERMISSION_DEVICES`, `/health` `inbox.pc`, İzinler page under ⋮ with
  the count; no PC action runs. The tray menu entry "İzinler (N)" and the
  `#permissions` hash need tray / `ui/src/ui/trayHash.ts` changes outside the
  T17.2 file list (left for a follow-up).
- 2026-11-13: T17.2 done: review 2 rounds (round 1: a restart after a
  quarantine no longer opens an empty list; site ids made idempotent), core
  1486/1486 and ui 446/446 tests green.
- 2026-12-10: T17.4 / v0.2 T30, the shared flow part (volume, media and the
  T34 power texts not included). v0.2 differences from the D4 sketch: no
  `/pc` link and no token file; "no `pc-svc`" is the PC state of docs/13
  §2.1 (`off` / `dev` / `no_session`), checked by the gateway's availability
  hook before `prepare` (T13.2, no row added), and the command goes through
  `AgentChannel.request()`. No separate coordinator module: the flow lives in
  `core/src/pc/tools.ts`. Gateway: `LocalTool.prepare(args, ctx)` returns a
  final result or a plan `{summary?, confirm?, data?}`; the gate takes
  `summary` (shown and spoken instead of the generated text) and `confirm`
  (raises a level to confirm, never lowers one); `data` (the resolved
  target) reaches the handler, so it runs what was checked. `notRun` tells a
  local tool when a call ended unrun (`unavailable`, `declined`, `timeout`,
  `denied`); the Core gate's deny now carries its `reason`, and the gate
  carries an `origin` (device, session, turn, tier). PC tool spec hooks for
  T31/T32: `resolve(args)` (target; not found adds no row) and `opensWindow`
  (D8: refused while locked with "Bilgisayar kilitli; açınca tekrar söyle.",
  nothing queued, no row; while fullscreen asks first with "Oyun tam ekranda;
  ‹hedef› açarsam öne gelir. Açayım mı?", the D8 text naming the target as
  D4 asks; the lock is checked again after the confirmation). Order in `prepare`: target, desktop state, permission row.
  Action log (D9): `core/src/pc/action-log.ts`,
  `<SHADOW_DATA_DIR>/pc/actions/YYYY-MM-DD.jsonl`, self-ignoring folder, one
  whitelisted line per decision (`ts, device, sessionId, turnId, tier, tool,
  action, row, label, decision, confirm, state`; `confirm` is `level`,
  `fullscreen` or null), 90 days, pruned at startup. A power action's
  `submitted` line is written (awaited) before it is sent; a
  non-`interrupted` failure adds a second line. A confirmation closed by a
  cancel is not logged as `declined` (the gate's deny reason is `cancelled`). Not done here: switch changes in the same file (`kind:"switch"`),
  `ambiguous` (T31), Turkish confirm texts naming the target for power (T34).
  Protocol unchanged (docs/02 not touched).
- 2026-12-10: T17.6 / v0.2 T32, sites and searches. Core `core/src/pc/sites.ts`:
  three `PcToolSpec`s on the T30 flow, all `write` and window-opening (D8):
  `pc_open_site` (`site`), `pc_web_search` (`query`), `pc_youtube` (`query`,
  `service` `youtube`|`youtube_music`), the D2 names and the existing
  `pc_request` shapes (`target` = host or query, `params.service`), so the
  service's §8.5 checks and docs/13 are unchanged. Sites: alias catalogue
  (committed public hosts, no DNS), otherwise a plain host parsed as a browser
  would (numeric hosts are IP literals); refused as D5 lists, plus `.localhost`,
  `.localdomain`, `.arpa`, `.home`, `.corp`; one DNS lookup (2 s, injected in
  tests) before the row: no answer → "bulamadım", no row; any private /
  loopback / link-local / CGNAT / multicast / reserved / IPv4-mapped address →
  refused. Row = host without `www.`; the tray opens the host as given
  (`www.` kept). IDN label "bücher.de (xn--bcher-kva.de)". At most 3 new rows
  per turn over **all** PC tools (`MAX_NEW_PC_ROWS_PER_TURN` in `tools.ts`);
  further refusals of the turn add nothing. Searches: `SEARCH_SERVICES` (Core)
  and `PcSites.SearchTemplates` (tray) carry the same `enabled` flags; web and
  YouTube are enabled, **YouTube Music is disabled** (D6 "Verify"): the Core
  answers "bu hizmetin arama adresi henüz doğrulanmadı", no row, nothing sent.
  T35 adds Prime Video / HBO Max / Anizium there, disabled. The query is only
  in `pc_request.target`: not in the action log, the Core log, the row or the
  tray log. Tray (`ShadowTray/PcSites.cs`, `PcRequestExecutor`): re-checks the
  host (LDH labels, no IP / localhost / private suffix / port / path), builds
  `https://<host>/` or template + `Uri.EscapeDataString(query)`, `locked` while
  the session is locked, opens through `ShellLauncher` on the UI thread
  (fallback: start from the tray).
- 2026-12-10: T17.9 / v0.2 T35, series and films: the code is ready, every
  service is **off**; the task closes after the D6 verification evening
  (checklist under D6). `pc_watch` (`query`, `service`
  `prime_video`|`hbo_max`|`anizium`) on the T30 flow, `media_search`, one row per
  service (`search:prime-video` / `search:hbo-max` / `search:anizium`; a grant
  never carries over), the T32 search path: the query only in
  `pc_request.target` (not in the action log, the Core log, the row or the tray
  log). Only the search page; no episode address built from a name, no "not on
  this service" check (the tool text and `core/prompts/system.md`: use the
  service the user named or ask; say "arama sayfasını açtım", never
  "oynatıyorum"). Disabled service → "Bu hizmetin arama adresi henüz
  doğrulanmadı", no row, nothing sent. A service without a template (HBO Max,
  Anizium: Core `hasTemplate: false`, tray null prefix) stays off even if
  enabled by mistake. Tray: `pc_watch` is a search request now (was
  `unsupported` as not implemented); service (`PcCommandRules`) and tray accept
  `anizium` in the `pc_watch` enum, so the live PC needs a new service release
  as well as a new tray and Core.
- 2026-12-10: T17.9 / v0.2 T35 closed after the D6 verification evening
  (in the browser, with the user): YouTube Music, Prime Video, HBO Max and
  Anizium search templates verified (step 1; `%20` and Turkish characters)
  and **enabled** on both sides. Prime Video's template is
  `https://www.primevideo.com/search?phrase=` (the candidate
  `/search/?phrase=` was wrong); HBO Max `https://www.hbomax.com/search/result?q=`
  (the D6 table's `play.hbomax.com` guess corrected; `www.hbomax.com` confirmed
  as the alias catalogue host); Anizium `https://anizium.co/search?value=`
  (domain confirmed, no alias entry added). Episode links and session after a
  browser restart (steps 2-3) not checked: episode links stay out. The off path
  (disabled or no template) stays and is tested with test tables; the tray
  executor takes an optional template table for that test.
- 2026-12-11: v0.2 T35.1 and T39 (İzinler page by kind, closed services not
  offered, row delete), one change. **Headings (T35.1):** `rows[].group`
  (additive), computed by the Core from the stored target
  (`pcPermissionGroup()` in `core/src/pc/permissions.ts`), because the page
  cannot tell series / film searches from YouTube ones (both `media_search`) and
  rows never carry the target id. The UI (`pcPermissionSections()` in
  `ui/src/assistant/state.ts`) shows one heading per group in a fixed order, an
  empty heading not at all; the separate "Yeni" group is gone: unseen rows come
  first under their own heading, marked "yeni", then on, then off (closest to the
  old order; a reversible default). Without `group` (older Core) the UI guesses
  from `kind` / `action` (all media searches under "Arama"). **Closed services
  (T35.1):** the refusal path is unchanged (a closed or missing row: "bu komut
  izinli değil", the row added or counted, off). New: `watchServicesBlock()`
  (`core/src/pc/sites.ts`) lists the series / film services whose template is on
  and whose row exists and is on, read through `PcPermissionView.lookup` only;
  `index.ts` hands it to the session as `pcTurnContext` while `pc_watch` is
  offered (PC state `full`), and the session puts it into the user message of
  every model turn after the memory block (`turn-envelope.ts` `pcBlock`), so the
  cached system prompt does not change with a switch. `system.md` and the
  `pc_watch` text: with no service named, use the only open one or ask among the
  open ones, never offer a closed one, say "açık dizi/film hizmeti yok" when none
  is open; a closed service named explicitly is still called (and refused). Site
  rows are not listed for the model (a closed site is refused as before).
  **Delete (T39):** `pc_permission_delete {id, rowId}` (feature
  `pc_permissions_delete`, listed next to `pc_permissions`), only for
  `CORE_PC_PERMISSION_DEVICES` (else `not_allowed`, checked first), store
  unavailable → `pc_permissions_unavailable`, unknown row → `unknown_item`,
  malformed → `bad_request`; `PcPermissionStore.deleteRow()` on the store's one
  mutex, memory changed only after the atomic write; answered with the fresh
  list, the badge follows through `pc_permissions_count`. Logged as one Core log
  line with the device (switches are not in the D9 action log either; a
  `kind:"switch"` / `"delete"` action-log line stays open, as in the T30 entry).
  The UI shows "Kaldır" only with the feature (an old UI never sends the frame,
  a new UI on an old Core shows no button) and asks first. The D3 negative tests
  cover `deleteRow` and `pc_permission_delete` (one caller, no module names it,
  "Steam iznini sil" as text / audio and a model trying delete tools change
  nothing).

- 2026-12-11: T17.5 / v0.2 T31, apps. Core `core/src/pc/apps.ts`: three
  `PcToolSpec`s on the T30 flow, `pc_open_app` (write, window-opening),
  `pc_close_app` (write) and `pc_force_close_app` (confirm, asks every time),
  each with its own row (`open_app` / `close_app` / `force_close_app` ·
  `app:<AppsFolder id>`, page heading "Uygulamalar", `group: apps`). The
  inventory is the existing `pc_request` `op:"apps"` (no protocol change): the
  tray answers `data: {apps: [{id, name, kind, exe?}]}` with `exe` as the file
  name only (the full path stays on the PC); the Core asks on first use, keeps
  the list 10 minutes per PC connection (`full` period of the PC state), asks
  once more when a name is not found (at most every 30 s), and never caches a
  failure. Matching as D5 (rules 1-3; exact also without spaces, so
  "battlenet" = "Battle.net"; a trailing "uygulaması" / "programı" dropped);
  ambiguous → up to five names back, the model asks, no row (decision
  `ambiguous` in the action log); not found → "bulamadım", no row; a name only a
  deny-list entry matches → its own refusal, no row (`not_allowed`, row null);
  denied entries are never offered as candidates nor make a name ambiguous.
  Row aliases are not matched (an alias only ever comes from a name that already
  resolved). Close / force-close: Win32 entries with an exe only (a Store app:
  "yalnız masaüstü uygulamaları kapatılabiliyor", no row); the tray's
  `not_found` there means "not running", `failed` "no window / refused"
  (`PcToolSpec.codes`, per-tool texts). **D8 for closing (reversible default,
  user decision pending):** closing and force-closing do not open a window, so
  they run while the PC is locked and do not ask while a game is fullscreen
  (force-close still asks by level); opening follows D8 (refused while locked,
  asks while fullscreen). The older tray answers `op:"apps"` `unsupported`: the
  tools then say the PC's Shadow release cannot do it, no row. Games first
  (D5) waits for T33; `pc_find` and tier 0 for T36.
  Tray (`ShadowTray/PcApps.cs`, `PcRequestExecutor`): `ShellAppsFolder`
  enumerates on its own STA thread (6 s limit), drops the deny list, script
  targets and web links (`PcAppRules`, same list as the Core's `isDeniedApp`),
  at most 2000 entries; every `run` re-checks the id against its own list
  (re-read once when not found or older than 10 min): unknown → `not_found`;
  opening is refused while locked and goes through `ShellLauncher` on the UI
  thread **without** the tray fallback (a program the tray starts would die
  with its job: fails instead); closing posts `WM_CLOSE` to the visible unowned
  top-level windows of the exe's processes in the tray's session (matched by
  full image path), force-closing ends them; explorer, Store apps and entries
  without an exe are `unsupported`. Hardening after review round 1: every
  shortcut target is checked against the deny list whatever the id looks like
  (an entry is a Store app only without a shortcut target); each `run` reads
  its entry from the shell again (`shell:AppsFolder\<id>`) and checks it like
  the list, so a shortcut changed since the list never runs; a launcher stub
  target (Squirrel `Update.exe`, e.g. Discord) gives no exe (openable, not
  closable); an enumeration error is a failure, never a short list; one shell
  worker at a time; processes are checked and ended through one open handle
  each (no id reuse in between); the Core's list is tied to the agent
  connection (`connectedAt`), so a replacing connection gets a fresh one. The service is unchanged (it already routes
  `apps` and the three actions to the tray). The live PC needs a new tray and
  Core; nothing of it ran on the PC yet (see "Not verified").
- 2026-12-11: T17.8 / v0.2 T34, power through the model. The three power
  tools already ran through the T30 flow (T62.1); T34 gives them their own
  Turkish confirm texts (`PcToolSpec.confirmText`, the plan `summary` of a
  fixed-target tool) instead of the gate's generated "shadow-pc / pc_sleep
  çalıştırılsın mı?": sleep "Bilgisayar uyku moduna alınsın mı?", shut down /
  restart "Bilgisayar kapatılsın mı?" / "Bilgisayar yeniden başlatılsın mı?"
  plus "Açık programlar kapanır; kaydedilmemiş işler kaybolabilir." (the
  service uses `SHUTDOWN_FORCE_OTHERS`). No "Shadow da kapanacak": the Core is
  on the Pi (D2, D4, Q1 annotated). Delayed execution is the service's (2 s
  after its `done` answer and goodbye; no `delayMs`). The T30 open finding is
  fixed: the gateway's interruption (the PC left the channel) now reaches a
  local handler through `ctx.signal` (combined with the call's own cancel), so
  a power action whose PC dropped while its `submitted` line was written is not
  sent and gets a closing `failed` line, as for an ended turn. The docs/05
  restore note (D9 threat table) is added. Not run on the PC: the real sleep /
  shut down / restart and wake-up afterwards (vault plan scenario 10).
- 2026-12-11: T17.10 / v0.2 T36, tier-0 PC rules. `router.yaml` rules
  `pc-lock`, `pc-sleep`, `pc-shutdown`, `pc-restart` (the D7 `pc-power` row as
  three rules, one tool each) and `pc-open` (`‹hedef› aç / başlat / çalıştır`,
  also "bilgisayarda ‹hedef› aç"), before HA `device-on` / `device-off`; `ses`,
  `sesi`, `sesini` in `direct.stop_names`. `router-config.ts`: `service:
  shadow-pc` with `PC_RULE_TOOLS` (no `reply` / `domains` / `keywords` /
  `permission`), the `<hedef>` slot (only in `pc_open` patterns). The router's
  claim (`TieredRouterOptions.pc`, index.ts over the new read-only
  `PcPermissionStore.targets()`; `pc/direct.ts` `claimPcTarget`) matches the
  spoken name whole (as said, without its case suffix, without spaces) against
  the label and aliases of the `open_app` / `open_site` rows, on or off; one row
  claims it, none or several leave it to the next rule. Execution
  (`pc/direct.ts` `runPcDirectPlan`, session `runPcDirect`): the gateway's
  `shadow-pc` call with the session's gate (tier 0 in the action log), so the
  T30 flow applies unchanged (state, resolution, D8, row, gate, re-check, log).
  The user text: the PC tools now give their Turkish part beside the model text
  (`LocalToolResult.user`, kept off the result by the gateway, `userTextOf`):
  "Bu komut izinli değil." for a missing or off row (no model, no
  confirmation), the tool's `done` text, the Turkish part of each PC answer
  code; a gate refusal uses `direct.messages`; a call that ended before the gate
  without a user text (target not found or ambiguous: nothing ran, no row) falls
  back to the model; an allowed call with no answer says it may or may not have
  run. The PC state is checked first ("Bilgisayar kapalı. Bu komut şu an
  çalışmıyor."). Not done: `pc-volume-set`, `pc-volume-step`, `pc-mute`,
  `pc-media` (no `pc_volume` / `pc_media` tool yet: the tray answers
  `unsupported`, so there is nothing to call), games in `pc-open` (no
  `pc_play_game`, T33). docs/04 "PC rules". Review (2 rounds): a refusal at
  resolution time (deny list, private address, not found) now carries its
  user text too (terminal at tier 0; only an ambiguous name goes to the
  model), and the claimed row id travels with the call
  (`LocalCallContext.expectRowId`): a name that now resolves to another row
  (e.g. a prefix match after the app was removed) runs nothing ("Bunu
  bilgisayarda artık aynı adla bulamadım; bir şey açılmadı.").
- 2026-12-11: T31.1, opening while locked (user decision: "Kalsın, hatta
  kilitli iken açabiliyorsak açabilelim"). Code only; the live check is open
  ("Not verified", D8 verification). Core (`pc/tools.ts`): the D8 lock refusal
  of `opensWindow` tools (`pc_open_app`, `pc_open_site`, `pc_web_search`,
  `pc_youtube`, `pc_watch`) in `prepare` and after the confirmation runs only
  with `PC_OPEN_WHILE_LOCKED` off (default on); a `done` answer while still
  locked gets "Bilgisayar kilitli; kilidi açınca görürsün." after the tool's
  `done` text (tier 0 says it too). Tray (`PcRequestExecutor`,
  `DesktopUrlOpener`): the `locked` refusal before opening and the UI-thread
  lock re-check run only with `PcLockPolicy.OpenWhileLocked` off; a failed
  launch while locked still answers `locked`. Closing, lock and power are
  unchanged. The earlier D8 log entries above (T30, T32, T31) describe the
  refusal as it was.
- 2026-12-11: T33, games (Steam and Battle.net; code only, live checks open:
  "Not verified"). Core `pc/games.ts`: `pc_play_game` (write, `opensWindow`,
  `refuseWhileLocked`: refused while locked even with `PC_OPEN_WHILE_LOCKED`,
  D8 table), the `games` list cached like the app list (`PcListCache`, shared
  with `PcAppInventory`), the Battle.net catalogue (WoW Retail / Classic /
  Forever, Overwatch) and the matcher (D5 "As built"); rows
  `play_game · steam:<appid>` / `battlenet:<code>` under "Oyunlar". Games
  first: `pc_open_app` sends a game name to `pc_play_game` (the old WoW Start
  menu shortcut is never opened for WoW); tier 0 `pc-open` claims game rows,
  a game row first. Tray `PcGames.cs` (discovery, target and launch rules) and
  `PcRequestExecutor` (`games`, `pc_play_game`; never while locked);
  `DesktopUrlOpener` passes launch arguments to `ShellLauncher`. No agent
  change (it already forwards `games` and `pc_play_game`). Not done: Epic.
- 2026-12-12: T37 / T17.11 design written ([T37 / T17.11](#t37--t1711-learning-for-pc-phrasings--design)): learn
  `pc_open_app` / `pc_play_game` phrasings only, `<hedef>` over existing rows
  with a row-id cross-check, separate `fast-path/pc-rules.json`, gate and row
  never skipped, no auto-suspend from `misunderstood` notes. Not started: gate
  T37.0 (T36 in daily use) is open.
- 2026-12-12: T33 change, games open while the PC is locked (user decision
  2026-12-12). Code only; the live check is part of the open D8 verification
  ("Not verified"). Core: the `refuseWhileLocked` spec field is removed, so
  `pc_play_game` follows the T31.1 rule of `PC_OPEN_WHILE_LOCKED` like apps,
  sites and searches (also tier 0 `pc-open` / `runPcDirectPlan`, which run the
  same tool): a `done` answer while still locked says "Oyunu başlattım.
  Bilgisayar kilitli; kilidi açınca görürsün."; with the switch off, the
  earlier refusal. Tray: `PcRequestExecutor` refuses `pc_play_game` while
  locked only with `PcLockPolicy.OpenWhileLocked` off (a failed launch while
  locked still answers `locked`); the game opener no longer forces the lock
  check (`openWhileLocked: false` dropped in `TrayApp`). `pc_media` and the
  rest of D8 are unchanged. The T33 log entry above describes the refusal as
  it was.
- 2026-12-12: T77.1 design written ([T77](#t77-pc-media-and-volume-pc_media-pc_volume--design)):
  `pc_media` over SMTC only (separate, idempotent `pause` / `play`, `next`,
  `previous`; no media keys, no key fallback; `play_pause` and `stop`
  dropped), `pc_volume` over Core Audio; levels as T38 (relative `up` /
  `down` confirm through `plan.confirm`, the rest `write`); both run while
  locked and fullscreen; tier-0 rules, new code `no_media`. Tray TFM moves to
  `net10.0-windows10.0.19041.0`. Not started: T77.2a–e.
- 2026-12-12: T77.2a–d built and T77.2e's docs (see [T77](#t77-pc-media-and-volume-pc_media-pc_volume--design)
  "As built"): tray SMTC / Core Audio behind interfaces, agent enum + `no_media`,
  Core `pc_media` / `pc_volume` (per-call confirm for `up` / `down`), nine
  tier-0 rules with a fixed `op`. Live check (T77.3) open.
- 2026-12-23: T77.4 built (user decision): `pc_volume set` while muted also
  unmutes, the level first and then the unmute (tray `PcVolume.cs`; the
  `pc_volume` description says so). Needs the new tray; nothing in the
  protocol changed.
- 2026-12-23: T77.5 built (user decision): "müziği / müzik aç, başlat, çalıştır"
  is `pc-media-play` (router.yaml only), no longer HA `device-on`; no media
  session → the short `no_media` answer, nothing opened. Live check with T77.3.
- 2026-12-23: T91 built (see "T91 Game mode from Shadow"): tray, service, Core and
  UI. Needs the new tray and service; with older ones the Core says so.
- 2026-12-23: T92 built (see "T92 Windows to the front"): tray, service and Core.
  "Öne getir" needs the new tray and service; an old one gets the "güncellenmeli"
  answer. Live check with the installed tray open.
- 2026-12-24: T92 trials repeated with the user's input recorded (table in "T92
  Windows to the front"); a Control Panel window no longer counts as File Explorer.
- 2026-12-24: T93 built (see "T93 Permission buttons in the chat"): Core and UI only.
- 2026-12-24: T35.2 built (see D6 "Series list"): Core, service and tray. With an
  older tray or service a listed title still opens the search page.
- 2026-12-25: T35.3 built (see D6 "Playing a song"): Core, service and tray. Needs an API key;
  without one, or with an older tray or service, the search page opens as before.
- 2026-12-25: T37.1–T37.6 built on the user's request before the gate T37.0 (see
  [T37 "As built"](#as-built-t37-2026-12-25)): Core and two UI texts. Off by default
  (`CORE_PC_LEARNING`); T37.0 is not met, so the switch stays off.
- 2026-12-26: T95.3: game mode closes and starts the speech services the PC service runs
  (see "T91 Game mode from Shadow", "Without Docker"). Tray and service.
- 2026-12-26: T95.7 built (see D6 "Playing a song"): what plays is paused before a song is
  opened. Tray only.
- 2026-12-26: T98.5: "nothing is playing" and "the app is not running" are no longer
  `tool_error` development notes (table in "Failure modes"). Core only.
