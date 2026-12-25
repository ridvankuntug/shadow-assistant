# Shadow Assistant PC agent service

`ShadowAgent.exe` (C#, .NET 10, Windows service) is the PC side of the agent
channel to the Core on the Pi ([docs/13](../../../docs/13-pi-core-and-agents.md)
section 1, section 8). Install and remove it with `..\install-agent.ps1` and
`..\uninstall-agent.ps1`; steps in
[docs/05 section 8](../../../docs/05-deploy.md#8-pc-agent-service-in-progress).

State: T14.1, T14.2 (connection), T14.5 (pipe security: the pipe server
class with its ACL and peer checks, and the tray's connect-and-check helper),
T14.3 (power commands) and T14.4 (session watching, `agent_state`, the pipe
messages and desktop commands through the tray), T14.7 (development switch)
and T14.6 (the service side of the mirror). The service opens the pipe
at start. T15.2 added the speech forwarder. The tray's mirror writer is T16.3.

**Account** (docs/13 8.2): `NT AUTHORITY\LocalService` with the restricted
service SID `NT SERVICE\ShadowAgent` in its token. Every grant (file ACLs, the
LSA right `SeShutdownPrivilege`, the pipe) is to the service SID, never to
LocalService. Not the virtual account `NT SERVICE\ShadowAgent` any more: the
first install (T14.8) showed that a virtual account may not query the console
session (`WTSQuerySessionInformation`: "Access is denied"), so the service
never knew who was signed in and opened the pipe for nobody. The installer
also copies the tray (`..\tray\publish`) into the service's release folder:
the service accepts only a tray from there.

## Layout

| Path | What |
| --- | --- |
| `ShadowAgent.slnx`, `Directory.Build.props` | Solution; one version for every project, read from the repo-root `VERSION` at build time (`-p:ShadowVersion=X.Y.<n>` for a release build) |
| `src/Shadow.Pipe/` | Class library, `net10.0`, no WinForms / ASP.NET: the tray <-> service pipe contract of docs/13 3.1-3.2 (message records, 4-byte little-endian framing with the 8 MiB limit, fixed-schema serialisation) and the tray's connect-and-check helper (`PipeClient.cs`, Windows-only). The tray can take it later by `ProjectReference` |
| `src/ShadowAgent/` | The service: configuration and DPAPI token (`AgentConfig.cs`), agent channel frames (`AgentFrames.cs`), the connection loop (`AgentLink.cs`), reconnect timing (`ReconnectPolicy.cs`), rotating file log and event-log audit (`Logging.cs`, `RotatingLog.cs`), host (`Program.cs`, `AgentWorker.cs`), pipe server and its security (`PipeServer.cs`, `PipeAcl.cs`, `PipeClientCheck.cs`, `ConsoleSession.cs`, `PipeNative.cs`), command checks (`PcCommands.cs`), power (`Power.cs`), routing and requestId memory (`CommandRouter.cs`), the pipe messages (`TrayHub.cs`), session notifications and the PC report (`SessionState.cs`), the development switch (`DevSwitch.cs`), the mirror rounds (`Mirror.cs`), the speech forwarder (`SpeechForwarder.cs`), the speech services as child processes (`SpeechHost.cs`, `SpeechHostConfig.cs`, `SpeechProcess.cs`, `SpeechFolderCheck.cs`, `ServiceTokenDacl.cs`) |
| `tests/ShadowAgent.Tests/` | xUnit: pipe framing and messages, agent frames, configuration, the connection loop under a manual clock and a scripted socket, an integration test against the real Core, pipe security on real named pipes (`PipeSecurityTests`), command checks (`PcCommandRulesTests`), routing and power with a fake power call (`CommandRouterTests`), the link's commands and reports (`AgentLinkPcTests`), the whole service body with a fake tray on a real pipe (`TrayIntegrationTests`), and the mirror between a scripted Core and a fake tray writing into a temp folder (`MirrorTests`) |
| `tests/core-harness/agent-core.mts` | Starts the real `core/src` agent channel on 127.0.0.1 for the integration test |

The agent channel frames (`agent_hello`, `agent_welcome`, `ping`/`pong`,
`agent_state`, `agent_bye`, `error`) live in the service, not in
`Shadow.Pipe`: the tray never talks to the Pi, and the two protocols have
separate version numbers (`agentProtocol`, `pipeProtocol`).

## Build, test, publish

```powershell
cd deploy\windows\agent
dotnet build ShadowAgent.slnx
dotnet test ShadowAgent.slnx
dotnet publish src\ShadowAgent -c Release -o publish
```

The integration test (`CoreIntegrationTests`) starts the Core's agent channel
with `node --import tsx` from `core\` (`CORE_AGENT_SOURCE=127.0.0.1` and a test
token) and checks hello -> welcome, ping -> pong, `agent_bye`, a wrong token
(4401) and a wrong `agentProtocol` (4400). It needs Node 22+ on `PATH` and
`npm ci` in `core\`; without them the three tests are reported as skipped.
`SHADOW_AGENT_SKIP_CORE=1` skips them on purpose.

## Behaviour

- **Files.** `%ProgramData%\ShadowAssistant\agent\agent.json`
  (`{"pi":{"host":"<pi-lan-ipv4>","port":<core-port>},"dev":{"port":<dev-core-port>}}`;
  the host must be an IPv4 address, never a name; `dev` is optional, see
  "Development switch") and `agent.token` (DPAPI, LocalMachine scope,
  written by the installer). Read once at start: after changing them, restart
  the service.
- **Speech forwarder** (docs/13 5.2, T15.2). `http_request` frames of the Core go
  to whisper-svc (`http://127.0.0.1:8701`) and tts-svc (`http://127.0.0.1:8702`),
  only for the paths on the service's own list. Other ports: an optional
  `"speech":{"whisper-svc":"http://127.0.0.1:<port>","tts-svc":"…"}` in
  `agent.json` (loopback IP only; a bad entry turns that service off and is
  logged). `install-agent.ps1 -PiAddress` writes `agent.json` anew, without
  `speech` and `dev`. The log has service, path, status, sizes and duration,
  never audio or text.
- **Speech host** (docs/13 5.4, T95.3). Off unless `install-speech.ps1` put
  `speech\speech-host.json` beside `releases\`. Then whisper-svc and tts-svc run as
  children of the service on the forwarder's addresses, are started again when they
  end, and end with the service. A taken port (the Docker containers) is left alone.
  Game mode (reported by the tray) closes them.
  The setting is read again before every start and every minute while it is off.
- **Missing or bad configuration.** The service keeps running, logs the
  problem once and checks again every 60 s. It does not exit: an exit would
  only hand the same failure to the SCM restart actions (5 s, 10 s, 60 s, then
  every 60 s for good) and fill the logs; a fixed file is picked up without a
  restart.
- **health.json** (docs/13 6.4, T12.5). Once the configuration and the token
  are usable (the pipe already runs), the service writes
  `agent\health.json` = `{"version":"<version>","started":true,"time":"<UTC>"}`,
  whether or not the Pi answers; the PC updater's health check waits for it.
  Written in place with no sharing (the service may modify only this file in
  `agent\`; `install-agent.ps1` creates it); a write that fails is logged and
  never stops the service.
- **Connection** (docs/13 1.3-1.4): `ws://<host>:<port>/agent`; `agent_hello`
  with `agentProtocol:1`, the token, the build version, `capabilities`
  (`power`, plus `desktop` while a tray is attached) and the current `state`
  (below). `agent_welcome`'s `role`
  (`prod` -> link target `pi`, `dev` -> `dev`) and `warnings` are logged and
  kept in `AgentLink.Status`, which maps to the pipe `link` message
  (`connected` / `connecting` / `rejected`).
- **Versions** (docs/13 6.1, M3). `version_base` in the welcome (the Core's
  `X.Y` differs from ours) is accepted: one warning per connection names both
  versions, the channel keeps working. Another `agentProtocol` is a refusal
  (below), whether the Core closes with 4400 or the welcome carries another
  number (the service then closes with 1002).
- **Liveness.** Every `ping` gets a `pong` with the same `n`. No `ping` for
  15 s (also: no welcome within 15 s of the hello): the service drops its side
  and reconnects.
- **Reconnect.** 1, 2, 4, 8, 16, 30 s (cap 30 s), each times a random factor
  0.5-1.0; the counter resets after 60 s connected. HTTP refusals of the
  upgrade (403 source, 404 endpoint off, 503 busy) are ordinary retries.
- **Refused** (close 4401 or 4400, or a welcome with another `agentProtocol`):
  state `rejected`, retry every 5 min only, until a welcome. The log and the
  event log say why (for a protocol mismatch: update the older side).
- **Replaced** (close 4409): another agent with the same token connected after
  us. One service per PC means a second machine or a stray test agent; an
  immediate reconnect would make the two replace each other every few seconds
  and flap the PC state on the Pi. The service waits 5 min like after a
  refusal, logs a warning and shows `connecting` (the token is fine).
- **Stop.** On a service stop the service sends `agent_bye`
  `reason:"stopping"`, closes (1000) and waits up to 2 s for the Core's close.
- **PC report** (docs/13 1.6, `SessionState.cs`): `session` is `active` when
  a user is signed in at the console (`IConsoleSessionSource`, read again on
  every session notification and every 5 s), `tray` when a verified tray that
  sent `pipe_hello` is attached in that same console session, `pc` its last
  `tray_state` (null without a tray or before the first one). Session
  notifications come from the service control handler
  (`SessionAwareServiceLifetime`: `CanHandleSessionChangeEvent`,
  `OnSessionChange`); each one also calls `PipeServer.NotifyConsoleChanged()`,
  which drops the tray of a user who left (a lock is no change). A change of
  the report goes out as `agent_state` at once; the hello carries the report
  of its moment.
- **Commands** (docs/13 1.7, 8.5): every `pc_request` is checked first
  (`PcCommandRules`): `op` `run` / `apps` / `games`; `requestId` 1-128
  `[A-Za-z0-9_-]` (otherwise there is nobody to answer: logged, audited,
  dropped); `action` from the docs/11 catalogue that the PC executes
  (`pc_find` / `pc_status` are the Core's); `target` at most 256 characters,
  required for app / site / search / title / game actions, absent for power,
  lock, volume and media; `params` only the action's keys, typed and bounded
  (`pc_volume` `{op, percent 0-100 with set only}`, `pc_media` `{op}`,
  `pc_youtube` `{service}`, `pc_watch` `{service, season?, episode?, titleId?, resume?}`,
  nothing else); a key given twice is refused. A failure is `rejected` and runs
  nothing. Every `requestId` is remembered 10 min (at most 4096): a repeat
  gets the first answer. The tray gets a message rebuilt from the checked
  fields, never the Core's frame.
- **Power** (`pc_sleep`, `pc_shutdown`, `pc_restart`): answered `done` at
  once; 2 s later `agent_bye` with `sleep` / `shutdown` / `restart`, close,
  then `SetSuspendState` (sleep) or `InitiateShutdown` (power off / restart,
  `SHUTDOWN_FORCE_OTHERS`, grace 0) with `SeShutdownPrivilege` enabled in the
  token. At most one per 60 s (a second is `rejected`, also when the first
  failed). After the goodbye the service connects again after 30 s, so a
  sleep or shutdown in progress does not bring the PC back on the Pi. A
  service stop within the 2 s cancels the action. An accepted action runs
  even if its `done` did not reach the Core (the Core then reports
  `interrupted`: "may have run", docs/13 1.5). The event log gets one entry
  per outcome (accepted, then failed / not started when that happens). Tests
  use a fake (`IPowerActions`); the real calls run only in the installed
  service.
- **Through the tray:** `pc_lock` (without a tray: `already_locked`,
  `ok:true`, only when nobody is signed in at the console; with a console
  user signed in `no_session`, `ok:false`) and every other action, `apps`, `games` (without a tray
  `no_session` at once, no queue). Right before sending, the console session
  is read again: if it is no longer the tray's, the command is answered as
  without a tray and the pipe connection is dropped. A user switch in the
  microseconds between that check and the write can still reach the old
  user's tray; the switch's notification then drops it. The service waits 9 s
  for the tray's `pc_response` (then `failed`); a tray that leaves fails its
  open commands at once. The log names requestId, op, action and code only.
- **Pipe messages** (docs/13 3.1-3.2, `TrayHub.cs`): the first message must
  be `pipe_hello` within 10 s; another `pipeProtocol` closes the pipe without
  a welcome; then `pipe_welcome` (protocol 1, the service version) and `link`
  (`pi`, `target`, `warnings`), again on every change. `tray_state` feeds the
  report, `pc_response` answers an open command of this connection,
  `dev_switch` is answered with `dev_switch_result` (below), `mirror_scan` and
  `mirror_ack` answer the mirror's open request (below). Unknown and
  invalid messages are logged and dropped. The pipe opens at service start,
  also while the configuration is still missing (the tray then sees
  `connecting`).
- **Development switch** (docs/13 2.3, T14.7; `DevSwitch.cs`,
  `AgentLink.EnterDevAsync` / `ReturnToPi`). The development Core's `/agent`
  is `ws://127.0.0.1:<dev.port>/agent` (always loopback; the same agent
  token, K10). `install-agent.ps1` does not write `dev` yet: add it to
  `agent.json` by hand and restart the service. A bad `dev` section is logged
  and only turns the switch off; the Pi link is not affected. `dev_switch
  {on:true}` from the attached tray, with a user at the console: the service
  sends `agent_mode` `dev` on the welcomed Pi session and waits 5 s for the
  matching `agent_mode_ack`. With the ack: the Pi session closes with 4000
  `dev_mode` (no `agent_bye`; the Pi keeps `dev`), the link connects to the
  development Core at once, `link.target` is `dev` from now on (also while
  still connecting), and the tray gets `{on:true, ok:true}`. Without it
  (no Pi session, an `error` for the request, the session dropped, 5 s
  passed): nothing switches, `{on:true, ok:false, code:"no_ack"}`. Other
  codes: `not_configured` (no `dev.port`), `no_session` (no user at the
  console or no tray attached in the console session), `failed` (an
  exception in the service). Requests of one tray connection are applied in
  the order sent (an `off` right after an `on` waits for the `on`'s answer,
  then wins). An ack that arrives after the 5 s (the Pi then
  holds `dev` for a PC that did not switch) closes the Pi session (1000
  `mode_reset`) and reconnects at once: only a new `agent_hello` ends `dev` on
  the Pi. **Back to the Pi** on `dev_switch {on:false}` (`{on:false,
  ok:true}`), when the tray that turned it on leaves, and when the PC report
  shows no console session or no tray (sign-out, user change; a lock is no
  change): the development session closes (1000 `back_to_pi`) and the link
  connects to the Pi at once (a 5 min refusal wait of the development Core is
  cut short); its hello ends `dev` there. The switch is in memory only: a
  service restart always starts on the Pi. **Development Core not reached**
  (user decision 2026-12-04): with the switch on, no welcome from the
  development Core for 60 s (from the switch, or from the drop of its
  session; a goodbye before a power action does not start the count) returns
  the link to the Pi on its own; waits are cut to that limit (also the 5 min
  after a refusal, and the connect and welcome wait of an attempt; a welcome
  after the limit is closed, not kept). The tray gets an unasked `dev_switch_result {on:false,
  ok:false, code:"dev_unreachable"}` and `link.target:"pi"`; the event log
  records it (1001). A welcomed development session is never cut, however
  long it lasts. The ack's 5 s are measured on the monotonic clock (a change
  of the Windows time does not move them), and status changes reach the tray
  in the order they were made. A power command from the
  development Core is executed like one from the Pi (docs/13 7.7 gives it the
  same `/agent`); after its goodbye the service reconnects to whatever the
  switch points at.
- **Mirror** (docs/13 7.4, T14.6; `Mirror.cs`, `AgentLink.OpenMirror`,
  `TrayHub.OpenMirror`). A round runs on every welcome by the Pi, every tray
  attach, and 60 s after the previous round ended; one round at a time. Per
  root (`data`, then `daily`): `mirror_scan_request` to the tray,
  `mirror_list_request` to the Core, then for each new or changed file (by
  `sha256` and size, paths compared case-insensitively) `mirror_get` /
  `mirror_chunk` chunk by chunk, each chunk passed on as `mirror_put` (with the
  listed `mtime`), and the next file only after the tray's `mirror_ack`; then
  `mirror_delete` for files the Pi does not list (the tray deletes only what it
  wrote). Never a delete under `dev/` or for a root whose listing failed (an
  `error` such as `mirror_root_unavailable`, an unreadable listing, one naming
  another root or with an entry whose `path` cannot be read skips the root,
  logged once per new code; a tray `mirror_scan` the schema refuses, as sent
  for a root that is off on the tray, skips the root too and warns once per
  reason, then at debug level, with a reminder warning hourly). A chunk with another `sha256`/size than the listing (the file changed)
  drops the file for this round; `ok:false` from the tray leaves it for the
  next round. 30 s per Core answer, 60 s per tray answer (the pipe write
  included); a timeout, a drop of the channel, the development switch going on
  or the tray leaving abandons the round at once (nothing more is sent). A tray
  that misses its 60 s is disconnected; it reconnects and the attach starts a
  fresh round.
  No round without a tray, and none against the development Core (only a
  session welcomed with `role:"prod"`, switch off). Logs name roots, counts
  and codes; file paths only at debug level.
- **Frames.** Binary frames close with 1003, frames above 40 MiB with 1009;
  unknown types are ignored, unreadable frames are logged and dropped.
- **Logs.** `%ProgramData%\ShadowAssistant\logs\agent.log`, rotated at 10 MB,
  5 old files (the tray's `RotatingLog`, copied because T14.2 does not touch
  the tray). Windows event log, source `ShadowAgent`: channel connected (1000),
  dropped (1001, also 4409 and the goodbye before a power action), refused
  (1002), pipe client refused (1003), power action accepted / refused / not
  started / failed (1004), rejected `pc_request` (1005). Never the token, never frame
  bodies; `AgentToken.ToString()` is `AgentToken(***)` and the tests check
  every log line and audit entry of every scenario for the token.

## Pipe security (T14.5, docs/13 3.1 and 8.4)

- **Pipe.** `\\.\pipe\ShadowAssistant.Agent`, created with
  `CreateNamedPipe`: byte mode, one instance (a second tray gets "pipe busy"),
  `PIPE_REJECT_REMOTE_CLIENTS` and `FILE_FLAG_FIRST_PIPE_INSTANCE` (if another
  process holds the name, the service does not join its pipe; it logs and
  tries again every 5 s). Between two clients the instance is disconnected
  and reused, so the name stays held.
- **ACL** (`PipeAcl`), protected, owner the service SID (`PipeServer.ChooseOwner`:
  the service SID when the token carries it, as a group with `SE_GROUP_OWNER`
  under LocalService; else the token user, e.g. started by hand or in tests):
  deny NETWORK; service SID full; the active console user read/write (no `CreateNewInstance`); nobody
  else. With no user at the console only the service is in it.
- **Console user** (`IConsoleSessionSource`, `WtsConsoleSessionSource`):
  `WTSGetActiveConsoleSessionId`, the session must be active, its user and
  domain names are looked up to a SID (`WTSQueryUserToken` would need
  `SeTcbPrivilege`; `WTSQuerySessionInformation` needs the session's "query
  information" permission, which LocalService has and a virtual account has
  not). The server compares it every 5 s with the user its ACL
  was built for; on a change (sign-out, user switch; a lock is no change) it
  closes the connection and creates the pipe again.
  `PipeServer.NotifyConsoleChanged()` does the same at once (for the session
  events of T14.4).
- **Client check** before anything is read (`PipeClientVerifier`): the token
  read by impersonation (the tray connects at identification level) must be
  the console user's and in the console session;
  `GetNamedPipeClientSessionId` must be the console session; the image of
  `GetNamedPipeClientProcessId` must be an installed tray: the path Windows
  recorded when the process started (NT form, compared as a string,
  case-insensitive) equals `ShadowTray.exe` next to the service or in any
  `releases\<version>\` (an old tray still runs from its release folder
  right after an update). Strings on purpose, not "the file the path opens
  now": the recorded path is fixed at process start, while a user can
  retarget a junction of their own afterwards. The image
  path is read with `QueryFullProcessImageName`, or, when the service account
  may not open the user's process, with
  `NtQuerySystemInformation(SystemProcessIdInformation)`, which needs no
  handle; so docs/13 8.4's pipe-secret fallback is not needed. This step is
  defence in depth: code already running as the console user can inject into
  the real tray; the boundary is the token check and the ACL. A refused
  client (also one whose inspection failed) is disconnected, logged and
  written to the event log (1003).
- **Server check** (tray side, `PipeClient.ConnectAsync` +
  `InstalledServiceCheck`): after connecting and before writing, the pipe's
  owner must be the service SID (`NT SERVICE\ShadowAgent`) and
  `GetNamedPipeServerProcessId` must be the process the service control
  manager reports for `ShadowAgent`; otherwise the pipe is closed and
  `PipeServerRejectedException` says why.
- **Tests** (`PipeSecurityTests`, real pipes in the test process, no service
  installed): exact ACL content on the live pipe, remote clients refused by
  the pipe mode (through `\\<this machine>\pipe\`, skipped with a note when
  the Server service is not reachable), wrong image, other session, other
  user, not the console user, nobody at the console, second client, console
  change by notification and by polling, a notification without a change
  keeps the tray, name squatting, failed server check, a junction retargeted
  to the installation folder.

## Not verified

- The power calls as the service account (`SeShutdownPrivilege` under a
  restricted SID; LocalService holds it by default, the installer also grants
  it to the service SID; the T14.8 power test decides), and `SetSuspendState` on a Modern Standby (S0) machine,
  where it can fail or hibernate instead; the `done` is sent before the call.
- Session notifications through `SessionAwareServiceLifetime` (only the
  reaction to them is tested, with `SessionEvents`).

- The first install (T14.8, 2026-12-08) is in progress: under the virtual
  account the console user could not be read; LocalService was then set by
  hand and the Pi connection came up. The installer's LocalService path, the
  installed tray and the pipe owned by the service SID under LocalService are
  not yet run as installed (scripts checked with `-WhatIf`).
- That the restricted service SID may write to the Application event log; if
  not, the service notes it once in `agent.log` and audit entries stay in the
  file.
- That the SCM, `sc sidtype restricted` and the image path behave as expected
  with the `current` junction (docs/13 6.4 "Not verified").
- The service process's own DACL under LocalService: whether it grants
  LocalService (shared with other services) any access (docs/13 8.2).
- The pipe checks as the real service account: that LocalService with the
  service SID can query the console session's user name (it did in T14.8),
  look it up and read an
  identification-level client token, and that the image lookup without a
  process handle works from that account (the tests run as the signed-in
  user).
