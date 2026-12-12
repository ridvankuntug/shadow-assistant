using System.Collections.Concurrent;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>Answers a scripted sequence of states (the last one repeats); counts the looks; can throw.</summary>
internal sealed class FakeBattleNet : IBattleNetProcess
{
    private readonly object _gate = new();
    private readonly Queue<BattleNetState> _next = new();
    private BattleNetState _last = BattleNetState.NotRunning;
    public int Probes { get; private set; }
    public Exception? Throw { get; set; }

    public FakeBattleNet(params BattleNetState[] states)
    {
        foreach (var s in states) _next.Enqueue(s);
    }

    public BattleNetState Probe()
    {
        lock (_gate)
        {
            Probes++;
            if (Throw is not null) throw Throw;
            if (_next.TryDequeue(out var s)) _last = s;
            return _last;
        }
    }
}

/// <summary>T78.4: a closed Battle.net is started first, and the game's <c>--exec</c> follows once it looks ready.</summary>
public sealed class BattleNetLauncherTests
{
    private const string Exe = @"X:\Fake\Battle.net\Battle.net.exe";
    private const string Exec = "--exec=\"launch WoW\"";

    private readonly ConcurrentQueue<string> _log = new();
    private readonly ManualTime _time = new();
    private readonly FakeGameLauncher _inner = new();

    private BattleNetAwareLauncher Make(IBattleNetProcess battleNet, Func<TimeSpan, Task>? delay = null) =>
        new(_inner, battleNet, _log.Enqueue, _time, delay ?? (d =>
        {
            _time.Advance(d);
            return Task.CompletedTask;
        }));

    private TimeSpan WaitedFor(DateTimeOffset start) => _time.GetUtcNow() - start;

