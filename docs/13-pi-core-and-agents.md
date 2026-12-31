# 13 - Core on the Pi, the PC system agent and the tray link

Status: **design, revised after the user's answers of 2026-11-27 (Q1-Q7); the
remaining review is v0.2 plan T10.6.** Written for T10.1-T10.5 of the v0.2
plan. Nothing here is implemented yet; the plan tasks that build it are named in
every section, and tasks that the answers change or add are listed in the
[implementation map](#implementation-map).

Builds on [`02-core-protocol.md`](02-core-protocol.md) (client protocol, `hello`,
protocol versioning), [`05-deploy.md`](05-deploy.md) (data folder, backups, the
always-on box), [`11-pc-control.md`](11-pc-control.md) (PC actions, `pc_request` /
`pc_response` / `pc_state`) and [`12-wake-and-headless-core.md`](12-wake-and-headless-core.md)
(wake path, Q5). It replaces the PC-side transport of docs/11 D1 ("Core without a
session", loopback `/pc`) and docs/12 D4 (session-less Core on the PC); those
documents are rewritten in T24.

Names: **Pi** is the always-on Linux box (Debian arm64, Wi-Fi) that already runs
wake-svc and will run the Core. **PC** is the Windows machine. **Service** (or
system agent) is the new Windows service on the PC that runs without a sign-in.
**Tray** is the existing tray app (`deploy/windows/tray`). **UI** is the web UI
(`ui/`). Placeholders: `<pi-lan-ip>`, `<pc-lan-ip>`, `<user>` (the login on the
Pi), `<vault>` (vault root), `<companion>` (the vault folder that holds the
assistant's area), `<core-port>`, `<tls-port>`. Nothing in this
document or in the implementation may hold real addresses, MACs, host or tailnet
names, account names, vault folder names or tokens.

## Problem

The Core and Claude run on the PC today. When the PC is off or nobody is signed
in, there is no assistant: no home control from the phone, no notifications. The
v0.2 plan moves the Core to the Pi (K1) and leaves on the PC only what needs the
PC: power commands, desktop commands, speech services (whisper-svc, tts-svc) and
the user's vault copy. This document fixes the contracts between the parts:

1. Pi Core <-> PC service: one outbound WebSocket (`/agent`).
2. PC service <-> tray: a local named pipe.
3. The UI in the PC's browser: served by the Pi over HTTPS on the LAN.
4. Everything that rides on them: PC state, desktop and power commands, voice,
   the data mirror, the development Core's writes. Plus release, update, file
   layout and the hardening of the PC service.

## Fixed decisions (v0.2 plan and user answers; not reopened here)

- **K1** Core and Claude move to the Pi (systemd, credstore). **K3** the PC dials
  out; no inbound port on the PC; channel drop = PC off; token **and** expected
  source address on the Pi. **K7** vault clone on the Pi: partial clone + sparse
  checkout, `Private/` never on the Pi, deploy key for this one repository.
  **K8** backups from the Pi. **K9** version base 0.2, protocol rule.
  **K10 / K10a** the development Core uses the same identities, reads the mirror,
  never writes production data directly.
- **M3** protocol number rule; `/agent` has its own `agentProtocol: 1`.
- **M4** Core release `core-v0.2.<n>`, base from the root `VERSION` file, the Pi
  pulls updates (systemd timer), checksum, health check, back to the previous
  version on failure.
- **M5** one connection PC -> Pi for the **service**; the tray never connects to
  the Pi and talks to the service over the pipe. Four PC states (off / on without
  a session / full / development mode). No queue anywhere: an interrupted command
  fails.
- **A1 / O1, changed by the user on 2026-11-27 (Q1):** the UI is **not**
  relayed through the tray and the service. The PC's browser opens the UI
  directly from the Pi, like the phone, and connects to the Pi's `/ws` with its
  own device token. This is a deliberate second connection from the PC to the Pi
  (besides the service's `/agent` and the development Core's `role: dev` link).
  The tray's own traffic (desktop commands, mirror, development switch, state)
  still goes pipe -> service -> Pi. The `client` envelope and the virtual client
  session of the earlier draft are dropped.
- **Q1 addition (2026-11-27):** the browser opens the microphone only in a
  secure context, so the Pi serves the UI and `/ws` over **HTTPS / WSS on the
  LAN** with its own certificate, trusted once on the PC (section 4).
- **Q2 (2026-11-27):** `/agent` stays plain `ws://` on the LAN.
- **Q3 (2026-11-27):** the service runs as a virtual service account, built
  with care (section 8). Changed 2026-12-08 (T14.8): LocalService with the
  restricted service SID, because a virtual account may not query the console
  session (8.2).
- **Q4 (2026-11-27):** Pi deploy files live in `deploy/linux/`.
- **Q5 (2026-11-27):** the service and the tray get a CI release and an updater
  on the PC, like Android and the Core (section 6.4).
- **Q6 / Q7 (2026-11-27):** see the decisions table.
- **O3** pipe rules: ACL only for the service account and the active console
  user, `PIPE_REJECT_REMOTE_CLIENTS`, both sides verify the peer process.
- **O4** the development switch returns to the Pi when the switch is turned off,
  the tray exits or the session ends. **O5** no service or no Pi link: the tray
  sends nothing, only shows the state.
- **M6 / O2** one-way mirror Pi -> PC (file list diff), written **by the tray**;
  rehearsal folder until T23.2; `dev/` untouched.
- **M7** development writes: drop and log to `dev/dropped-writes.jsonl` when the
  Pi is unreachable; no automatic resend.
- **O6** the move to the Pi is one-way: no return to the old Core on the PC (see
  [6.3](#63-two-different-go-back-rules) for how this differs from the updaters'
  version rollback).

## Current state (what the design relies on)

Checked in the code on 2026-11-27.

- **Client endpoint.** `core/src/server.ts` upgrades only `/ws` (404 otherwise).
  The first frame must be `hello` within 5 s; the token is checked
  (`authenticate`), then `hello.protocol` (4401 / 4400). No Origin or Host check.
- **No server-side heartbeat** on `/ws`: clients send `ping`, the Core answers
  `pong`.
- **Versions.** The Core version (reported only by `GET /health`) is read
  when the server is created from the root `VERSION` file (`core/src/version.ts`; env
  `CORE_VERSION` overrides it, `0.0.0-dev` when the file is missing; 2026-11-27,
  first step of T12.3). Since T12.3 (2026-11-28) `welcome.version` carries it and
  `welcome.warnings:["version_base"]` flags another `X.Y` in
  `hello.clientVersion` (docs/02 *Protocol versioning*). The root
  `VERSION` file holds `0.2` (T1.1).
- **Speech.** `WhisperClient` / the TTS client in `core/src/speech.ts` call
  `POST <url>/transcribe?language=tr`, `POST <url>/synthesize` and
  `GET <url>/health` through an injectable `fetchFn`. `audio` frames carry one
  complete utterance (base64, at most 25 MB); TTS is per sentence
  (`speech_chunk`). There is no streamed audio today.
- **Data folder.** `resolveDataDir` (`core/src/config.ts`): `SHADOW_DATA_DIR`,
  else `<SHADOW_VAULT_DIR>/.shadow-assistant`, else the repo root. The backup
  script mirrors the rule (docs/05 "Data folder").
- **services.yaml** already takes the speech URLs from the environment:
  `${WHISPER_SVC_URL:-http://127.0.0.1:8701}` (same for tts-svc). The vault
  service reads `knowledge/**` under `SHADOW_VAULT_DIR`.
- **The tray holds no device token and has no WebSocket.** Chat, push-to-talk
  and notification actions live in the **UI**, which the tray serves on
  `http://localhost:<port>` (`UiServer.cs`). The UI stores the device token in
  the browser (per origin) and sends `hello` itself (`ui/src/protocol/client.ts`;
  default address `ws://localhost:8700/ws`). The tray reads the unauthenticated
  loopback `GET /health` for its icon and the `inbox` counts (`TrayInbox`; a
  test asserts the tray settings hold no token). The user's Q1 answer keeps
  this split: the UI stays the only client, the tray stays tokenless.
- **Android** loads its UI from the app bundle
  (`https://appassets.androidplatform.net/assets/ui/`) and only connects to the
  Core's `/ws`; plain `ws://` is allowed only to a private IPv4 literal (docs/12
  progress log 2026-11-17). Away from home it uses Tailscale `serve` on the box
  (`wss://`, docs/05 section 5).
- **Tray and Core lifetime.** The tray starts and supervises the Core
  (`CoreSupervisor`, job object). After the move this stays only for the
  development Core (T16.1).
- **`pc-svc` (docs/11 D1) is not built.** Its message set (`pc_state`,
  `pc_request` `apps` / `games` / `run`, `pc_response` with `done` / `not_found`
  / `locked` / `unsupported` / `failed`, 10 s timeout, `requestId` remembered for
  10 min) is reused below on the new path.
- **Deploy on the Linux box** lives in `deploy/linux/` (wake-svc unit and env
  example); docs/05 section 5 sets the pattern (unit, `/etc/shadow-assistant/`,
  `/etc/credstore/`, `LoadCredential=`).

## Overview

```
 phone (home) ──ws:// LAN──────────────────►┐
 phone (away) ──wss:// Tailscale serve─────►┤  Pi: Core
 PC browser (UI) ──https/wss:// LAN (Pi cert)►┤   - TLS listener: UI files, /ws, /health
                                            │   - plain listener: /ws, /health (LAN, loopback),
 PC service ──ws:// LAN /agent─────────────►┘     /agent (LAN, PC address only)
                                                data dir, vault clone, backups
 PC ─────────────────────────────────────────────────────────────────────────
  service (session-less Windows service, LocalService + service SID)
    ├─ power commands (itself)
    ├─ whisper-svc / tts-svc on 127.0.0.1 (http_request forwarder)
    └─ named pipe ──► tray (signed-in user; no token)
                        ├─ desktop commands (pc-svc executor), pc_state
                        ├─ mirror writer (rehearsal folder until T23.2)
                        ├─ development switch
                        └─ icon + counts (core_status); "Arayüzü aç" opens the Pi's UI
 development Core (PC, role dev)
    ├─ its own /agent on loopback (the service connects only while the switch is on)
    ├─ its own UI on localhost (tray UiServer, as today)
    └─ /ws to the Pi with hello role:"dev" (writes, notifications)  [M7 exception]
```

---

## 1. Agent channel (T10.1)

### 1.1 Endpoint and transport

- `ws://<pi-lan-ip>:<core-port>/agent` on the Core's plain LAN listener (4.2).
  JSON **text** frames with a `type` field; binary frames are a protocol error.
  Max frame **40 MiB** (a 25 MB speech body in base64 is about 34 MB, see 5.2).
- Plain `ws://` on the LAN (user decision Q2, 2026-11-27). The residual risk is
  in 8.8.
- The service connects to the Pi's **LAN** address, never through the Tailscale
  name: through Tailscale the source address would be the PC's tailnet address
  and the source check below would have to follow it.

### 1.2 Who may connect (source address, token)

Checked in this order, all before a session exists:

1. **Source address, before the upgrade.** `req.socket.remoteAddress` must equal
   `CORE_AGENT_SOURCE` (one IPv4 address; the IPv4-mapped IPv6 form is accepted
   too). Anything else gets `403` and no upgrade. `X-Forwarded-For` and other
   headers are never read. A request with an `Origin` header is refused
   (`403`): no browser page may open `/agent`. `/agent` is not served on the
   TLS listener nor on loopback. T9.4 made the PC's LAN address a DHCP
   reservation, so the value is stable.
2. **`agent_hello` within 5 s**, token compared in constant time with
   `CORE_AGENT_TOKEN` (at least 32 characters; credstore on the Pi, see 7.1).
   Wrong or late: `error unauthorized`, close **4401**.
3. **`agentProtocol`** different from the Core's: `error bad_request`, close
   **4400** (M3: different protocol = refused).

The development Core runs the same code; its `/agent` accepts only loopback
(`CORE_AGENT_SOURCE=127.0.0.1`) and the same agent token (K10).

One agent at a time: a new authenticated agent connection replaces the old one
(the old one is closed with 4409 `replaced`). Without `CORE_AGENT_TOKEN` the
endpoint answers 404 like an unknown path.

### 1.3 Handshake

```json
{"type":"agent_hello","agentProtocol":1,"token":"…","version":"0.2.57",
 "capabilities":["power","desktop","voice","mirror"],
 "state":{"session":"active","tray":true,"pc":{"locked":false,"fullscreen":false,"gameMode":false}}}
```

| Field | Meaning |
|---|---|
| `agentProtocol` | Integer, today `1`. Rule of M3, independent of the client protocol. |
| `token` | Agent token. Never in the URL, never logged. |
| `version` | The service's release version `X.Y.<n>` (6.4). Only `X.Y` is compared. |
| `capabilities` | What this service can do now: `power`, `desktop` (a tray is attached), `voice` (the speech forwarder is configured), `mirror`. Unknown names are ignored. |
| `state` | The PC report of 1.6, so the Core knows the PC state from the first frame. |

```json
{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod","warnings":["version_base"]}
```

- `role`: `prod` (Pi) or `dev` (development Core). The service passes it to the
  tray (`link.target`).
- `warnings` (optional): `version_base` when the `X.Y` bases differ (M3:
  accepted with a warning). The service keeps working, logs one warning per
  welcomed connection (Core and agent version) and forwards it to the tray
  (T16.6 shows it). Patch numbers are never compared.
- An `agent_welcome` whose `agentProtocol` differs from the service's own is
  treated like a 4400: the service closes (1002) and handles it as a refusal
  (1.4).

### 1.4 Liveness and drop

- The **Core** sends `{"type":"ping","n":<int>}` every **5 s**; the service
  answers `{"type":"pong","n":<same>}` at once.
- The Core treats the channel as gone **15 s** after the last matching `pong`
  (three missed rounds), and at once on a close or socket error. The service
  closes its side after 15 s without a `ping`.
- Why these numbers: T9.3 measured Pi -> PC round trips of 15.5 ms on average,
  127 ms at most, no loss. 15 s tolerates a Wi-Fi hiccup and still shows a real
  outage within seconds. The 10 s command timeout (1.7) is independent.
- **Planned goodbye.** Before sleep, shutdown, restart or a service stop the
  service sends `{"type":"agent_bye","reason":"sleep"|"shutdown"|"restart"|"stopping"|"update"}`
  and closes; the Core marks the PC off at once instead of 15 s later.
- **Reconnect (service).** Backoff 1, 2, 4, 8, 16, 30 s (30 s cap), each with
  50-100 % random jitter; the counter resets after 60 s connected. After a 4401
  or 4400 (or a welcome with another `agentProtocol`) the service retries every
  5 min only, logs the reason (protocol mismatch: update the older side) in its
  log and the event log, and reports `link.pi:"rejected"` to the tray. On resume from sleep and on network change
  the service reconnects at once (T14.8).

### 1.5 What happens on a drop (no queue)

All at the moment the Core declares the channel gone:

- PC state -> **off** (or stays **dev**, see 2.3). PC tools disappear from the
  model's tool list for the next turn (T13.2).
- Every open `pc_request` fails with `code:"interrupted"`. The model and the
  user get: "Bilgisayarla bağlantı koptu; komutun yapılıp yapılmadığı
  bilinmiyor." A command may have run and only its answer been lost, so the
  text does not claim failure. Nothing is retried, nothing is queued.
- Every open `http_request` fails: speech turns get `stt_unavailable` /
  `tts_unavailable` as today when whisper-svc is down.
- A running mirror sync is dropped; the next connection starts with a fresh
  list (7.4).
- Client connections (phone, PC browser) are **not** affected: they have their
  own sockets to the Pi.

### 1.6 PC state report (service -> Core)

```json
{"type":"agent_state","session":"none"|"active","tray":true,"pc":{"locked":false,"fullscreen":false,"gameMode":false}}
```

- Sent in `agent_hello.state` and then on every change.
- `session`: from Windows session notifications (`WTS_SESSION_LOGON` /
  `LOGOFF` / `LOCK` / `UNLOCK`, console connect/disconnect). `active` = a user
  is signed in on the console.
- `tray`: a verified tray is attached to the pipe (3.1) **in the active console
  session**.
- `pc`: the tray's `pc_state` (docs/11 D1) passed through; `null` while
  `tray` is `false`. Optional `gameModeControl: true` (T91): this tray and this
  service can run `pc_game_mode_on` / `pc_game_mode_off`; absent from older ones.
  Optional `speechContainersLeft: true | false` (T97.3), only while game mode is on: the old speech
  containers could not be stopped / do not run. Absent = not known (yet), or an older tray or
  service (which drops it); an older Core ignores it. `agentProtocol` and `pipeProtocol` stay 1.

### 1.7 Commands and replies

The docs/11 frames are reused unchanged in meaning; the service routes by
action:

```json
{"type":"pc_request","requestId":"r-8f2c","op":"run","action":"pc_open_app","target":"…","params":{}}
{"type":"pc_response","requestId":"r-8f2c","ok":true,"code":"done","data":{}}
```

| Action | Executed by | Without a tray |
|---|---|---|
| `pc_sleep`, `pc_shutdown`, `pc_restart` | **service** (it answers `done`, then starts the OS action about 2 s later so the answer gets out; then `agent_bye`) | runs |
| `pc_lock` | tray (`LockWorkStation`) | nobody signed in at the console (no active WTS console session with a user): `code:"already_locked"`, `ok:true` (M5: no session = already locked); a console user signed in: `ok:false`, `code:"no_session"` (nothing locked the session); console not readable: `failed` |
| every other `run`, `apps`, `games` | tray (docs/11 executor) | `code:"no_session"` |

- `code` values: docs/11 (`done`, `not_found`, `locked`, `unsupported`,
  `failed`) plus `no_session`, `already_locked`, `rejected` (failed input
  validation, 8.5) and `no_media` (`pc_media` found no media session, docs/11
  T77); `interrupted` and `timeout` are produced by the Core only.
- **Timeouts (Core side):** 10 s for every `pc_request` (docs/11), then
  `timeout`, no retry. The service's own wait for the tray is 9 s, so its
  `failed` arrives before the Core gives up. `pc_game_mode_on` / `_off` (T91)
  wait for docker: docker 90 s, tray 100 s, service 110 s, Core 120 s.
- **Duplicates:** the service and the tray remember a `requestId` for 10 min; a
  repeat returns the first answer and runs nothing. With no queue the Core never
  resends; this is defence in depth.
- Policy (permission list, confirmation, locked/fullscreen rules) stays in the
  Core (docs/11 D3, D4, D8). After the move the power warning text changes: the
  Core keeps running on the Pi, only the PC goes away (docs/11 update in T24.2).

### 1.8 Core status for the tray (Core -> service)

The tray's icon and the "Geliştirme (N)" / "Bildirimler (N)" / "İzinler (N)"
counts come from the loopback `GET /health` today; the Pi's Core is not on the
PC's loopback, and remote `/health` callers get no `inbox`. The Core therefore
sends the same numbers on the channel:

```json
{"type":"core_status","version":"0.2.61",
 "services":[{"name":"home-assistant","status":"ok","checkedAt":0}],
 "inbox":{"dev":2,"notifications":1,"notificationsUnavailable":false,"pc":0}}
```

Sent after `agent_welcome` and whenever a value changes (same triggers as the
`services`, `dev_count` and `pc_permissions_count` frames). Numbers, flags and
service states only, exactly what `GET /health` already gives a loopback
caller; no titles, no texts. The service keeps the last one and hands it to
every tray that attaches (3.3).

Built (T67): one line per services.yaml entry, `unknown` with `checkedAt:0`
before the first health round (as `/health`). "A value changes" ignores
`checkedAt` (it moves every round), so nothing is sent while statuses, details
and counts stay the same; no periodic frame. The service marks the kept frame
`stale` when the channel goes down and it stays stale until the Core sends a
new one (right after the next welcome).

### 1.9 Other frames on the channel

| Frame | Direction | Section |
|---|---|---|
| `http_request` / `http_response` / `http_cancel` | Core -> service / back | [5](#5-voice-proxy-t103) |
| `mirror_list_request` / `mirror_list` / `mirror_get` / `mirror_chunk` | service -> Core / back | [7.4](#74-mirror-m6) |
| `agent_mode` / `agent_mode_ack` | service -> Core / back | [2.3](#23-development-mode) |
| `error` | both | `{"type":"error","requestId"?:"…","code":"…","message":"…"}`; codes `unauthorized`, `bad_request`, `internal`, and the `mirror_*` codes of [7.4](#74-mirror-m6); unknown frame types and fields are ignored (as on `/ws`). |

**Why this shape.** One socket, one token, one source rule and one drop signal
for the PC's services (M5). Keeping the docs/11 command frames means the executor
in the tray is the one docs/11 already designed. Liveness is driven by the Pi
because only the Pi needs the "PC off" fact. Application-level ping because both
sides can test it and the .NET and Node libraries differ in what they expose.

**Plan tasks.** T13.1 (endpoint, source check, token, state report, drop),
T13.2 (tool hiding, interrupted commands), T13.4 (PC state to clients),
T14.2 (connection, reconnect, token storage), T14.3 (power), T14.4 (state
report, forwarding desktop commands), T14.8 (sleep/resume test), T14.9 and
T12.3 (versions).

**Not verified.**

- That `req.socket.remoteAddress` on the Pi shows the PC's LAN address for a
  connection to `<pi-lan-ip>` while the Pi is a Tailscale subnet router (no
  SNAT on the LAN path).
- That the service can send `agent_bye` before sleep (time budget of the
  Windows power broadcast for a service) and that it sees resume reliably
  (T14.8).
- A frame of 40 MiB blocks the socket for a few seconds over Wi-Fi; only an
  unusually long utterance comes close.

---

## 2. PC state model (T10.2)

### 2.1 States

The Core derives one state from the channel and the last `agent_state`:

| State | Condition |
|---|---|
| `off` | No agent channel, and the last channel did not end with a development switch. |
| `no_session` | Channel up; `session:"none"`, or `tray:false`. |
| `full` | Channel up; `session:"active"` and `tray:true`. |
| `dev` | The service announced the development switch (2.3) and has not reported back to the Pi since. |

Locked, fullscreen and game mode are **not** states; they are `pc_state` inside
`full` and keep the docs/11 D8 rules.

### 2.2 What each state means

| | `off` | `no_session` | `full` | `dev` |
|---|---|---|---|---|
| Power tools (`pc_sleep`, `pc_shutdown`, `pc_restart`) for the model | hidden | shown | shown | hidden |
| `pc_lock` | hidden | shown; answers "zaten kilitli" | shown | hidden |
| Desktop tools (all other `shadow-pc` tools, `pc_find`) | hidden | hidden | shown (D8 rules for locked / fullscreen) | hidden |
| `pc_status` (read-only, on `shadow-wake`; T68.1) | shown: "büyük olasılıkla kapalı veya uykuda (Shadow ajanı bağlı değil)" + last seen; the tool tells the model to answer in one short sentence without explaining what cannot be checked (user, 2026-12-12); with CORE_PC_PROBE_ADDR (T68.2) a ≤ ~1.5 s LAN check first (a TCP attempt to CORE_PC_PROBE_PORT; no ICMP ping — the unit has no CAP_NET_RAW; both variables are required, an address without a port = no check): answer → "açık ama Shadow servisi bağlı değil", none → "büyük olasılıkla kapalı veya uykuda" (a firewall may also drop it; sleep and off still not told apart), check cannot run → as without it | shown | shown (+ locked / fullscreen / game mode) | shown: development mode |
| `pc_wake` (on `shadow-wake`; T65.1) | shown: offers waking; after a `sent` waits ≤ ~2 min for the agent channel and answers "açıldı" or "henüz bağlanmadı" (T68.3) | hidden | hidden | shown, not offered; with the agent still connected (channel closing) answers "zaten açık" without sending (T68.3); otherwise as `off` (a PC that boots into development mode does not connect here: "henüz bağlanmadı") |
| Tier-0 PC rule that still matches | "Bilgisayar kapalı." | desktop: "Bilgisayarda oturum açık değil."; power runs | runs | "Bilgisayar geliştirme kipinde." |
| PC speech (whisper-svc / tts-svc through the agent), for every client | none | yes, when the service runs the speech services (5.4) | yes | none |
| Phone speech | Android recognizer if T40.1 is done, else "sesli komut kullanılamıyor" (K5) | through the PC | through the PC | as `off` |
| whisper-svc / tts-svc in `services` / `/health` | `down`, detail `pc_off`; no outage notification (T13.3) | as checked | as checked | `down`, detail `pc_dev`; no notification |
| UI band / phone panel | "Bilgisayar kapalı" + **Bilgisayarı uyandır** offered | "Bilgisayar açık, oturum yok" | none | "Bilgisayar geliştirme kipinde"; wake **not offered**, manual wake still available (P2) |
| `pc_state` | none | none | `{locked, fullscreen, gameMode}` | none |
| Mirror | none | none (needs the tray) | runs | paused |
| UI in the PC's browser | n/a (PC off) | n/a (nobody signed in) | Pi `/ws` directly | still the Pi; the development Core has its own UI on localhost (7.7) |

The new detail codes `pc_off` / `pc_dev` are additive: clients treat unknown
`detail` values as free text (docs/02 *Service health*).

### 2.3 Development mode

Sequence (T14.7, T16.4; O4, P2):

1. Tray -> service: `dev_switch {on:true}` (3.3).
2. Service -> Pi: `{"type":"agent_mode","requestId":"m-1","mode":"dev"}`.
3. Pi records `dev`, applies 2.2, answers `{"type":"agent_mode_ack","requestId":"m-1"}`.
4. Only after the ack the service closes the Pi channel (close code **4000**,
   reason `dev_mode`) and connects to the development Core's `/agent` on
   loopback. No ack within 5 s: the service does not switch and the tray shows
   the failure.
5. Back: switch off, tray gone or session ended -> the service reconnects to the
   Pi; the new `agent_hello.state` ends `dev` on the Pi.

The Pi keeps `dev` in memory until a new agent connects (user decision Q7,
2026-11-27): a Pi restart while the switch is on shows `off` (wake suggested)
until the service returns. If the PC really goes off while the switch is on, the
Pi still shows `dev`: manual wake stays available (P2), only the suggestion is
hidden.

**Built (T14.7, 2026-12-04).** Choices the steps above leave open, taken in the
safe direction:

- The development Core's address is `agent.json` `dev.port`; the host is always
  `127.0.0.1` (1.2). No `dev.port`: `dev_switch_result` `code:"not_configured"`,
  the Pi is not asked. A bad `dev` section only turns the switch off.
- Other result codes besides `no_ack` (3.2, additive): `no_session` (no user at
  the console, or no tray attached in the console session), `failed` (an error
  in the service). No Pi session at all is `no_ack` (the Pi did not
  acknowledge; O5 says the tray should not send then anyway).
- A **late ack** (after the 5 s, or after the tray that asked left) means the
  Pi holds `dev` while the service stays on the Pi; only a new hello ends it, so
  the service closes the Pi session (1000 `mode_reset`) and reconnects at once.
- There is no "mode back" frame: step 5 is the reconnect alone. The development
  session closes with 1000 `back_to_pi` (no `agent_bye`). The return also cuts
  a backoff or 5 min refusal wait of the development Core short.
- "Session ended" = the PC report shows no console session or no attached tray
  (sign-out, user change); a lock is no change. The switch lives in the
  service's memory: a service restart starts on the Pi.
- `link.target` is `dev` from the ack on, also while the development Core is
  still being reached (or refuses), so the tray shows the switch (T16.4).
- **Development Core not reached (user decision 2026-12-04, was an open
  question):** with the switch on and no welcome from the development Core for
  60 s (counted from the switch, or from the drop of a welcomed development
  session; a goodbye before a power action does not start it) the service
  returns to the Pi on its own. Backoff and refusal waits, and the connect and
  welcome wait of an attempt, are cut to that limit; a welcome after it is
  closed. The tray gets an unasked `dev_switch_result {on:false, ok:false,
  code:"dev_unreachable"}` plus `link.target:"pi"`; the notice is dropped if
  the switch was turned on again before it went out (switch generation).
- The 5 s are measured on the monotonic clock; an ack processed when they have
  passed is late even if the timer's continuation has not run yet.

### 2.4 Protocol to clients (T13.4)

New client frame, feature `pc_status` (additive, protocol stays 1):

```json
{"type":"pc","state":"off"|"no_session"|"full"|"dev","since":<epoch ms>}
```

Sent after `welcome` (with `state` and `services`) and to every authenticated
socket on change. Android binds the wake panel to it (T22.2): the panel no
longer depends on the Core being unreachable, because the Core on the Pi is
always reachable. Clients ignore unknown `state` values (treated as `off`).

**Built (T22.2, 2026-12-09).** The page tells the Android shell the state
(bridge `setPcState`, docs/03; `""` when not known) and offers the wake:
the PC band's **Bilgisayarı uyandır** button for `off` only, and a "⋮" menu
entry of the same name in every state (manual wake; in `dev` only this one,
P2). The shell runs its existing wake flow (docs/12 D2); a wake started from
the page with a known state waits for `full` / `no_session` (`dev` is not
"up": the Pi cannot tell whether the PC is on) and asks no `/health`,
because the Core on the Pi answers it while the PC is off. Without a known
state (a Core without `pc_status`, e.g. the PC Core before T23.2) it waits
for the Core's `/health` as before. The native "Çekirdeğe ulaşılamıyor"
panel keeps its wake button as the manual path:

- *Before the move (T23.2), phone on the PC Core:* PC off -> the page cannot
  connect -> "Çekirdeğe ulaşılamıyor" with **Bilgisayarı uyandır**, exactly
  as before (the probe still counts only a real Core `/health`; a proxy's
  502 is "unreachable"). No `pc` frame, so no band button.
- *After the move, phone on the Pi Core:* the page stays connected; the band
  says "Bilgisayar kapalı" with the button, the wake panel covers the page
  until the PC's service is back on the Pi. "Çekirdeğe ulaşılamıyor" now
  means the Pi or the network is down; its wake button stays (manual).

**docs/12 Q5, new form.** Q5 asked whether the phone should tell "PC on but Core
down" from "PC off" (default: no, one timeout message). With the Core on the Pi
the question changes: the Core is up, and the phone learns the PC state from the
`pc` frame. "Core unreachable" now means the Pi or the network is down, and the
wake panel is not the answer to it. docs/12 is rewritten in T24.1.

**Why.** The four states are exactly M5's; the table only writes down what each
one hides. Hiding tools (instead of answering "PC off" from inside the tool)
keeps the model from offering what cannot run (T13.2).

**Plan tasks.** T13.2, T13.3, T13.4, T14.4, T14.7, T15.3, T16.4, T22.2, T23.4.

**Not verified.**

- ~~Whether hiding tools per turn works with the persistent agent session
  (docs/07 A1).~~ Checked in T13.2 (2026-11-30, SDK 0.3.311 / CLI 2.1.326, one
  streaming-input query, Haiku): after `tools/list_changed` from the in-process
  server between two turns the CLI lists again, the next turn's tool set is the
  new one, and a call to a removed tool is refused by the CLI ("No such tool
  available") without reaching the server. No session restart is needed; the
  gateway still refuses a hidden tool at call time (`pc/tool-availability.ts`).
  A changed tool set invalidates that session's prompt cache once.
- ~~Whether the T7 speech backend really runs without a session (`no_session`
  speech depends on it).~~ It does since 2026-12-26 (T7.5, 5.4).

---

## 3. Tray link: the pipe (T10.2a) and the UI on the PC (T10.2b)

### 3.1 Pipe: transport and security (O3, T14.5)

- Name: `\\.\pipe\ShadowAssistant.Agent`. Byte mode; each message is a 4-byte
  little-endian length followed by UTF-8 JSON with a `type` field. Max message
  **8 MiB** (mirror chunks are 1 MiB raw; nothing else is large now that client
  traffic does not pass here).
- Server: the service. Created with `PIPE_REJECT_REMOTE_CLIENTS` and an ACL
  granting access only to the service's SID and the **active console user's
  SID** (re-created when the console user changes). One tray connection at a
  time; a second is refused.
- **Service checks the client** (details and fallbacks in 8.4): the client's
  token (by impersonating the pipe client) must belong to the console user and
  the active console session; the client process's image path must equal the
  installed tray path (`C:\Program Files\ShadowAssistant\…`, not
  user-writable): the tray of the service's own release folder
  (`releases\<version>\ShadowTray.exe`, also reached as `current\`), which
  `install-agent.ps1` copies there next to the service. A tray started from
  the repository's `publish` folder is refused. Any mismatch: disconnect and
  log.
- **Tray checks the server:** `GetNamedPipeServerProcessId` -> the process must
  be the installed service executable (blocks a user process that grabbed the
  name first), and the pipe must be owned by the service SID (8.2, 8.4).
- On session change (sign-out, user switch; lock is **not** a change) the
  service closes the pipe connection.
- First message from the tray: `{"type":"pipe_hello","pipeProtocol":1,"version":"0.2.57"}`;
  answer `{"type":"pipe_welcome","pipeProtocol":1,"version":"0.2.57"}`. Different
  `pipeProtocol`: closed. A different `version` makes the tray restart itself
  from the installed path after an update (6.4).

### 3.2 Pipe messages

| Direction | Message | Purpose |
|---|---|---|
| tray -> service | `pipe_hello` | 3.1. |
| service -> tray | `pipe_welcome` | 3.1. |
| service -> tray | `link` `{pi:"connected"\|"connecting"\|"rejected", target:"pi"\|"dev", warnings?:[…]}` | Agent channel state. Sent at attach and on change. |
| service -> tray | `core_status` | The Core's last 1.8 frame, plus `stale:true` while the channel is down (counts are shown as not current, not reset to 0). |
| tray -> service | `tray_state` `{pc:{locked, fullscreen, gameMode, gameModeControl?, speechContainersLeft?}}` | `pc_state` source; the service puts it in `agent_state`. |
| service -> tray | `pc_request` | Desktop command (1.7), unchanged. |
| tray -> service | `pc_response` | Reply, unchanged. |
| tray -> service | `dev_switch` `{on}` | Development switch (2.3). |
| service -> tray | `dev_switch_result` `{on, ok, code?}` | `code:"no_ack"` when the Pi did not acknowledge. |
| service -> tray | `mirror_scan_request` / `mirror_put` / `mirror_delete` | Mirror (7.4). `mirror_put` carries the chunk's `requestId`. |
| tray -> service | `mirror_scan` / `mirror_ack` | Mirror (7.4). One `mirror_scan` per request; one `mirror_ack` per final `mirror_put` and per `mirror_delete`. |

The service holds no state for the tray beyond the last `core_status` and the
last `tray_state`. Nothing is queued: a `pc_request` while no tray is attached
gets `no_session` at once (M5); only `pc_lock` with nobody signed in at the
console gets `already_locked` (1.7). Every message type and field is checked against
a fixed schema on both sides; unknown types are logged and dropped (8.5).

### 3.3 What the tray shows

The tray has no chat, no audio and no notification texts of its own; it never
had them (they are in the UI). For its talk key (T41, below) it shows the UI in
a small window of its own. After the move it shows:

| Tray state | Condition | Icon / menu |
|---|---|---|
| "Shadow servisi çalışmıyor" | no pipe (the tray decides) | grey; PC functions (desktop commands, mirror, development switch) unavailable |
| "Pi'ye ulaşılamıyor" | pipe up, `link.pi` not `connected` | as today's "down"; counts marked stale |
| connected | `link.pi:"connected"`, target `pi` | as today's "running", counts from `core_status` |
| development | target `dev` | clearly marked (T16.4) |

- **Counts** ("Geliştirme (N)", "Bildirimler (N)", "İzinler (N)") come from
  `core_status` and stay numbers only (docs/08: the tray's notification text
  shows only a count; S8). Clicking one opens the Pi's UI at the matching page
  (the same hashes the tray uses today, plus `#permissions`).
- **No balloons with notification text.** Notifications are read and acted on
  in the UI (browser) and on the phone, as today. Urgent spoken notifications
  are spoken by a connected UI, as today.
- **"Arayüzü aç"** opens `https://<pi-lan-ip>:<tls-port>/` in the default
  browser. The tray's `UiServer` stays only for the development Core's UI
  (a separate "Geliştirme arayüzü" item while the development Core runs).
- **"Shadow'a konuş" (T41, T41.2, Q11)**, as a menu item and a global hotkey
  (`SHADOW_TALK_HOTKEY`, default `Alt+Shift+Space`, `off` = none;
  `RegisterHotKey`, no keyboard hook): the first press listens, the next one
  sends. It runs in the **mini window** (`MiniTalk`, `MiniForm`): a WebView2 of the
  tray with the Pi's UI at `?mini` (`ui/src/mini`), a small view without the scene.
  - *Window:* bottom right of the main monitor, always on top, never activated (the
    program in front keeps the keyboard; only the connection form can be clicked
    into). One line while it listens and thinks; it grows for the answer, a
    confirmation card (answered as in the full UI) or a message. It closes 8 s after
    the answer and its speech ended, later for a long answer that a call kept silent and while the pointer is over it, never
    while a card waits. "Büyüt" opens the full UI in the browser.
  - *Esc* cancels; the tray holds that global key only from the press until the
    recording is sent.
  - *Page and tray* talk over WebView2 messages (`ui/src/mini/trayHost.ts`): `talk`,
    `cancel`, `pointer` (over the window or not) and `quiet` (another program uses the microphone: answers are
    not spoken, [docs/20](20-wake-word.md#in-a-call); at a change, and after each `wakeBusy` while it is on) to the page, `view` (what to show, its height, listening or not),
    `open` and `microphone` back. `microphone` follows the page's own recording: `waiting`
    (neither audio nor an error), `audio` or `off`; after 12 s of `waiting` the tray shows the balloon
    "Mikrofon açılamıyor" (tray README). Without the message (older page) there is no balloon
    for that recording; an older tray ignores it. Nothing in an address starts the microphone.
  - *Limits:* only the configured origin is loaded, and only it gets the microphone,
    no other permission. A clicked web link opens in the browser; everything else is
    refused. The device token is typed once into the page and stays in the window's
    own browser profile (`%LOCALAPPDATA%\ShadowAssistant\webview`); the tray never
    reads it.
  - *Memory:* the hidden window stays loaded for the next press. It is closed
    completely after 10 minutes without use and in game mode (an answer or a card on
    screen ends first, a recording is dropped at once); then a press only shows a balloon.
- **"Hey Shadow" (T42)**: the tray listens to the default microphone and runs a small
  model on the CPU (`WakeModel`); no audio leaves the PC, is
  stored or logged before the phrase (a wrong wake is stored on the PC when the user reports it,
  [docs/20](20-wake-word.md#false-wakes)). The phrase model comes from the Core
  ([docs/20](20-wake-word.md#the-model)); without one the tray does not listen. When it is heard, the mini window opens as for a
  press, but **the tray records** (`WakeListener`), because the command may follow in the
  same breath: from the detection until 1.5 s of silence, at most 30 s;
  nothing said within 8 s closes the window silently.
  - *Messages:* `wake` with `listening` (`report`: the tray takes `falseWake`), `audio` (the
    WAV, base64) or `cancel` to the page; `falseWake` ("Yanlış uyandı") back; `wakeProfile` (the personal head, kept in
    `%LOCALAPPDATA%\ShadowAssistant\wake.json`) and `wakeBusy` back. `wakeModel` names the
    Core's model (or `null`); if the tray has another one or none, it answers `wakeModel`
    `send` and gets `wakeModelFile`, which it uses only with the sha256 that was named and
    keeps in `%LOCALAPPDATA%\ShadowAssistant\wakeword\`. The tray loads
    the page hidden to get both (1 min after the start, then 5 min, 30 min and
    every 4 h until they come; so also while the Core has no model). A page that does not answer `wake` (older UI) ends the
    listening until one does; the hidden load looks for that too.
  - *Not listening:* switched off (menu, `SHADOW_WAKE_WORD=off`), game mode, locked
    session (nobody could see the window, anyone could talk to it), another program uses a
    microphone ([docs/20](20-wake-word.md#in-a-call)): the microphone is closed. While the user talks or a card is open it stays open and its sound is dropped.
    While Shadow speaks too, unless the page says `speaking` in `wakeBusy`: then the user may
    cut in ([docs/20](20-wake-word.md#while-shadow-speaks)).
  - *Needs* the Visual C++ runtime on the PC (tray README).
  - *One voice:* an answer goes only to the connection that asked. For an urgent
    notification the Core picks one connection (docs/08), so the mini window and a
    browser tab never both speak it. If it picks the mini window, that opens with the
    text while it speaks.
  - *One entry point* for every source: `MiniTalk.Talk(uiBase, source, end)`. The
    wake word (T42) adds a source and an end by silence.
- O5 still holds for the tray: without the service or without the Pi link, the
  tray sends nothing and only shows the state. The UI is not affected (3.4).

### 3.4 The UI on the PC: direct to the Pi (T10.2b, user decision Q1)

- The browser loads the UI from the Pi's TLS listener and connects to
  `wss://<pi-lan-ip>:<tls-port>/ws` (same origin), exactly like any client:
  `hello` with its own device token, the docs/02 protocol unchanged.
- **Device token:** browser storage is per origin, so the token is entered once
  on the new origin. Which device name the PC browser uses is Q9.
- **Independent of the service:** if the service or the tray is down, the UI
  keeps chat, home control and notifications. What it loses is what needs the
  PC side: PC speech (the forwarder is in the service) and PC tools (the Pi sees
  the PC as `off`).
- **Push-to-talk on the PC:** the browser records, sends `audio` to the Pi, the
  Core sends the utterance back to the PC's whisper-svc through the agent
  (section 5). The microphone needs a secure context: hence section 4.
- Not needed any more (earlier draft): the tray relay `/ws`, the `client_open`
  / `client_frame` / `client_close` envelope, `cid` multiplexing, the Core's
  virtual client session and `CORE_AGENT_CLIENT_DEVICES`.

**Why.** The UI already is a complete client with its own token; giving it a
direct socket removes a multiplexing layer from the service, the tray and the
Core, and makes the UI survive a service crash (R7 shrinks). The cost is a
second PC -> Pi connection (accepted by the user) and HTTPS on the LAN for the
microphone.

**Plan tasks.** T14.1 (pipe library shared by service and tray), T14.4 (state,
desktop commands), T14.5 (pipe security, negative tests), T16.1 / T16.1a
(tray: "Arayüzü aç" to the Pi, states of 3.3, `UiServer` only for development),
T16.2 (`pc_request` executor, `pc_state`), T16.6 (version display). T13.5 and
T14.4a are no longer needed in their planned form (implementation map).

**Not verified.**

- Pipe peer checks from .NET in both directions under the service account
  (8.4). The first install (T14.8) found that a virtual account cannot read
  the console user; the account is now LocalService (8.2).
- Pipe ACL re-creation when the console user changes without the service
  restarting.

---

## 4. HTTPS on the LAN for the UI (new; user decision Q1 addition)

### 4.1 Contract

- The Pi's Core serves the built UI (`ui/dist`, shipped in the Core release
  package, T12.1) and `/ws`, `/health` on a **TLS listener**
  `https://<pi-lan-ip>:<tls-port>/`. Static files: GET/HEAD only,
  `X-Content-Type-Options: nosniff`, no directory listing (the rules of today's
  `UiServer`).
- The UI's default Core address, when it is loaded from the Pi, is its own
  origin (`wss://<same host>/ws`); the connect screen still allows another
  address.
- `/ws` on the TLS listener accepts only an `Origin` equal to the listener's own
  origin, or no `Origin` (non-browser clients). This blocks other web pages in
  the PC's browser from using the stored token's session. The own origins are
  `https://<pi-lan-ip>:<tls-port>` and, only when the optional LAN host name is
  set (`CORE_TLS_HOSTNAME`, e.g. `shadow.lan`; 4.3), `https://<name>:<tls-port>`
  (same normalisation: case-insensitive host, default port 443 dropped). No
  other name, subdomain, scheme or port.
- `/agent` is **not** served on the TLS listener (Q2: plain).

### 4.2 Listeners on the Pi

| Listener | Bind | Serves | Who uses it |
|---|---|---|---|
| TLS | `<pi-lan-ip>:<tls-port>` | UI files, `/ws`, `/health` | the PC's browser (and any LAN browser) |
| plain | `<pi-lan-ip>:<core-port>` | `/ws`, `/health`, `/agent` (PC address only, 1.2) | phone at home (`ws://`, private IPv4 rule of docs/12), service |
| plain | `127.0.0.1:<core-port>` | `/ws`, `/health` | Tailscale `serve` (phone away, `wss://` with Tailscale's certificate), updater health check |

Nothing listens on `0.0.0.0`, so the tailnet interface reaches the Core only
through `serve`.

### 4.3 Certificate

- **Local CA on the Pi.** At install (T11) a small CA is created on the Pi:
  EC P-256 key, valid 10 years, **name-constrained** (critical) to the Pi's LAN
  address and, optionally, one LAN host name (`CORE_TLS_HOSTNAME`, one
  lower-case DNS name with at least two labels, no wildcard; e.g. `shadow.lan`).
  The CA key stays on the Pi, root-only (`/etc/shadow-assistant/tls/ca.key`,
  0600), used only to sign the server certificate. The constraint:
  - without a host name: permitted `IP:<pi-lan-ip>/32` and `DNS:invalid`;
  - with a host name: permitted `IP:<pi-lan-ip>/32` and `DNS:<name>`, excluded
    `DNS:.<name>`.

  Why a DNS subtree is always there: an IP-only constraint does not constrain
  DNS names at all, so a leaked CA key could still issue a certificate for any
  web site (shown in T11.6: a leaf for `DNS:www.example.com` passed
  `openssl verify` under an IP-only CA; with `DNS:invalid` added it fails with
  "permitted subtree violation"). `invalid` (RFC 6761) never resolves, so it
  permits no real name. A permitted `DNS:<name>` also covers every subdomain
  (RFC 5280), hence the excluded `.<name>`: in OpenSSL a leading dot matches
  subdomains only, so `<name>` stays allowed and `x.<name>` is refused
  (`openssl verify`, T11.6: leaves for the IP and `<name>` pass; `x.<name>`,
  `a.b.<name>`, `*.<name>`, `other.lan`, `www.example.com` and another IP fail).
- **Server certificate:** EC P-256, `subjectAltName = IP:<pi-lan-ip>` (plus
  `DNS:<name>` with a host name), valid **1 year**, signed by the CA; key
  readable by the Core's user only, delivered with `LoadCredential=`. The Core
  warns at start when the certificate does not name the address or the host
  name.
- **Renewal:** a systemd timer (weekly) renews the server certificate 30 days
  before expiry and restarts the Core (or reloads the TLS context). Renewal does
  not touch the PC: the PC trusts the CA, not the leaf.
- **Trust on the PC (once, by the user):** copy `ca.crt` (public) from the Pi and
  import it into the **current user's** "Trusted Root Certification
  Authorities" (`certutil -user -addstore Root ca.crt`); Edge and Chrome use the
  Windows store. Because of the name constraint, the CA can vouch for nothing
  but the Pi's address (and the one host name) even if its key leaked. Repeat
  only when the CA is recreated: 10 years, a changed Pi address, or a host name
  added, changed or removed (the name is part of the CA's constraint; renewal
  refuses and points to `init --recreate-ca`).
- **Considered:** Tailscale's certificate for the box's `ts.net` name (no own
  CA, but the PC would have to reach the Pi through Tailscale and a tailnet name
  would be the UI's address); a self-signed leaf trusted directly (no renewal
  without touching the PC again). The local CA keeps renewals automatic.

### 4.4 Effect on the phone's home address

None in the protocol: Android ships its own UI, so it does not need the Pi's
pages, and it keeps plain `ws://` to a private IPv4 literal at home (the Android
app would not trust a user-installed CA without a network security config
change). Only the address moves from the PC to the Pi, and that stays a T23.2
step (prepared and tested with a test address in T22). Using the TLS listener
from the phone as well is a possible later change (Q10), not part of v0.2.

**Prepared (T22.1).** The app needs no change: the Pi's home address
`ws://<pi-lan-ip>:8700/ws` passes the private-IPv4 gate like the PC's, and the
away address keeps its name and port because `serve` already runs on the Pi
(only the target of port 443 moves to `127.0.0.1:8700`). A unit test pins
these address shapes (`AddressAndOriginTest`). A separate `serve` test port
to the Pi Core answered `/health` (200, Tailscale certificate verified) and
the WebSocket upgrade (101) from the Pi itself; the PC is not on the tailnet.
Steps: docs/05 section 7, "Phone addresses through the Pi". Found on the way:
through `serve` every tailnet caller reaches the Core from `127.0.0.1`, so
`/health` shows the loopback-only `inbox` counts to the tailnet (open, not
changed in T22.1).

**Investigated (T22.1): one address for the wake endpoint and the Core.**
Today the phone keeps four addresses (Core home and away, wake home and away)
and two secrets (device token, wake token). With both on the Pi they could be
merged; not decided, a user decision:

- *A. Keep them separate (status quo).* wake-svc stays independent of the
  Core (it wakes the PC also while the Core is down or updating), with its own
  lockout and token (docs/12 D1, D6). No work. Cost: two more addresses and a
  second secret in the phone.
- *B. Same name, path routing in `serve`* (e.g. `/wake` on port 443 to
  wake-svc). Saves the 8443 entry only; the phone still needs the wake token,
  `WakeAddress` accepts no path today, and the home address stays separate
  (different port on the LAN). Little gain.
- **Implemented (T65, 2026-12):** option C. The Core calls wake-svc on
  loopback; the phone has no wake address or token; the 8443 `serve` entry
  and the LAN port were closed (docs/05 section 5, "Current setup").
- *C. Wake through the Core* (a client frame or `POST` on the Core,
  authenticated by the device token; the Core asks wake-svc on loopback or
  sends the magic packet itself). One address pair and one secret; fits T22.2
  (the panel follows the `pc` frame from the Core anyway). Cost: Core,
  protocol (new feature) and app changes, wake-svc's lockout/rate limits must
  be kept, and waking then needs a running Core (with the Core on the Pi
  always on, this mostly matters during a Core update or failure).

Suggestion: A for v0.2 (T23.2 changes only what step 5 needs), and C as a
later task after T23, once the `pc` frame drives the panel (T22.2); keep
wake-svc's direct address as the fallback if C is chosen.

**Plan tasks.** New subtask proposed for T11 (implementation map): TLS listener,
local CA, renewal timer, UI files in the Core; T12.1 (package includes
`ui/dist`); T16.1 ("Arayüzü aç" to the Pi); T23.2 (user imports the CA before
the PC's UI is switched; checklist item in T23.1).

**Not verified.**

- That the Pi's LAN address is fixed (DHCP reservation). T9.4 checked only the
  PC's. The certificate, the service configuration and the phone's home address
  all depend on it (Q8).
- That Edge/Chrome on the PC honour an IP name constraint on a user-trusted root
  and accept an IP-only `subjectAltName` (expected; checked in T11).
- That Edge/Chrome honour the DNS constraints the same way as OpenSSL:
  permitted `DNS:invalid`/`DNS:<name>` and, with a host name, the excluded
  `DNS:.<name>` (leading dot = subdomains only). Only `openssl verify` was
  checked. If a browser read `.<name>` as covering `<name>` itself, it would
  refuse the whole certificate (also by IP); then the host name is not usable
  as built and needs a new decision. Check on the PC after the first named CA.
- That `getUserMedia` works on the Pi origin once the certificate is trusted.

---

## 5. Voice proxy (T10.3)

### 5.1 Flows

- **Phone push-to-talk:** phone -> Pi `/ws` `audio` -> Core -> `http_request`
  (whisper-svc) -> service -> `127.0.0.1` whisper -> back; TTS sentences the
  same way (`speech_chunk` to the phone).
- **PC push-to-talk (UI in the browser):** browser -> Pi `/ws` (`wss://`)
  `audio` -> Core -> `http_request` -> service -> whisper -> back. The audio
  crosses the Wi-Fi twice. R4 / T25.1 measure this against the 2.5 s target;
  T25.2 is the conditional short path (needs a new design now, see the
  implementation map).
- **PC off or `dev`:** no `http_request` is sent; `audio` gets `stt_unavailable`
  and the UI shows "sesli komut kullanılamıyor" (T15.3). On the phone: Android
  recognizer if T40.1 is done (K5), else the same message.

"Streamed" in the plan means what exists today: the utterance goes as one piece,
the answer comes back sentence by sentence. Streaming audio *into* whisper is not
part of v0.2.

### 5.2 Frames (agent channel)

A restricted HTTP forwarder, not typed speech frames:

```json
{"type":"http_request","requestId":"h-12","service":"whisper-svc","method":"POST",
 "path":"/transcribe?language=tr","contentType":"audio/webm","body":"<base64>","timeoutMs":60000}
{"type":"http_response","requestId":"h-12","status":200,"contentType":"application/json","body":"<base64>"}
{"type":"http_response","requestId":"h-12","error":"unreachable"|"timeout"|"not_allowed"|"too_large"|"busy"}
{"type":"http_cancel","requestId":"h-12"}
```

- **The service's own allow-list decides**, never the Pi (8.5): service name ->
  local base URL from the service's configuration (`http://127.0.0.1:8701`,
  `:8702`), and per service the permitted `(method, path)` pairs: whisper-svc
  `POST /transcribe`, `GET /health`; tts-svc `POST /synthesize`, `GET /health`.
  The only query is whisper's `?language=<letters>`. Anything else, and a frame
  with a bad field, is `error:"not_allowed"`. No headers other than
  `Content-Type` pass in either direction; no redirects are followed and no
  proxy is used.
- **Addresses.** Without a setting the two defaults above. An optional `speech`
  section in `agent.json` (`{"speech":{"whisper-svc":"http://127.0.0.1:8701"}}`)
  moves a service; only `http://<loopback IP>:<port>` is accepted (no name,
  `localhost` included), a bad entry turns that one service off with a warning.
- **Limits:** request body 25 MB (the `audio` limit), response body 25 MB
  (`too_large`), 8 running requests per service process (`busy`). `timeoutMs` is
  the Core's per-service timeout (`timeout_ms` in services.yaml), at most 120 s.
  The speech clients give up at their own `timeout_ms` (the voice list at 5 s, a
  health check at 3 s), as with http(s), and that sends `http_cancel`; a request
  without such a limit ends at `timeoutMs + 5 s`. `http_cancel` aborts the
  local request without an answer; so does the end of the channel, without a
  frame.
- **Old and new versions.** The service lists the capability `voice` (1.3) since
  it has the forwarder. The Core sends `http_request` only to an agent with
  `voice`: with an older service every speech use fails at once as
  `stt_unavailable` / `tts_unavailable` (health: `unreachable`), nothing is sent.
  An older Core never sends these frames. `agentProtocol` stays 1.
- **Large frames.** Nothing can pass a frame on the same socket. (a) Each side
  writes one speech body at a time, so a ping, a `pc_request` or a state report
  waits behind at most one. (b) The liveness rules of 1.4 allow for it: after
  sending N bytes the Core's pong deadline and the service's send timeout are
  longer by N / (1 MiB/s); while a large frame is still arriving, the receiving
  side keeps the channel as long as its bytes keep coming (checked every 15 s;
  small frames never count). Ordinary utterances (some 100 KB) delay other
  frames by well under a second; behind a 25 MB one a `pc_request` can reach its
  10 s timeout although it still runs afterwards.
- A malformed or oversized body in an `http_response` gets `error bad_request`
  like other bad frames, and its request fails at once. A frame above 40 MiB
  closes the channel (1.1).
- **Core side:** an `agent://<service>` base URL selects the forwarder as the
  speech clients' `fetchFn`. The Pi sets `WHISPER_SVC_URL=agent://whisper-svc`
  and `TTS_SVC_URL=agent://tts-svc`; `services.yaml` itself does not change
  (T11.4 "Pi profile" becomes environment only). `agent://` is accepted for
  these two services only, each as itself; any other non-http(s) URL still stops
  the start. Health checks of these entries
  go through the same forwarder (`GET /health`), and are skipped with detail
  `pc_off` / `pc_dev` in those states (2.2).

**Why a forwarder and not typed frames.** The speech clients already take an
injectable `fetchFn`, so the Core change is one adapter; whisper-svc and tts-svc
APIs stay where they are. A generic proxy would let the Pi make the PC call
anything; the allow-list in the service (not in the request) prevents that.
Base64 inside JSON instead of binary frames: one framing rule on every link (as
`/ws` today); the overhead on an utterance of a few hundred KB is small.

### 5.3 Privacy

- Audio is held in memory on the Pi only for the request and is never written:
  no file, no log body. The conversation log records the transcript, as today.
- The service logs service name, path, status, byte counts and duration only;
  never bodies (a good health check only at debug level, a refused request
  without its path).
- The PC browser's audio reaches the Pi over TLS (section 4). The Pi -> PC leg
  (`/agent`) is plain on the LAN (Q2); the phone's home leg is plain too, as
  today.

### 5.4 Speech services as children of the service (T95.3)

**Decision (T7.5, user, 2026-12-26):** whisper-svc and tts-svc run as children of
the PC service ShadowAgent, without Docker, so they work before anyone signs in.
No further Windows service, scheduled task or service wrapper. Live since that
day. The containers (docs/05 section 2) stay as the alternative.

**Off by default** in a new installation:
only `C:\Program Files\ShadowAssistant\speech\speech-host.json` with
`"enabled":true` turns it on (`install-speech.ps1`, docs/05 section 8); without
it nothing changes and the containers serve as before.

- **Folder.** `speech\` holds `python\` (a copy of the Python 3.11 the venvs were
  made from; the one in a user profile can be changed by that user and not read by
  LocalService), `whisper\` and `tts\` (`app\` = the code of `services/`,
  `site-packages\`), `models\` and the setting. It is beside `releases\`, so the
  updater neither replaces nor deletes it, and `agent.json` stays as it is.
- **Only checked files run.** Before each start the service checks the installation
  root and every file and folder it runs from: owner and every write right only
  Administrators, SYSTEM or TrustedInstaller, no link or junction. Otherwise
  nothing is started and the reason is logged once.
- **Start.** `python.exe -m whisper_svc` / `-m tts_svc` directly (no shell, no
  window), on the forwarder's addresses (5.2). The environment is built from
  nothing: loopback host and port, local model paths, offline switches,
  `PYTHONPATH`, a `PATH` of the Windows folders only, and a fixed list of speech
  settings taken over from `.env`.
- **End.** Each child is in a job object that Windows closes with the service, so
  a stop, crash or kill of the service leaves none behind.
- **Restart.** A child that ends, or whose first model load failed (`/health`
  `error`, e.g. the GPU driver not ready at boot; whisper-svc itself does not try
  again), is started again after 3 s, 10 s, 30 s, 1 min, 5 min, then every 15 min;
  10 min of running resets the steps. `/health` is asked only until it is ready.
- **The setting** is read again before every start, and every minute while it is off:
  installing needs no restart, and after `"enabled":false` or without the file nothing
  more is started. A child that runs keeps running with what it was started with.
- **Game mode** (docs/11 T91). While the tray reports `gameMode: true` both children are
  closed, which frees the GPU; when it is over they start at once. It counts as no
  failure for the restart steps. Without a tray (nobody signed in) they run. Two gaps
  are bridged, so whisper-svc does not come back during a game: a tray that is gone
  while game mode is on counts for 2 more minutes, and a service that starts while
  someone is signed in waits up to 35 s for the tray's first report, which then decides.
- **Service stop.** Both children are closed at the same time and not on the thread that
  stops the service, so the goodbye to the Core does not wait for them.
- **Port taken** (the containers still run): left alone, logged once, looked at
  again every minute. Nothing is started and nobody's process is ended.
- **Logs.** `logs\whisper-svc.log`, `logs\tts-svc.log`, 5 MB x 3 each. The services
  log sizes, times and request lines, never audio or text (checked in their code
  and in a tts-svc run).
- **Write-restricted token.** With the restricted service SID (8.2) a child could
  not start when the token's default DACL names only the account (pipe creation
  "access denied", child ends with `0xC0000142`; reproduced with such a token). The
  service adds its own service SID to that DACL before the first start.
- **Kept connections.** On Windows loopback the end of an answer above about 64 KB is
  sometimes lost when the server closes right after it, as it does for
  `Connection: close` (measured 2026-12-26, also with plain sockets). tts-svc
  therefore lets such a client close first (T98.4, its README). The forwarder and the
  health poll keep their connections open, and other clients should too.

**Cost of this choice:** the children have the service's identity, so a flaw in the
speech services (audio decoding) reaches what 8.8 lists for the service process,
the agent token included; in the containers it did not.

**Checked live (2026-12-26):** speech with nobody signed in passed in three trials:
after a sign-out, after a restart while the PC was locked, and after a boot
without a sign-in.

**Not tried:** sleep and wake.

**Plan tasks.** T15.1 (backend from T7: 5.4), T15.2 (forwarder in the service, Core
adapter), T15.3 (off / dev behaviour), T15.4 and T25.1 (latency).

**Not verified.**

- Round-trip time of a typical utterance through the double hop (T15.4, T25.1).
- By the automated tests: the whole way with the real speech services, the Pi and
  the phone. They use stand-ins on loopback.
- Bodies above about 1 MB between the service and the speech services on the PC:
  on a development PC plain loopback HTTP transfers of 1 MB and more stalled now
  and then, also without any Shadow code (2026-12-23, cause not known). The
  forwarder writes in parts of 64 KB; a stall ends as `timeout` / `unreachable`.

Checked by T15.2: the paths and content types against `speech.ts` and both
services (whisper-svc takes any audio type and answers JSON; tts-svc takes and
answers JSON, its audio is `audio/wav`; its `X-Voice` / `X-Processing-Ms` headers
are not used by the Core and do not pass), and that the conversation log and
dev-notes never store audio (`session-misunderstood.test.ts`).

---

## 6. Release, version and update (T10.4)

### 6.1 Version source and tags (M3, M4, O8c)

- The base `X.Y` comes only from the root `VERSION` file (today `0.2`).
- Tags, one per workflow, never colliding:

| Product | Tag | Trigger paths |
|---|---|---|
| Android | `v<X.Y>.<n>` (exists) | `android/`, `ui/`, `VERSION` |
| Core (Pi, arm64; includes `ui/dist`) | `core-v<X.Y>.<n>` | `core/`, `ui/`, `VERSION` |
| PC service + tray | `pc-v<X.Y>.<n>` (T12.4) | `deploy/windows/`, the shared pipe library, `VERSION` |

  `<n>` is each workflow's run number.
- The build writes the version into the package and the program reports it:
  Core in `GET /health`, a new optional `welcome.version` (additive, protocol
  stays 1) and `agent_welcome.version`; service in `agent_hello.version`; tray
  and service in `pipe_hello` / `pipe_welcome`. The hard-coded
  `CORE_VERSION = "0.1.0"` is gone (2026-11-27): the Core reads `X.Y` from
  `VERSION` at startup (env `CORE_VERSION` can set `X.Y.<n>`). The release
  workflow (T12.1, `.github/workflows/core.yml`) writes `X.Y.<n>` into the
  package's `VERSION`.
- **T12.3 (2026-11-28) covers the client `/ws` row below on today's parties:**
  the Core sends `welcome.version` and, when the `X.Y` of `hello.clientVersion`
  differs, `welcome.warnings:["version_base"]` (an unparseable or missing
  `clientVersion` gives no warning; never a refusal). The UI sends the `X.Y`
  of the root `VERSION` taken at build time (env `UI_VERSION` may set
  `X.Y.<n>`); inside the Android shell it sends the app's `versionName`
  (`X.Y.<n>`, already passed by the bridge, no Kotlin change). The UI shows a
  non-blocking band on `version_base`. Still open: the tray / pipe (T16.6).
- **T14.9 (2026-12-04) covers the agent `/agent` row:** the service sends the
  build version (`X.Y` of `VERSION`, `X.Y.<n>` with `-p:ShadowVersion`,
  `0.0.0-dev` if unreadable) and `agentProtocol:1` in `agent_hello`; the Core
  already answered with `agent_welcome.version` and `warnings:["version_base"]`
  and refused another `agentProtocol` with 4400 (no Core change). On
  `version_base` the service logs one warning per connection and keeps
  working; on a protocol mismatch (4400, or a welcome with another
  `agentProtocol`) it waits 5 min between attempts (1.4).
- **Compatibility (M3)**, the same rule on every link:

| Link | Protocol field | Different protocol | Same protocol, different `X.Y` |
|---|---|---|---|
| client `/ws` (phone, PC browser) | `hello.protocol` | refused (4400) | accepted, `welcome.warnings:["version_base"]` (needs `hello.clientVersion`) |
| agent `/agent` | `agent_hello.agentProtocol` | refused (4400) | accepted, `agent_welcome.warnings` |
| pipe | `pipe_hello.pipeProtocol` | closed | the tray restarts from the installed path (6.4) |

### 6.2 Pi updater (T12.2)

1. A systemd timer (e.g. every 30 min) runs the updater as root.
2. It asks the GitHub Releases API for the newest `core-v<X.Y>.<n>` with the
   Pi's configured `X.Y` (a new `X.Y` series is never taken automatically).
3. Downloads the package and `SHA256SUMS`, checks the checksum, unpacks into
   `/opt/shadow-assistant/core/releases/<version>/`.
4. Switches the `current` symlink, restarts `shadow-core.service`.
5. **Health check:** within 90 s `GET /health` on `127.0.0.1:<core-port>` must
   answer 200 with `version` equal to the new one.
6. **On failure:** symlink back to the previous release, restart, record the
   version in `/var/lib/shadow-assistant/updater/failed` (never retried) and
   raise a Core notification "güncelleme geri alındı (<version>)" once the old
   Core is up. Keep the current and the two previous releases.

The updater never touches the data folder or the vault clone. A release that
changes the data format must say so in its notes and is not installed by the
timer without a manual step.

**Built (T12.2, 2026-11-28; not yet run on the Pi).** `deploy/linux/shadow-core-update.sh`
with `shadow-core-update.{service,timer}`, installed by `install-core.sh`;
user steps and commands in docs/05 section 7 "Automatic updates". Where it
differs from or adds to the steps above:

- Signature first (as on the PC, 6.4): `SHA256SUMS.sig` (ECDSA P-256) is
  verified with the committed `deploy/linux/core-release.pub` (installed as
  `/etc/shadow-assistant/core-release.pub`, root 0644) before anything in
  `SHA256SUMS` is used; then the package checksum and the package's `VERSION`.
  Unsigned or bad: nothing is installed.
- Install and rollback go through `install-core.sh` (new commands `release`
  and `switch`, run from a root-owned copy in `/usr/local/lib/shadow-assistant/`),
  not a second copy of its logic.
- The configured `X.Y` is the `X.Y` of the installed release's `VERSION`; a
  local build (`VERSION` only `X.Y`) is replaced by the newest CI release of
  that series (user decision 2026-11-28).
- The `failed` list is in `/var/lib/shadow-assistant-updater/failed` (root
  0700, the updater's `StateDirectory`), not under the Core's
  `/var/lib/shadow-assistant/` (owned by the Core's account, which could
  otherwise clear it).
- It updates only a running Core that answers `/health` with the installed
  version (a failed check after the update must mean the new release).
- Data-format marker: `data-format-change` anywhere in the release notes; it
  blocks that version and every later one until the manual install. The notes
  are written by the workflow, so the marker comes after publishing (docs/05:
  turn automatic updates off before such a change).
- Opt-out: `install-core.sh install --no-auto-update` (marker file
  `/etc/shadow-assistant/core-update.disabled`), back with `--auto-update`.
- Lock (one run at a time), a `pending` file so a killed run is rolled back
  by the next one, offline or GitHub errors end the run quietly, manual
  `--check` / `--dry-run` / `--now`.
- Self-update (2026-11-28): the release package carries `deploy/linux/`
  (the updater, `install-core.sh`, the TLS script, the five units; covered by
  the signed `SHA256SUMS`). After a successful health check the updater runs
  the new release's `install-core.sh deploy-files`: atomic replace, no
  symlinks, `daemon-reload` and enabled timers re-enabled on every refresh. Never the public key (no release replaces its own trust
  root; rotation by hand), `core.env`, `local.conf` or the credstore. A
  rolled-back release never reaches this step. A changed
  `shadow-core.service` takes effect at the Core's next restart. docs/05
  section 7 "Automatic updates" step 7.
- **Open:** the Core notification "güncelleme geri alındı (<version>)". The
  Core has no local way to raise one without a new endpoint or a write into
  the data folder; the updater logs `NOTICE: güncelleme geri alındı (<version>)`
  to the journal and leaves its unit failed. Needs a small Core feature (a
  later task).

### 6.3 Two different "go back" rules

- **Updater rollback (M4, T12.2, and 6.4 for the PC):** a failed release goes
  back to the previous release **of the same product on the same machine**.
  Routine, automatic.
- **No return to the PC (O6, R8, T23.5):** the move itself is one-way. Once T23.2
  has run, the old production Core on the PC is removed; problems on the Pi are
  fixed forward or by restoring a Pi backup (or the last PC backup from the
  move day). The development Core on the PC is not a production fallback.

The two never mix: the updaters only ever choose between releases of the
product they update.

### 6.4 PC release and updater (user decision Q5)

- **CI (proposed new task, implementation map):** one Windows workflow builds
  the service and the tray from the same commit (one version for both), runs
  their tests, and publishes `shadow-pc-<X.Y>.<n>.zip` with `SHA256SUMS` and
  `SHA256SUMS.sig`.
- **Signature:** `SHA256SUMS` is signed with an ECDSA P-256 key kept as a CI
  secret (like the Android keystore); the public key ships in the installed
  updater's configuration. Checksum alone is not enough on the PC, because the
  updater runs with administrator rights. Authenticode was considered: it needs
  a code-signing certificate (cost, or a self-signed one trusted on the PC);
  ECDSA over the checksum file uses only built-in primitives on both sides.
- **Installed layout:** `C:\Program Files\ShadowAssistant\releases\<version>\`
  (service, tray, updater) and a `current` directory junction. The service's
  registered image path and the tray's start entry point at `current\…`.
- **Updater:** a separate executable run by a scheduled task as `SYSTEM`, daily
  (a missed run starts once the PC is on; no start-up trigger since T12.7f,
  Norton blocked it as a start-up item). Not the service itself: a service cannot replace
  its own running executable, and the service account stays without write
  rights to `Program Files` (8.3).
  1. Ask GitHub Releases for the newest `pc-v<X.Y>.<n>` with the installed
     `X.Y`; skip versions in the `failed` list.
  2. Download, verify the signature, then the checksum; unpack into
     `releases\<version>\`; set the ACLs of 8.3.
  3. Stop the service (it sends `agent_bye` `update`), switch the junction,
     start the service.
  4. **Health check:** within 60 s the service must be running and must have
     written `%ProgramData%\ShadowAssistant\agent\health.json` with the new
     version and `started:true` (written after its own start-up checks, whether
     or not the Pi is reachable, so a Pi outage does not cause a rollback).
  5. **On failure:** junction back, start the service, add the version to
     `failed`, write an event-log entry; the tray shows "güncelleme geri
     alındı" from the service's next `pipe_welcome`.
  6. **Tray:** at the next `pipe_welcome` with a different version the tray
     starts the installed `current` tray and exits (single instance hands
     over). A running old tray is never killed by the updater.
  Keep the current and the two previous releases.
- **First install:** an elevated script (`deploy/windows/install-agent.ps1`)
  creates the folders, ACLs, the service, its privileges (8.2), the updater task
  and the agent token file.

**Built (T12.4, 2026-12-09; not yet run on GitHub).** `.github/workflows/pc.yml`
and `.github/scripts/pc-package.ps1`; user steps, assets and package layout in
docs/05 section 8 "Release packages (T12.4)". Where it differs from or adds to
the CI item above:

- Package `shadow-pc-<X.Y>.<n>.zip`, one top-level folder
  `shadow-pc-<X.Y>.<n>\` with `VERSION` (`<X.Y>.<n>`), `service\` and `tray\`
  (the two `dotnet publish` outputs, what `install-agent.ps1` takes as
  `-PublishDir` / `-TrayPublishDir`) and `scripts\` (the install scripts; not
  the public key, the PC never takes its trust root from a package). The
  updater (T12.5) and the install script (T12.6) build on this layout.
- Key: secret `PC_RELEASE_SIGNING_KEY`, public key committed as
  `deploy/windows/pc-release.pub` (a trust root separate from the Core's).
  Signing runs in its own job on a fresh Linux runner, as for the Core.
  Unlike the Core, a missing, non-public or non-matching committed key stops
  the release: the PC updater verifies with exactly that file. No key file is
  committed yet (no placeholder), so nothing can be signed or verified with a
  wrong key.
- Without the secret or the public key a release run keeps the package as a
  run artifact and fails before signing; no tag, no release.
- No `Data-Format-Change` marker in the notes: 6.4 gives the PC updater no
  data-format rule (the Core's marker is for the Pi updater, 6.2).
- Release trigger as 6.1, plus the package script and the workflow; Markdown
  files under `deploy/windows/` do not trigger it.

**Built (T12.5, 2026-12-09; not yet run on the PC).** `deploy/windows/update-pc.ps1`
(the updater, a PowerShell script packed into every release rather than a
separate executable), `deploy/windows/pc-release-common.ps1` (signature, checksum,
unpack, release list; shared with the first install), `AgentHealth.cs` (the
service writes `health.json`); user steps in docs/05 section 8 "Automatic
updates". Where it differs from or adds to the updater item above:

- `health.json` is created by the installer with service-modify rights on that
  file only and written by the service in place (no temporary file and
  rename: the service cannot create files in `agent\`, which holds the token).
- The public key is read from `%ProgramData%\ShadowAssistant\updater\pc-release.pub`;
  `updater\` (key, `failed`, `pending`, `disabled`, lock) is Administrators and
  SYSTEM only and refused if its ACL differs or any entry is a link.
- A `pending` file covers a run killed between stop and health check: the next
  run finishes or repeats the rollback. Since the review: when the install
  stops before the switch and the service cannot be started again, `pending`
  stays (event 1102) so the next run retries the start.
- Pruning keeps `current`, the previous release and the newest others up to
  three; failed versions are pruned first; a folder a tray or the service still
  runs from (process list and an exclusive-open check of the executables) is
  kept, never stopped.
- No update while the service is not running or does not report the installed
  version (a bad setup is not mistaken for a bad release). A new `X.Y` is
  installed by hand.

**Built (T12.6, 2026-12-09; not yet run on the PC).** `deploy/windows/install-pc.ps1`;
user steps in docs/05 section 8 "First install from a release". Where it
differs from or adds to the "First install" item above:

- Not `install-agent.ps1` alone: `install-pc.ps1` runs from the repository
  clone (not packed), trusts only the committed `pc-release.pub`, verifies the
  release with the updater's code, then runs the package's `install-agent.ps1`
  and `install-core-task.ps1`, installs the key under `updater\` and registers
  the updater task. A missing or unusable key stops it before any download.
- The updater task (SYSTEM, daily; no start-up trigger, T12.7f) runs
  `powershell.exe -File <install root>\update-launcher.ps1`
  (`Get-PcUpdaterTaskArguments`; T12.7: no `-EncodedCommand`, which antivirus
  products flag): the updater of `current`, else of the newest release folder,
  so a run killed while `current` is being switched still reaches an updater.
  `install-pc.ps1` copies the launcher from the repository
  (`deploy/windows/update-launcher.ps1`, the one source of its text; not in
  the package), sets its ACL (Administrators and SYSTEM write, users read) and
  checks ACL and content. The updater never rewrites it: a SYSTEM run does not
  change what the task starts; a changed launcher is installed by running
  `install-pc.ps1` again.
- It holds the updater's lock and refuses while `updater\pending` exists.
  `uninstall-agent.ps1` removes the updater task.
- It writes the owner and ACL of the data root and `updater\` whole before
  using them (a link there is refused), unpacks only into Administrators-only
  folders when elevated (also for `-WhatIf`), and runs the tray task's checks
  (`install-core-task.ps1 -WhatIf` on the package) before installing anything.

**Plan tasks.** T12.1, T12.2, T12.3, T14.9, T16.6; new tasks for the PC release
and updater (implementation map).

**Not verified.**

- Which parts of the Core package are architecture-specific (the Agent SDK's
  Claude Code CLI, any native module); T9.1 installed Claude Code separately in
  the user's home.
- That the service control manager and `QueryFullProcessImageName` behave as
  expected with a junction in the image path (the pipe check compares paths;
  it may need to compare against the resolved `releases\<version>\` path).
- GitHub API rate limits for unauthenticated timers (expected well within).

---

## 7. Layout (T10.5)

### 7.1 Pi

Deploy files in `deploy/linux/` (user decision Q4), next to wake-svc.

| Path | What | Owner |
|---|---|---|
| `/opt/shadow-assistant/core/releases/<version>/`, `current` | Core code and UI files (6.2) | root, read-only for the service |
| `/etc/systemd/system/shadow-core.service` | Core unit; `User=<user>` (the account that owns the Claude login, T9.1), `StateDirectory=shadow-assistant` | root |
| `/etc/shadow-assistant/core.env` | Non-secret settings: `SHADOW_DATA_DIR`, `SHADOW_VAULT_DIR`, listener addresses and ports (4.2), `CORE_AGENT_SOURCE`, `WHISPER_SVC_URL=agent://…`, rehearsal flag (T11.5). Read by the Core **and** the backup unit (T17.1: one source for the path). | root 0644 |
| `/etc/shadow-assistant/tls/` | `ca.key` (0600, root), `ca.crt`, server certificate `core.crt` (4.3); the server key is in the credstore (`shadow-core.tls-key`, below) | root |
| `/etc/credstore/shadow-core.*` | HA token, device tokens, agent token, vault deploy key, TLS server key (`LoadCredential=`) | root 0600 |
| `/etc/credstore/shadow-backup.*` | rclone config and crypt passwords (T19.1) | root 0600 |
| `/var/lib/shadow-assistant/data/` | **Data folder** (`SHADOW_DATA_DIR`): conversations, memory, dev-notes, notifications, sessions, usage, `backup/status.json` | `<user>` |
| `/var/lib/shadow-assistant/vault/` | **Vault clone** (`SHADOW_VAULT_DIR`), 7.3 | `<user>` |
| `/var/lib/shadow-assistant/claude/` | Claude login and CLI state (`CLAUDE_CONFIG_DIR` of the unit, user decision 2026-11-27); written by the CLI when it refreshes, so not in the credstore; outside `data/`, so not in the backup (7.6); the login is made there once by hand (T11.3) | `<user>` 0700 |
| `/opt/shadow-assistant/wake-svc/` | Unchanged (docs/05 section 5) | root |

- The data folder is set explicitly and lies **outside** the vault clone: git
  never sees it, and the backup takes it as one folder.
- The Core reads its secrets from `$CREDENTIALS_DIRECTORY` (new: today it reads
  `DEVICE_TOKEN_<NAME>` from the environment; T11.2).
- Logs go to the journal. Claude Code reads data over SSH (T17.3).

### 7.2 PC

| Path | What |
|---|---|
| `C:\Program Files\ShadowAssistant\releases\<version>\`, `current` | Service, tray and updater executables (6.4); ACLs in 8.3 |
| `C:\Program Files\ShadowAssistant\speech\` | Optional: whisper-svc and tts-svc run by the service (5.4); not touched by updates |
| `%ProgramData%\ShadowAssistant\agent\agent.json` | Service settings: Pi LAN address and port, speech allow-list, tray path, development Core address (`127.0.0.1:<dev-port>`) |
| `%ProgramData%\ShadowAssistant\agent\agent.token` | Agent token (8.3) |
| `%ProgramData%\ShadowAssistant\agent\health.json`, `…\updater\failed` | Update health and failed versions (6.4) |
| `%ProgramData%\ShadowAssistant\logs\` | Service and updater logs (also the Windows event log, 8.6) |
| `%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\data\`, `…\daily\` | **Rehearsal mirror** (until T23.2) |
| `<vault>\.shadow-assistant\` | **Live mirror** target for the data folder (after T23.2) |
| `<vault>\<companion>\Assistant\daily\` | **Live mirror** target for the daily summaries (after T23.2) |
| `%LOCALAPPDATA%\ShadowAssistant\logs\` | Tray and development Core logs (as today) |

The development Core keeps running from the repository as today (tray
`CoreSupervisor`, T16.1), on its own port (T21.6), with its own UI from the
tray's `UiServer`.

### 7.3 Vault clone, write area, push guard (K7, decisions 3, 8, 10)

- **Clone (T18.1):** `git clone --filter=blob:none --sparse` with a deploy key
  that may push to this one repository, then a **non-cone** sparse pattern that
  keeps everything except `Private/` (cone mode cannot exclude a folder).
  Optional hardening to verify: run git with lazy fetching disabled
  (`GIT_NO_LAZY_FETCH=1`), so no later command can download the excluded blob.
  Check: `git ls-files Private` shows no file in the working tree, and the
  tracked file's blob is not in the object database (`git cat-file -e` fails).
- **Write area (T18.2):** the Core writes only under
  `<vault>/<companion>/Assistant/`. The write gate resolves the real path and
  refuses anything outside (also through `..`, links, case variants).
- **`Assistant/` contents (T18.5, decision 10):** notes from "not al", the
  memory summary (readable form of `state.json`), development notes (readable
  form of dev-notes), daily summaries in `Assistant/daily/`.
- **Commit and push (T18.3):** the Core stages only explicit paths under
  `Assistant/` (never `git add -A`), commits in batches, pushes on a timer;
  periodic pull, immediate pull on commands like "hafızanı güncelle".
- **Push guard (R6, T18.1):** before every push the Core lists the outgoing
  change (`git diff --name-only <remote>/<branch>..HEAD`); any path outside
  `<companion>/Assistant/`, or inside `<companion>/Assistant/daily/`, stops the
  push: nothing is pushed, the reason is logged and a notification is raised. A
  `pre-push` hook runs the same check as a second line. The rule is written
  once, in `deploy/linux/vault-push-guard.sh` (T18.1; also usable as
  `vault-push-guard check <base> <tip>`); the clone, the deploy key as the
  credential `vault-deploy-key` and git's `core.sshCommand` are in docs/05
  section 7 "Vault clone".
- **Conflicts (T18.4, decision 3):** the user's version wins; the assistant's
  version is written to `<name>.assistant-<date>.md` beside it.
- **Implementation (T18.2-T18.4, 2026-12-08).**
  - *Write gate:* `core/src/vault-area.ts` (`AssistantArea`) is the only code
    that writes vault notes. A request is a path relative to `Assistant/`:
    plain relative forward-slash `.md` path, no hidden segment, no name the PC
    cannot hold (`<>:"|?*`, trailing dot or space, `CON`/`NUL`/...), NFC only;
    `daily` in another case is refused. On disk: the area root's real path must
    equal `<real vault>/<companion>/Assistant` byte for byte (no link, exact
    case), every existing part is checked with lstat (no symlink or junction),
    an entry that differs only in case refuses the write (names compared in
    upper case, so `ς`/`Σ` and `ı`/`I` count as one name, fail closed),
    missing folders are created one level at a time; the file is written
    atomically. Limits: 270 characters, 200 bytes per name (room for a
    conflict copy's suffix). `daily/` is
    inside the area but never committed. `<companion>` is
    `SHADOW_ASSISTANT_DIR`.
  - *Sync:* `core/src/vault-sync.ts` (`VaultSync`), on only with
    `CORE_VAULT_SYNC=on`, role `prod`, `SHADOW_VAULT_DIR` the top folder of a
    clone and its `shadow.companionDir` equal to `SHADOW_ASSISTANT_DIR`; else
    off (the PC Core: the setting is off and the user's vault has no
    `shadow.companionDir`). Every `CORE_VAULT_SYNC_MIN` minutes (default 15)
    one cycle: commit the remembered area paths (`git add -- <paths>`, `git
    commit -- <paths>`; the first cycle also picks up area files a restart left
    uncommitted), fetch, pull, guard, push. Writes and cycles run one at a time.
  - *Linear history:* the Core never creates a merge commit. Behind only:
    `merge --ff-only`. Diverged: the local commits are rebuilt as one commit on
    the remote tip in a temporary index (blobs already here), then one `git
    reset --keep` moves branch and working tree. So the push guard's known merge
    limit (T18.1) does not apply to the Core's pushes. A local commit that
    touches anything outside the area stops the cycle (fixed by hand) and
    raises the same inbox item as a refused push. If the branch moved during
    the replay (a commit by hand), the reset is not done. The replay follows
    the remote's case: a folder the user renamed to another case is used as
    renamed, and a note the user has under another case is a conflict, so no
    two paths that differ only in case are pushed.
  - *Push guard in the Core:* the Core runs the guard script itself
    (`vault-push-guard check <remote tip> <HEAD>`, `CORE_VAULT_PUSH_GUARD`)
    instead of a second copy of the rule in TypeScript: one written rule, the
    hook and the Core cannot drift apart, and the script's tests are the rule's
    tests. Exit 1: nothing pushed, the reasons in the journal, inbox item
    `vault-sync`/`push-refused` (alerts once until it is resolved; a
    new refused tip only updates it, also after a Core restart: its `ref`, stored in the inbox file
    and not sent to clients, is the newest tip (T98.2, [docs/09](09-notification-producers.md#common-rules));
    resolved by the next successful push or when nothing is left to push; raised in rehearsal too, like the
    Claude login check, because only the Pi pushes the clone). Any other exit
    (missing guard, 2): nothing pushed, logged. The push is `git push <remote>
    <HEAD oid>:<branch>`, so the pre-push hook checks the same commits again.
  - *Conflicts (T18.4):* a path both the local commits and the remote changed
    (and not to the same content) keeps the remote (user's) version, deletion
    included; the assistant's version is added as
    `<name>.assistant-<YYYY-MM-DD>.md` (Core host date; `-2`, `-3`, ... when
    taken) and pushed with the replay commit. A conflict is logged as a warning.
  - *Failures:* every git call has a time limit (60 s local, 180 s network);
    a failure ends the cycle with one warning line and the next cycle retries.
    At shutdown the Core waits at most 0.5 s for a cycle in progress.
    Lazy fetching stays off except for `merge --ff-only` and `reset --keep`
    (the sparse pattern keeps `Private/` out of those).
  - *"Hafızanı güncelle":* the `shadow-vault` tool `vault_refresh` (level
    `read` like the service; only when the sync is on) runs commit + pull at
    once, no push; it answers within 45 s and lets a slower pull finish.
  - *API for T18.5:* `VaultSync.write(rel, content)` (`rel` relative to
    `Assistant/`, e.g. `notes/2026-12-08.md`; throws `AreaWriteError` when the
    gate refuses; a tracked path is committed with the next cycle) and
    `AssistantArea.write` where the sync is off. `index.ts` holds both
    (`setupVault`).
- **Contents (T18.5, 2026-12-09):** `core/src/assistant-content.ts`
  (`AssistantContent`) renders readable copies of the Core's own data, no
  model call; the data folder stays the source of truth (copies, not moves:
  nothing reads them back, removing the producer changes no store).
  - `Notlar.md`: memory entries written by `memory_note` ("not al", source
    `tool`), grouped by place, with their date.
  - `Hafiza.md`: entry count and characters per place against the budgets,
    memory warnings, and `state.json` in words, kept coarse (usage limit, a
    reset or an unfinished pass, per device the day of the last run and the
    failures in a row; no cursors, turn counters or runs per day, which change
    with every conversation and would put usage times into git history and a
    commit into nearly every cycle). No entry text.
  - `Gelistirme-Notlari.md`: both dev-notes files as tables (status, message,
    subject, count, first/last seen); open first, newest first, at most 200 rows
    each. The spoken name of an `unknown_name` note and turn ids are left out
    (they stay in the local file, docs/08).
  - `daily/<YYYY-MM-DD>.md` (outside git): the day's sessions per device,
    message / reply / tool call / error counts, notification titles with time
    and source (no body), and the day's "not al" notes. A day with none of
    these gets no file. Each run renders the day from the current data, so a
    notification or note deleted later drops out of the summary too (a day
    whose content was all deleted keeps its last file). Without the memory
    snapshot (read error) no daily file is written that run.
  - Note texts and notification titles are escaped (`[`, `]`, `<`, `` ` ``,
    `!`, ...), so Obsidian never embeds, links or renders HTML from them.
  - *Deterministic:* no "generated at" line, Core-host local minutes; the write
    goes through `VaultSync.writeIfChanged` (`AssistantArea.writeIfChanged`):
    a file that already holds the same bytes is not touched and not queued, so
    an unchanged render makes no commit. A hand edit of a copy is overwritten on
    the next run (each file says so at the top).
  - *When:* only where the sync runs (Pi, `CORE_VAULT_SYNC=on`, role prod),
    rehearsal included like the sync. The PC Core writes nothing into the
    user's vault working copy (its `daily/` comes from the mirror, M6). First
    run 30 s after the start (before the sync's first cycle), then every sync
    interval; the day before is rendered once more at the start and after
    midnight. A failed file is logged once and retried next run.
- **Daily summaries stay out of git (T18.6):** the vault's root `.gitignore` gets
  `/<companion>/Assistant/daily/`. This line is outside the write area, so the
  push guard would refuse it from the Pi: **the user adds it once from the PC**
  (user decision Q6, 2026-11-27), before T18.6 is tested.

### 7.4 Mirror (M6)

Scope: two roots. `data` = the Pi data folder -> `.shadow-assistant`;
`daily` = `<companion>/Assistant/daily/` of the Pi clone -> the same path in the
PC vault (`<companion>` from `SHADOW_ASSISTANT_DIR`, relative to
`SHADOW_VAULT_DIR`; unset: the root is off). Excluded on the Pi side: `dev/`
(never listed, never deleted; the top-level folder of a root, any case),
temporary files of atomic writes, and links (never followed). Decision
(2026-12-05): everything else in the data folder is mirrored, including the
Agent SDK working folder `agent/` and `*.corrupt-<ts>` quarantine copies; no
further exclusions.

Flow (service drives, tray writes; T13.6, T14.6, T16.3):

1. On every agent connection with a tray attached, and then every 60 s, the
   service asks the tray `mirror_scan_request {root}`; the tray answers
   `mirror_scan {root, files:[{path, size, mtime, sha256}]}` for its target
   folder (rehearsal or live, 7.5), skipping `dev/`.
2. Service -> Core `mirror_list_request {requestId, root}`; Core ->
   `mirror_list {requestId, root, files:[…]}` (same fields; the Core caches
   hashes by size + mtime so a re-list does not re-read unchanged files).
3. The service compares by `sha256` (mtime only to skip work). For each new or
   changed file: `mirror_get {requestId, root, path, offset}` ->
   `mirror_chunk {requestId, root, path, sha256, size, offset, data, final}`
   (up to 1 MiB raw per chunk, base64), passed to the tray as `mirror_put` with
   the same fields plus `mtime`. One `mirror_get` answers one `mirror_chunk`;
   the service asks for the next offset (`offset` + raw length) until `final`.
   Every chunk carries `sha256` and `size` of the whole file at that read: if
   they differ from the first chunk's, the file changed and the service drops
   it for this round; a change size and mtime do not show is caught by the
   tray's hash check (step 4).
4. The tray writes into a temporary file in the target folder, checks size and
   hash at `final`, replaces the file atomically, sets the mtime and answers
   `mirror_ack {root, path, ok, code?}`. A bad hash: `ok:false`, file left as it
   was; the next round tries again.
5. Files present at the target but not on the Pi: `mirror_delete {root, path}`,
   only for files the mirror itself wrote before (the tray keeps a small
   manifest of them), never under `dev/`.
6. Drop or tray gone: the round is abandoned, temporary files deleted; the next
   round recomputes the difference. Nothing is lost (M6).

Errors from the Core: `error {requestId, code, message}` with `mirror_bad_root`
(unknown root), `mirror_root_unavailable` (root not configured or its folder
missing; never an empty list, which would read as deletions),
`mirror_bad_path` (not relative, `..`, backslash, drive, `dev/`, temp file,
or a link on the way), `mirror_not_found`, `mirror_bad_offset` (past the end)
or `mirror_failed` (I/O error; a listing never returns a partial list); a
malformed frame is `bad_request`. Implementation: `core/src/mirror.ts`.

Path rules in the tray: relative paths only, no `..`, no drive or UNC prefix,
no alternate data streams, no reserved Windows names, the resolved path must
stay inside the target root (no junction or link escape). Anything else:
`ok:false`, logged.

Service side (T14.6, `deploy/windows/agent/src/ShadowAgent/Mirror.cs`):

- **Triggers and flow control.** A round runs on every welcome by the Pi, on
  every tray attach, and 60 s after the previous round ended; at most one round
  runs, a trigger during a round runs one more round after it (coalesced). One
  request is in flight: the chunks of a file go to the tray one at a time (the
  pipe write is the back-pressure; non-final `mirror_put`s have no answer), and
  the next file starts only after the `mirror_ack` of the previous one. Per
  root: `mirror_scan_request`, `mirror_list_request`, the puts, then the deletes.
- **Timeouts.** 30 s for each Core answer, 60 s for each tray answer
  (`mirror_scan`, `mirror_ack`); the 60 s also bound the pipe write of the
  message asked about (a tray that stops reading cannot hold the pipe). A
  timeout, the agent channel ending, the development switch going on or the tray
  leaving abandons the round at once, also while it waits for the other side:
  nothing more goes to either side. When a tray write or answer misses its 60 s
  the service closes that tray connection (a cut write may leave half a frame,
  and a late answer must not be taken for one of the next round); the tray
  reconnects and its attach starts a fresh round. An answer the tray still owes
  an abandoned round on a connection that stays open is dropped when it comes;
  the connection is closed instead when the abandoned round's write was already
  under way, or when a second request is abandoned before that answer came. A
  message queued behind another pipe write is not sent if its round ended meanwhile.
- **Development Core.** Rounds run only on a session welcomed by the Pi's
  production Core (`role:"prod"`) with the development switch off; while the
  channel points at the development Core no mirror frame is sent.
- **Input checks.** `mirror_list`, `mirror_chunk`, `mirror_scan` and
  `mirror_ack` are schema-checked. A path must be forward-slash relative: no
  leading `/`, no backslash, no `:`, no `.`/`..`/empty segment, no character or
  device name Windows cannot store, no segment ending in a dot or space, not
  under `dev/` (any case). Entries with a readable but bad path are ignored
  (never fetched, never deleted); a `mirror_list` entry that is not an object or
  has no string `path` makes the whole list unreadable; a Pi entry with a good
  path but a bad field, or two Pi paths differing only in case, are neither
  fetched nor deleted. Paths are matched
  case-insensitively (the PC target is). A file is fetched when its `sha256` or
  `size` differs; `mtime` is only passed on. Every chunk must name the listed
  path, the requested offset and the listed `sha256`/`size`, and fit the size
  (`final` exactly at the end); otherwise the file is dropped for this round. An
  `error`, an unreadable `mirror_list` or one whose `root` is not the root asked
  for skips the root for this round (no fetch, no delete), logged as a warning
  once per new error code. Anything doubtful in a listing skips the root, it
  never shortens the list: a file missing from a good list is deleted (if the
  mirror wrote it).
- **Unfinished file on the tray.** When the service drops a file mid-transfer
  it sends nothing more for it; the tray discards an unfinished file on the next
  `mirror_put` at offset 0, on the next `mirror_scan_request`, or when the
  connection ends.
- **Sizes.** A chunk is at most 1 MiB raw (about 1.4 MB as base64): within the
  agent channel's 40 MiB frame limit and the pipe's 8 MiB message limit.

### 7.5 Rehearsal folder and the switch to live

- Until T23.2 the tray's mirror target is the **rehearsal folder**
  (`%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\`), outside the vault and
  outside OneDrive: the live `<vault>\.shadow-assistant` belongs to the
  production Core on the PC until the move.
- The target is a tray setting `mirror.target` = `rehearsal` (default) or
  `live`. There is **no menu item** for it: it is changed by hand in the tray
  settings file in T23.2 step 6, after the last copy has been checked. The tray
  logs the target at every start.
- The development Core reads from the same folder the mirror writes to:
  rehearsal before T23.2 (T21.2), live after.

### 7.6 Backups (K8, T19)

- rclone and the existing crypt configuration move to the Pi; secrets in
  credstore (T19.1). A systemd timer runs the backup (T19.2).
- Archive contents: the data folder (without `backup/status.json`, as today)
  and `<companion>/Assistant/daily/` from the clone (T19.5). The rest of the
  vault is in git. The TLS CA key is not in the backup: losing it means a new
  CA and one new import on the PC.
- Status: `<data>/backup/status.json`, written where the Core reads it (same
  `core.env`).
- The PC's backup task is switched off only after the first good Pi backup with
  real data after T23 (T19.4).

**Built (T19.1-T19.3, T19.5; 2026-12-09).** `deploy/linux/shadow-backup.sh`,
`shadow-backup@.service` + `shadow-backup.timer`, installer `setup-backup.sh`;
steps in docs/05 section 7 "Backups on the Pi". Choices:

- *One unit, instances.* `shadow-backup@run` (the timer, daily 03:30 as the PC
  task, `Persistent=`), `@list`, `@restore`, `@restore-test`: the manual
  commands get the same sandbox and credentials as the nightly run. It runs as
  the Core's account (owner of the data folder), reads data and vault only and
  may write `<data>/backup/` (drop-in `ReadWritePaths=`), its own
  `StateDirectory` (local archives) and a per-run folder in its private `/tmp`.
- *Secrets.* `ImportCredential=shadow-backup.*` (systemd >= 254; the Pi runs
  257) instead of `LoadCredential=`: a missing file is absent rather than a
  failed start, so a half-configured setup reports `not_configured` in
  `status.json`. The crypt remote is built from the two password credentials
  through rclone's environment config (as on the PC); the rclone config is
  copied to the runtime folder per run (rclone writes refreshed tokens back).
- *Not configured = skipped.* `ConditionPathExists=` on the rclone config: the
  timer stays enabled, and runs before the user's secret step leave no status
  and raise nothing; the first night after the step takes the first backup.
- *Archive.* `data/` + `daily/` + `manifest/*.json`, both folders copied
  consistently with `data-manifest.mjs snapshot` (T17.2) first. Name prefix
  `shadow-assistant-pi-` on the same crypt remote as the PC: each side prunes
  and lists only its own archives (the Pi's `list` shows both).
- *Restore test.* Against the manifest written at backup time (exact), plus
  the local copy's sha256; the live folder only for information (it changes).
- *Status.* The PC's shape plus the additive `"reason": "not_configured"`;
  SIGTERM (the 2 h limit) ends a run as `failed` with its stage (the PC leaves
  `running`, which the Core reports as stuck after 2 h 15 min).
- *Warnings (T19.8).* What the script only wrote to the journal is also a fixed
  code in `"warnings"` of `status.json` (never text, paths or names): rclone's
  deprecation notices, files that cannot be decrypted, daily summaries left out
  because of a link or a bad setting. The Core raises one item, `backup:warning`
  (rules: docs/09 (a); codes: docs/05 section 7). Noting a warning never fails
  a backup.
- Not covered by the Core updater (`deploy-files`), like `setup-vault.sh`:
  a change of these files needs `setup-backup.sh install` again.

### 7.7 Development Core (K10a, M7)

- Starts with `SHADOW_ROLE=dev`, on its own port; marked "dev" in UI, log and
  notifications (T21.1, T21.6). Its UI is served by the tray's `UiServer` on
  localhost, as today.
- **Reads** memory, conversations and dev-notes from the mirror folder
  (`SHADOW_DATA_DIR` = rehearsal or live data mirror; T21.2).
- **Writes** nothing into the mirror except under `dev/`:
  `dev/conversations/…` (T21.5), `dev/dropped-writes.jsonl`, and every other
  state file it needs to run (sessions, usage, notifications store, …). T21
  lists those files; a role-dev Core opens no write path outside `dev/`
  (tested, T21.2).
- **Write link to the Pi (M7, O7).** A `/ws` connection to the Pi's plain LAN
  listener with its own device token and `hello.role:"dev"`:

```json
{"type":"hello","protocol":1,"token":"…","client":"core","role":"dev"}
{"type":"dev_write","id":"w-1","kind":"memory_note"|"memory_update"|"memory_forget"|"dev_note","payload":{…}}
{"type":"dev_write_result","id":"w-1","ok":true}
{"type":"dev_notify","id":"w-2","item":{…}}
```

  The Pi accepts `role:"dev"` only from devices listed in
  `CORE_DEV_ROLE_DEVICES` and only from `CORE_AGENT_SOURCE`; such a session may
  send only `dev_write` / `dev_notify` (a `user_text` gets `not_allowed`).
  Records written this way carry `origin:"dev"`; notifications go to the phone
  with the "[dev]" prefix and `origin:"dev"` (K10a, P1). Feature `dev_role` in
  `welcome`. The link works with the development switch off (T21.3). The payload
  shapes are fixed in T21.3.
- **Pi unreachable (M7, T21.4):** the write or notification is dropped, its full
  content appended to `dev/dropped-writes.jsonl`
  (`{ts, kind, payload, reason}`), the band "[dev] Pi'ye ulaşılamıyor, yazmalar
  yerelde kaydediliyor" is shown, notifications stay in the development UI and
  the tray. No automatic resend.
- Urgent speech is off in role dev (T21.7).

**Built (T21.1 marking, T21.6, T21.7; 2026-12-05).** Choices taken in the safe
direction:

- `SHADOW_ROLE` is parsed once in `loadConfig` (`core/src/role.ts`): unset or
  blank = `prod`, `prod` / `dev` in any case; any other value = `prod` plus one
  warning line (the value is not echoed). `prod` is how every Core ran before,
  and a typo must not stop the Core.
- Marking in role dev: every Core log line starts with `[dev] ` (after the
  config is read; one `role:` line at startup), `welcome.features` lists
  `dev_core` (docs/02; the UI shows a "dev" band), and the notifications the
  development Core sends to its clients carry the title prefix `[dev] ` (never
  twice; the stored item keeps the producer's title, so the producers' own
  comparisons after a restart are unchanged). Forwarding to the Pi with `origin:"dev"` is T21.3/T21.4.
- Urgent speech: off in role dev with no setting to turn it on (the same guard
  as rehearsal, `urgentSpeech: false`); items are still raised and listed.
- Port: the tray starts the development Core with `SHADOW_ROLE=dev`,
  `CORE_HOST=127.0.0.1` and `CORE_PORT=<SHADOW_DEV_CORE_PORT>` (default 8710)
  set in the process environment, which wins over `.env`; the tray no longer
  reads `CORE_HOST` / `CORE_PORT` (they may still name this PC's Core of before
  T16.1). The tray cannot read `agent.json` (8.3), so the one rule is: the
  service's `dev.port` and the tray's `SHADOW_DEV_CORE_PORT` are the same
  number, 8710 unless both are changed. The service is unchanged.
- A listener whose address is taken (`EADDRINUSE`) stops the Core with one
  `fatal:` line naming the address, the likely cause (another Shadow Core) and
  the port setting (`CORE_PORT` / `SHADOW_DEV_CORE_PORT`, `CORE_TLS_PORT`),
  exit code 1; the tray's restart rules apply unchanged.

**Built (T21.2, T21.5; 2026-12-05).** Data folder rules of role dev
(`core/src/dev-writes.ts`):

- **Layout.** `stateDir` = `<SHADOW_DATA_DIR>/dev` in role dev (the data folder
  itself in role prod, so role prod is unchanged). Read in the mirror:
  `memory/` (read only: no write, no quarantine of a corrupt `index.json`, a
  `forget-pending.json` only hides its entries and is never completed),
  `dev-notes/` (read only), `conversations/` (the UI history reads the
  mirror's day folders and `dev/conversations/` together) and
  `backup/status.json` (read before T21 too).
- **Files a role-dev Core writes** (all under `dev/`; plus the atomic-write temp
  files and `*.corrupt-<ts>` copies of these):
  - `dev/.gitignore`, `dev/conversations/YYYY-MM-DD/<sessionId>.jsonl` (T21.5)
  - `dev/usage/.gitignore`, `dev/usage/YYYY-MM-DD.jsonl`
  - `dev/sessions/devices.json` (continuity)
  - `dev/agent/` (Agent SDK working folder)
  - `dev/device-state/<device>.json`
  - `dev/notifications/notifications.json`, `suppressed.json`, `ha-urgency.json`,
    `backup-warnings.json`
  - `dev/fast-path/rules.json` (learned rules; `pc-rules.json` only with
    `CORE_PC_LEARNING`), `dev/device-names/names.json`,
    `dev/pc/permissions.json`, `dev/series/list.json`
  - `dev/dropped-writes.jsonl` (M7)
  Its own state starts empty there (sessions, notifications, learned rules,
  confirmed names and PC permissions are not taken from the mirror).
- **Memory and dev-notes writes** go to a `DevWriteSink` (`forward(kind,
  payload)`), never to disk. Producers: the `memory_note` / `memory_forget`
  tools (payload = their checked arguments; a `memory_note` text runs through
  the store's normal form and output filters first, so a text the Pi would
  refuse gets the same answer and is not forwarded; keywords failing the
  filters are dropped), a UI `memory_delete`
  (`memory_forget {ids:[id]}`), and every dev-notes change (`dev_note`, payload
  `{op:"catalog"|"turn"|"status", …}` with the fields the file would hold;
  the change also stays in memory so the development Core's Development tab
  shows it). `memory_update` has no producer in role dev. Payload shapes are
  fixed by T21.3 (docs/02 "Development Core link"; `memory_forget` is `{ids}`
  only). The only sink so far is M7's "Pi unreachable":
  `DroppedWriteSink` appends `{ts, kind, payload, reason:"no_link"}` to
  `dev/dropped-writes.jsonl` and logs one warning (kind and reason, no
  payload); the tool tells the model nothing was saved or deleted, and the UI
  delete answers `error internal`. The Pi link (T21.3/T21.4) is the second
  implementation of the same interface.
- **Memory extraction is off in role dev**: its writes and its cursors
  (`memory/state.json`) belong to the Pi, which extracts from its own
  conversations. The compaction summary reads the Core's own
  `dev/conversations/`.
- **Guard.** At startup in role dev the Core installs a process-wide data write
  guard: every write path (atomic writes and quarantine renames, conversation
  and usage logs, the Agent SDK folder, the memory health check, the
  dropped-writes file) checks its target; a path inside the data folder but not
  under `dev/` (compared case-insensitively on Windows, `..` resolved; a link
  or junction on the way must not lead out of the real `dev/`) throws
  `DataWriteRefused` (no path in the message), a corrupt mirror file is read as
  missing and left in place. Paths outside the data folder are not checked.
  Shutdown waits for the sink's queue (`flush`).
  The memory health check in role dev only looks at the folder (missing =
  `ok`: an empty memory). Tested in `core/test/dev-writes.test.ts`: a seeded
  mirror is unchanged (content and mtime of every file outside `dev/`) after the
  typical flows of the Core's stores.
- **M6 (sync leaves `dev/` alone)** needed no change: the tray scan skips
  `dev/`, a `mirror_put` or `mirror_delete` under `dev/` is refused (tray
  `MirrorTests`: `ScanSkipsDevTempFilesAndJunctions`,
  `BadPathPutIsRefusedAndWritesNothing`, `BadPathDeleteIsRefused`), the service
  never fetches or deletes under `dev/` (agent `MirrorTests`:
  `Files_gone_from_the_Pi_are_deleted_but_never_under_dev_…`) and the Core never lists it
  (`mirror.ts` `MIRROR_EXCLUDED_TOP`).
- **Data folder from the tray** (T21.2, tray side): the tray starts the
  development Core with `SHADOW_DATA_DIR` = the mirror's `data` root, taken from
  the same mirror target resolution the mirror writer uses (7.5): rehearsal
  `%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\data` (default), live
  `<SHADOW_VAULT_DIR>\.shadow-assistant`. It is in the process environment,
  so a `SHADOW_DATA_DIR` in `.env` (the production Core's live folder) is never
  used; the "starting Core" log line shows it. The tray does not create the
  folder (the mirror writer owns it; the Core reads a missing folder as empty
  and creates its own `dev\`). With `live` and no usable vault the data root is
  off: the development Core does not start (a start problem in the menu and
  log) rather than fall back to `.env`. `SHADOW_VAULT_DIR` and
  `SHADOW_ASSISTANT_DIR` are passed through unchanged (the Core reads the vault
  for the read-only vault tool; it writes no daily notes).

**Built (T21.3, Pi side; 2026-12-05).** `core/src/dev-role.ts`, frames in
`protocol.ts`, wire contract in docs/02 "Development Core link" (payload shapes
fixed there). Choices taken in the safe direction:

- **Settings.** `CORE_DEV_ROLE_DEVICES` (device names) plus `CORE_AGENT_SOURCE`
  (read on its own, `CORE_AGENT_TOKEN` not needed), role prod only. Missing or
  invalid = off with a warning: every `role:"dev"` refused, no `dev_role` in
  `welcome`. A role-dev Core never takes the link (its stores are read only).
- **Hello.** After token and protocol: device in the list, plain listener
  (never TLS), socket peer address = `CORE_AGENT_SOURCE` (IPv4 or IPv4-mapped;
  no header). Any failure: `unauthorized` + 4401, one answer for all, the log
  names the check. Unknown `role` value: `bad_request` + 4400.
- **The device is a link device only.** A listed device saying hello without
  `role` is refused (4401), also while the link is off, and its bearer token
  gets 401 on `POST /device/state`: a leaked link token never becomes a normal
  client (no model turn, no PC or HA tool). A link token that is also another
  device's token stops the Core at startup (it would authenticate as the other
  device). Other devices are unchanged.
- **Session.** No `Session` is built: the link gets `welcome` and one
  `dev_write_result` per frame, nothing else (no `state`, `services`, `pc`,
  `dev_count`, `pc_permissions_count`, `notification`; not attached to the
  notification center, so it is never the speaker of urgent speech). Any frame
  but `dev_write` / `dev_notify` (also `ping`) is `not_allowed` and does nothing.
  Frames are applied one by one in arrival order; shutdown waits for them before
  the stores are flushed.
- **Limits.** 64 KiB per frame, text or binary (larger closes 1009 and nothing
  after it is applied); 60 frames per 10 s (binary and refused ones count) and 32
  waiting per session (`busy`); at most 64 services in the dev-notes catalog for
  a new one; at most 100 `dev` items in the inbox
  (NotificationStore `sourceLimits`, so the link cannot fill the inbox up to its
  5000-item limit for the Pi's own producers).
- **Writes** go through the Pi's stores with their own checks: memory through
  `MemoryStore.add` (normal form, output filters, tombstones, budgets) with
  `source {by:"tool", origin:"dev"}`, `memory_forget` as `{ids}` of existing
  entries only (no `all`, no free text: unified with the UI delete; the
  development Core now sends `all` as the ids its mirror holds and refuses a
  text alone), dev-notes through `DevNotes` / `TurnNotes` (new notes get
  `origin:"dev"`; the `turn` op now carries the key fields only, no message,
  no turn id of the development Core's log). `memory_update` is answered
  `unsupported` until something produces it. Every payload is strict (an
  unknown field is `bad_request`, nothing written). `origin` is an additive
  field in `notifications.json`, memory `index.json` and the dev-notes files;
  older records have none, an unknown value read back is dropped.
- **Notifications.** `dev_notify {title, body?, key?}` is raised in the Pi's
  inbox as source `dev`, urgency `normal`, `origin:"dev"`, the title stored
  without `[dev]` (any leading markers removed); every client, the phone
  included, gets it with exactly one `[dev] ` prefix and `origin:"dev"`. Never
  spoken (decision 4 / R1), so quiet hours do not apply; "Tekrar gösterme" works
  on a keyed item as on the Pi's own. A new item also reaches
  the phone as a push ([docs/02](02-core-protocol.md#push-notifications)); one raised again
  only changes the text in the inbox, without a new alert (`dev_notify` carries no `renotify`).
- **Development switch.** The Pi does not look at `agent_mode`: the link works
  whether the PC is switched to development or not.

Tested in `core/test/dev-role.test.ts` (temp folders, a WebSocket "phone"; no
real push). Not run against a real Pi or a real development Core (T21.4 builds
the client side).

**Built (T21.4, and the rest of T21.1 / T21.3; 2026-12-06).** The development
Core's side of the link, `core/src/dev-link.ts` (`DevLinkSink`, the second
`DevWriteSink`); wire details in docs/02 "Development Core link" → "The
development Core's side". Choices taken in the safe direction:

- **Settings.** `SHADOW_DEV_PI_URL` (`ws://<pi-lan-address>:<port>/ws`, plain
  only: the Pi takes the link on a plain listener) and `SHADOW_DEV_PI_TOKEN`
  (16+ characters), read only in role dev; role prod builds no link. Missing
  or invalid: no connection, one startup warning naming the setting (never a
  value), every write dropped as `not_configured`, the band shown.
- **Link.** Up only after a `welcome` with `dev_role`. A refusal (close
  4400/4401, an `error` before `welcome`, a `welcome` without `dev_role`)
  retries after 5 min; any other failure after 1 s doubling to 60 s (reset
  only after 30 s up); a WebSocket ping every 30 s finds a dead socket. The
  token is in the `hello` frame only, never in a log line, an error text or
  the dropped-writes file, and is removed from the model CLI's environment
  (`subprocessEnv`) like the device tokens.
- **M7 drop.** No queue, no resend. Each `dev_write` / `dev_notify` waits
  10 s for its result; at most 32 at once. Not up, timeout, disconnect,
  `busy`, a frame over 64 KiB (never sent: the Pi would close the link and
  drop every other pending write), shutdown, and also every `ok:false` of the
  Pi (`reason` = its code, `detail` = its reason, so a refusal is not silent
  either) append `{ts, kind, payload, reason, detail?}` with the full payload
  to `dev/dropped-writes.jsonl`; `kind:"notify"` for a notification. For
  `timeout`, `disconnected` and `shutdown` the Pi may still have applied the
  write (the record says so by its reason; nothing checks it later).
- **Notifications (T21.1).** Every item the development Core raises stays in
  its own `dev/` inbox, so its UI and the tray (loopback `/health` `inbox`,
  unchanged) show it either way; each raise is also sent as `dev_notify`
  (title without `[dev] `, key `<source>:<key>`), a re-raise with unchanged
  title and body and without `renotify` is not sent again. A resolved item is
  not removed on the Pi.
- **Band.** New server frame `dev_link {connected}` (only from a Core with
  `dev_core`, additive); the UI shows "[dev] Pi'ye ulaşılamıyor, yazmalar
  yerelde kaydediliyor" while it is `false`.
- **Shutdown.** A close step gives results in flight 1 s, then drops the rest
  (`shutdown`); the flush step first waits for the inbox and turn notes (a
  raise still in flight is dropped as `shutdown`), then drops whatever is
  still waiting and finishes every append, also one queued meanwhile.

Tested in `core/test/dev-link.test.ts` against a Pi Core server in the same
process (127.0.0.1, temp folders) and scripted WebSocket servers; UI band in
`ui/src/assistant/state.test.ts`. Not run against a real Pi or between two
machines.

**Why `/ws` with a role.** M7 names a `hello` with `role: dev`; the `/ws`
handshake, token check and reconnect logic already exist. An HTTP `POST` (like
`/device/state`) was considered: simpler per call, but a second auth path.

**Plan tasks.** T11.1-T11.5, T13.6, T14.6, T16.3, T17.1-T17.3, T18.1-T18.6,
T19.1-T19.5, T21.1-T21.7, T23.2 (step 6), T23.5.

**Not verified.**

- Non-cone sparse checkout together with `--filter=blob:none` never fetching
  the `Private/` blob across pulls and merges; `GIT_NO_LAZY_FETCH` support in
  the Pi's git version.
- systemd `StateDirectory=` with `User=<user>` and `LoadCredential=` for a
  non-root `User=`.
- That the tray can write into `<vault>` under OneDrive with atomic replace and
  set mtimes.
- Hash cost of a 60 s re-list on the Pi for the real data size.

---

## 8. Security and hardening of the PC service (user decision Q3)

### 8.1 What the service must be able to do (and nothing more)

| Need | How |
|---|---|
| Outbound TCP to `<pi-lan-ip>:<core-port>` | normal network access |
| Loopback HTTP to whisper-svc / tts-svc | normal network access |
| Sleep, shutdown, restart | `SeShutdownPrivilege` |
| Session change notifications | `SERVICE_ACCEPT_SESSIONCHANGE`; no privilege |
| Pipe server, peer checks | no privilege beyond the pipe ACL (8.4) |
| Read its settings and token, write its logs and `health.json` | file ACLs (8.3) |

What it must **not** be able to do, by design: start processes in the user's
session (no `WTSQueryUserToken` / `CreateProcessAsUser`, which would need
`SeTcbPrivilege`), write to `Program Files`, read the user's profile or vault,
listen on any network port.

### 8.2 Account and privileges

- **Logon account `NT AUTHORITY\LocalService`** (no password, local only,
  anonymous on the network; nothing on the network needs it), with the
  per-service SID `NT SERVICE\ShadowAgent` in its token (next items). Every
  grant of this design (file ACLs 8.3, the LSA right below, the pipe 8.4) goes
  to the service SID, never to LocalService, which many other services share.
  **Why not the virtual account `NT SERVICE\ShadowAgent`** (the first choice,
  Q3): Windows gives a virtual account no "query information" permission on the
  console session, so `WTSQuerySessionInformation` (who is signed in, 3.1) failed
  with "Access is denied"; the service took the console as empty and opened the
  pipe for nobody. Found in the first real install (T14.8, 2026-12-08): an
  unrestricted service SID did not help; LocalService (restricted or
  unrestricted service SID) worked. LocalService has that permission by
  default, and `WTSQueryUserToken` stays out of reach (no `SeTcbPrivilege`).
- **Pipe owner:** the service SID, which the SCM adds to the token with
  `SE_GROUP_OWNER` (`SERVICE_SID_INFO`), so the pipe is owned by it and not by
  LocalService; the tray accepts no other owner (8.4).
- **Required privileges list** (`sc privs`): `SeShutdownPrivilege` and
  `SeChangeNotifyPrivilege` only; Windows strips every other privilege from the
  service's token. LocalService holds `SeShutdownPrivilege` (disabled until the
  process enables it) by default; the installer also grants it to the service
  SID (LSA account rights), nothing to LocalService. Not verified: whether the
  right on the service SID alone would bring it into the token; the power test
  of T14.8 checks the result as installed.
- **Restricted service SID** (`sc sidtype ShadowAgent restricted`): the process
  can write only where its service SID is granted write explicitly (8.3), even
  if a broader group would allow it.
- **Not verified (T14.8):** the DACL of the service *process* (it comes from the
  token's default DACL). If it grants LocalService itself access (memory read,
  for instance), another LocalService service could read the decrypted agent
  token from memory; under the virtual account that path did not exist. Check
  on the installed machine (e.g. `accesschk -p ShadowAgent` or Process
  Explorer, Security tab); if LocalService has access, this is an accepted risk
  only by a user decision.
- If the token has no service SID (e.g. `sc sidtype ShadowAgent none` set by
  hand), the service refuses to create the pipe rather than give a shared
  account (LocalService, NetworkService, LocalSystem) ownership of it.
- Recovery: restart after 5 s, 10 s, 60 s; reset the count after one day
  (T14.2, R7).

### 8.3 File and registry ACLs

| Object | Access |
|---|---|
| `Program Files\ShadowAssistant\` (all releases: service and tray; `speech\`, 5.4) | Administrators, SYSTEM: full; Users and the service SID: read and execute |
| `%ProgramData%\ShadowAssistant\agent\agent.json` | Administrators, SYSTEM: full; service SID: read |
| `…\agent\agent.token` | Administrators, SYSTEM: full; service SID: read. Encrypted with DPAPI (machine scope) so a copied file is useless elsewhere; the ACL is the real boundary on this machine. |
| `…\agent\health.json`, `%ProgramData%\ShadowAssistant\logs\` | Administrators, SYSTEM: full; service SID: modify; Users: read on logs |
| `…\updater\` | Administrators, SYSTEM only |
| Service configuration (SCM) | default: only administrators may change or stop it |

Inheritance is disabled on these folders so a later broad ACE on
`ProgramData` does not leak in.

### 8.4 Pipe ACL and peer verification

- ACL (3.1): service SID full; the active console user's SID read/write; nobody
  else. `PIPE_REJECT_REMOTE_CLIENTS`. Re-created at every console user change;
  existing connections are closed then.
- Client check, in order:
  1. `ImpersonateNamedPipeClient` -> token user SID = console user, token
     session id = active console session (`WTSGetActiveConsoleSessionId`),
     then revert. No process access needed for this step.
  2. `GetNamedPipeClientProcessId` -> `QueryFullProcessImageName` must equal
     the installed tray path. If the service account cannot open the
     user's process for `PROCESS_QUERY_LIMITED_INFORMATION` (to be checked in
     T14.5), step 2 falls back to step 1 plus a per-boot pipe secret: the
     service writes it to a file readable only by the console user and the
     service, and the tray sends it in `pipe_hello`. Same-user code can read it
     too; see 8.8 for why that is accepted.
- Tray -> server check: `GetNamedPipeServerProcessId` -> image path = installed
  service executable; the pipe must already exist with the expected owner (the
  service SID) before the tray writes anything.

### 8.5 Commands from the Pi: allow-list and input validation

The Pi is trusted, but the service treats every frame as input:

- **Frame types:** a fixed enum; unknown types are logged and dropped, never
  forwarded.
- **`pc_request`:** `op` in `run`/`apps`/`games`; `action` in the docs/11
  catalogue; `requestId` 1-128 chars `[A-Za-z0-9_-]`; `target` ≤ 256 chars;
  `params` only the keys the action's schema allows, typed and bounded
  (`pc_media` `{op: pause|play|next|previous}` since docs/11 T77, the earlier
  `play_pause` / `stop` are rejected; `pc_volume` `{op: set|up|down|mute|unmute,
  percent: 0-100 with set only and then required}`). Failure:
  `code:"rejected"`, nothing runs.
- **Power actions** run in the service: only the three enum values, no
  parameters (no delay, no message, no "force" flag passed through); at most one
  power action per 60 s (a second one gets `rejected`).
- **Desktop actions** are forwarded to the tray, which **re-validates** them
  (docs/11 D1: own enum, inventory ids, deny list, `https:` URLs built from a
  host + template). Opening apps always goes through the tray because only the
  tray runs on the user's desktop; the service in session 0 cannot and does not
  try.
- **`http_request`:** service name and `(method, path)` from the service's own
  allow-list (5.2); only `Content-Type` passes; body and response size limits;
  no redirects; base URLs are loopback only.
- **Mirror:** the service only asks for paths that the Pi listed and only
  passes them to the tray, which applies the path rules of 7.4.
- **Sizes:** frames over 40 MiB close the channel; base64 that does not decode
  is refused (`not_allowed` for an `http_request`).

### 8.6 Audit log

- The service writes one Windows event-log entry (source `ShadowAgent`) per
  power action, per rejected frame, per pipe client refused, per channel
  connect / drop / reject and per update result: time, `requestId`, action,
  result code, peer. Never tokens, never bodies, never audio.
- Desktop actions are logged by the tray (its log) and by the Core (docs/11 D9
  action log); the service logs only that it forwarded them.
- Logs rotate (10 MB × 5, as the tray's).

### 8.7 Pi side

- `/agent`: source address before the upgrade, no `Origin`, token in constant
  time, 5 s hello, one agent at a time, max frame size, ping-based drop (1.2,
  1.4).
- The Core never asks for more than it needs: PC tools follow the state (2.2),
  `http_request` only to the two speech services.

### 8.8 If something is compromised (impact)

| Attacker controls | Can | Cannot |
|---|---|---|
| **The Pi's Core** (or the agent token **and** the PC's source address) | sleep / shut down / restart the PC; run catalogue desktop actions (open inventory apps, `https` sites by template, media, volume, lock); send audio to the local speech services; write files into the two mirror roots (which Claude Code and Obsidian read: a prompt-injection risk, bounded by the roots) | run arbitrary commands or paths, read files on the PC, reach the user's session other than through the tray's catalogue, listen on the PC |
| **The service process** (code running as LocalService with the service SID `NT SERVICE\ShadowAgent`) | everything in the row above, plus: read the agent token and impersonate the PC to the Pi from the PC's address, which gives `mirror_get` access to the Pi's **data folder** (conversations, memory); send forged `agent_state` | write `Program Files` or other services' files (restricted SID), get other privileges (stripped), act in the user's session except through the tray's re-validated catalogue |
| **A process of the signed-in user** | what the user can already do; with the pipe secret fallback (8.4) it could pose as the tray | gain the service's privileges (the pipe gives it only the tray's messages) |
| **Someone on the LAN** (`/agent` is plain, Q2) | read the agent token and PC traffic (desktop commands, speech, mirrored data) on the wire; to use the token they must also send from the PC's address (ARP spoofing) | — (accepted residual risk of Q2; the same holds for the phone's plain home connection today) |

The most valuable secret on the PC is therefore the agent token (it opens the
Pi's data through the mirror); it is protected by the ACL in 8.3 and never
leaves the service. Rotating it: new token on the Pi credstore and in
`agent.token`, service restart.

**Plan tasks.** T14.2 (account, privileges, recovery, token file), T14.3
(power), T14.5 (pipe ACL, peer checks, negative tests), T15.2 (forwarder
allow-list), new PC release tasks (installer ACLs, updater), T23.4 (pipe
security test).

**Not verified.**

- `PROCESS_QUERY_LIMITED_INFORMATION` on a user process from the service
  account (decides 8.4 step 2). Since T14.5 it no longer decides it: when the
  handle is refused, the image path is read without one (progress log
  2026-12-04).
- `SetSuspendState` / `InitiateShutdown` from a service with only
  `SeShutdownPrivilege` under a restricted SID.
- Event-log source registration by the installer.

---

## Failure modes

| Failure | Effect | Handling |
|---|---|---|
| Wi-Fi of the Pi drops for < 15 s | nothing visible on the agent channel; clients reconnect | heartbeat tolerance |
| Pi down | phone and PC browser: "Çekirdeğe ulaşılamıyor"; tray: "Pi'ye ulaşılamıyor"; service keeps retrying | no local fallback (R2) |
| Service crashed or stopped | **UI in the browser keeps working** (chat, home control, notifications); Pi sees the PC `off`: no PC tools, no PC speech; tray: "Shadow servisi çalışmıyor", no mirror | Windows recovery restarts it (8.2, R7 narrower than planned) |
| Tray crashed | Pi: `no_session`; desktop commands `no_session`; no mirror; UI unaffected | user restarts the tray (single instance) |
| Command sent, channel drops | `interrupted`, "yapılıp yapılmadığı bilinmiyor" | no retry (1.5) |
| Mirror write fails | old file stays; retried next round | 7.4 |
| Pi certificate expired (renewal failed) | browser warns on the Pi's UI; phone and service unaffected | renewal timer alerts through a Core notification 14 days before expiry |
| Core update fails health check | previous release back, notification | 6.2 |
| PC update fails health check | previous release back, event log, tray notice | 6.4 |
| Push guard trips | nothing pushed, notification | 7.3 |

## Relation to existing documents and the plan (changed by this design)

- **docs/02:** new `/agent`, the `pc` frame and feature `pc_status`,
  `welcome.version` / `welcome.warnings`, detail codes `pc_off` / `pc_dev`,
  `hello.role` and feature `dev_role`, the TLS listener and the Origin rule on
  it. `/health` `inbox` stays loopback-only; the tray gets the counts from
  `core_status`. Written into docs/02 by T13.4 / T24.3.
- **docs/11 D1:** loopback `/pc`, the per-start token file and the Core-internal
  `pc-svc` health entry are replaced by sections 1, 3 and 8 (T24.2). The executor
  and its messages stay. The power warning text changes (1.7).
- **docs/12:** D4 no longer applies; Q5 has its new form in 2.4; Q4, Q6, Q7 are
  obsolete, Q8 (Fast Startup off) still matters for WoL (T24.1).
- **docs/05:** section 3 (tray starts the Core) becomes the development set-up
  only; section 4 (backups) moves to the Pi; section 5 gains the Core on the Pi,
  the TLS listener and the CA import on the PC; `tailscale serve` points at the
  Pi's loopback listener (T24.3).
- **v0.2 plan (for the plan owner):** A1 / O1 / M5 text about the tray carrying
  chat, push-to-talk and notifications, the `client` envelope and the virtual
  session; R7 ("service down = everything on the PC stops") is narrower now;
  T11.1 path (`deploy/linux/`); T10.2b, T13.5, T14.4a, T16.1, T16.1a, T23.4
  (last two bullets), T25.2, T41, T42 (see the implementation map).

## Decisions and open questions

### Decisions (user, 2026-11-27; Q8-Q13 the same day, second round)

| # | Question | Decision |
|---|---|---|
| Q1 | Tray relay or tray-held token for the UI's traffic? | **Neither.** The UI is served by the Pi; the PC's browser connects to the Pi's `/ws` directly with its own device token (deliberate exception to "one connection"). Envelope, relay and virtual session dropped (3.4). Microphone: HTTPS/WSS on the LAN with the Pi's own certificate, trusted once on the PC (4). |
| Q2 | `/agent` plain `ws://` or TLS? | Plain `ws://` (1.1; residual risk 8.8). |
| Q3 | Service account? | Virtual service account, hardened (8). |
| Q4 | `deploy/pi/` or `deploy/linux/`? | `deploy/linux/` (7.1). |
| Q5 | Release and update of the service and the tray? | CI release and a PC updater like Android and the Core (6.4). |
| Q6 | Who adds the `.gitignore` line for `Assistant/daily/`? | The user, once, from the PC (7.3, T18.6). |
| Q7 | Development mode across a Pi restart? | In memory on the Pi; accepted (2.3). |
| Q8 | Is the Pi's LAN address reserved in DHCP? | Yes, reserved (user). |
| Q9 | Device token for the PC's browser on the Pi? | Today's browser device; the token is re-entered once on the new origin. |
| Q10 | Phone's home address on the TLS listener? | Not in v0.2; plain `ws://` at home stays (4.4). |
| Q11 | Tray hotkey and wake word (T41, T42) without a client connection? | The tray shows the Pi's UI in a small window of its own (T41.2, built: 3.3), and that page connects, records and speaks. The first design (`#ptt` or an F24 press to a browser window) is gone. |
| Q12 | T25.2 short path without the tray's audio path? | Re-design only if T25.1 shows the 2.5 s target is missed. |
| Q13 | PC release signature? | ECDSA-signed `SHA256SUMS` (6.4). |

### Open questions

None open. (T14.7's "development Core not reachable while the switch is on"
was decided by the user on 2026-12-04: back to the Pi after 60 s, see 2.3
"Built".)

## Not verified (summary)

Listed per section above. The ones that can change the design: tool hiding with
the persistent SDK session (2), the source address behind the subnet router (1),
pipe peer checks from the service account (8.4), IP and DNS name
constraints in the browser and microphone access on the Pi origin (4), lazy fetch with sparse + partial clone
(7.3), junction paths in the PC update (6.4). Each is checked first in the task
that uses it.

## Implementation map

| Section | Tasks |
|---|---|
| 1 Agent channel | T13.1, T13.2, T13.4, T14.2, T14.3, T14.4, T14.8, T14.9 |
| 2 PC state | T13.2, T13.3, T13.4, T14.4, T14.7, T15.3, T16.4, T22.2, T23.4 |
| 3 Pipe and tray | T14.1, T14.4, T14.5, T16.1, T16.1a, T16.2, T16.6 |
| 4 HTTPS on the LAN | new T11 subtask (below), T12.1, T16.1, T23.1, T23.2 |
| 5 Voice proxy | T15.1-T15.4, T25.1 |
| 6 Release and update | T12.1-T12.3, T14.9, T16.6, new PC release tasks (below) |
| 7 Layout | T11.1-T11.5, T13.6, T14.6, T16.3, T17, T18, T19, T21, T23.2, T23.5 |
| 8 Hardening | T14.2, T14.3, T14.5, T15.2, T23.4, new PC release tasks |

**Tasks the 2026-11-27 answers change (for the plan owner):**

| Task | Change |
|---|---|
| T10.2b | No envelope and no virtual session: "the PC's browser connects to the Pi's `/ws` directly" (3.4). |
| T13.5 | Not needed (no `client` envelope). Its "refuse the tray identity outside the envelope" rule falls away. |
| T14.4a | Not needed for client traffic; only the link state and `core_status` to the tray remain (part of T14.4). |
| T16.1 | The tray loses no Core connection (it had none); "Arayüzü aç" opens the Pi's UI; `UiServer` only for the development Core. |
| T16.1a | Tray states of 3.3; no chat/push-to-talk to disable (the UI does not depend on the service). |
| T23.4 | "Tepsinin sohbeti, bas-konuşu ve bildirimleri servis üzerinden" becomes "the PC browser's UI works from the Pi, also with the service stopped"; add: CA import and microphone on the Pi origin. |
| R7 | A service crash stops PC tools, PC speech and the mirror, not the UI. |
| T25.2, T41, T42 | See Q11, Q12. |
| T11.1 | `deploy/linux/` instead of `deploy/pi/`. |

**New tasks proposed (numbers are the plan owner's):**

- **T11.6** TLS on the LAN: Core TLS listener and static UI files, Origin rule on
  it, local CA with IP name constraint, server certificate, renewal timer and
  expiry notification, `ca.crt` import steps for the PC in docs/05 (section 4).
- **PC release (e.g. T12.4-T12.6):** Windows workflow for service + tray
  (`pc-v<X.Y>.<n>`, signed `SHA256SUMS`); PC updater (scheduled task as
  `SYSTEM`, junction switch, health file, rollback, tray hand-over); elevated
  first-install script with the ACLs and privileges of section 8 (6.4, 8.2,
  8.3).

## Progress log

- 2026-11-27: design written for T10.1-T10.5 (software-architect, after a Codex
  review). From the review: a `core_status` frame for the tray counts, Pi-driven
  5 s / 15 s heartbeat, "unknown outcome" wording for interrupted commands, path
  rules for the mirror writer. Deviations from the review: a restricted HTTP
  forwarder instead of typed speech frames, base64 in JSON instead of binary
  frames.
- 2026-11-27: revised after the user's answers to Q1-Q7. The UI is served by the
  Pi and the PC's browser connects directly (relay, `client` envelope and virtual
  session removed); new section 4 (HTTPS on the LAN, local CA); new 6.4 (PC
  release and updater); new section 8 (service hardening); `deploy/linux/`;
  decisions table; new open questions Q8-Q13; implementation map lists changed
  and proposed tasks. Awaiting T10.6.
- 2026-11-28: T12.2 built (section 6.2 "Built"): the Pi updater, its units and
  offline scenario tests; the rollback notification stays open.
- 2026-11-30: T13.2 built: `shadow-pc` tools follow the PC state through the
  gateway's availability hook (`core/src/pc/tool-availability.ts`, table of 2.2;
  hidden from the list, refused before and after the confirmation, the list
  re-announced on a state change); a running PC call ends with the 1.5
  "interrupted" text when the state goes `off` or `dev`. No `shadow-pc` service
  exists yet (T17.4), so nothing changes for today's tools.
- 2026-11-30: T13.3 built: with the agent channel on, whisper-svc / tts-svc are
  not checked while the PC is `off` / `dev` and show `down` with `pc_off` /
  `pc_dev` at once (`core/src/health.ts`, `expectedDown`; a PC state change
  applies it synchronously and runs a round). The service producer raises no
  outage item for it; an item opened while the PC was up stays open (no resolve,
  no renotify) and resolves by the normal back rule once the service is `ok`. A
  real `down` after the PC comes back starts the 90 s afresh. Without the agent
  channel nothing changes.
- 2026-11-30: T13.4 built: the `pc` frame and feature `pc_status` (2.4) and the
  detail codes `pc_off` / `pc_dev` are in docs/02 (*PC state*, *Features*,
  *Service health*). The Core sends `pc` after `welcome` + `state` (+ `services`)
  and on every change of `state` (not on a flags-only change); with the agent
  channel off there is no feature and no `pc` frame. The UI keeps the state in
  its store and shows the 2.2 band for `off` / `no_session` / `dev` (no wake
  button yet, T22.2); `pc_off` / `pc_dev` have Turkish texts.
- 2026-12-04: T14.1 and T14.2 built (`deploy/windows/agent/`, install steps in
  docs/05 section 8): the `Shadow.Pipe` library (3.1-3.2 message types with a
  fixed schema, framing, unknown types as a result) and the `ShadowAgent`
  service holding the 1.3-1.4 connection (hello with `capabilities: []` and
  `session:"none"`, ping/pong, 15 s watchdog, backoff with jitter, 5 min after
  4401 / 4400, `agent_bye` `stopping`), configuration and DPAPI token from
  `%ProgramData%`, `install-agent.ps1` / `uninstall-agent.ps1` (8.2, 8.3).
  Choices not fixed above: a 4409 `replaced` also waits 5 min (two agents with
  one token would otherwise replace each other in a loop) and shows
  `connecting`; a missing or bad configuration keeps the service running and
  re-reads it every 60 s instead of exiting into the recovery loop. Tested
  against the real agent channel on loopback; not yet installed on a PC.
- 2026-12-04: T14.5 built (`deploy/windows/agent/`, README "Pipe security"):
  the pipe server class (`CreateNamedPipe` with `PIPE_REJECT_REMOTE_CLIENTS`,
  `FILE_FLAG_FIRST_PIPE_INSTANCE`, one instance reused between clients), the
  ACL of 8.4 plus a deny for NETWORK, the client check of 8.4 and the tray's
  server check in `Shadow.Pipe` (`PipeClient`). Choices not fixed above: the
  console user comes from WTS (session state, user and domain name -> SID)
  behind an interface, checked every 5 s and on `NotifyConsoleChanged()` (the
  hook for T14.4's session events, which recreates the pipe only if the
  console user really changed); 8.4 step 2 compares the recorded image path
  as a string with the tray next to the service or in any kept
  `releases\<version>\` (so an old tray right after an update still gets its
  `pipe_welcome`; never "the file the recorded path opens now", which a
  user's junction retargeted after the start could redirect; defence in
  depth only, the boundary is step 1 and
  the ACL), and reads the image with `NtQuerySystemInformation`
  (`SystemProcessIdInformation`) when the service may not open the process,
  so the per-boot pipe secret is not built; the tray's server check is pipe
  owner = service SID and server PID = the SCM's PID of `ShadowAgent`. The
  service does not open the pipe yet (no message handling before T14.4).
  Tested on real pipes in one process (30 tests); not run as the service
  account.
- 2026-12-04: T14.3 and T14.4 built (`deploy/windows/agent/`, README
  "Behaviour"; `core/src/agent-channel.ts`). Core: `AgentChannel.request()`
  sends a `pc_request` with its own `requestId` and resolves with the
  matching `pc_response` of the same connection, `timeout` after 10 s, or
  `interrupted` on drop, `agent_bye`, replacement (4409) or shutdown (and
  when no agent is connected); not yet wired to model tools (`shadow-pc`,
  T17.4). Service: the pipe opens at start; `pipe_hello` / `pipe_welcome`,
  `link`, `tray_state` -> `agent_state.pc`, desktop commands to the tray
  (9 s, then `failed`), `pc_lock` -> `already_locked` (`ok:true`) and the
  rest -> `no_session` without a tray; `session` from the session
  notifications (`OnSessionChange`, which also calls
  `PipeServer.NotifyConsoleChanged()`) plus a 5 s poll; power by
  `SetSuspendState` / `InitiateShutdown` behind `IPowerActions` (tests use a
  fake). Choices not fixed above: the 8.5 parameter schemas per action (README
  "Commands"; `pc_find` / `pc_status` are not accepted from the Core); the
  console session is read again right before a command goes to the tray, and
  a mismatch answers as without a tray and drops the pipe connection;
  `InitiateShutdown` uses `SHUTDOWN_FORCE_OTHERS` (from session 0 the console
  user is "another user"; apps cannot veto); after the goodbye of a power
  action the service reconnects after 30 s, not at once; a service stop
  within the 2 s cancels the action; `core_status` to the tray, the
  development switch and mirror messages are not handled yet (dropped).
  Tested with a fake tray on a real pipe and a scripted Core socket; the power
  calls and the session notifications have not run on a machine.
- 2026-12-04: T14.5a (decision 2026-12-04): `pc_lock` without a tray answers
  `already_locked` (`ok:true`) only when no user is signed in at the console;
  with a console user signed in and no tray it answers `ok:false`
  `no_session`, the same "tray missing" code as the desktop actions (1.7, 3.2),
  instead of claiming a lock that did not happen. The console is read per
  request through the same WTS source as the state report, but strictly: a
  failed WTS query or SID lookup answers `failed` (unknown is not a verified
  absence; the pipe ACL and `agent_state` keep counting it as no user, fail
  closed). Core: no change (it passes
  both codes through; model tools come with T17.4).
- 2026-12-04: T14.9 built (`deploy/windows/agent/`, 6.1): the service already
  sent its build version and `agentProtocol` and already waited 5 min after a
  4400 or a welcome with another `agentProtocol`; T14.9 makes the logs say
  which side to update and adds one warning per connection on
  `version_base`. Core: no change (its `agent_welcome` already carries
  `version` and `warnings`).
- 2026-12-04: T14.7 built (`deploy/windows/agent/`, README "Development
  switch"; 2.3 "Built"): `dev_switch` from the tray -> `agent_mode` `dev` on the
  welcomed Pi session -> with the matching ack within 5 s close 4000
  `dev_mode` and connect to `ws://127.0.0.1:<dev.port>/agent` at once; no ack:
  `no_ack`, no switch. Back to the Pi on switch off, the tray leaving, or a PC
  report without a console session or tray; a late ack renews the Pi session.
  Core: no change (`agent_mode` / `agent_mode_ack` and the kept `dev` were
  there since T13.1); checked end to end against the real `AgentChannel` in
  the integration test. Not run against a real development Core.
  Same day, after the user's decision: the return after 60 s without the
  development Core (`dev_unreachable` to the tray), the ack deadline on the
  monotonic clock, and status announcements to the tray in change order.
  2026-12-05 (user decision): the 60 s also bound an attempt's connect and
  welcome wait, and a stale `dev_unreachable` notice is dropped.
- 2026-12-05: T21.1 (marking only), T21.6, T21.7 built (7.7 "Built"):
  `SHADOW_ROLE` parsed once (invalid = `prod` with a warning); in role dev the
  Core's log lines and its own notification titles carry `[dev] `,
  `welcome.features` lists `dev_core` (UI "dev" band) and urgent speech is
  off. The tray starts the development Core with `SHADOW_ROLE=dev` on
  `127.0.0.1:<SHADOW_DEV_CORE_PORT>` (default 8710, the same number as
  `agent.json` `dev.port`) and no longer reads `CORE_HOST` / `CORE_PORT`. A
  taken listener address stops the Core with a clear `fatal:` line. The
  service is unchanged; the link to the Pi (T21.3/T21.4) is not built yet.
  Not run against a real tray and service on this PC.
- 2026-12-05: T21.2, T21.5 built (7.7 "Built (T21.2, T21.5)"): in role dev the
  Core writes only under `<data>/dev/` (conversations, usage, sessions, Agent
  SDK folder, device state, notifications, learned rules, confirmed names, PC
  permissions, `dropped-writes.jsonl`); memory and dev-notes are read from the
  mirror and their writes go to a `DevWriteSink`, for now the M7 "no link" sink
  (`dev/dropped-writes.jsonl`); memory extraction is off; a process-wide guard
  refuses any other write into the data folder (tested). M6 was already in
  place in the tray, the service and the Core. Not run against a real mirror
  on this PC.
- 2026-12-05: T21.2 tray side built (7.7 "Data folder from the tray"): the tray
  sets the development Core's `SHADOW_DATA_DIR` to the mirror's `data` root
  (rehearsal before T23.2, live after) from the one mirror target resolution in
  `TraySettings`; `.env`'s `SHADOW_DATA_DIR` no longer reaches it; live without
  a usable vault keeps the development Core from starting. Not run against a
  real development Core.
- 2026-12-05: T21.3 built, Pi side (7.7 "Built (T21.3)", docs/02 "Development
  Core link"): `hello.role:"dev"` accepted only from a `CORE_DEV_ROLE_DEVICES`
  device, from `CORE_AGENT_SOURCE`, on a plain listener; such a session may send
  only `dev_write` / `dev_notify` and receives nothing but its results; a link
  device cannot connect as a normal client. Writes go through the Pi's memory,
  dev-notes and notification stores with `origin:"dev"`; notifications reach
  every client with `[dev] ` and are never spoken. Payload shapes fixed; the
  development Core's `memory_forget` and turn-note payloads changed to them.
  Feature `dev_role`. The client side (T21.4) is not built.
- 2026-12-06: T21.4 built, with the rest of T21.1 / T21.3 (7.7 "Built
  (T21.4 …)", docs/02 "The development Core's side"): the development Core
  connects to the Pi with `SHADOW_DEV_PI_URL` / `SHADOW_DEV_PI_TOKEN` and
  `hello.role:"dev"`, sends its memory and dev-notes writes as `dev_write` and
  its notifications as `dev_notify`; everything the Pi does not take (no or
  refused link, timeout, disconnect, busy, too large, shutdown, `ok:false`) is
  appended in full to `dev/dropped-writes.jsonl` with its reason, never
  resent; reconnect with backoff, 5 min after a refusal; `dev_link` frame and
  the "[dev] Pi'ye ulaşılamıyor" band. Notifications stay in the development
  UI and tray either way. Not run against a real Pi.
- 2026-12-08: T62.1 built (vault plan; Core only): the built-in `shadow-pc`
  service (`core/src/pc/tools.ts`) with the four actions the PC runs today,
  `pc_lock` (level `write`) and `pc_sleep` / `pc_shutdown` / `pc_restart`
  (`confirm`, every time), each one `pc_request` `op:"run"` with the tool name
  as action and no target or params through `AgentChannel.request()`. Levels
  are fixed in code; `shadow-pc` in services.yaml is a start error. The tools
  exist only with `/agent` configured and follow 2.2 (T13.2). Before the gate a
  local tool's new `prepare` step (docs/11 D4, refusal part only) checks the
  permission row: missing or off adds an off row and answers "bu komut izinli
  değil" without a confirmation; the row is checked again after the
  confirmation. Every PC code (and the Core's `interrupted` / `timeout`) has
  its tool text; failures tell the model not to fall back to a Home Assistant
  device (the live HA has one named "Bilgisayar"). The desktop actions the
  tray answers `unsupported` get no tool (Group F). A replacing agent (4409)
  already interrupted open requests (T13.1/T14). Not run against the real PC
  yet (T62.2).
- 2026-12-09: T22.2 built (2.4 "Built (T22.2)"): bridge `wakePc` /
  `setPcState` (docs/03), band button for `off`, menu entry always; the
  shell's wake ends on the `pc` frame. T22.3: no network security config
  change for the move (the Pi's home address passes the same private-IPv4
  gate; the away name stays TLS with system CAs); the "Yerel ağ izni" text
  now gives the home addresses as the reason, not Tailscale (T46).
- 2026-12-10: T67 built (1.8, 3.2): the Core sends `core_status` on `/agent`
  after `agent_welcome` (never before it) and on every change of the health
  monitor's shown status, the Development and PC permission badge counts and
  the unread notification count / flag (`core/src/core-status.ts`); a
  connection never gets the same content twice in a row. The service checks it
  against the pipe schema, keeps the last one and sends it to the tray after
  `link` at attach and on change; a channel drop sends it again with
  `stale:true`. whisper-svc / tts-svc are reported exactly as the Core checks
  them; until the 5.2 forwarder (T15.2) is in, a Pi whose `WHISPER_SVC_URL` /
  `TTS_SVC_URL` still point at its own loopback shows them `down`, and the tray
  stays yellow for that reason (named in its menu) instead of "bilinmiyor".
- 2026-12-23: T15.2 and T15.3 built (section 5). Service: `SpeechForwarder.cs`
  (allow-list, limits, log) and the `http_*` frames in `AgentLink.cs`; it needs
  no new setting. Core: `AgentChannel.http()` and `agent-fetch.ts`, the
  `fetchFn` of the speech clients and the health checks. Added to the approved
  design: error `busy`, the optional `speech` section, `voice` as the version
  switch, one body at a time and the longer liveness limits for large frames.
  With the PC `off` or `dev` nothing is sent and speech fails at once; the UI
  says "Sesli komut kullanılamıyor". Urgent speech (T80.1) no longer trusts a
  cached voice list once the PC is gone. To switch it on: update the PC service
  and the Core, then set the two `agent://` lines in `core.env`. Not run against
  the real Pi, PC or speech services.
- 2026-12-26: 5.4 built (T95.3): the speech host in the service
  (`SpeechHost.cs`, `SpeechHostConfig.cs`, `SpeechProcess.cs`,
  `SpeechFolderCheck.cs`, `ServiceTokenDacl.cs`), `install-speech.ps1` and
  `uninstall-speech.ps1`. Off until installed; not yet run as the real service.
  Same day, after the review: game mode (`SpeechPause.cs`, tray `SpeechHostSetting.cs`),
  the setting is read again, a stop does not wait for the children, an interrupted
  installation is repaired by the next run.
- 2026-12-26: T7.5 decided by the user: the speech services run in the PC service,
  without Docker (5.4). Installed and live since then; the trials without a
  sign-in passed, sleep and wake were not tried.
