using System.Net.Sockets;
using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// The connection logic of docs/13 §1.3-1.4 under a manual clock and a scripted socket:
/// handshake, ping/pong, watchdog, backoff with jitter, refusal and replacement, goodbye.
/// </summary>
public sealed class AgentLinkTests : IAsyncDisposable
{
    internal const string TokenValue = "agent-token-0123456789abcdef0123456789";
    private static readonly Uri Endpoint = new("ws://192.0.2.10:8700/agent");
    private static readonly TimeSpan Watchdog = TimeSpan.FromSeconds(15);

    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly AgentLink _link;
    private readonly List<AgentLinkStatus> _statuses = [];
    private Task? _run;

    public AgentLinkTests()
    {
        _sockets = new FakeSocketFactory(_time);
        Assert.True(AgentToken.TryCreate(TokenValue, out var token, out _));
        // Jitter factor 0.5 + 0.5 * 0.5 = 0.75: waits 0.75, 1.5, 3, 6, 12, 22.5 s, none equal to
        // another timer the link arms (5 s send, 10 s connect, 15 s watchdog), so FireAsync is exact.
        _link = new AgentLink(
            new AgentLinkOptions { Endpoint = Endpoint, Token = token!, Version = "0.2.57" },
            _sockets, _time, () => 0.5, _log, _audit);
        _link.StatusChanged += s => { lock (_statuses) _statuses.Add(s); };
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(30));
        // Whatever the scenario, the token never reached a log line or an audit entry.
        Assert.DoesNotContain(_log.Lines, l => l.Contains(TokenValue, StringComparison.Ordinal));
        Assert.DoesNotContain(_audit.Entries, e => e.Message.Contains(TokenValue, StringComparison.Ordinal));
        Assert.DoesNotContain(TokenValue, _link.Status.ToString());
    }

    private void Start() => _run = Task.Run(() => _link.RunAsync(_stop.Token));

    private static string Welcome(string role = "prod", string? warnings = null) =>
        $$"""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"{{role}}"{{(warnings is null ? "" : $",\"warnings\":[\"{warnings}\"]")}}}""";

    /// <summary>Starts the link and completes the handshake on socket <paramref name="index"/>.</summary>
    private async Task<FakeSocket> ConnectAsync(int index = 0, string role = "prod", string? warnings = null)
    {
        if (_run is null) Start();
        await Wait.UntilAsync(() => _sockets.Count > index && !_sockets[index].Sent.IsEmpty, $"hello on socket {index}");
        var s = _sockets[index];
        s.PushText(Welcome(role, warnings));
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected, "connected");
        return s;
    }

    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement;

    [Fact]
    public async Task Hello_carries_protocol_token_version_no_capabilities_and_the_narrowest_state()
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        var s = _sockets[0];
        Assert.Equal(Endpoint, s.ConnectedTo);
        Assert.True(s.Sent.TryPeek(out var hello));
        var h = Json(hello!);
        Assert.Equal("agent_hello", h.GetProperty("type").GetString());
        Assert.Equal(1, h.GetProperty("agentProtocol").GetInt32());
        Assert.Equal(TokenValue, h.GetProperty("token").GetString());
        Assert.Equal("0.2.57", h.GetProperty("version").GetString());
        Assert.Equal(0, h.GetProperty("capabilities").GetArrayLength());
        var state = h.GetProperty("state");
        Assert.Equal("none", state.GetProperty("session").GetString());
        Assert.False(state.GetProperty("tray").GetBoolean());
        Assert.Equal(JsonValueKind.Null, state.GetProperty("pc").ValueKind);
        Assert.Equal(LinkPi.Connecting, _link.Status.Pi);
    }

    [Fact]
    public async Task Welcome_sets_connected_with_role_and_warnings_and_is_audited()
    {
        await ConnectAsync(warnings: "version_base");
        var st = _link.Status;
        Assert.Equal(LinkPi.Connected, st.Pi);
        Assert.Equal("prod", st.Role);
        Assert.Equal(["version_base"], st.Warnings);
        Assert.Equal("0.2.61", st.CoreVersion);
        Assert.Equal(new PipeLink(LinkPi.Connected, LinkTarget.Pi, ["version_base"]), st.ToPipeLink());
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Connected && e.Message.Contains("version_base"));
        Assert.Contains(_log.Lines, l => l.Contains("role prod") && l.Contains("version_base"));
    }

    [Fact]
    public async Task A_dev_core_is_target_dev()
    {
        await ConnectAsync(role: "dev");
        Assert.Equal(new PipeLink(LinkPi.Connected, LinkTarget.Dev), _link.Status.ToPipeLink());
    }

    [Fact]
    public async Task Ping_is_answered_with_the_same_n_and_rearms_the_watchdog()
    {
        var s = await ConnectAsync();
        for (var n = 1; n <= 3; n++)
        {
            _time.Advance(TimeSpan.FromSeconds(5));
            s.PushText($$"""{"type":"ping","n":{{n}}}""");
            var expected = $$"""{"type":"pong","n":{{n}}}""";
            await Wait.UntilAsync(() => s.Sent.Contains(expected), $"pong {n}");
        }
        // 15 s since the welcome have passed, but pings kept the channel up.
        await _time.WaitArmedAsync(Watchdog);
        Assert.Equal(LinkPi.Connected, _link.Status.Pi);
        Assert.False(s.Aborted);
    }

    [Fact]
    public async Task No_ping_for_15_s_closes_our_side_and_reconnects_with_backoff()
    {
        var s = await ConnectAsync();
        await _time.FireAsync(Watchdog);
        await Wait.UntilAsync(() => s.Aborted, "aborted");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Dropped && e.Message.Contains("no ping"));
        // First retry after 1 s x 0.75 jitter.
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        await Wait.UntilAsync(() => _sockets.Count == 2, "reconnect");
    }

    [Fact]
    public async Task A_stream_of_non_ping_frames_does_not_hold_off_the_watchdog()
    {
        var s = await ConnectAsync();
        // A frame is ready on every receive: the receive task is complete before each wait.
        s.Flood = """{"type":"core_status","version":"0.2.61"}""";
        s.PushText(s.Flood); // completes the receive already waiting; every later one is instant
        await Wait.UntilAsync(() => _log.Lines.Count(l => l.Contains("core_status")) > 50, "flood running");
        _time.Advance(Watchdog);
        await Wait.UntilAsync(() => s.Aborted, "aborted after 15 s without a ping");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Dropped && e.Message.Contains("no ping"));
    }

    [Fact]
    public async Task A_stream_of_non_ping_frames_does_not_hold_off_stop()
    {
        var s = await ConnectAsync();
        s.Flood = """{"type":"core_status","version":"0.2.61"}""";
        s.PushText(s.Flood); // completes the receive already waiting; every later one is instant
        await Wait.UntilAsync(() => _log.Lines.Count(l => l.Contains("core_status")) > 50, "flood running");
        _stop.Cancel();
        await _run!.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Contains("""{"type":"agent_bye","reason":"stopping"}""", s.Sent);
        Assert.True(s.Aborted);
        Assert.Equal(1, _sockets.Count);
    }

    [Fact]
    public async Task No_welcome_within_15_s_is_a_failed_attempt()
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        await _time.FireAsync(Watchdog);
        await Wait.UntilAsync(() => _sockets[0].Aborted, "aborted");
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        await Wait.UntilAsync(() => _sockets.Count == 2, "retry");
        Assert.Empty(_audit.Entries);
    }

    [Fact]
    public async Task Connect_failures_back_off_1_2_4_8_16_30_30_with_jitter()
    {
        for (var i = 0; i < 8; i++)
            _sockets.Enqueue(new FakeSocket { ConnectError = new SocketException((int)SocketError.ConnectionRefused) });
        Start();
        double[] expected = [1, 2, 4, 8, 16, 30, 30];
        for (var i = 0; i < expected.Length; i++)
        {
            await Wait.UntilAsync(() => _sockets.Count == i + 1, $"attempt {i + 1}");
            await _time.FireAsync(TimeSpan.FromSeconds(expected[i] * 0.75));
        }
        await Wait.UntilAsync(() => _sockets.Count == expected.Length + 1, "last attempt");
        var gaps = Enumerable.Range(1, expected.Length).Select(i => (_sockets[i].ConnectedAt - _sockets[i - 1].ConnectedAt).TotalSeconds);
        Assert.Equal(expected.Select(e => e * 0.75), gaps);
        Assert.Equal(LinkPi.Connecting, _link.Status.Pi);
        Assert.Empty(_audit.Entries);
    }

    [Fact]
    public async Task Backoff_counter_resets_only_after_60_s_connected()
    {
        _sockets.Enqueue(new FakeSocket { ConnectError = new SocketException((int)SocketError.ConnectionRefused) });
        _sockets.Enqueue(new FakeSocket { ConnectError = new SocketException((int)SocketError.ConnectionRefused) });
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1, "attempt 1");
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        await Wait.UntilAsync(() => _sockets.Count == 2, "attempt 2");
        await _time.FireAsync(TimeSpan.FromSeconds(1.5));
        // Third socket connects; a short session keeps the counter (next wait 4 s x 0.75).
        var s = await ConnectAsync(2);
        _time.Advance(TimeSpan.FromSeconds(10));
        s.PushClose(1006);
        await _time.FireAsync(TimeSpan.FromSeconds(3));
        // Fourth: stays up 60 s with pings, then drops: the counter starts from 1 s again.
        var s4 = await ConnectAsync(3);
        for (var n = 1; n <= 12; n++)
        {
            _time.Advance(TimeSpan.FromSeconds(5));
            s4.PushText($$"""{"type":"ping","n":{{n}}}""");
            var pong = $$"""{"type":"pong","n":{{n}}}""";
            await Wait.UntilAsync(() => s4.Sent.Contains(pong), $"pong {n}");
        }
        s4.PushClose(1001, "server shutting down");
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        await Wait.UntilAsync(() => _sockets.Count == 5, "attempt 5");
    }

    [Theory]
    [InlineData(4401)]
    [InlineData(4400)]
    public async Task Refusal_shows_rejected_and_retries_every_5_min_only(int code)
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        _sockets[0].PushText("""{"type":"error","code":"unauthorized","message":"invalid token"}""");
        _sockets[0].PushClose(code, "unauthorized");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Rejected, "rejected");
        Assert.Equal(new PipeLink(LinkPi.Rejected, LinkTarget.Pi), _link.Status.ToPipeLink());
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Rejected && e.Message.Contains(code.ToString()));
        Assert.Contains(_log.Lines, l => l.Contains("unauthorized invalid token"));

        // Not before 5 min; a network failure in between keeps the 5 min rhythm and the state.
        _sockets.Enqueue(new FakeSocket { ConnectError = new SocketException((int)SocketError.HostUnreachable) });
        await _time.WaitArmedAsync(TimeSpan.FromMinutes(5));
        _time.Advance(TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(1));
        await Task.Delay(20);
        Assert.Equal(1, _sockets.Count);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Wait.UntilAsync(() => _sockets.Count == 2, "retry after 5 min");
        await _time.WaitArmedAsync(TimeSpan.FromMinutes(5));
        Assert.Equal(LinkPi.Rejected, _link.Status.Pi);
        _time.Advance(TimeSpan.FromMinutes(5));
        // A later welcome clears the refusal.
        await ConnectAsync(2);
        Assert.Equal(LinkPi.Connected, _link.Status.Pi);
    }

    [Fact]
    public async Task A_4400_is_logged_as_a_protocol_mismatch()
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        _sockets[0].PushClose(4400, "unsupported agentProtocol; server speaks 2");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Rejected, "rejected");
        Assert.Contains(_log.Lines, l => l.StartsWith("Warning:") && l.Contains("4400") &&
            l.Contains("does not speak agentProtocol 1") && l.Contains("every 5 min"));
    }

    [Fact]
    public async Task A_welcome_with_another_agentProtocol_is_a_refusal_with_the_5_min_retry()
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        var s = _sockets[0];
        s.PushText("""{"type":"agent_welcome","agentProtocol":2,"version":"0.3.1","role":"prod"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Rejected, "rejected");
        Assert.Contains(s.Closes, c => c.Code == 1002);
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Rejected && e.Message.Contains("agentProtocol 2"));
        Assert.Contains(_log.Lines, l => l.StartsWith("Warning:") && l.Contains("agentProtocol 2, this agent 1"));
        Assert.DoesNotContain(_statuses, st => st.Pi == LinkPi.Connected);

        // No hot loop: nothing before 5 min, then one attempt.
        await _time.WaitArmedAsync(TimeSpan.FromMinutes(5));
        _time.Advance(TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(1));
        await Task.Delay(20);
        Assert.Equal(1, _sockets.Count);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Wait.UntilAsync(() => _sockets.Count == 2, "retry after 5 min");
    }

    [Fact]
    public async Task Version_base_is_a_warning_once_per_connection_and_never_a_refusal()
    {
        static bool IsVersionWarning(string l) => l.StartsWith("Warning:") && l.Contains("differ in X.Y (version_base)");

        var s = await ConnectAsync(warnings: AgentLink.VersionBaseWarning);
        Assert.Single(_log.Lines, IsVersionWarning);
        Assert.Contains(_log.Lines, l => IsVersionWarning(l) && l.Contains("Core 0.2.61") && l.Contains("agent 0.2.57"));

        // Pings and a repeated welcome on the same session do not warn again.
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => s.Sent.Contains("""{"type":"pong","n":1}"""), "pong");
        s.PushText(Welcome(warnings: AgentLink.VersionBaseWarning));
        s.PushText("""{"type":"ping","n":2}""");
        await Wait.UntilAsync(() => s.Sent.Contains("""{"type":"pong","n":2}"""), "pong 2");
        Assert.Single(_log.Lines, IsVersionWarning);
        Assert.Equal(LinkPi.Connected, _link.Status.Pi);

        // A new connection warns again; a welcome without the warning does not.
        s.PushClose(1001, "server restarting");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        var s2 = await ConnectAsync(1, warnings: AgentLink.VersionBaseWarning);
        Assert.Equal(2, _log.Lines.Count(IsVersionWarning));
        s2.PushClose(1001, "server restarting");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting again");
        await _time.FireAsync(TimeSpan.FromSeconds(1.5));
        await ConnectAsync(2);
        Assert.Equal(2, _log.Lines.Count(IsVersionWarning));
    }

    [Fact]
    public async Task Replaced_waits_5_min_and_shows_connecting()
    {
        var s = await ConnectAsync();
        s.PushClose(4409, "replaced");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Dropped && e.Message.Contains("4409"));
        await _time.WaitArmedAsync(TimeSpan.FromMinutes(5));
        Assert.Equal(1, _sockets.Count);
        _time.Advance(TimeSpan.FromMinutes(5));
        await Wait.UntilAsync(() => _sockets.Count == 2, "retry");
    }

    [Fact]
    public async Task Stop_while_connected_sends_bye_stopping_then_closes()
    {
        var s = await ConnectAsync();
        _stop.Cancel();
        await _run!.WaitAsync(TimeSpan.FromSeconds(30));
        var sent = s.Sent.ToArray();
        Assert.Equal("""{"type":"agent_bye","reason":"stopping"}""", sent[^1]);
        Assert.Contains((1000, "bye"), s.Closes);
        Assert.True(s.Aborted);
        Assert.Equal(1, _sockets.Count);
    }

    [Fact]
    public async Task Stop_before_welcome_sends_no_bye()
    {
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        _stop.Cancel();
        await _run!.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.DoesNotContain(_sockets[0].Sent, f => f.Contains("agent_bye"));
    }

    [Fact]
    public async Task Stop_during_backoff_ends_at_once()
    {
        _sockets.Enqueue(new FakeSocket { ConnectError = new SocketException((int)SocketError.ConnectionRefused) });
        Start();
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(0.75));
        _stop.Cancel();
        await _run!.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(1, _sockets.Count);
    }

    [Fact]
    public async Task Binary_frame_is_a_protocol_error_close_1003()
    {
        var s = await ConnectAsync();
        s.Push(new AgentReceive(AgentReceiveKind.Binary));
        await Wait.UntilAsync(() => s.Closes.Contains((1003, "binary frame")), "close 1003");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
    }

    [Fact]
    public async Task Oversized_frame_closes_1009()
    {
        var s = await ConnectAsync();
        s.Push(new AgentReceive(AgentReceiveKind.TooLarge));
        await Wait.UntilAsync(() => s.Closes.Contains((1009, "frame too large")), "close 1009");
    }

    [Fact]
    public async Task Core_status_of_the_welcomed_session_is_announced_and_one_before_the_welcome_is_dropped()
    {
        var got = new List<PipeCoreStatus>();
        _link.CoreStatusReceived += c => { lock (got) got.Add(c); };
        Start();
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        var s = _sockets[0];
        s.PushText(AgentFramesTests.CoreStatusJson);
        s.PushText(Welcome());
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected, "connected");
        Assert.Contains(_log.Lines, l => l.Contains("core_status before agent_welcome dropped"));
        s.PushText(AgentFramesTests.CoreStatusJson.Replace("\"dev\":2", "\"dev\":5"));
        s.PushText("""{"type":"core_status","version":"0.2.61"}""");
        s.PushText("""{"type":"ping","n":3}""");
        await Wait.UntilAsync(() => s.Sent.Contains("""{"type":"pong","n":3}"""), "pong 3");
        lock (got) Assert.Equal([5], got.Select(c => c.Inbox.Dev));
        Assert.Contains(_log.Lines, l => l.Contains("unreadable frame from the Core dropped: core_status:"));
        Assert.Equal(LinkPi.Connected, _link.Status.Pi);
    }

    [Fact]
    public async Task Unknown_and_unreadable_frames_are_ignored()
    {
        var s = await ConnectAsync();
        s.PushText("""{"type":"core_status","version":"0.2.61"}""");
        s.PushText("not json");
        s.PushText("""{"type":"ping","n":"x"}""");
        s.PushText("""{"type":"ping","n":7}""");
        await Wait.UntilAsync(() => s.Sent.Contains("""{"type":"pong","n":7}"""), "pong 7");
        Assert.Equal(LinkPi.Connected, _link.Status.Pi);
        Assert.Contains(_log.Lines, l => l.Contains("not valid JSON"));
    }

    [Fact]
    public async Task Http_refusal_of_the_upgrade_is_a_normal_retry()
    {
        _sockets.Enqueue(new FakeSocket { ConnectError = new AgentConnectRefusedException(403) });
        Start();
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        await Wait.UntilAsync(() => _sockets.Count == 2, "retry");
        Assert.Contains(_log.Lines, l => l.Contains("HTTP 403"));
        Assert.NotEqual(LinkPi.Rejected, _link.Status.Pi);
    }

    [Fact]
    public async Task Status_changes_are_announced_once_each()
    {
        var s = await ConnectAsync();
        s.PushClose(1006);
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting");
        lock (_statuses)
            Assert.Equal([LinkPi.Connected, LinkPi.Connecting], _statuses.Select(x => x.Pi));
    }
}
