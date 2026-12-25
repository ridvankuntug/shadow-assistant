using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// The link's PC part (docs/13 §1.3 state and capabilities, §1.6 reports, §1.7 commands, §1.4
/// planned goodbye) under a manual clock and a scripted socket.
/// </summary>
public sealed class AgentLinkPcTests : IAsyncDisposable
{
    private static readonly Uri Endpoint = new("ws://192.0.2.10:8700/agent");
    private static readonly AgentStateReport Full = new("active", true, new PcDesktopState(false, false, false));

    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly AgentLink _link;
    private volatile AgentStateReport _state = AgentStateReport.NoSession;
    private Func<AgentInbound, CancellationToken, Task<PcReply>> _handler;
    private Task? _run;

    public AgentLinkPcTests()
    {
        _sockets = new FakeSocketFactory(_time);
        Assert.True(AgentToken.TryCreate(AgentLinkTests.TokenValue, out var token, out _));
        _handler = (f, _) => Task.FromResult(PcReply.Done(Id(f)));
        _link = new AgentLink(
            new AgentLinkOptions
            {
                Endpoint = Endpoint,
                Token = token!,
                Version = "0.2.57",
                Capabilities = () => _state.Tray ? ["power", "desktop"] : ["power"],
                State = () => _state,
                Requests = (f, ct) => _handler(f, ct),
            },
            _sockets, _time, () => 0.5, _log, _audit);
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.DoesNotContain(_log.Lines, l => l.Contains(AgentLinkTests.TokenValue, StringComparison.Ordinal));
    }

    private static string Id(AgentInbound f) => f switch
    {
        AgentInbound.PcRequest r => r.Command.RequestId,
        AgentInbound.PcRejected r => r.RequestId,
        _ => throw new InvalidOperationException(),
    };

