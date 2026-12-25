using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// The development switch (docs/13 §2.3, T14.7): <see cref="AgentLink.EnterDevAsync"/> /
/// <see cref="AgentLink.ReturnToPi"/> and <see cref="DevSwitchController"/>, under a manual clock
/// with scripted sockets. No real Core, no real development Core.
/// </summary>
public sealed class DevSwitchTests : IAsyncDisposable
{
    private static readonly Uri Pi = new("ws://192.0.2.10:8700/agent");
    private static readonly Uri Dev = new("ws://127.0.0.1:8710/agent");
    // A duration no other timer of the link uses, so the test can fire exactly this one.
    private static readonly TimeSpan AckTimeout = TimeSpan.FromSeconds(7);
    private static readonly AgentStateReport Full = new("active", true, new PcDesktopState(false, false, false));

    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly AgentLink _link;
    private volatile AgentStateReport _state = Full;
    private Task? _run;

    public DevSwitchTests()
    {
        _sockets = new FakeSocketFactory(_time);
        Assert.True(AgentToken.TryCreate(AgentLinkTests.TokenValue, out var token, out _));
        _link = new AgentLink(
            new AgentLinkOptions
            {
                Endpoint = Pi,
                Token = token!,
                Version = "0.2.57",
                State = () => _state,
                ModeAckTimeout = AckTimeout,
            },
            _sockets, _time, () => 0.5, _log, _audit);
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.DoesNotContain(_log.Lines, l => l.Contains(AgentLinkTests.TokenValue, StringComparison.Ordinal));
    }

