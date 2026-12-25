using System.Runtime.InteropServices;
using Windows.Media.Control;

namespace ShadowTray;

/// <summary>A media session's playback state as far as <c>pc_media</c> cares (SMTC <c>PlaybackStatus</c>).</summary>
public enum MediaPlayback
{
    Playing,
    Paused,

    /// <summary>Closed, opened, changing, stopped: neither playing nor paused.</summary>
    Other,
}

/// <summary>One media session (an SMTC session: a browser tab, a player). An interface so tests never touch real media.</summary>
public interface IMediaSession
{
    MediaPlayback Status { get; }

    /// <summary>Each true when the app accepted the command; false (or a fault) when it refused.</summary>
    Task<bool> PauseAsync();

    Task<bool> PlayAsync();

    Task<bool> NextAsync();

    Task<bool> PreviousAsync();
}

/// <summary>
/// The sessions now; <c>Current</c> is the one the Windows media flyout shows, or null. It is the same session as
/// one of <c>Sessions</c> but may be a separate object (SMTC hands out a new wrapper): it is used as given, never
/// looked up in <c>Sessions</c> (several tabs of one browser share an app id).
/// </summary>
public sealed record MediaSnapshot(IReadOnlyList<IMediaSession> Sessions, IMediaSession? Current);

/// <summary>Reads the media sessions of the signed-in user (SMTC).</summary>
public interface IMediaTransport
{
    /// <summary>The sessions now; null when SMTC is not available on this PC (answered <c>unsupported</c>).</summary>
    MediaSnapshot? Read();
}

/// <summary>What one <c>pc_media</c> call came to (<see cref="PcMediaControl.Run"/>).</summary>
/// <param name="Code">A <see cref="PcResponseCodes"/> value.</param>
/// <param name="Already">Done without sending anything: <c>pause</c> with nothing playing, <c>play</c> with something playing.</param>
public sealed record MediaOutcome(string Code, bool Already = false);

/// <summary>
/// <c>pc_media</c> (docs/11 T77 decision 1): SMTC only, never media keys and no key fallback. <c>pause</c> and
/// <c>play</c> are separate and idempotent (<c>VK_MEDIA_PLAY_PAUSE</c> is a stateless toggle: "duraklat" with
/// nothing playing would start playback).
/// </summary>
/// <remarks>
/// <para>
/// Session choice: <c>pause</c> pauses every session in <see cref="MediaPlayback.Playing"/>, the current one included ("stop what plays");
/// with none playing it is <c>done</c> with <c>already</c> and nothing is sent. <c>play</c>: something already
/// playing = <c>done</c> with <c>already</c>; else the current session (the flyout's) when it is paused, else a
/// paused session (SMTC gives no pause time, so the last one in the manager's list stands for "most recently
/// paused"), else the current session whatever its state. <c>next</c> / <c>previous</c>: the playing session, else
/// the current one. No session at all, or none that fits: <c>no_media</c>.
/// </para>
/// <para>
/// A session whose state cannot be read makes the whole call fail (never "nothing playing": <c>pause</c> would
/// answer <c>already</c> without pausing anything). A command the app refused (or that failed / did not answer within <see cref="CallTimeout"/>) is <c>locked</c>
/// when the session is locked now (docs/11 T77 decision 4: SMTC is expected to work while locked, so a
/// failure then is reported as the lock), else <c>failed</c>. <c>pause</c> over several sessions is <c>done</c>
/// when at least one paused.
/// </para>
/// </remarks>
public sealed class PcMediaControl
{
    /// <summary>
    /// The most one SMTC call may take. The service waits 9 s for the tray's answer (<c>TrayHubOptions.TrayWait</c>);
    /// several sessions are paused at the same time, so the whole call stays under this plus the session read.
    /// </summary>
    public static readonly TimeSpan CallTimeout = TimeSpan.FromSeconds(4);

    public static readonly IReadOnlySet<string> Ops = new HashSet<string>(StringComparer.Ordinal) { "pause", "play", "next", "previous" };