    [Theory]
    [InlineData(BattleNetState.Running)]
    [InlineData(BattleNetState.Window)]
    public async Task Running_battle_net_gets_the_command_at_once(BattleNetState state)
    {
        var bnet = new FakeBattleNet(state);
        var launcher = Make(bnet);

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)Exec)], _inner.Launched.ToArray());
        Assert.Equal(1, bnet.Probes);
    }

    [Fact]
    public void Running_battle_net_answers_the_inner_result()
    {
        _inner.Result = false;
        Assert.False(Make(new FakeBattleNet(BattleNetState.Window)).Launch(Exe, Exec));
    }

    [Fact]
    public async Task Steam_and_argumentless_commands_pass_through_without_a_look()
    {
        var bnet = new FakeBattleNet(BattleNetState.NotRunning);
        var launcher = Make(bnet);

        Assert.True(launcher.Launch("steam://rungameid/892970", null));
        Assert.True(launcher.Launch(Exe, null));
        await launcher.Pending;

        Assert.Equal(0, bnet.Probes);
        Assert.Equal([("steam://rungameid/892970", (string?)null), (Exe, null)], _inner.Launched.ToArray());
    }

    [Fact]
    public async Task Closed_battle_net_is_started_first_and_the_game_follows_after_its_window_settled()
    {
        // Probe 1: the check in Launch; then 2 looks not running, 2 without a window, then a window.
        var bnet = new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.NotRunning, BattleNetState.NotRunning,
            BattleNetState.Running, BattleNetState.Running, BattleNetState.Window);
        var launcher = Make(bnet);
        var start = _time.GetUtcNow();

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)null), (Exe, Exec)], _inner.Launched.ToArray());
        // The window was first seen after 4 polls (2 s); ready once it had been there for SettleAfterWindow.
        Assert.Equal(TimeSpan.FromSeconds(2) + BattleNetAwareLauncher.SettleAfterWindow, WaitedFor(start));
        Assert.Contains(_log, l => l.Contains("ready after"));
    }

    [Fact]
    public async Task The_request_is_answered_before_the_wait()
    {
        var gate = new TaskCompletionSource();
        var bnet = new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window);
        var launcher = Make(bnet, async d =>
        {
            await gate.Task;
            _time.Advance(d);
        });

        Assert.True(launcher.Launch(Exe, Exec));
        // Answered: only the client was started; the --exec waits for the background task.
        Assert.Equal([(Exe, (string?)null)], _inner.Launched.ToArray());
        Assert.False(launcher.Pending.IsCompleted);

        gate.SetResult();
        await launcher.Pending;
        Assert.Equal([(Exe, (string?)null), (Exe, Exec)], _inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_client_that_fails_to_start_answers_false_and_gives_no_command()
    {
        _inner.Result = false;
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning));

        Assert.False(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)null)], _inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_client_that_never_looks_ready_gets_the_command_at_the_timeout()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning));
        var start = _time.GetUtcNow();

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)null), (Exe, Exec)], _inner.Launched.ToArray());
        Assert.Equal(BattleNetAwareLauncher.ReadyTimeout, WaitedFor(start));
        Assert.Contains(_log, l => l.Contains("launching anyway"));
    }

    [Fact]
    public async Task A_client_without_a_window_counts_as_ready_after_the_grace()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Running));
        var start = _time.GetUtcNow();

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal(BattleNetAwareLauncher.ReadyWithoutWindow, WaitedFor(start));
        Assert.Equal(2, _inner.Launched.Count);
    }

    [Fact]
    public async Task A_window_seen_once_still_counts_when_it_closes()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window, BattleNetState.Running));
        var start = _time.GetUtcNow();

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal(BattleNetAwareLauncher.SettleAfterWindow, WaitedFor(start));
    }

    [Fact]
    public async Task A_client_that_disappears_starts_the_wait_over()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window, BattleNetState.NotRunning,
            BattleNetState.Window));
        var start = _time.GetUtcNow();

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        // Window at 0 s, gone at 0.5 s, back at 1 s: settles from 1 s.
        Assert.Equal(TimeSpan.FromSeconds(1) + BattleNetAwareLauncher.SettleAfterWindow, WaitedFor(start));
    }

    [Fact]
    public async Task A_second_game_during_the_start_is_queued_behind_the_same_wait()
    {
        var gate = new TaskCompletionSource();
        var bnet = new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window);
        var launcher = Make(bnet, async d =>
        {
            await gate.Task;
            _time.Advance(d);
        });

        Assert.True(launcher.Launch(Exe, Exec));
        Assert.True(launcher.Launch(Exe, "--exec=\"launch WoWF\""));
        // Neither the client is started again nor the second command given early.
        Assert.Equal([(Exe, (string?)null)], _inner.Launched.ToArray());

        gate.SetResult();
        await launcher.Pending;
        Assert.Equal([(Exe, (string?)null), (Exe, Exec), (Exe, "--exec=\"launch WoWF\"")], _inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_game_asked_for_while_the_client_is_being_started_is_queued()
    {
        // The first request's shell call (starting the client) is still running when the second arrives.
        var inner = new BlockingLauncher();
        var bnet = new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window);
        var launcher = new BattleNetAwareLauncher(inner, bnet, _log.Enqueue, _time, d =>
        {
            _time.Advance(d);
            return Task.CompletedTask;
        });

        var first = Task.Run(() => launcher.Launch(Exe, Exec));
        Assert.True(inner.StartEntered.Wait(TimeSpan.FromSeconds(10)));
        var probes = bnet.Probes;
        Assert.True(launcher.Launch(Exe, "--exec=\"launch WoWF\""));
        // Queued: no look, no second start, no early command.
        Assert.Equal(probes, bnet.Probes);
        Assert.Equal([(Exe, (string?)null)], inner.Launched.ToArray());

        inner.Release.Set();
        Assert.True(await first);
        await launcher.Pending;
        Assert.Equal([(Exe, (string?)null), (Exe, Exec), (Exe, "--exec=\"launch WoWF\"")], inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_failed_start_drops_its_own_game_but_gives_the_queued_ones()
    {
        var inner = new BlockingLauncher { StartResult = false };
        var launcher = new BattleNetAwareLauncher(inner, new FakeBattleNet(BattleNetState.NotRunning), _log.Enqueue, _time, d =>
        {
            _time.Advance(d);
            return Task.CompletedTask;
        });

        var first = Task.Run(() => launcher.Launch(Exe, Exec));
        Assert.True(inner.StartEntered.Wait(TimeSpan.FromSeconds(10)));
        Assert.True(launcher.Launch(Exe, "--exec=\"launch WoWF\""));
        inner.Release.Set();

        Assert.False(await first);
        await launcher.Pending;
        // The first was answered failed and is not given; the queued one is (at worst the old behavior), with no wait.
        Assert.Equal([(Exe, (string?)null), (Exe, "--exec=\"launch WoWF\"")], inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_delay_that_throws_ends_the_wait_and_launches()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning), _ => throw new InvalidOperationException());

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)null), (Exe, Exec)], _inner.Launched.ToArray());
        Assert.Contains(_log, l => l.Contains("waiting for Battle.net failed"));
    }

    /// <summary>Blocks the client start (argumentless call) until <see cref="Release"/>; records every call.</summary>
    private sealed class BlockingLauncher : IGameLauncher
    {
        public ConcurrentQueue<(string Target, string? Arguments)> Launched { get; } = new();
        public ManualResetEventSlim StartEntered { get; } = new();
        public ManualResetEventSlim Release { get; } = new();
        public bool StartResult { get; init; } = true;

        public bool Launch(string target, string? arguments)
        {
            Launched.Enqueue((target, arguments));
            if (arguments is not null) return true;
            StartEntered.Set();
            Release.Wait(TimeSpan.FromSeconds(10));
            return StartResult;
        }
    }

    [Fact]
    public async Task After_the_start_a_new_game_is_launched_directly_again()
    {
        var launcher = Make(new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window));
        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.True(launcher.Launch(Exe, "--exec=\"launch WoWF\""));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)null), (Exe, Exec), (Exe, "--exec=\"launch WoWF\"")], _inner.Launched.ToArray());
    }

    [Fact]
    public async Task A_probe_that_throws_launches_directly()
    {
        var launcher = Make(new FakeBattleNet { Throw = new InvalidOperationException() });

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending;

        Assert.Equal([(Exe, (string?)Exec)], _inner.Launched.ToArray());
        Assert.Contains(_log, l => l.Contains("launching directly"));
    }

    [Fact]
    public async Task A_follow_up_that_fails_is_logged_only()
    {
        var inner = new FlakyLauncher();
        var launcher = new BattleNetAwareLauncher(inner, new FakeBattleNet(BattleNetState.NotRunning, BattleNetState.Window), _log.Enqueue, _time,
            d =>
            {
                _time.Advance(d);
                return Task.CompletedTask;
            });

        Assert.True(launcher.Launch(Exe, Exec));
        await launcher.Pending; // does not throw

        Assert.Contains(_log, l => l.Contains("launching after Battle.net started failed"));
    }

    /// <summary>Starts the client, then throws on the game's command.</summary>
    private sealed class FlakyLauncher : IGameLauncher
    {
        public bool Launch(string target, string? arguments) =>
            arguments is null ? true : throw new InvalidOperationException();
    }
}
