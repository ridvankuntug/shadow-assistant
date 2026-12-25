using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;
using System.Threading.Channels;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// A tray stand-in on a real named pipe: <see cref="PipeClient"/> (with a fake server check)
/// plus the <c>Shadow.Pipe</c> framing, as the real tray will use them (T16). Collects every
/// message the service sends.
/// </summary>
internal sealed class FakeTray : IAsyncDisposable
{
    private readonly Channel<PipeMessage?> _inbox = Channel.CreateUnbounded<PipeMessage?>();
    private readonly List<PipeMessage> _all = [];
    private readonly Task _reading;

    public NamedPipeClientStream Pipe { get; }
    public PipeFrameWriter Writer { get; }
    public bool Ended { get; private set; }

    /// <summary>Called in the read loop with every message the service sent (a tray answering, e.g. the mirror).</summary>
    public Func<FakeTray, PipeMessage, Task>? OnMessage { get; set; }

    private FakeTray(NamedPipeClientStream pipe)
    {
        Pipe = pipe;
        Writer = new PipeFrameWriter(pipe);
        _reading = ReadAsync(new PipeFrameReader(pipe));
    }

    public IReadOnlyList<PipeMessage> All { get { lock (_all) return _all.ToArray(); } }

    public static async Task<FakeTray> ConnectAsync(string pipeName, int protocol = PipeProtocol.Version, Func<FakeTray, PipeMessage, Task>? onMessage = null)
    {
        var pipe = await PipeClient.ConnectAsync(new FakeServerCheck(null), TimeSpan.FromSeconds(5), default, pipeName);
        var tray = new FakeTray(pipe) { OnMessage = onMessage };
        await tray.Writer.WriteAsync(new PipeHello(protocol, "0.2.57"));
        return tray;
    }

    private async Task ReadAsync(PipeFrameReader reader)
    {
        try
        {
            while (true)
            {
                var frame = await reader.ReadAsync();
                if (frame.MustClose) break;
                var parsed = PipeSerializer.Parse(frame.Payload!, PipeSender.Service);
                if (parsed.Message is null) throw new InvalidOperationException($"service sent {parsed.Kind}: {parsed.Reason}");
                lock (_all) _all.Add(parsed.Message);
                _inbox.Writer.TryWrite(parsed.Message);
                if (OnMessage is { } handler) await handler(this, parsed.Message);
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        Ended = true;
        _inbox.Writer.TryWrite(null);
    }

    /// <summary>The next message of type <typeparamref name="T"/> (others are skipped, still in <see cref="All"/>).</summary>
    public async Task<T> NextAsync<T>(int timeoutMs = 30_000) where T : PipeMessage
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        while (true)
        {
            var m = await _inbox.Reader.ReadAsync(cts.Token);
            if (m is null) throw new IOException($"pipe ended while waiting for {typeof(T).Name}");
            if (m is T t) return t;
        }
    }

    /// <summary>Waits until the service closed the pipe.</summary>
    public Task EndedAsync() => _reading.WaitAsync(TimeSpan.FromSeconds(30));

    public Task SendAsync(PipeMessage m) => Writer.WriteAsync(m);

    public async ValueTask DisposeAsync()
    {
        await Pipe.DisposeAsync();
        try { await _reading.WaitAsync(TimeSpan.FromSeconds(30)); } catch (Exception) { }
    }
}

/// <summary>
/// The whole service body (<see cref="AgentWorker"/> with its PC parts) between a scripted
/// Core socket and a fake tray on a real pipe: docs/13 §1.6 reports, §1.7 command routing,
/// §3.1-3.2 pipe messages, session changes. The power calls are a fake; the clock is manual.
/// </summary>
public sealed class TrayIntegrationTests : IAsyncDisposable
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier SystemSid = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly int MySession = PipeNative.SessionOfProcess(Environment.ProcessId)!.Value;
    private static readonly ConsoleSession MyConsole = new(MySession, Me);

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-tests-" + Guid.NewGuid().ToString("N"));
    private readonly string _pipeName = "ShadowAssistant.Test." + Guid.NewGuid().ToString("N");
    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly FakeConsole _console = new(MyConsole);
    private readonly FakePower _power = new();
    private readonly SessionEvents _events = new();
    private readonly PipeServer _pipe;
    private readonly AgentWorker _worker;
    private readonly List<FakeTray> _trays = [];