    private readonly IMediaTransport _transport;
    private readonly Func<bool> _isLocked;
    private readonly TimeSpan _timeout;

    /// <param name="timeout">Tests only; null = <see cref="CallTimeout"/>.</param>
    public PcMediaControl(IMediaTransport transport, Func<bool> isLocked, TimeSpan? timeout = null)
    {
        _transport = transport ?? throw new ArgumentNullException(nameof(transport));
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
        _timeout = timeout ?? CallTimeout;
    }

    /// <summary>
    /// <c>pause</c> before something new starts to play (T95.7), which waits at most <paramref name="limit"/> for it. When
    /// the sessions were not read by then nothing is sent any more: it could pause what has started meanwhile.
    /// </summary>
    public MediaOutcome PauseWithin(TimeSpan limit)
    {
        // Whoever comes first: the pause is sent, or it is given up.
        var decided = 0;
        bool First() => Interlocked.Exchange(ref decided, 1) == 0;
        var pause = Task.Run(() => Run("pause", First));
        if (pause.Wait(limit)) return pause.Result;
        First();
        return new MediaOutcome(PcResponseCodes.Failed);
    }

    /// <summary>Runs <paramref name="op"/> (one of <see cref="Ops"/>, already checked). Never throws for SMTC errors.</summary>
    public MediaOutcome Run(string op) => Run(op, () => true);

    /// <param name="maySend">Asked once, right before a pause is sent.</param>
    private MediaOutcome Run(string op, Func<bool> maySend)
    {
        MediaSnapshot? snap;
        try
        {
            snap = _transport.Read();
        }
        catch
        {
            return Fail();
        }
        if (snap is null) return new MediaOutcome(PcResponseCodes.Unsupported);
        if (snap.Sessions.Count == 0 && snap.Current is null) return new MediaOutcome(PcResponseCodes.NoMedia);
        // Every state read once, up front; one that cannot be read fails the call (locked / failed).
        Dictionary<IMediaSession, MediaPlayback> status;
        try
        {
            status = new Dictionary<IMediaSession, MediaPlayback>(ReferenceEqualityComparer.Instance);
            foreach (var s in snap.Sessions) status[s] = s.Status;
            if (snap.Current is { } cur && !status.ContainsKey(cur)) status[cur] = cur.Status;
        }
        catch
        {
            return Fail();
        }
        var playing = snap.Sessions.Where(s => status[s] == MediaPlayback.Playing).ToList();
        switch (op)
        {
            case "pause":
                // The current session is a target too when it plays: it may be a separate object from its entry in
                // the list (or missing from it), so a playing current with nothing playing in the list must still be
                // paused, not answered "already". When it is the same session as a listed one under another wrapper
                // it is paused twice; PauseAsync is idempotent, so that is harmless.
                var targets = new List<IMediaSession>(playing);
                if (snap.Current is { } pc && status[pc] == MediaPlayback.Playing && !targets.Contains(pc, ReferenceEqualityComparer.Instance))
                    targets.Add(pc);
                if (targets.Count == 0) return new MediaOutcome(PcResponseCodes.Done, Already: true);
                if (!maySend()) return Fail();
                var results = Task.WhenAll(targets.Select(s => Call(s.PauseAsync))).GetAwaiter().GetResult();
                return results.Any(ok => ok) ? new MediaOutcome(PcResponseCodes.Done) : Fail();
            case "play":
                if (playing.Count > 0) return new MediaOutcome(PcResponseCodes.Done, Already: true);
                // The current session counts as playing too (it may not be in the list as the same object).
                if (snap.Current is { } p && status[p] == MediaPlayback.Playing) return new MediaOutcome(PcResponseCodes.Done, Already: true);
                var target = snap.Current is { } c && status[c] == MediaPlayback.Paused
                    ? c
                    : snap.Sessions.LastOrDefault(s => status[s] == MediaPlayback.Paused) ?? snap.Current;
                if (target is null) return new MediaOutcome(PcResponseCodes.NoMedia);
                return Call(target.PlayAsync).GetAwaiter().GetResult() ? new MediaOutcome(PcResponseCodes.Done) : Fail();
            case "next":
            case "previous":
                var session = playing.FirstOrDefault() ?? snap.Current;
                if (session is null) return new MediaOutcome(PcResponseCodes.NoMedia);
                var ok = Call(op == "next" ? session.NextAsync : session.PreviousAsync).GetAwaiter().GetResult();
                return ok ? new MediaOutcome(PcResponseCodes.Done) : Fail();
            default:
                return new MediaOutcome(PcResponseCodes.Rejected);
        }
    }

