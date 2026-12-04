# Shadow Assistant PC agent service

`ShadowAgent.exe` (C#, .NET 10, Windows service) is the PC side of the agent
channel to the Core on the Pi ([docs/13](../../../docs/13-pi-core-and-agents.md)
section 1, section 8). Install and remove it with `..\install-agent.ps1` and
`..\uninstall-agent.ps1`; steps in
[docs/05 section 8](../../../docs/05-deploy.md#8-pc-agent-service-in-progress).

State: T14.1, T14.2 (connection) and T14.5 (pipe security: the pipe server
class with its ACL and peer checks, and the tray's connect-and-check helper).
The service does not open the pipe yet: the message handling that uses it,
session watching and power commands come with T14.3 / T14.4; no mirror yet.

## Layout

| Path | What |
| --- | --- |
| `ShadowAgent.slnx`, `Directory.Build.props` | Solution; one version for every project, read from the repo-root `VERSION` at build time (`-p:ShadowVersion=X.Y.<n>` for a release build) |
| `src/Shadow.Pipe/` | Class library, `net10.0`, no WinForms / ASP.NET: the tray <-> service pipe contract of docs/13 3.1-3.2 (message records, 4-byte little-endian framing with the 8 MiB limit, fixed-schema serialisation) and the tray's connect-and-check helper (`PipeClient.cs`, Windows-only). The tray can take it later by `ProjectReference` |
| `src/ShadowAgent/` | The service: configuration and DPAPI token (`AgentConfig.cs`), agent channel frames (`AgentFrames.cs`), the connection loop (`AgentLink.cs`), reconnect timing (`ReconnectPolicy.cs`), rotating file log and event-log audit (`Logging.cs`, `RotatingLog.cs`), host (`Program.cs`, `AgentWorker.cs`), pipe server and its security (`PipeServer.cs`, `PipeAcl.cs`, `PipeClientCheck.cs`, `ConsoleSession.cs`, `PipeNative.cs`) |
| `tests/ShadowAgent.Tests/` | xUnit: pipe framing and messages, agent frames, configuration, the connection loop under a manual clock and a scripted socket, an integration test against the real Core, and pipe security on real named pipes (`PipeSecurityTests`) |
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
  (`{"pi":{"host":"<pi-lan-ipv4>","port":<core-port>}}`; the host must be an
  IPv4 address, never a name) and `agent.token` (DPAPI, LocalMachine scope,
  written by the installer). Read once at start: after changing them, restart
  the service.
- **Missing or bad configuration.** The service keeps running, logs the
  problem once and checks again every 60 s. It does not exit: an exit would
  only hand the same failure to the SCM restart actions (5 s, 10 s, 60 s, then
  every 60 s for good) and fill the logs; a fixed file is picked up without a
  restart.
- **Connection** (docs/13 1.3-1.4): `ws://<host>:<port>/agent`; `agent_hello`
  with `agentProtocol:1`, the token, the build version, `capabilities: []` and
  `state: {session:"none", tray:false, pc:null}`. `agent_welcome`'s `role`
  (`prod` -> link target `pi`, `dev` -> `dev`) and `warnings` are logged and
  kept in `AgentLink.Status`, which maps to the pipe `link` message
  (`connected` / `connecting` / `rejected`).
- **Liveness.** Every `ping` gets a `pong` with the same `n`. No `ping` for
  15 s (also: no welcome within 15 s of the hello): the service drops its side
  and reconnects.
- **Reconnect.** 1, 2, 4, 8, 16, 30 s (cap 30 s), each times a random factor
  0.5-1.0; the counter resets after 60 s connected. HTTP refusals of the
  upgrade (403 source, 404 endpoint off, 503 busy) are ordinary retries.
- **Refused** (close 4401 or 4400): state `rejected`, retry every 5 min only,
  until a welcome.
- **Replaced** (close 4409): another agent with the same token connected after
  us. One service per PC means a second machine or a stray test agent; an
  immediate reconnect would make the two replace each other every few seconds
  and flap the PC state on the Pi. The service waits 5 min like after a
  refusal, logs a warning and shows `connecting` (the token is fine).
- **Stop.** On a service stop the service sends `agent_bye`
  `reason:"stopping"`, closes (1000) and waits up to 2 s for the Core's close.
- **Frames.** Binary frames close with 1003, frames above 40 MiB with 1009;
  unknown types are ignored, unreadable frames are logged and dropped.
- **Logs.** `%ProgramData%\ShadowAssistant\logs\agent.log`, rotated at 10 MB,
  5 old files (the tray's `RotatingLog`, copied because T14.2 does not touch
  the tray). Windows event log, source `ShadowAgent`: channel connected (1000),
  dropped (1001, also 4409), refused (1002) only. Never the token, never frame
  bodies; `AgentToken.ToString()` is `AgentToken(***)` and the tests check
  every log line and audit entry of every scenario for the token.

## Pipe security (T14.5, docs/13 3.1 and 8.4)

- **Pipe.** `\\.\pipe\ShadowAssistant.Agent`, created with
  `CreateNamedPipe`: byte mode, one instance (a second tray gets "pipe busy"),
  `PIPE_REJECT_REMOTE_CLIENTS` and `FILE_FLAG_FIRST_PIPE_INSTANCE` (if another
  process holds the name, the service does not join its pipe; it logs and
  tries again every 5 s). Between two clients the instance is disconnected
  and reused, so the name stays held.
- **ACL** (`PipeAcl`), protected, owner the service: deny NETWORK; service SID
  full; the active console user read/write (no `CreateNewInstance`); nobody
  else. With no user at the console only the service is in it.
- **Console user** (`IConsoleSessionSource`, `WtsConsoleSessionSource`):
  `WTSGetActiveConsoleSessionId`, the session must be active, its user and
  domain names are looked up to a SID (`WTSQueryUserToken` would need
  `SeTcbPrivilege`). The server compares it every 5 s with the user its ACL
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

- The service has not been installed on a machine yet: `install-agent.ps1` and
  `uninstall-agent.ps1` were only run with `-WhatIf`.
- That the restricted service SID may write to the Application event log; if
  not, the service notes it once in `agent.log` and audit entries stay in the
  file.
- That the SCM, `sc sidtype restricted` and the image path behave as expected
  with the `current` junction (docs/13 6.4 "Not verified").
- The pipe checks as the real service account: that `NT SERVICE\ShadowAgent`
  can query the console session's user name, look it up and read an
  identification-level client token, and that the image lookup without a
  process handle works from that account (the tests run as the signed-in
  user).