    /// <summary>Waits for socket <paramref name="index"/>'s hello and welcomes it with <paramref name="role"/>.</summary>
    private async Task<FakeSocket> WelcomeAsync(int index, string role = "prod")
    {
        _run ??= Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count > index && Frames(_sockets[index], "agent_hello").Count == 1, $"hello on socket {index}");
        var s = _sockets[index];
        s.PushText($$"""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"{{role}}"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected && _link.Status.ConnectedSince is not null && _sockets.Count == index + 1, $"welcomed on socket {index}");
        return s;
    }

    private static List<JsonElement> Frames(FakeSocket s, string type) =>
        s.Sent.Select(t => JsonDocument.Parse(t).RootElement).Where(e => e.GetProperty("type").GetString() == type).ToList();

    private static async Task<string> ModeRequestAsync(FakeSocket s)
    {
        await Wait.UntilAsync(() => Frames(s, "agent_mode").Count == 1, "agent_mode");
        var mode = Frames(s, "agent_mode").Single();
        Assert.Equal("dev", mode.GetProperty("mode").GetString());
        return mode.GetProperty("requestId").GetString()!;
    }

    private static void Ack(FakeSocket s, string id) => s.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");

    /// <summary>Switch on and connect the development Core (socket 1): the common start of the return tests.</summary>
    private async Task<FakeSocket> SwitchedAsync()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        return await WelcomeAsync(1, "dev");
    }

    // ---------------------------------------------------------------- AgentLink

    [Fact]
    public async Task After_the_ack_the_Pi_closes_with_4000_and_the_link_connects_to_the_development_Core_at_once()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        var id = await ModeRequestAsync(pi);
        Assert.False(enter.IsCompleted);
        Assert.Equal(1, _sockets.Count); // nothing switches before the ack

        Ack(pi, id);
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.True(_link.DevMode);
        Assert.Equal(LinkTarget.Dev, _link.Status.ToPipeLink().Target); // published before the result
        await Wait.UntilAsync(() => pi.Closes.Contains((4000, "dev_mode")), "4000 dev_mode");
        Assert.DoesNotContain(Frames(pi, "agent_bye"), _ => true); // a close, not a goodbye (the Pi keeps dev)

        // No backoff: the development session is opened without moving the clock.
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "hello to the development Core");
        Assert.Equal(Dev, _sockets[1].ConnectedTo);
        Assert.Equal(new PipeLink(LinkPi.Connecting, LinkTarget.Dev), _link.Status.ToPipeLink());

        _sockets[1].PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"dev"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected, "welcomed by the development Core");
        Assert.Equal(new PipeLink(LinkPi.Connected, LinkTarget.Dev), _link.Status.ToPipeLink());
    }

    [Fact]
    public async Task No_ack_in_time_means_no_switch_and_a_late_ack_renews_the_Pi_session_so_its_dev_ends()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        var id = await ModeRequestAsync(pi);
        await _time.FireAsync(AckTimeout);
        Assert.False(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(_link.DevMode);
        Assert.Empty(pi.Closes);
        Assert.Equal(1, _sockets.Count);
        Assert.Equal(new PipeLink(LinkPi.Connected, LinkTarget.Pi), _link.Status.ToPipeLink());

        // The Pi acks after all: it now holds dev for a PC that did not switch. Only a new hello
        // ends that, so the service closes and connects to the Pi again at once.
        Ack(pi, id);
        await Wait.UntilAsync(() => pi.Closes.Contains((1000, "mode_reset")), "mode_reset close");
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "new hello");
        Assert.Equal(Pi, _sockets[1].ConnectedTo);
        Assert.False(_link.DevMode);
    }

    [Fact]
    public async Task An_ack_processed_at_the_deadline_is_late_even_before_the_waiter_cleaned_up()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        var id = await ModeRequestAsync(pi);
        await _time.WaitArmedAsync(AckTimeout);
        // Time reaches the deadline and the ack is queued at once: whichever of the waiter and the
        // receive loop gets there first, the outcome is "no ack" and a renewed Pi session.
        _time.Advance(AckTimeout);
        Ack(pi, id);
        Assert.False(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        await Wait.UntilAsync(() => pi.Closes.Contains((1000, "mode_reset")), "mode_reset close");
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "new hello");
        Assert.Equal(Pi, _sockets[1].ConnectedTo);
        Assert.False(_link.DevMode);
    }

    [Fact]
    public async Task Without_a_welcomed_Pi_session_the_switch_fails_at_once_and_sends_nothing()
    {
        Assert.False(await _link.EnterDevAsync(Dev, CancellationToken.None)); // not even running

        var noWelcome = new FakeSocket();
        _sockets.Enqueue(noWelcome);
        _run = Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => Frames(noWelcome, "agent_hello").Count == 1, "hello");
        Assert.False(await _link.EnterDevAsync(Dev, CancellationToken.None));
        Assert.Empty(Frames(noWelcome, "agent_mode"));
        Assert.False(_link.DevMode);
    }

    [Fact]
    public async Task An_error_naming_the_agent_mode_or_a_drop_fails_the_switch_without_waiting()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        var id = await ModeRequestAsync(pi);
        pi.PushText($$"""{"type":"error","requestId":"{{id}}","code":"bad_request","message":"unknown mode"}""");
        Assert.False(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(_link.DevMode);

        enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        await Wait.UntilAsync(() => Frames(pi, "agent_mode").Count == 2, "second agent_mode");
        pi.PushClose(1006);
        Assert.False(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(_link.DevMode);
    }

    [Fact]
    public async Task Return_to_Pi_closes_the_development_session_and_the_next_hello_goes_to_the_Pi()
    {
        var dev = await SwitchedAsync();
        _link.ReturnToPi("test");
        Assert.False(_link.DevMode);
        await Wait.UntilAsync(() => dev.Closes.Contains((1000, "back_to_pi")), "back_to_pi close");
        await Wait.UntilAsync(() => _sockets.Count == 3 && Frames(_sockets[2], "agent_hello").Count == 1, "hello to the Pi");
        Assert.Equal(Pi, _sockets[2].ConnectedTo);
        Assert.Equal(LinkTarget.Pi, _link.Status.ToPipeLink().Target);

        _link.ReturnToPi("again"); // already on the Pi: nothing
        await Task.Delay(50);
        Assert.Equal(3, _sockets.Count);
    }

    [Fact]
    public async Task Return_to_Pi_cuts_the_refusal_wait_of_the_development_Core_short()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "hello to the development Core");
        _sockets[1].PushClose(4401);
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60)); // the 5 min refusal wait, capped by the unreachable limit
        Assert.Equal(new PipeLink(LinkPi.Rejected, LinkTarget.Dev), _link.Status.ToPipeLink());

        _link.ReturnToPi("test");
        await Wait.UntilAsync(() => _sockets.Count == 3 && Frames(_sockets[2], "agent_hello").Count == 1, "hello to the Pi without waiting");
        Assert.Equal(Pi, _sockets[2].ConnectedTo);
        Assert.Equal(new PipeLink(LinkPi.Connecting, LinkTarget.Pi), _link.Status.ToPipeLink());
    }

    [Theory]
    [InlineData(1)]
    [InlineData(-1)]
    public async Task The_ack_deadline_is_monotonic_a_wall_clock_change_does_not_move_it(int hours)
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        var id = await ModeRequestAsync(pi);
        _time.ShiftWallClock(TimeSpan.FromHours(hours));
        Ack(pi, id); // within the 7 s of monotonic time: accepted, whatever the wall clock says
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.DoesNotContain((1000, "mode_reset"), pi.Closes);
    }

    [Fact]
    public async Task Status_announcements_keep_the_order_of_the_changes_across_threads()
    {
        // The ack publishes dev on the receive loop; a ReturnToPi from another thread publishes pi.
        // The dev listener call is held: the pi announcement must wait and come after it, so the
        // last one a listener (the tray) saw is the current status, never the older dev.
        var seen = new System.Collections.Concurrent.ConcurrentQueue<AgentLinkStatus>();
        var holding = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new ManualResetEventSlim();
        _link.StatusChanged += st =>
        {
            if (st.Dev && !holding.Task.IsCompleted)
            {
                holding.TrySetResult();
                release.Wait(TimeSpan.FromSeconds(5));
            }
            seen.Enqueue(st);
        };
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        await holding.Task.WaitAsync(TimeSpan.FromSeconds(30));
        var back = Task.Run(() => _link.ReturnToPi("test"));
        await Task.Delay(100); // real time: ReturnToPi has changed the target and waits to announce
        release.Set();
        await back.WaitAsync(TimeSpan.FromSeconds(30));
        await enter.WaitAsync(TimeSpan.FromSeconds(30));
        await Wait.UntilAsync(() => _sockets.Count >= 2 && _sockets[^1].ConnectedTo == Pi, "back on the Pi");
        var order = seen.ToArray();
        var devAt = Array.FindIndex(order, x => x.Dev);
        var piAt = Array.FindLastIndex(order, x => !x.Dev);
        Assert.True(devAt >= 0 && piAt > devAt, string.Join(" | ", order.Select(x => $"{x.Pi}/{x.Target}")));
        Assert.Equal(_link.Status, order[^1]);
        Assert.Equal(LinkTarget.Pi, order[^1].Target);
    }

    // ---------------------------------------------------------------- development Core unreachable

    private async Task<FakeSocket> SwitchedNotWelcomedAsync()
    {
        var pi = await WelcomeAsync(0);
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "hello to the development Core");
        return _sockets[1];
    }

    [Fact]
    public async Task A_refusing_development_Core_returns_the_link_to_the_Pi_after_60_s_not_5_min()
    {
        var abandoned = new System.Collections.Concurrent.ConcurrentQueue<string>();
        _link.DevAbandoned += abandoned.Enqueue;
        var dev = await SwitchedNotWelcomedAsync();
        dev.PushClose(4401);
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60)); // the 5 min refusal wait, cut to the limit
        Assert.True(_link.DevMode);
        Assert.Equal(2, _sockets.Count);

        _time.Advance(TimeSpan.FromSeconds(60));
        await Wait.UntilAsync(() => _sockets.Count == 3 && Frames(_sockets[2], "agent_hello").Count == 1, "hello to the Pi");
        Assert.Equal(Pi, _sockets[2].ConnectedTo);
        Assert.False(_link.DevMode);
        Assert.Equal(LinkTarget.Pi, _link.Status.ToPipeLink().Target);
        Assert.Contains("60 s", Assert.Single(abandoned));
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.Dropped && e.Message.Contains("development switch ended by the service"));
    }

    [Fact]
    public async Task Failed_connects_with_backoff_return_to_the_Pi_at_about_60_s()
    {
        var abandoned = 0;
        _link.DevAbandoned += _ => Interlocked.Increment(ref abandoned);
        var pi = await WelcomeAsync(0);
        for (var i = 0; i < 30; i++) _sockets.Enqueue(new FakeSocket { ConnectError = new System.Net.WebSockets.WebSocketException("refused") });
        var start = _time.GetUtcNow();
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));

        FakeSocket? back = null;
        for (var round = 0; round < 40 && back is null; round++)
        {
            await Wait.UntilAsync(() => _time.Armed().Count > 0 || PiAgain() is not null, "a backoff wait or the Pi");
            back = PiAgain();
            if (back is null) _time.Advance(_time.Armed().Min());
        }
        Assert.NotNull(back);
        Assert.InRange((back!.ConnectedAt - start).TotalSeconds, 60, 75);
        Assert.True(_sockets.Count > 3); // several attempts at the development Core first
        Assert.Equal(1, abandoned);

        FakeSocket? PiAgain()
        {
            for (var i = 1; i < _sockets.Count; i++)
                if (_sockets[i].ConnectedTo == Pi) return _sockets[i];
            return null;
        }
    }

    [Fact]
    public async Task A_welcomed_development_session_is_never_abandoned_and_the_clock_restarts_at_its_drop()
    {
        var dev = await SwitchedAsync();
        for (var n = 1; n <= 9; n++) // 90 s connected, pinged every 10 s
        {
            dev.PushText($$"""{"type":"ping","n":{{n}}}""");
            await Wait.UntilAsync(() => Frames(dev, "pong").Count == n, $"pong {n}");
            _time.Advance(TimeSpan.FromSeconds(10));
        }
        Assert.True(_link.DevMode);
        Assert.Equal(2, _sockets.Count);

        dev.PushClose(4401); // the development Core goes away now: the limit counts from here
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60));
        _time.Advance(TimeSpan.FromSeconds(60));
        await Wait.UntilAsync(() => _sockets.Count == 3 && _sockets[2].ConnectedTo == Pi, "back on the Pi");
    }

    [Fact]
    public async Task A_development_attempt_started_near_the_limit_is_cut_at_60_s_and_a_later_welcome_does_not_keep_dev()
    {
        // The development Core accepts the socket but never welcomes in time: every attempt waits
        // for its welcome. The attempt that starts at ~50 s must give up at 60 s, not at 65 s.
        var pi = await WelcomeAsync(0);
        var start = _time.GetUtcNow();
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        Ack(pi, await ModeRequestAsync(pi));
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));

        FakeSocket? late = null;
        for (var round = 0; round < 40 && PiAgain() is null; round++)
        {
            var count = _sockets.Count;
            await Wait.UntilAsync(() => PiAgain() is not null || (_sockets.Count >= 2 && Frames(_sockets[_sockets.Count - 1], "agent_hello").Count == 1 && _time.Armed().Count > 0),
                "an attempt waiting, or the Pi");
            if (PiAgain() is not null) break;
            await Task.Delay(20); // real time: short send timers are gone, the welcome wait is armed
            var last = _sockets[_sockets.Count - 1];
            if ((_time.GetUtcNow() - start).TotalSeconds >= 45) late ??= last;
            _time.Advance(_time.Armed().Min());
        }
        var back = PiAgain();
        Assert.NotNull(back);
        Assert.InRange((back!.ConnectedAt - start).TotalSeconds, 60, 60.5);
        Assert.NotNull(late);
        // That attempt's welcome comes now, at ~65 s: too late, nothing changes.
        late!.PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"dev"}""");
        await Task.Delay(50);
        Assert.False(_link.DevMode);
        Assert.Equal(LinkTarget.Pi, _link.Status.ToPipeLink().Target);