    public TrayIntegrationTests()
    {
        var paths = new AgentPaths(_dir);
        Directory.CreateDirectory(paths.AgentDir);
        File.WriteAllText(paths.SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700}}""");
        File.WriteAllBytes(paths.TokenFile, AgentConfigLoader.ProtectToken(AgentLinkTests.TokenValue));
        _sockets = new FakeSocketFactory(_time);
        _pipe = new PipeServer(
            new PipeServerOptions { PipeName = _pipeName, ServiceSid = SystemSid, ConsolePoll = TimeSpan.FromMinutes(10), CreateRetry = TimeSpan.FromMilliseconds(100) },
            _console, new PipePeerInspector(), new FakeImageCheck(true), TimeProvider.System, _log, _audit);
        _worker = new AgentWorker(paths, _time, _sockets, _audit, _log,
            new AgentPcParts(_console, _power, _events, _pipe, new TrayHubOptions { Version = "0.2.61" }));
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var t in _trays) await t.DisposeAsync();
        await _worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
        _worker.Dispose();
        try { Directory.Delete(_dir, recursive: true); }
        catch (IOException) { }
        Assert.DoesNotContain(_log.Lines, l => l.Contains(AgentLinkTests.TokenValue, StringComparison.Ordinal));
        if (!_powerExpected) Assert.Empty(_power.Calls);
    }

    private bool _powerExpected;

    /// <summary>Starts the service body and completes the Core handshake.</summary>
    private async Task<FakeSocket> StartAsync()
    {
        var listening = new TaskCompletionSource();
        _pipe.Listening += _ => listening.TrySetResult();
        await _worker.StartAsync(CancellationToken.None);
        await listening.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        var s = _sockets[0];
        s.PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""");
        await Wait.UntilAsync(() => _worker.Link?.Status.Pi == LinkPi.Connected, "connected");
        return s;
    }

    private async Task<FakeTray> AttachAsync(int protocol = PipeProtocol.Version)
    {
        var tray = await FakeTray.ConnectAsync(_pipeName, protocol);
        _trays.Add(tray);
        return tray;
    }

    private static List<JsonElement> Frames(FakeSocket s, string type) =>
        s.Sent.Select(t => JsonDocument.Parse(t).RootElement).Where(e => e.GetProperty("type").GetString() == type).ToList();

    private static Task WaitFrameAsync(FakeSocket s, string type, Func<JsonElement, bool> match, string what) =>
        Wait.UntilAsync(() => Frames(s, type).Any(match), what);

    private static bool IsState(JsonElement e, string session, bool tray, bool? locked = null) =>
        e.GetProperty("session").GetString() == session && e.GetProperty("tray").GetBoolean() == tray &&
        (locked is null ? true : e.GetProperty("pc").ValueKind == JsonValueKind.Object && e.GetProperty("pc").GetProperty("locked").GetBoolean() == locked);

    [Fact]
    public async Task Tray_handshake_link_and_tray_state_reach_the_Core_as_agent_state()
    {
        var s = await StartAsync();
        var hello = Frames(s, "agent_hello").Single();
        Assert.Equal(["power", "voice"], hello.GetProperty("capabilities").EnumerateArray().Select(c => c.GetString()));
        Assert.True(IsState(hello.GetProperty("state"), "active", false));

        var tray = await AttachAsync();
        var welcome = await tray.NextAsync<PipeWelcome>();
        Assert.Equal(new PipeWelcome(1, "0.2.61"), welcome);
        Assert.Equal(new PipeLink(LinkPi.Connected, LinkTarget.Pi), await tray.NextAsync<PipeLink>());
        Assert.IsType<PipeWelcome>(tray.All[0]); // welcome first
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", true) && e.GetProperty("pc").ValueKind == JsonValueKind.Null, "tray:true, pc:null");

        await tray.SendAsync(new PipeTrayState(new PcDesktopState(true, false, true)));
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", true, locked: true) && e.GetProperty("pc").GetProperty("gameMode").GetBoolean(), "pc from tray_state");

        // Unknown messages are logged and dropped; the connection stays. A development switch
        // without a development Core in agent.json is refused without asking the Pi.
        await tray.Writer.WriteAsync(System.Text.Encoding.UTF8.GetBytes("""{"type":"tray_teleport"}"""));
        await tray.SendAsync(new PipeDevSwitch(true));
        Assert.Equal(new PipeDevSwitchResult(true, false, "not_configured"), await tray.NextAsync<PipeDevSwitchResult>());
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("unknown type tray_teleport")), "dropped");
        Assert.Empty(Frames(s, "agent_mode"));
        Assert.NotNull(_worker.Tray!.Tray);

        // The tray leaves: tray false, pc null.
        await tray.DisposeAsync();
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", false) && e.GetProperty("pc").ValueKind == JsonValueKind.Null && Frames(s, "agent_state").Count >= 3, "tray left");
    }

    [Fact]
    public async Task Game_mode_of_the_tray_closes_the_speech_services_the_service_runs()
    {
        var speech = new SpeechHostPaths(Path.Combine(_dir, "installed"));
        Directory.CreateDirectory(speech.SpeechDir);
        File.WriteAllText(speech.SettingsFile, """{"enabled":true}""");
        var launcher = new SpeechHostTests.FakeLauncher();
        var host = new SpeechHost(speech, launcher, new SpeechHostTests.FakeMachine(), Path.Combine(_dir, "logs"), _time, _log);
        using var worker = new AgentWorker(new AgentPaths(_dir), _time, _sockets, _audit, _log,
            new AgentPcParts(_console, _power, _events, _pipe, new TrayHubOptions { Version = "0.2.61" }), host);
        var listening = new TaskCompletionSource();
        _pipe.Listening += _ => listening.TrySetResult();
        await worker.StartAsync(CancellationToken.None);
        await listening.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await _time.WaitArmedAsync(SpeechPause.StartWait); // someone is signed in: the tray is asked first
        Assert.Empty(launcher.All);

        var tray = await AttachAsync();
        await tray.SendAsync(new PipeTrayState(new PcDesktopState(false, false, false)));
        await launcher.StartedAsync(2);
        await tray.SendAsync(new PipeTrayState(new PcDesktopState(false, true, true)));
        await Wait.UntilAsync(() => launcher.All.All(p => p.Disposed), "both closed");
        await tray.SendAsync(new PipeTrayState(new PcDesktopState(false, false, false)));
        await launcher.StartedAsync(4);

        await worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.All(launcher.All, p => Assert.True(p.Disposed));
    }

    [Fact]
    public async Task Game_mode_control_of_a_new_tray_reaches_the_Core_and_an_old_tray_has_none()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.SendAsync(new PipeTrayState(new PcDesktopState(true, false, false)));
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", true, locked: true), "old tray");
        Assert.All(Frames(s, "agent_state").Where(e => e.GetProperty("pc").ValueKind == JsonValueKind.Object),
            e => Assert.False(e.GetProperty("pc").TryGetProperty("gameModeControl", out _)));

        await tray.SendAsync(new PipeTrayState(new PcDesktopState(true, false, false, GameModeControl: true)));
        await WaitFrameAsync(s, "agent_state",
            e => IsState(e, "active", true, locked: true) && e.GetProperty("pc").TryGetProperty("gameModeControl", out var c) && c.GetBoolean(), "new tray");
    }

    [Fact]
    public async Task Link_changes_are_sent_to_the_tray()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        Assert.Equal(LinkPi.Connected, (await tray.NextAsync<PipeLink>()).Pi);
        s.PushClose(1006);
        Assert.Equal(new PipeLink(LinkPi.Connecting, LinkTarget.Pi), await tray.NextAsync<PipeLink>());
    }

    [Fact]
    public async Task Core_status_reaches_the_tray_at_attach_and_on_change_and_turns_stale_while_the_channel_is_down()
    {
        var s = await StartAsync();
        // Before the first core_status the tray gets none.
        var early = await AttachAsync();
        Assert.Equal(LinkPi.Connected, (await early.NextAsync<PipeLink>()).Pi);
        s.PushText(AgentFramesTests.CoreStatusJson);
        var first = await early.NextAsync<PipeCoreStatus>();
        Assert.False(first.Stale);
        Assert.Equal(new CoreInbox(2, 1, false, 0), first.Inbox);
        Assert.Equal(["home-assistant", "whisper-svc", "tts-svc"], first.Services.Select(x => x.Name));
        await early.DisposeAsync();
        await Wait.UntilAsync(() => _worker.Tray!.Tray is null, "tray left");

        // A tray that attaches later gets the kept frame right after its link.
        var tray = await AttachAsync();
        Assert.Equal(LinkPi.Connected, (await tray.NextAsync<PipeLink>()).Pi);
        Assert.Equal(first, await tray.NextAsync<PipeCoreStatus>());
        var welcomeAt = tray.All.ToList().FindIndex(m => m is PipeLink);
        Assert.True(welcomeAt >= 0 && tray.All.ToList().FindIndex(m => m is PipeCoreStatus) > welcomeAt, "link before core_status");

        // A change goes out; the same frame again does not.
        s.PushText(AgentFramesTests.CoreStatusJson.Replace("\"pc\":0", "\"pc\":4"));
        Assert.Equal(4, (await tray.NextAsync<PipeCoreStatus>()).Inbox.Pc);
        s.PushText(AgentFramesTests.CoreStatusJson.Replace("\"pc\":0", "\"pc\":4"));
        s.PushText("""{"type":"ping","n":9}""");
        await Wait.UntilAsync(() => s.Sent.Contains("""{"type":"pong","n":9}"""), "pong 9");

        // The channel drops: the link, then the last counts marked stale (not reset).
        s.PushClose(1006);
        Assert.Equal(LinkPi.Connecting, (await tray.NextAsync<PipeLink>()).Pi);
        var stale = await tray.NextAsync<PipeCoreStatus>();
        Assert.True(stale.Stale);
        Assert.Equal(new CoreInbox(2, 1, false, 4), stale.Inbox);
        Assert.Equal(_worker.Tray!.CoreStatus, stale);
        Assert.Equal(3, tray.All.Count(m => m is PipeCoreStatus));
    }

    [Fact]
    public async Task A_different_pipeProtocol_is_closed_without_a_welcome()
    {
        await StartAsync();
        var tray = await AttachAsync(protocol: 2);
        await tray.EndedAsync();
        Assert.Empty(tray.All);
        Assert.Contains(_log.Lines, l => l.Contains("pipeProtocol 2"));
        Assert.Null(_worker.Tray!.Tray);
    }

    [Fact]
    public async Task A_desktop_command_goes_to_the_tray_and_its_answer_back_to_the_Core()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_volume","params":{"op":"set","percent":30},"junk":"x"}""");
        var req = await tray.NextAsync<PipePcRequest>();
        Assert.Equal("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_volume","params":{"op":"set","percent":30}}""", PipeSerializer.SerializeToString(req));
        using var data = JsonDocument.Parse("""{"level":30}""");
        await tray.SendAsync(new PipePcResponse("r-1", true, "done", data.RootElement.Clone()));
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":true,"code":"done","data":{"level":30}}""", "answer");

        // pc_lock goes to the tray too while one is attached.
        s.PushText("""{"type":"pc_request","requestId":"r-2","op":"run","action":"pc_lock"}""");
        Assert.Equal("pc_lock", (await tray.NextAsync<PipePcRequest>()).Action);
        await tray.SendAsync(new PipePcResponse("r-2", true, "done"));
        await WaitFrameAsync(s, "pc_response", e => e.GetProperty("requestId").GetString() == "r-2", "lock answer");

        // A repeat runs nothing: the tray gets no second request, the Core the first answer.
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_volume","params":{"op":"mute"}}""");
        await Wait.UntilAsync(() => Frames(s, "pc_response").Count(e => e.GetProperty("requestId").GetString() == "r-1") == 2, "repeat answered");
        Assert.Equal(2, tray.All.OfType<PipePcRequest>().Count());
    }

    [Fact]
    public async Task A_media_command_goes_to_the_tray_and_no_media_comes_back_unchanged()
    {
        // docs/11 T77: pc_media is a desktop action; the tray's new no_media code passes through the service.
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_media","params":{"op":"pause"}}""");
        var req = await tray.NextAsync<PipePcRequest>();
        Assert.Equal("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_media","params":{"op":"pause"}}""", PipeSerializer.SerializeToString(req));
        await tray.SendAsync(new PipePcResponse("r-1", false, "no_media"));
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":false,"code":"no_media"}""", "no_media answer");
    }

    [Fact]
    public async Task A_tray_that_does_not_answer_in_9_s_gives_failed_and_a_late_answer_is_dropped()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"apps"}""");
        await tray.NextAsync<PipePcRequest>();
        await _time.FireAsync(TimeSpan.FromSeconds(9));
        await WaitFrameAsync(s, "pc_response", e => e.GetProperty("code").GetString() == "failed", "failed after 9 s");
        await tray.SendAsync(new PipePcResponse("r-1", true, "done"));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("r-1, which is not open")), "late answer dropped");
        Assert.Single(Frames(s, "pc_response"));
    }

    [Fact]
    public async Task Focus_and_the_window_data_pass_through_the_service()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_focus_app","target":"steam"}""");
        var asked = await tray.NextAsync<PipePcRequest>();
        Assert.Equal(("pc_focus_app", "steam"), (asked.Action, asked.Target));
        using var data = JsonDocument.Parse("""{"window":"behind"}""");
        await tray.SendAsync(new PipePcResponse("r-1", false, "failed", data.RootElement.Clone()));
        await WaitFrameAsync(s, "pc_response",
            e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":false,"code":"failed","data":{"window":"behind"}}""", "window data");
    }

    [Fact]
    public async Task A_game_mode_command_waits_longer_than_9_s_for_docker()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_game_mode_on"}""");
        Assert.Equal("pc_game_mode_on", (await tray.NextAsync<PipePcRequest>()).Action);
        await _time.WaitArmedAsync(new TrayHubOptions { Version = "x" }.SlowTrayWait);
        _time.Advance(TimeSpan.FromSeconds(10));
        using var data = JsonDocument.Parse("""{"reason":"docker_failed","exitCode":1}""");
        await tray.SendAsync(new PipePcResponse("r-1", false, "failed", data.RootElement.Clone()));
        await WaitFrameAsync(s, "pc_response",
            e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":false,"code":"failed","data":{"reason":"docker_failed","exitCode":1}}""", "late docker answer");
    }

    [Fact]
    public async Task A_tray_that_leaves_with_an_open_command_fails_it_at_once()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam"}""");
        await tray.NextAsync<PipePcRequest>();
        await tray.DisposeAsync();
        await WaitFrameAsync(s, "pc_response", e => e.GetProperty("code").GetString() == "failed", "failed on detach");
    }

    [Fact]
    public async Task Without_a_tray_desktop_is_no_session_and_lock_already_locked_only_with_nobody_at_the_console()
    {
        var s = await StartAsync();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam"}""");
        s.PushText("""{"type":"pc_request","requestId":"r-2","op":"run","action":"pc_lock"}""");
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":false,"code":"no_session"}""", "no_session");
        // A user is signed in at the console but no tray runs: the lock did not happen (T14.5a).
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-2","ok":false,"code":"no_session"}""", "lock no_session");
        _console.Session = null; // nobody signed in: the console is already at the lock / sign-in screen
        s.PushText("""{"type":"pc_request","requestId":"r-3","op":"run","action":"pc_lock"}""");
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-3","ok":true,"code":"already_locked"}""", "already_locked");
    }

    [Fact]
    public async Task A_power_command_answers_done_says_goodbye_and_runs_the_fake_call_with_or_without_a_tray()
    {
        _powerExpected = true;
        var s = await StartAsync();
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_sleep"}""");
        await WaitFrameAsync(s, "pc_response", e => e.GetRawText() == """{"type":"pc_response","requestId":"r-1","ok":true,"code":"done"}""", "done");
        Assert.Empty(_power.Calls);
        await _time.FireAsync(PowerController.StartDelay);
        await _worker.Power!.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([PowerAction.Sleep], _power.Calls);
        var sent = s.Sent.ToArray();
        var response = Array.FindIndex(sent, t => t.Contains("\"pc_response\""));
        var bye = Array.FindIndex(sent, t => t == """{"type":"agent_bye","reason":"sleep"}""");
        Assert.True(response >= 0 && bye > response, "pc_response before agent_bye");
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.PowerAction);
    }

    [Fact]
    public async Task A_session_change_closes_the_old_users_tray_and_reports_no_session()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", true), "tray attached");

        _console.Session = null; // sign-out
        _events.Raise(new SessionChange(6, MySession));
        await tray.EndedAsync();
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "none", false), "session none");
        Assert.Contains(_log.Lines, l => l.Contains("session notification: logoff"));

        // A command now: no tray, no session.
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam"}""");
        await WaitFrameAsync(s, "pc_response", e => e.GetProperty("code").GetString() == "no_session", "no_session");
    }

    [Fact]
    public async Task A_lock_notification_keeps_the_tray()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await WaitFrameAsync(s, "agent_state", e => IsState(e, "active", true), "tray attached");
        _events.Raise(new SessionChange(7, MySession));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("session notification: lock")), "lock seen");
        await Task.Delay(100);
        Assert.False(tray.Ended);
        Assert.NotNull(_worker.Tray!.Tray);
    }

    [Fact]
    public async Task A_command_never_reaches_a_tray_whose_user_left_the_console_before_any_notification()
    {
        var s = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        // Another user at the console, no notification yet (and the server's poll is 10 min).
        _console.Session = new ConsoleSession(MySession + 100, SystemSid);
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam"}""");
        await WaitFrameAsync(s, "pc_response", e => e.GetProperty("code").GetString() == "no_session", "no_session");
        Assert.Empty(tray.All.OfType<PipePcRequest>());
        await tray.EndedAsync(); // and the pipe server dropped it
        Assert.Empty(tray.All.OfType<PipePcRequest>());
    }
    /// <summary>agent.json with a development Core on loopback (read when the worker starts).</summary>
    private void WithDevCore() =>
        File.WriteAllText(new AgentPaths(_dir).SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700},"dev":{"port":8710}}""");

    /// <summary>Tray attached, switch turned on, Pi acked, development Core welcomed: returns the tray and the development socket.</summary>
    private async Task<(FakeTray Tray, FakeSocket Dev)> SwitchOnAsync(FakeSocket pi)
    {
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await WaitFrameAsync(pi, "agent_state", e => IsState(e, "active", true), "tray attached");

        await tray.SendAsync(new PipeDevSwitch(true));
        await WaitFrameAsync(pi, "agent_mode", e => e.GetProperty("mode").GetString() == "dev", "agent_mode");
        Assert.Empty(tray.All.OfType<PipeDevSwitchResult>()); // nothing before the Pi answers
        var id = Frames(pi, "agent_mode").Single().GetProperty("requestId").GetString();
        pi.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");
        Assert.Equal(new PipeDevSwitchResult(true, true), await tray.NextAsync<PipeDevSwitchResult>());

        await Wait.UntilAsync(() => pi.Closes.Contains((4000, "dev_mode")), "Pi closed with 4000");
        await Wait.UntilAsync(() => _sockets.Count == 2 && !_sockets[1].Sent.IsEmpty, "hello to the development Core");
        var dev = _sockets[1];
        Assert.Equal(new Uri("ws://127.0.0.1:8710/agent"), dev.ConnectedTo);
        dev.PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"dev"}""");
        await Wait.UntilAsync(() => tray.All.Contains(new PipeLink(LinkPi.Connected, LinkTarget.Dev)), "tray sees the development link");
        return (tray, dev);
    }

    [Fact]
    public async Task Dev_switch_asks_the_Pi_first_switches_after_the_ack_and_returns_when_the_tray_leaves()
    {
        WithDevCore();
        var pi = await StartAsync();
        var (tray, dev) = await SwitchOnAsync(pi);

        await tray.DisposeAsync();
        await Wait.UntilAsync(() => dev.Closes.Contains((1000, "back_to_pi")), "development session closed");
        await Wait.UntilAsync(() => _sockets.Count == 3 && !_sockets[2].Sent.IsEmpty, "hello to the Pi");
        Assert.Equal(new Uri("ws://192.0.2.10:8700/agent"), _sockets[2].ConnectedTo);
        Assert.True(IsState(Frames(_sockets[2], "agent_hello").Single().GetProperty("state"), "active", false));
        Assert.False(_worker.Link!.DevMode);
    }

    [Fact]
    public async Task An_unreachable_development_Core_sends_the_tray_back_to_the_Pi_with_dev_unreachable()
    {
        WithDevCore();
        var pi = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await WaitFrameAsync(pi, "agent_state", e => IsState(e, "active", true), "tray attached");
        await tray.SendAsync(new PipeDevSwitch(true));
        await WaitFrameAsync(pi, "agent_mode", _ => true, "agent_mode");
        var id = Frames(pi, "agent_mode").Single().GetProperty("requestId").GetString();
        pi.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");
        Assert.Equal(new PipeDevSwitchResult(true, true), await tray.NextAsync<PipeDevSwitchResult>());
        await Wait.UntilAsync(() => _sockets.Count == 2 && !_sockets[1].Sent.IsEmpty, "hello to the development Core");

        _sockets[1].PushClose(4401); // the development Core refuses
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60));
        _time.Advance(TimeSpan.FromSeconds(60));
        Assert.Equal(new PipeDevSwitchResult(false, false, "dev_unreachable"), await tray.NextAsync<PipeDevSwitchResult>());
        await Wait.UntilAsync(() => _sockets.Count == 3 && !_sockets[2].Sent.IsEmpty, "hello to the Pi");
        Assert.Equal(new Uri("ws://192.0.2.10:8700/agent"), _sockets[2].ConnectedTo);
        await Wait.UntilAsync(() => tray.All.OfType<PipeLink>().LastOrDefault()?.Target == LinkTarget.Pi, "tray link back to pi");
    }

    [Fact]
    public async Task A_stale_unasked_dev_switch_result_is_dropped_at_sending_time()
    {
        WithDevCore();
        await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await Wait.UntilAsync(() => _worker.Tray?.Tray is not null, "tray attached");
        var checks = 0;
        _worker.Tray!.NotifyDevSwitch(new PipeDevSwitchResult(false, false, "dev_unreachable"), () => { Interlocked.Increment(ref checks); return false; });
        await tray.SendAsync(new PipeDevSwitch(false));
        Assert.Equal(new PipeDevSwitchResult(false, true), await tray.NextAsync<PipeDevSwitchResult>());
        Assert.Equal(1, checks);
        Assert.DoesNotContain(tray.All.OfType<PipeDevSwitchResult>(), r => r.Code == "dev_unreachable");
    }

    [Fact]
    public async Task Dev_switch_on_then_off_back_to_back_is_applied_in_order()
    {
        WithDevCore();
        var pi = await StartAsync();
        var tray = await AttachAsync();
        await tray.NextAsync<PipeLink>();
        await WaitFrameAsync(pi, "agent_state", e => IsState(e, "active", true), "tray attached");

        await tray.SendAsync(new PipeDevSwitch(true));
        await tray.SendAsync(new PipeDevSwitch(false));
        await WaitFrameAsync(pi, "agent_mode", _ => true, "agent_mode");
        await Task.Delay(100); // real time: the "off" has arrived and must wait for the "on"
        Assert.Empty(tray.All.OfType<PipeDevSwitchResult>());
        var id = Frames(pi, "agent_mode").Single().GetProperty("requestId").GetString();
        pi.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");

        Assert.Equal(new PipeDevSwitchResult(true, true), await tray.NextAsync<PipeDevSwitchResult>());
        Assert.Equal(new PipeDevSwitchResult(false, true), await tray.NextAsync<PipeDevSwitchResult>());
        Assert.False(_worker.Link!.DevMode); // the last request wins
        await Wait.UntilAsync(() => _sockets.Count >= 2 && _sockets[^1].ConnectedTo == new Uri("ws://192.0.2.10:8700/agent") && !_sockets[^1].Sent.IsEmpty, "back on the Pi");
    }

    [Fact]
    public async Task Dev_switch_off_and_a_sign_out_both_return_to_the_Pi()
    {
        WithDevCore();
        var pi = await StartAsync();
        var (tray, dev) = await SwitchOnAsync(pi);

        await tray.SendAsync(new PipeDevSwitch(false));
        Assert.Equal(new PipeDevSwitchResult(false, true), await tray.NextAsync<PipeDevSwitchResult>());
        await Wait.UntilAsync(() => _sockets.Count == 3 && !_sockets[2].Sent.IsEmpty, "hello to the Pi");
        Assert.Equal(new Uri("ws://192.0.2.10:8700/agent"), _sockets[2].ConnectedTo);
        _sockets[2].PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""");
        await Wait.UntilAsync(() => tray.All.Count(m => m.Equals(new PipeLink(LinkPi.Connected, LinkTarget.Pi))) >= 2, "tray sees the Pi again");

        // On again, then the user signs out: back to the Pi without the tray asking.
        await tray.SendAsync(new PipeDevSwitch(true));
        await WaitFrameAsync(_sockets[2], "agent_mode", _ => true, "second agent_mode");
        var id = Frames(_sockets[2], "agent_mode").Single().GetProperty("requestId").GetString();
        _sockets[2].PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");
        await Wait.UntilAsync(() => tray.All.OfType<PipeDevSwitchResult>().Count() == 3, "result of the second switch-on");
        Assert.Equal(new PipeDevSwitchResult(true, true), tray.All.OfType<PipeDevSwitchResult>().Last());
        await Wait.UntilAsync(() => _sockets.Count == 4 && !_sockets[3].Sent.IsEmpty, "hello to the development Core");

        _console.Session = null;
        _events.Raise(new SessionChange(6, MySession));
        await Wait.UntilAsync(() => _sockets.Count == 5 && !_sockets[4].Sent.IsEmpty, "hello to the Pi after sign-out");
        Assert.Equal(new Uri("ws://192.0.2.10:8700/agent"), _sockets[4].ConnectedTo);
        // The sign-out drops the tray's pipe first, and the tray leaving may already start the
        // return before the session is read again: the hello then still says "active", and the
        // agent_state that follows it says "none" (docs/13 §1.6, every change is published). What
        // the Pi ends up with is "none" either way.
        await Wait.UntilAsync(() => LastReportedState(_sockets[4]) is { } last && IsState(last, "none", false), "Pi told the session ended");
    }

    /// <summary>The latest PC report on <paramref name="s"/>: the last agent_state, else the hello's state.</summary>
    private static JsonElement? LastReportedState(FakeSocket s)
    {
        JsonElement? last = null;
        foreach (var frame in s.Sent.Select(t => JsonDocument.Parse(t).RootElement))
        {
            var type = frame.GetProperty("type").GetString();
            if (type == "agent_hello") last = frame.GetProperty("state");
            else if (type == "agent_state") last = frame;
        }
        return last;
    }
}
