using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>
/// Whether the speech host has to keep the speech services closed: game mode, as the tray reports it
/// (<c>tray_state</c>, docs/11 T91). Without a tray they run, since nobody is signed in then.
/// </summary>
/// <remarks>
/// Two gaps do not bring whisper-svc back into the memory of the GPU in the middle of a game: a tray that is gone
/// for a moment (restart, update, lost pipe) while game mode is on counts for <see cref="DropWait"/> more, and a
/// service that starts while someone is signed in first gives the tray <see cref="StartWait"/> to report.
/// </remarks>
public sealed class SpeechPause : IDisposable
{
    public static readonly TimeSpan DropWait = TimeSpan.FromMinutes(2);

    /// <summary>Above the longest wait between two connection attempts of the tray (30 s).</summary>
    public static readonly TimeSpan StartWait = TimeSpan.FromSeconds(35);

    private readonly object _gate = new();
    private readonly Func<TrayInfo?> _tray;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    // Continuations run elsewhere: Update is called from the tray's read loop, under _gate.
    private TaskCompletionSource _paused = NewSignal();
    private TaskCompletionSource _running = NewSignal();
    private ITimer? _gap;
    private object? _gapId;
    private bool _disposed;

    /// <param name="tray">The attached tray (<see cref="TrayHub.Tray"/>); call <see cref="Update"/> when it changes.</param>
    /// <param name="signedIn">Someone is signed in, so a tray is expected.</param>
    public SpeechPause(Func<TrayInfo?> tray, bool signedIn, TimeProvider time, ILogger log)
    {
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        (signedIn ? _paused : _running).SetResult();
        lock (_gate)
        {
            if (signedIn) StartGap(StartWait);
        }
        Update();
    }

    public bool Paused => WhenPaused.IsCompleted;

    /// <summary>Completed while the services have to stay closed.</summary>
    public Task WhenPaused { get { lock (_gate) return _paused.Task; } }

    /// <summary>Completed while the services may run.</summary>
    public Task WhenRunning { get { lock (_gate) return _running.Task; } }

    /// <summary>Looks at the tray again. Any thread.</summary>
    public void Update()
    {
        lock (_gate)
        {
            if (_disposed) return;
            if (_tray()?.Pc is { } pc)
            {
                _gap?.Dispose();
                _gap = null;
                Set(pc.GameMode, pc.GameMode ? "game mode is on: the speech services stay closed" : "game mode is off: the speech services may run");
            }
            // Gone, or attached and about to report: what was last known holds for a while.
            else if (_paused.Task.IsCompleted && _gap is null) StartGap(DropWait);
        }
    }

    private void StartGap(TimeSpan wait)
    {
        var id = new object();
        _gapId = id;
        _gap = _time.CreateTimer(_ => EndGap(id), null, wait, Timeout.InfiniteTimeSpan);
    }

    private void EndGap(object id)
    {
        lock (_gate)
        {
            // A timer that fired while the tray reported is no longer the current one.
            if (_disposed || _gap is null || _gapId != id) return;
            _gap.Dispose();
            _gap = null;
            Set(false, "no tray reports game mode: the speech services may run");
        }
    }

    private void Set(bool paused, string why)
    {
        if (_paused.Task.IsCompleted == paused) return;
        _log.LogDebug("{Why}", why); // the speech host logs what it does about it
        if (paused)
        {
            _running = NewSignal();
            _paused.SetResult();
        }
        else
        {
            _paused = NewSignal();
            _running.SetResult();
        }
    }

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _gap?.Dispose();
            _gap = null;
        }
    }
}