        FakeSocket? PiAgain()
        {
            for (var i = 1; i < _sockets.Count; i++)
                if (_sockets[i].ConnectedTo == Pi) return _sockets[i];
            return null;
        }
    }

    // ---------------------------------------------------------------- DevSwitchController

    private DevSwitchController Controller(Uri? dev = null, Action<PipeDevSwitchResult, Func<bool>>? notify = null) => new(_link, dev, () => _state, _log, notify);

    [Fact]
    public async Task Controller_tells_the_tray_when_the_development_Core_was_not_reached()
    {
        var told = new System.Collections.Concurrent.ConcurrentQueue<PipeDevSwitchResult>();
        var c = Controller(Dev, (r, _) => told.Enqueue(r));
        var pi = await WelcomeAsync(0);
        var result = c.HandleAsync(On());
        Ack(pi, await ModeRequestAsync(pi));
        Assert.Equal(new PipeDevSwitchResult(true, true), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "hello to the development Core");
        _sockets[1].PushClose(4401);
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60));
        _time.Advance(TimeSpan.FromSeconds(60));
        await Wait.UntilAsync(() => !told.IsEmpty, "unasked result");
        Assert.Equal(new PipeDevSwitchResult(false, false, "dev_unreachable"), Assert.Single(told));
        Assert.False(_link.DevMode);
    }

    [Fact]
    public async Task The_dev_unreachable_notice_turns_stale_once_the_switch_is_on_again()
    {
        Func<bool>? current = null;
        var c = Controller(Dev, (_, still) => current = still);
        var pi = await WelcomeAsync(0);
        var result = c.HandleAsync(On());
        Ack(pi, await ModeRequestAsync(pi));
        Assert.Equal(new PipeDevSwitchResult(true, true), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        await Wait.UntilAsync(() => _sockets.Count == 2 && Frames(_sockets[1], "agent_hello").Count == 1, "hello to the development Core");
        _sockets[1].PushClose(4401);
        await _time.WaitArmedAsync(TimeSpan.FromSeconds(60));
        _time.Advance(TimeSpan.FromSeconds(60));
        await Wait.UntilAsync(() => current is not null, "notice");
        Assert.True(current!()); // still the latest news: the switch is off

        // The user turns it on again before the notice went out: the notice must be dropped.
        var pi2 = await WelcomeAsync(2);
        var again = c.HandleAsync(On());
        Ack(pi2, await ModeRequestAsync(pi2));
        Assert.Equal(new PipeDevSwitchResult(true, true), await again.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(current());
    }

    private static DevSwitchRequest On(CancellationToken trayGone = default) => new(true, new ConsoleSession(1, new System.Security.Principal.SecurityIdentifier("S-1-5-18")), trayGone);

    private static DevSwitchRequest Off() => On() with { On = false };

    [Fact]
    public async Task Controller_refuses_without_a_development_Core_or_without_a_console_session_and_never_asks_the_Pi()
    {
        var pi = await WelcomeAsync(0);
        Assert.Equal(new PipeDevSwitchResult(true, false, "not_configured"), await Controller(null).HandleAsync(On()));

        _state = new AgentStateReport("none", false, null);
        Assert.Equal(new PipeDevSwitchResult(true, false, "no_session"), await Controller(Dev).HandleAsync(On()));
        _state = new AgentStateReport("active", false, null);
        Assert.Equal(new PipeDevSwitchResult(true, false, "no_session"), await Controller(Dev).HandleAsync(On()));

        Assert.Empty(Frames(pi, "agent_mode"));
        Assert.Equal(new PipeDevSwitchResult(false, true), await Controller(Dev).HandleAsync(Off()));
    }

    [Fact]
    public async Task Controller_answers_no_ack_when_the_Pi_does_not_acknowledge_and_stays_on_the_Pi()
    {
        var pi = await WelcomeAsync(0);
        var result = Controller(Dev).HandleAsync(On());
        await ModeRequestAsync(pi);
        await _time.FireAsync(AckTimeout);
        Assert.Equal(new PipeDevSwitchResult(true, false, "no_ack"), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(_link.DevMode);
        Assert.Equal(1, _sockets.Count);
    }

    [Fact]
    public async Task Controller_switches_after_the_ack_and_returns_when_turned_off()
    {
        var pi = await WelcomeAsync(0);
        var c = Controller(Dev);
        var result = c.HandleAsync(On());
        Ack(pi, await ModeRequestAsync(pi));
        Assert.Equal(new PipeDevSwitchResult(true, true), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.True(_link.DevMode);
        await WelcomeAsync(1, "dev");

        Assert.Equal(new PipeDevSwitchResult(true, true), await c.HandleAsync(On())); // already on: no second agent_mode
        Assert.Single(Frames(pi, "agent_mode"));

        Assert.Equal(new PipeDevSwitchResult(false, true), await c.HandleAsync(Off()));
        Assert.False(_link.DevMode);
        await Wait.UntilAsync(() => _sockets.Count == 3 && _sockets[2].ConnectedTo == Pi, "back on the Pi");
    }

    [Fact]
    public async Task Controller_returns_to_the_Pi_when_the_tray_that_turned_it_on_leaves()
    {
        var pi = await WelcomeAsync(0);
        using var tray = new CancellationTokenSource();
        var result = Controller(Dev).HandleAsync(On(tray.Token));
        Ack(pi, await ModeRequestAsync(pi));
        Assert.Equal(new PipeDevSwitchResult(true, true), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        var dev = await WelcomeAsync(1, "dev");

        tray.Cancel();
        Assert.False(_link.DevMode);
        await Wait.UntilAsync(() => dev.Closes.Contains((1000, "back_to_pi")), "development session closed");
        await Wait.UntilAsync(() => _sockets.Count == 3 && _sockets[2].ConnectedTo == Pi, "back on the Pi");
    }

    [Fact]
    public async Task Controller_returns_to_the_Pi_when_the_console_session_ends()
    {
        var pi = await WelcomeAsync(0);
        var c = Controller(Dev);
        var result = c.HandleAsync(On());
        Ack(pi, await ModeRequestAsync(pi));
        Assert.Equal(new PipeDevSwitchResult(true, true), await result.WaitAsync(TimeSpan.FromSeconds(30)));

        c.OnStateChanged(new AgentStateReport("active", true, null)); // a lock or a tray_state: no change
        Assert.True(_link.DevMode);

        _state = new AgentStateReport("none", false, null);
        c.OnStateChanged(_state);
        Assert.False(_link.DevMode);
        await Wait.UntilAsync(() => _sockets.Count >= 2 && _sockets[^1].ConnectedTo == Pi && Frames(_sockets[^1], "agent_hello").Count == 1, "hello to the Pi");
        var hello = Frames(_sockets[^1], "agent_hello").Single();
        Assert.Equal("none", hello.GetProperty("state").GetProperty("session").GetString()); // this hello ends dev on the Pi
    }

    [Fact]
    public async Task Controller_does_not_stay_in_dev_when_the_tray_left_while_waiting_for_the_ack()
    {
        var pi = await WelcomeAsync(0);
        using var tray = new CancellationTokenSource();
        var result = Controller(Dev).HandleAsync(On(tray.Token));
        var id = await ModeRequestAsync(pi);
        tray.Cancel();
        Assert.Equal(new PipeDevSwitchResult(true, false, "no_ack"), await result.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.False(_link.DevMode);

        // The Pi recorded dev anyway: its late ack renews the Pi session.
        Ack(pi, id);
        await Wait.UntilAsync(() => pi.Closes.Contains((1000, "mode_reset")), "mode_reset close");
        await Wait.UntilAsync(() => _sockets.Count == 2 && _sockets[1].ConnectedTo == Pi, "back on the Pi");
    }
}
