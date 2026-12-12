using System.Diagnostics;

namespace ShadowTray;

/// <summary>What the tray can see of a running Battle.net client.</summary>
public enum BattleNetState
{
    /// <summary>No <c>Battle.net</c> process.</summary>
    NotRunning,

    /// <summary>A <c>Battle.net</c> process, but none with a main window yet.</summary>
    Running,

    /// <summary>A <c>Battle.net</c> process with a main window (login screen or client).</summary>
    Window,
}

/// <summary>Looks at the Battle.net client's processes. An interface so tests never read the real PC. May throw.</summary>
public interface IBattleNetProcess
{
    BattleNetState Probe();
}

/// <summary>The real <see cref="IBattleNetProcess"/>: the processes named <c>Battle.net</c> of this machine.</summary>
public sealed class Win32BattleNetProcess : IBattleNetProcess
{
    public BattleNetState Probe()
    {
        var processes = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(PcGameRules.BattleNetExeName));
        try
        {
            if (processes.Length == 0) return BattleNetState.NotRunning;
            foreach (var p in processes)
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero) return BattleNetState.Window;
                }
                catch (InvalidOperationException)
                {
                    // Exited meanwhile.
                }
            }
            return BattleNetState.Running;
        }
        finally
        {
            foreach (var p in processes) p.Dispose();
        }
    }
}

/// <summary>
/// Starts Battle.net games so they open in the account's chosen region (T78.4, live 2026-12-12).
/// </summary>
/// <remarks>
/// <para>
/// <c>Battle.net.exe --exec="launch &lt;code&gt;"</c> given while Battle.net is closed starts the client and the
/// game at once, and the game then opened with the stored login region instead of the chosen one; with the client
/// already running the same command opened the right region. So when Battle.net is not running, the client is
/// started first without arguments, and the <c>--exec</c> command follows once it looks ready.
/// </para>
/// <para>
/// Ready: a <c>Battle.net</c> process has had a main window for <see cref="SettleAfterWindow"/>, or (a client that
/// starts hidden in the tray) a process has been running without a window for <see cref="ReadyWithoutWindow"/>. It
/// is checked every <see cref="PollEvery"/>; after <see cref="ReadyTimeout"/> the command is given anyway, which
/// is at worst what happened before.
/// </para>
/// <para>
/// The request path does not wait for this: the service gives a <c>pc_request</c> 9 s and
/// <see cref="PcRequestExecutor.AppRunBudget"/> is 7 s, while a cold Battle.net takes longer. <see cref="Launch"/>
/// starts the client (one shell call, like the single launch before), answers whether that worked, and leaves the
/// wait and the <c>--exec</c> to a background task; its outcome is only logged. A game asked for while that wait
/// runs is queued behind it instead of reaching the half-started client. Everything else (Steam, Battle.net
/// already running, a probe that throws) goes to the inner launcher unchanged.
/// </para>
/// </remarks>
public sealed class BattleNetAwareLauncher : IGameLauncher
{
    /// <summary>The longest the background task waits for the client before giving the command anyway.</summary>
    public static readonly TimeSpan ReadyTimeout = TimeSpan.FromSeconds(45);

    /// <summary>How long the client's window must have been there before the command (lets it finish signing in).</summary>
    public static readonly TimeSpan SettleAfterWindow = TimeSpan.FromSeconds(5);

    /// <summary>A running client that never shows a window (starts in the tray) counts as ready after this.</summary>
    public static readonly TimeSpan ReadyWithoutWindow = TimeSpan.FromSeconds(20);

    /// <summary>How often the client's processes are looked at while waiting.</summary>
    public static readonly TimeSpan PollEvery = TimeSpan.FromMilliseconds(500);

    private readonly IGameLauncher _inner;
    private readonly IBattleNetProcess _battleNet;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly Func<TimeSpan, Task> _delay;
    private readonly object _gate = new();
    private Task _pending = Task.CompletedTask;

