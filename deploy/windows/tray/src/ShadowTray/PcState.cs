using System.Runtime.InteropServices;
using Microsoft.Win32;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>Where the desktop flags come from. An interface so tests can drive them.</summary>
public interface IDesktopProbe : IDisposable
{
    /// <summary>Whether this session is locked now; null when it cannot be read.</summary>
    bool? QueryLocked();

    /// <summary>Whether a full-screen application (D3D full screen or "busy") has the screen.</summary>
    bool QueryFullscreen();

    /// <summary>The session was locked (true) or unlocked (false).</summary>
    event Action<bool>? LockChanged;
}

/// <summary>
/// The real probe (docs/11 D1): lock and unlock from the session-switch notifications
/// (<see cref="SystemEvents.SessionSwitch"/>), the starting value from
/// <c>WTSQuerySessionInformation(WTSSessionInfoEx)</c>; full screen from
/// <c>SHQueryUserNotificationState</c> (<c>QUNS_BUSY</c> or <c>QUNS_RUNNING_D3D_FULL_SCREEN</c>).
/// </summary>
public sealed class WindowsDesktopProbe : IDesktopProbe
{
    public WindowsDesktopProbe() => SystemEvents.SessionSwitch += OnSessionSwitch;

    public event Action<bool>? LockChanged;

    private void OnSessionSwitch(object? sender, SessionSwitchEventArgs e)
    {
        switch (e.Reason)
        {
            case SessionSwitchReason.SessionLock:
                LockChanged?.Invoke(true);
                break;
            case SessionSwitchReason.SessionUnlock:
                LockChanged?.Invoke(false);
                break;
        }
    }

    public bool QueryFullscreen()
    {
        try
        {
            return SHQueryUserNotificationState(out var state) == 0 && state is QUNS_BUSY or QUNS_RUNNING_D3D_FULL_SCREEN;
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            return false;
        }
    }

    public bool? QueryLocked()
    {
        IntPtr buffer = IntPtr.Zero;
        try
        {
            if (!WTSQuerySessionInformation(IntPtr.Zero, WTS_CURRENT_SESSION, WTSSessionInfoEx, out buffer, out var bytes) ||
                buffer == IntPtr.Zero || bytes < InfoExMinBytes)
                return null;
            var copy = new byte[InfoExMinBytes];
            Marshal.Copy(buffer, copy, 0, copy.Length);
            return LockedFromInfoEx(copy);
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            return null;
        }
        finally
        {
            if (buffer != IntPtr.Zero) WTSFreeMemory(buffer);
        }
    }

    /// <summary>
    /// The lock flag of a <c>WTSINFOEXW</c>: <c>DWORD Level</c> (must be 1), then the
    /// <c>WTSINFOEX_LEVEL_W</c> union at offset 8 (it holds <c>LARGE_INTEGER</c>s, so it is
    /// 8-byte aligned on x86 and x64), whose <c>WTSINFOEX_LEVEL1_W</c> starts with
    /// <c>ULONG SessionId</c> (8), <c>WTS_CONNECTSTATE_CLASS SessionState</c> (12),
    /// <c>LONG SessionFlags</c> (16). Null when the level or the flag is not known.
    /// </summary>
    public static bool? LockedFromInfoEx(ReadOnlySpan<byte> info)
    {
        if (info.Length < InfoExMinBytes) return null;
        if (BitConverter.ToInt32(info[..4]) != 1) return null;
        return BitConverter.ToInt32(info.Slice(SessionFlagsOffset, 4)) switch
        {
            WTS_SESSIONSTATE_LOCK => true,
            WTS_SESSIONSTATE_UNLOCK => false,
            _ => null,
        };
    }

    public void Dispose() => SystemEvents.SessionSwitch -= OnSessionSwitch;

    private const int QUNS_BUSY = 2;
    private const int QUNS_RUNNING_D3D_FULL_SCREEN = 3;
    private const uint WTS_CURRENT_SESSION = 0xFFFFFFFF;
    private const int WTSSessionInfoEx = 25;
    private const int SessionFlagsOffset = 16;
    private const int InfoExMinBytes = SessionFlagsOffset + sizeof(int);
    private const int WTS_SESSIONSTATE_LOCK = 0;
    private const int WTS_SESSIONSTATE_UNLOCK = 1;

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int state);

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "WTSQuerySessionInformationW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSQuerySessionInformation(IntPtr server, uint sessionId, int infoClass, out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr memory);
}

/// <summary>
/// The tray's <c>pc_state</c> source (docs/11 D1, docs/13 §3.2 <c>tray_state</c>): locked,
/// fullscreen and game mode. Raises <see cref="Changed"/> only when a flag changes.
/// </summary>
/// <remarks>
/// Lock follows the probe's events (starting from its query; unknown counts as unlocked).
/// Full screen and game mode have no event, so they are polled every <c>poll</c> interval;
/// <see cref="Refresh"/> re-reads them at once (the tray calls it after it changed game mode).
/// </remarks>
public sealed class PcStateMonitor : IDisposable
{
    public static readonly TimeSpan DefaultPoll = TimeSpan.FromSeconds(2);

    private readonly IDesktopProbe _probe;
    private readonly Func<bool> _gameMode;
    private readonly Func<bool?> _speechContainersLeft;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly TimeSpan _poll;
    private readonly object _gate = new();
    private readonly bool _gameModeControl;
    private PcDesktopState _current;
    private bool _locked;
    private bool _lockEventSeen;
    private ITimer? _timer;
    private bool _started;
    private bool _disposed;

