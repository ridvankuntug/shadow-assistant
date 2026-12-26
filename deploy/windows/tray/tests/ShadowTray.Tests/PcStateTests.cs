using System.Collections.Concurrent;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

internal sealed class FakeProbe : IDesktopProbe
{
    public bool? Locked { get; set; }
    public bool Fullscreen { get; set; }
    public bool Disposed { get; private set; }
    public event Action<bool>? LockChanged;

    /// <summary>Runs inside <see cref="QueryLocked"/> (a lock change racing the query).</summary>
    public Action? DuringQuery { get; set; }

    public bool? QueryLocked()
    {
        var answer = Locked;
        DuringQuery?.Invoke();
        return answer;
    }
    public bool QueryFullscreen() => Fullscreen;
    public void Fire(bool locked) => LockChanged?.Invoke(locked);
    public bool HasListeners => LockChanged is not null;
    public void Dispose() => Disposed = true;
}

public sealed class PcStateMonitorTests
{
    private readonly FakeProbe _probe = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly List<PcDesktopState> _changes = [];
    private bool _gameMode;

    private PcStateMonitor Monitor()
    {
        // A long poll: the tests drive Refresh themselves.
        var m = new PcStateMonitor(_probe, () => _gameMode, _log.Enqueue, poll: TimeSpan.FromHours(1));
        m.Changed += s => { lock (_changes) _changes.Add(s); };
        return m;
    }

    [Fact]
    public void Starts_from_the_queried_state()
    {
        _probe.Locked = true;
        _probe.Fullscreen = true;
        _gameMode = true;
        using var m = Monitor();
        m.Start();
        Assert.Equal(new PcDesktopState(true, true, true), m.Current);
        Assert.Single(_changes);
    }

    [Fact]
    public void Game_mode_control_is_reported_from_the_start_and_with_every_change()
    {
        using var m = new PcStateMonitor(_probe, () => _gameMode, _log.Enqueue, poll: TimeSpan.FromHours(1), gameModeControl: true);
        Assert.True(m.Current.GameModeControl);
        m.Start();
        _gameMode = true;
        m.Refresh();
        Assert.Equal(new PcDesktopState(false, false, true, true), m.Current);
    }

    [Fact]
    public void Left_speech_containers_are_reported_only_in_game_mode()
    {
        bool? left = true;
        using var m = new PcStateMonitor(_probe, () => _gameMode, _log.Enqueue, poll: TimeSpan.FromHours(1), speechContainersLeft: () => left);
        m.Start();
        Assert.Null(m.Current.SpeechContainersLeft);
        _gameMode = true;
        m.Refresh();
        Assert.Equal(new PcDesktopState(false, false, true, SpeechContainersLeft: true), m.Current);
        left = false;
        m.Refresh();
        Assert.False(m.Current.SpeechContainersLeft);
        _gameMode = false;
        m.Refresh();
        Assert.Null(m.Current.SpeechContainersLeft);
    }

    [Fact]
    public void Unknown_lock_state_counts_as_unlocked_and_nothing_changes_raises_nothing()
    {
        using var m = Monitor();
        m.Start();
        Assert.Equal(new PcDesktopState(false, false, false), m.Current);
        m.Refresh();
        m.Refresh();
        Assert.Empty(_changes);
    }

    [Fact]
    public void Lock_events_and_refreshes_raise_only_on_change()
    {
        using var m = Monitor();
        m.Start();
        _probe.Fire(true);
        _probe.Fire(true);
        Assert.Equal([new PcDesktopState(true, false, false)], _changes);

        _probe.Fullscreen = true;
        m.Refresh();
        _gameMode = true;
        m.Refresh();
        m.Refresh();
        _probe.Fire(false);
        Assert.Equal(
            [new PcDesktopState(true, false, false), new PcDesktopState(true, true, false), new PcDesktopState(true, true, true), new PcDesktopState(false, true, true)],
            _changes);
    }

    [Fact]
    public async Task Full_screen_is_polled()
    {
        using var m = new PcStateMonitor(_probe, () => false, _log.Enqueue, poll: TimeSpan.FromMilliseconds(20));
        var changed = new TaskCompletionSource<PcDesktopState>(TaskCreationOptions.RunContinuationsAsynchronously);
        m.Changed += s => changed.TrySetResult(s);
        m.Start();
        _probe.Fullscreen = true;
        var s = await changed.Task.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.True(s.Fullscreen);
    }

    [Fact]
    public void A_failing_game_mode_read_is_logged_and_changes_nothing()
    {
        using var m = new PcStateMonitor(_probe, () => throw new InvalidOperationException(), _log.Enqueue, poll: TimeSpan.FromHours(1));
        m.Start();
        Assert.Equal(new PcDesktopState(false, false, false), m.Current);
        Assert.Contains(_log, l => l.Contains("desktop state not readable"));
    }

    [Fact]
    public void A_lock_event_during_the_starting_query_wins()
    {
        _probe.Locked = false;
        _probe.DuringQuery = () => _probe.Fire(true);
        using var m = Monitor();
        m.Start();
        Assert.True(m.Current.Locked);
    }