    /// <param name="inner">Gives the actual shell calls (<see cref="DesktopUrlOpener"/>).</param>
    /// <param name="battleNet">Whether the client runs / has a window.</param>
    /// <param name="time">The clock of the wait; null = <see cref="TimeProvider.System"/>.</param>
    /// <param name="delay">Waits between two looks; null = <see cref="Task.Delay(TimeSpan)"/> (tests advance a manual clock).</param>
    public BattleNetAwareLauncher(IGameLauncher inner, IBattleNetProcess battleNet, Action<string> log, TimeProvider? time = null,
        Func<TimeSpan, Task>? delay = null)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        _battleNet = battleNet ?? throw new ArgumentNullException(nameof(battleNet));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
        _delay = delay ?? (d => Task.Delay(d));
    }

    /// <summary>The background work of the last cold start (wait + <c>--exec</c>s); completed when there is none. For tests.</summary>
    public Task Pending
    {
        get { lock (_gate) return _pending; }
    }

    public bool Launch(string target, string? arguments)
    {
        if (!IsBattleNetCommand(target, arguments)) return _inner.Launch(target, arguments);

        TaskCompletionSource<bool>? started = null;
        lock (_gate)
        {
            if (!_pending.IsCompleted)
            {
                // The client is being started (or its queued games given) for an earlier game: this one follows.
                _log("game: Battle.net is still starting; the launch is queued behind it");
                _pending = Then(_pending, target, arguments);
                return true;
            }

            BattleNetState state;
            try
            {
                state = _battleNet.Probe();
            }
            catch (Exception e)
            {
                _log($"warning: game: could not check whether Battle.net runs ({e.GetType().Name}); launching directly");
                state = BattleNetState.Running;
            }
            if (state == BattleNetState.NotRunning)
            {
                // Marked as starting before the client is started (the shell call can take seconds), so a game asked
                // for meanwhile (requests run in parallel) is queued instead of starting the client again or reaching
                // it half-started. The wait only runs when the start worked; this game only follows then.
                started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var ready = started.Task.ContinueWith(t => t.Result ? Task.Run(WaitReadyAsync) : Task.CompletedTask,
                    CancellationToken.None, TaskContinuationOptions.None, TaskScheduler.Default).Unwrap();
                _pending = Then(ready, target, arguments, onlyIf: started.Task);
            }
        }
        if (started is null) return _inner.Launch(target, arguments);

        _log("game: Battle.net is not running; starting it first");
        var ok = false;
        try
        {
            ok = _inner.Launch(target, null);
            return ok;
        }
        finally
        {
            started.SetResult(ok);
        }
    }

    /// <summary>A Battle.net.exe command with arguments (the <c>--exec</c> of <see cref="PcGameRules.LaunchCommand"/>).</summary>
    private static bool IsBattleNetCommand(string target, string? arguments) =>
        !string.IsNullOrEmpty(arguments)
        && string.Equals(Path.GetFileName(target), PcGameRules.BattleNetExeName, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Gives the command after <paramref name="before"/> (unless <paramref name="onlyIf"/> says the client did not
    /// start: that game was already answered as failed); failures are logged only.
    /// </summary>
    private Task Then(Task before, string target, string? arguments, Task<bool>? onlyIf = null) =>
        before.ContinueWith(_ =>
        {
            if (onlyIf is { Result: false }) return;
            try
            {
                if (!_inner.Launch(target, arguments)) _log("warning: game: Battle.net started, but the game could not be launched");
                else _log("game: launched through the started Battle.net");
            }
            catch (Exception e)
            {
                _log($"warning: game: launching after Battle.net started failed ({e.GetType().Name})");
            }
        }, CancellationToken.None, TaskContinuationOptions.None, TaskScheduler.Default);

    /// <summary>Waits until the client looks ready or <see cref="ReadyTimeout"/> passed. Never throws.</summary>
    private async Task WaitReadyAsync()
    {
        var started = _time.GetTimestamp();
        TimeSpan? runningSince = null, windowSince = null;
        while (true)
        {
            var elapsed = _time.GetElapsedTime(started);
            if (elapsed >= ReadyTimeout)
            {
                _log($"warning: game: Battle.net did not look ready within {ReadyTimeout.TotalSeconds:0} s; launching anyway");
                return;
            }
            BattleNetState state;
            try
            {
                state = _battleNet.Probe();
            }
            catch
            {
                state = BattleNetState.NotRunning;
            }
            switch (state)
            {
                case BattleNetState.NotRunning:
                    // Not up yet, or restarted itself (an update): start over.
                    runningSince = windowSince = null;
                    break;
                case BattleNetState.Running:
                    // A window seen once still counts: the login window closes before the client's opens.
                    runningSince ??= elapsed;
                    break;
                case BattleNetState.Window:
                    runningSince ??= elapsed;
                    windowSince ??= elapsed;
                    break;
            }
            if (windowSince is { } w && elapsed - w >= SettleAfterWindow)
            {
                _log($"game: Battle.net is ready after {elapsed.TotalSeconds:0.0} s");
                return;
            }
            if (windowSince is null && runningSince is { } r && elapsed - r >= ReadyWithoutWindow)
            {
                _log($"game: Battle.net runs without a window after {elapsed.TotalSeconds:0.0} s; launching");
                return;
            }
            try
            {
                await _delay(PollEvery).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                _log($"warning: game: waiting for Battle.net failed ({e.GetType().Name}); launching");
                return;
            }
        }
    }
}