    /// <param name="gameMode">Game mode now (<see cref="GameModeController.On"/>).</param>
    /// <param name="gameModeControl">Reported as <see cref="PcDesktopState.GameModeControl"/>: this tray runs the game-mode actions (T91).</param>
    /// <param name="speechContainersLeft">Reported while game mode is on (<see cref="GameModeController.SpeechContainersLeft"/>); null = never.</param>
    public PcStateMonitor(IDesktopProbe probe, Func<bool> gameMode, Action<string> log, TimeProvider? time = null, TimeSpan? poll = null,
        bool gameModeControl = false, Func<bool?>? speechContainersLeft = null)
    {
        _speechContainersLeft = speechContainersLeft ?? (() => null);
        _gameModeControl = gameModeControl;
        _current = new PcDesktopState(false, false, false, gameModeControl);
        _probe = probe ?? throw new ArgumentNullException(nameof(probe));
        _gameMode = gameMode ?? throw new ArgumentNullException(nameof(gameMode));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
        _poll = poll ?? DefaultPoll;
        if (_poll <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(poll));
    }

    /// <summary>A flag changed; the argument is the new state. May be raised on any thread.</summary>
    public event Action<PcDesktopState>? Changed;

    public PcDesktopState Current
    {
        get { lock (_gate) return _current; }
    }

    /// <summary>Reads the starting state, subscribes to lock events and starts polling (once).</summary>
    public void Start()
    {
        lock (_gate)
        {
            if (_started || _disposed) return;
            _started = true;
        }
        // Subscribed before the query, so no lock change between the two is missed; an event
        // that arrives while the query runs is newer than its answer and wins.
        _probe.LockChanged += OnLockChanged;
        var queried = SafeQueryLocked() ?? false;
        lock (_gate)
        {
            if (!_lockEventSeen) _locked = queried;
        }
        Refresh();
        var timer = _time.CreateTimer(_ => Refresh(), null, _poll, _poll);
        lock (_gate)
        {
            if (_disposed) timer.Dispose();
            else _timer = timer;
        }
    }

    private void OnLockChanged(bool locked)
    {
        lock (_gate)
        {
            _locked = locked;
            _lockEventSeen = true;
        }
        Refresh();
    }

    /// <summary>Re-reads full screen and game mode and raises <see cref="Changed"/> if anything differs.</summary>
    public void Refresh()
    {
        bool fullscreen, gameMode;
        bool? containersLeft;
        try
        {
            fullscreen = _probe.QueryFullscreen();
            gameMode = _gameMode();
            containersLeft = gameMode ? _speechContainersLeft() : null;
        }
        catch (Exception e)
        {
            _log($"warning: desktop state not readable: {e.GetType().Name}");
            return;
        }
        PcDesktopState next;
        lock (_gate)
        {
            if (_disposed) return;
            next = new PcDesktopState(_locked, fullscreen, gameMode, _gameModeControl, containersLeft);
            if (next == _current) return;
            _current = next;
        }
        try
        {
            Changed?.Invoke(next);
        }
        catch (Exception e)
        {
            _log($"error: desktop state listener failed: {e.GetType().Name}: {e.Message}");
        }
    }

    private bool? SafeQueryLocked()
    {
        try
        {
            return _probe.QueryLocked();
        }
        catch (Exception e)
        {
            _log($"warning: lock state not readable: {e.GetType().Name}");
            return null;
        }
    }

    public void Dispose()
    {
        ITimer? timer;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            timer = _timer;
            _timer = null;
        }
        timer?.Dispose();
        _probe.LockChanged -= OnLockChanged;
    }
}

/// <summary>
/// Sends <c>tray_state</c> on every attach of the pipe and whenever the desktop state changes
/// (only then: an unchanged state is not sent again on the same connection). The state is read
/// when the write's turn comes, so a slow write never sends an older state after a newer one.
/// </summary>
public sealed class TrayStateReporter : IDisposable
{
    private readonly AgentPipe _pipe;
    private readonly PcStateMonitor _monitor;
    private readonly Action<string> _log;
    private readonly SemaphoreSlim _sendGate = new(1, 1);
    private long? _sentOn;
    private PcDesktopState? _sent;

    public TrayStateReporter(AgentPipe pipe, PcStateMonitor monitor, Action<string> log)
    {
        _pipe = pipe ?? throw new ArgumentNullException(nameof(pipe));
        _monitor = monitor ?? throw new ArgumentNullException(nameof(monitor));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _pipe.Attached += OnAttached;
        _monitor.Changed += OnChanged;
    }

    private void OnAttached(long connection) => _ = PushAsync(connection);

    private void OnChanged(PcDesktopState state)
    {
        if (_pipe.CurrentConnection is { } connection) _ = PushAsync(connection);
    }

    /// <summary>Sends the current state on <paramref name="connection"/> unless it was the last sent there. Never faults.</summary>
    internal async Task PushAsync(long connection)
    {
        try
        {
            await _sendGate.WaitAsync().ConfigureAwait(false);
            try
            {
                var state = _monitor.Current;
                if (_sentOn == connection && _sent == state) return;
                if (await _pipe.SendAsync(new PipeTrayState(state), connection).ConfigureAwait(false))
                {
                    _sentOn = connection;
                    _sent = state;
                }
            }
            finally
            {
                _sendGate.Release();
            }
        }
        catch (Exception e)
        {
            _log($"error: tray_state not sent: {e.GetType().Name}");
        }
    }

    public void Dispose()
    {
        _pipe.Attached -= OnAttached;
        _monitor.Changed -= OnChanged;
    }
}