    [Theory]
    [InlineData(1, 0, 0, true)]    // level 1, active session, flags LOCK
    [InlineData(1, 0, 1, false)]   // flags UNLOCK
    [InlineData(1, 0, -1, null)]   // flags UNKNOWN
    [InlineData(2, 0, 0, null)]    // unknown level
    [InlineData(1, 4, 1, false)]   // SessionState (offset 12) is not read as the flag
    public void Session_flags_are_read_at_offset_16(int level, int sessionState, int flags, bool? locked)
    {
        var info = new byte[24];
        BitConverter.TryWriteBytes(info.AsSpan(0), level);
        BitConverter.TryWriteBytes(info.AsSpan(8), 7);          // SessionId
        BitConverter.TryWriteBytes(info.AsSpan(12), sessionState);
        BitConverter.TryWriteBytes(info.AsSpan(16), flags);
        Assert.Equal(locked, WindowsDesktopProbe.LockedFromInfoEx(info));
        Assert.Null(WindowsDesktopProbe.LockedFromInfoEx(info.AsSpan(0, 19)));
    }

    [Fact]
    public void Dispose_unsubscribes()
    {
        var m = Monitor();
        m.Start();
        Assert.True(_probe.HasListeners);
        m.Dispose();
        Assert.False(_probe.HasListeners);
        _probe.Fire(true);
        Assert.Empty(_changes);
    }
}

// xUnit 2 calls DisposeAsync of IAsyncLifetime only (not of IAsyncDisposable).
public sealed class TrayStateReporterTests : IAsyncLifetime
{
    private readonly string _name = "ShadowAssistant.TrayTest." + Guid.NewGuid().ToString("N");
    private readonly ConcurrentQueue<string> _log = new();
    private readonly FakeProbe _probe = new();
    private readonly List<ServiceStandIn> _servers = [];
    private readonly AgentPipe _pipe;
    private readonly PcStateMonitor _monitor;

    public TrayStateReporterTests()
    {
        _pipe = new AgentPipe(new AgentPipeOptions
        {
            PipeName = _name, ServerCheck = new FakeServerCheck(), Version = "0.2.1",
            ConnectTimeout = TimeSpan.FromMilliseconds(200), MinBackoff = TimeSpan.FromMilliseconds(50), MaxBackoff = TimeSpan.FromMilliseconds(200),
        }, _log.Enqueue);
        _monitor = new PcStateMonitor(_probe, () => false, _log.Enqueue, poll: TimeSpan.FromHours(1));
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        _monitor.Dispose();
        await _pipe.DisposeAsync();
        foreach (var s in _servers) await s.DisposeAsync();
    }

    private ServiceStandIn Server()
    {
        var s = new ServiceStandIn(_name);
        _servers.Add(s);
        return s;
    }

    private static readonly PipeWelcome Welcome = new(PipeProtocol.Version, "0.2.1");

    [Fact]
    public async Task Sent_on_attach_and_on_change_only()
    {
        using var reporter = new TrayStateReporter(_pipe, _monitor, _log.Enqueue);
        _probe.Locked = true;
        _monitor.Start();
        var server = Server();
        _pipe.Start();
        await server.AcceptAsync(Welcome);
        Assert.Equal(new PipeTrayState(new PcDesktopState(true, false, false)), await server.ReadAsync());

        var read = server.ReadAsync();
        _probe.Fire(false);
        Assert.Equal(new PipeTrayState(new PcDesktopState(false, false, false)), await read);

        // Unchanged: nothing. The next frame the service sees is the following change.
        read = server.ReadAsync();
        _monitor.Refresh();
        await Task.Delay(200);
        Assert.False(read.IsCompleted);
        _probe.Fullscreen = true;
        _monitor.Refresh();
        Assert.Equal(new PipeTrayState(new PcDesktopState(false, true, false)), await read);
    }

    [Fact]
    public async Task Sent_again_on_a_new_connection_even_if_unchanged()
    {
        using var reporter = new TrayStateReporter(_pipe, _monitor, _log.Enqueue);
        _monitor.Start();
        var server = Server();
        _pipe.Start();
        await server.AcceptAsync(Welcome);
        Assert.Equal(new PipeTrayState(new PcDesktopState(false, false, false)), await server.ReadAsync());

        await server.DisposeAsync();
        var next = Server();
        await next.AcceptAsync(Welcome);
        Assert.Equal(new PipeTrayState(new PcDesktopState(false, false, false)), await next.ReadAsync());
    }

    [Fact]
    public async Task Nothing_is_sent_without_a_pipe()
    {
        using var reporter = new TrayStateReporter(_pipe, _monitor, _log.Enqueue);
        _monitor.Start();
        _pipe.Start();
        _probe.Fire(true);
        await Task.Delay(200);
        Assert.Equal(AgentPipeState.ServiceDown, _pipe.Status.State);
        // When the service comes, it gets the current state at attach.
        var server = Server();
        await server.AcceptAsync(Welcome);
        Assert.Equal(new PipeTrayState(new PcDesktopState(true, false, false)), await server.ReadAsync());
    }
}