    private MediaOutcome Fail() => new(_isLocked() ? PcResponseCodes.Locked : PcResponseCodes.Failed);

    /// <summary>One SMTC call: false when it refused, faulted or took longer than the timeout.</summary>
    private async Task<bool> Call(Func<Task<bool>> command)
    {
        try
        {
            return await command().WaitAsync(_timeout).ConfigureAwait(false);
        }
        catch
        {
            return false;
        }
    }
}

/// <summary>
/// SMTC (<c>GlobalSystemMediaTransportControlsSessionManager</c>, Windows.Media.Control): the media sessions of the
/// user the tray runs as. Needs the Windows 10 2004 (19041) projection (the tray's target framework).
/// </summary>
public sealed class SmtcMediaTransport : IMediaTransport
{
    private readonly object _gate = new();
    private GlobalSystemMediaTransportControlsSessionManager? _manager;

    public MediaSnapshot? Read()
    {
        var manager = Manager();
        if (manager is null) return null;
        IMediaSession[] sessions = [.. manager.GetSessions().Select(s => new SmtcSession(s))];
        // Used as Windows gives it: matching it to a list entry by app id would pick the wrong tab of a browser.
        var current = manager.GetCurrentSession();
        return new MediaSnapshot(sessions, current is null ? null : new SmtcSession(current));
    }

    // REGDB_E_CLASSNOTREG: the WinRT class is not there (SMTC not available on this Windows).
    private const int ClassNotRegistered = unchecked((int)0x80040154);

    /// <summary>
    /// The manager, requested once; null when SMTC is not available on this PC (<c>unsupported</c>). Any other
    /// failure (a timeout, a passing COM error) throws, so the call answers <c>locked</c> / <c>failed</c>; the next
    /// call asks again.
    /// </summary>
    private GlobalSystemMediaTransportControlsSessionManager? Manager()
    {
        lock (_gate)
        {
            if (_manager is not null) return _manager;
        }
        GlobalSystemMediaTransportControlsSessionManager? m;
        try
        {
            m = GlobalSystemMediaTransportControlsSessionManager.RequestAsync().AsTask().WaitAsync(PcMediaControl.CallTimeout).GetAwaiter().GetResult();
        }
        catch (Exception e) when (e is TypeLoadException or PlatformNotSupportedException or NotSupportedException ||
                                  (e is COMException c && c.HResult == ClassNotRegistered))
        {
            return null;
        }
        lock (_gate)
        {
            _manager ??= m;
            return _manager;
        }
    }

    private sealed class SmtcSession(GlobalSystemMediaTransportControlsSession session) : IMediaSession
    {
        public MediaPlayback Status => session.GetPlaybackInfo()?.PlaybackStatus switch
        {
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing => MediaPlayback.Playing,
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused => MediaPlayback.Paused,
            _ => MediaPlayback.Other,
        };

        public Task<bool> PauseAsync() => session.TryPauseAsync().AsTask();

        public Task<bool> PlayAsync() => session.TryPlayAsync().AsTask();

        public Task<bool> NextAsync() => session.TrySkipNextAsync().AsTask();

        public Task<bool> PreviousAsync() => session.TrySkipPreviousAsync().AsTask();
    }
}