    private async Task<FakeSocket> ConnectAsync(int index = 0)
    {
        _run ??= Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count > index && !_sockets[index].Sent.IsEmpty, $"hello on socket {index}");
        var s = _sockets[index];
        s.PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected, "connected");
        return s;
    }

    private static List<JsonElement> Frames(FakeSocket s, string type) =>
        s.Sent.Select(t => JsonDocument.Parse(t).RootElement).Where(e => e.GetProperty("type").GetString() == type).ToList();

    [Fact]
    public async Task Hello_carries_the_current_state_and_capabilities()
    {
        _state = Full;
        var s = await ConnectAsync();
        var hello = Frames(s, "agent_hello").Single();
        Assert.Equal(["power", "desktop"], hello.GetProperty("capabilities").EnumerateArray().Select(c => c.GetString()));
        var st = hello.GetProperty("state");
        Assert.Equal("active", st.GetProperty("session").GetString());
        Assert.True(st.GetProperty("tray").GetBoolean());
        Assert.False(st.GetProperty("pc").GetProperty("locked").GetBoolean());
    }

    [Fact]
    public async Task A_state_change_is_sent_at_once_and_only_when_it_differs_from_what_the_Core_has()
    {
        var s = await ConnectAsync();
        await _link.PublishStateAsync(); // same as the hello: nothing
        Assert.Empty(Frames(s, "agent_state"));
        _state = Full;
        await _link.PublishStateAsync();
        await _link.PublishStateAsync();
        var sent = Assert.Single(Frames(s, "agent_state"));
        Assert.Equal("""{"type":"agent_state","session":"active","tray":true,"pc":{"locked":false,"fullscreen":false,"gameMode":false}}""", sent.GetRawText());
        _state = new AgentStateReport("active", false, null);
        await _link.PublishStateAsync();
        Assert.Equal("""{"type":"agent_state","session":"active","tray":false,"pc":null}""", Frames(s, "agent_state")[1].GetRawText());
    }

    [Fact]
    public async Task A_change_while_the_hello_is_being_sent_is_published_right_after_it()
    {
        // The hello read the old state and is stuck in its send, holding the send gate. The tray
        // attaches now: PublishStateAsync must wait for the gate, then see the hello's session
        // and send the difference. (Reading the session before the gate would see null and lose it.)
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var socket = new FakeSocket { HoldFirstSend = release.Task };
        _sockets.Enqueue(socket);
        _run = Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count == 1, "socket created");
        await Task.Delay(200); // real time: the hello is now blocked inside SendTextAsync
        Assert.True(socket.Sent.IsEmpty);

        _state = Full;
        var publish = Task.Run(() => _link.PublishStateAsync());
        await Task.Delay(200); // real time: it is waiting for the gate
        Assert.False(publish.IsCompleted);
        Assert.True(socket.Sent.IsEmpty);

        release.SetResult();
        await publish.WaitAsync(TimeSpan.FromSeconds(30));

        Assert.Equal("none", Frames(socket, "agent_hello").Single().GetProperty("state").GetProperty("session").GetString());
        var changed = Assert.Single(Frames(socket, "agent_state"));
        Assert.Equal("active", changed.GetProperty("session").GetString());
        Assert.True(changed.GetProperty("tray").GetBoolean());
        Assert.Equal("agent_hello", JsonDocument.Parse(socket.Sent.First()).RootElement.GetProperty("type").GetString());
    }

    [Fact]
    public async Task Without_a_session_nothing_is_published()
    {
        _state = Full;
        await _link.PublishStateAsync();
        Assert.Equal(0, _sockets.Count);
    }

    [Fact]
    public async Task A_pc_request_is_answered_with_pc_response_and_pings_are_answered_while_it_waits()
    {
        var s = await ConnectAsync();
        var release = new TaskCompletionSource<PcReply>();
        _handler = (f, _) => release.Task;
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam"}""");
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => Frames(s, "pong").Count == 1, "pong while the command waits");
        Assert.Empty(Frames(s, "pc_response"));
        release.SetResult(new PcReply("r-1", false, "not_found"));
        await Wait.UntilAsync(() => Frames(s, "pc_response").Count == 1, "pc_response");
        Assert.Equal("""{"type":"pc_response","requestId":"r-1","ok":false,"code":"not_found"}""", Frames(s, "pc_response")[0].GetRawText());
    }

    [Fact]
    public async Task A_rejected_request_reaches_the_handler_as_rejected_and_an_unreadable_one_is_dropped_and_audited()
    {
        var s = await ConnectAsync();
        var seen = new List<AgentInbound>();
        _handler = (f, _) =>
        {
            lock (seen) seen.Add(f);
            return Task.FromResult(PcReply.Fail(Id(f), "rejected"));
        };
        s.PushText("""{"type":"pc_request","requestId":"r 1","op":"run","action":"pc_sleep"}""");
        s.PushText("""{"type":"pc_request","requestId":"r-2","op":"run","action":"pc_sleep","params":{"force":true}}""");
        await Wait.UntilAsync(() => Frames(s, "pc_response").Count == 1, "rejected answer");
        Assert.Equal("r-2", Frames(s, "pc_response")[0].GetProperty("requestId").GetString());
        lock (seen) Assert.IsType<AgentInbound.PcRejected>(Assert.Single(seen));
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.FrameRejected && e.Message.Contains("requestId must be"));
    }

    [Fact]
    public async Task An_answer_for_a_session_that_ended_is_not_sent_on_the_next_one()
    {
        var s = await ConnectAsync();
        var release = new TaskCompletionSource<PcReply>();
        _handler = (f, _) => release.Task;
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"apps"}""");
        await Task.Delay(20);
        s.PushClose(1006);
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "dropped");
        await _time.FireAsync(TimeSpan.FromSeconds(0.75));
        var s2 = await ConnectAsync(1);
        release.SetResult(PcReply.Done("r-1"));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("pc_response r-1") && l.Contains("session has ended")), "answer dropped");
        Assert.Empty(Frames(s2, "pc_response"));
        Assert.Empty(Frames(s, "pc_response"));
    }

    [Fact]
    public async Task A_handler_that_throws_answers_failed()
    {
        var s = await ConnectAsync();
        _handler = (_, _) => throw new InvalidOperationException("boom");
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"games"}""");
        await Wait.UntilAsync(() => Frames(s, "pc_response").Count == 1, "failed answer");
        Assert.Equal("failed", Frames(s, "pc_response")[0].GetProperty("code").GetString());
    }

    [Fact]
    public async Task ByeAsync_sends_agent_bye_with_the_reason_closes_and_waits_before_reconnecting()
    {
        var s = await ConnectAsync();
        await _link.ByeAsync(ByeReason.Shutdown).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal("""{"type":"agent_bye","reason":"shutdown"}""", Assert.Single(Frames(s, "agent_bye")).GetRawText());
        Assert.Contains(s.Closes, c => c.Code == 1000);
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connecting, "connecting after the goodbye");
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(1, _sockets.Count);
        _time.Advance(TimeSpan.FromSeconds(30));
        await Wait.UntilAsync(() => _sockets.Count == 2, "reconnect after 30 s");
        Assert.Contains(_audit.Entries, e => e.Message.Contains("agent_bye shutdown"));
    }

    [Fact]
    public async Task ByeAsync_without_a_session_returns_at_once()
    {
        await _link.ByeAsync(ByeReason.Sleep).WaitAsync(TimeSpan.FromSeconds(1));
        Assert.Equal(0, _sockets.Count);
    }

    [Fact]
    public async Task A_pc_request_before_the_welcome_is_dropped()
    {
        _run = Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count == 1 && !_sockets[0].Sent.IsEmpty, "hello");
        var s = _sockets[0];
        var called = false;
        _handler = (f, _) => { called = true; return Task.FromResult(PcReply.Done(Id(f))); };
        s.PushText("""{"type":"pc_request","requestId":"r-1","op":"apps"}""");
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("before agent_welcome")), "dropped");
        Assert.False(called);
    }
}
