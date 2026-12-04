# Shadow Assistant PC agent service

`ShadowAgent.exe` (C#, .NET 10, Windows service) is the PC side of the agent
channel to the Core on the Pi ([docs/13](../../../docs/13-pi-core-and-agents.md)
section 1, section 8). Install and remove it with `..\install-agent.ps1` and
`..\uninstall-agent.ps1`; steps in
[docs/05 section 8](../../../docs/05-deploy.md#8-pc-agent-service-in-progress).

State: T14.1 and T14.2 (connection only). No power commands, no session
watching, no pipe server, no mirror yet (T14.3-T14.9).

## Layout

| Path | What |
| --- | --- |
| `ShadowAgent.slnx`, `Directory.Build.props` | Solution; one version for every project, read from the repo-root `VERSION` at build time (`-p:ShadowVersion=X.Y.<n>` for a release build) |
| `src/Shadow.Pipe/` | Class library, `net10.0`, no WinForms / ASP.NET / Windows-only API: the tray <-> service pipe contract of docs/13 3.1-3.2 (message records, 4-byte little-endian framing with the 8 MiB limit, fixed-schema serialisation). The tray can take it later by `ProjectReference`. No pipe server here (T14.5) |
| `src/ShadowAgent/` | The service: configuration and DPAPI token (`AgentConfig.cs`), agent channel frames (`AgentFrames.cs`), the connection loop (`AgentLink.cs`), reconnect timing (`ReconnectPolicy.cs`), rotating file log and event-log audit (`Logging.cs`, `RotatingLog.cs`), host (`Program.cs`, `AgentWorker.cs`) |
| `tests/ShadowAgent.Tests/` | xUnit: pipe framing and messages, agent frames, configuration, the connection loop under a manual clock and a scripted socket, and an integration test against the real Core |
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

## Not verified

- The service has not been installed on a machine yet: `install-agent.ps1` and
  `uninstall-agent.ps1` were only run with `-WhatIf`.
- That the restricted service SID may write to the Application event log; if
  not, the service notes it once in `agent.log` and audit entries stay in the
  file.
- That the SCM, `sc sidtype restricted` and the image path behave as expected
  with the `current` junction (docs/13 6.4 "Not verified").
