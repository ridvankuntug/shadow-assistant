using Microsoft.Extensions.Logging;
using Shadow.Pipe;

namespace ShadowAgent;

public sealed class MirrorOptions
{
    /// <summary>docs/13 §7.4: a round every 60 s (counted from the end of the previous round).</summary>
    public TimeSpan Interval { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>
    /// Wait for one Core answer (<c>mirror_list</c> or <c>mirror_chunk</c>); then the round is
    /// abandoned. The Core keeps hashing a first large listing after we gave up and caches the
    /// hashes, so a later round's list comes back faster.
    /// </summary>
    public TimeSpan CoreTimeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>Wait for one tray answer (<c>mirror_scan</c>, <c>mirror_ack</c>); then the round is abandoned.</summary>
    public TimeSpan TrayTimeout { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>The roots synced each round, in this order.</summary>
    public IReadOnlyList<MirrorRoot> Roots { get; init; } = [MirrorRoot.Data, MirrorRoot.Daily];
}

/// <summary>
/// One answer of the Core to a mirror request: <see cref="Frame"/> is
/// <see cref="AgentInbound.MirrorList"/>, <see cref="AgentInbound.MirrorChunk"/>,
/// <see cref="AgentInbound.Error"/> or <see cref="AgentInbound.MirrorInvalid"/>; or the request is
/// <see cref="Lost"/> (session ended, send failed, no answer in time): the round is abandoned.
/// </summary>
public readonly record struct MirrorCoreResult(AgentInbound? Frame, string? Lost)
{
    public static MirrorCoreResult Gone(string why) => new(null, why);
}

/// <summary>
/// The Core side of one round, bound to one welcomed session with the Pi
/// (<see cref="AgentLink.OpenMirror"/>): once that session ends every request is lost.
/// </summary>
public interface IMirrorCore
{
    /// <summary>The session this was opened on is still the live one, and still the Pi.</summary>
    bool Alive { get; }
    /// <summary>Cancelled once that session ends or the link is retargeted (the development switch going on).</summary>
    CancellationToken Ended { get; }
    Task<MirrorCoreResult> ListAsync(MirrorRoot root, CancellationToken ct);
    Task<MirrorCoreResult> GetAsync(MirrorRoot root, string path, long offset, CancellationToken ct);
}

/// <summary>
/// One answer of the tray: <see cref="Reply"/> is <see cref="PipeMirrorScan"/> or
/// <see cref="PipeMirrorAck"/> (null for a non-final put, which has no answer);
/// <see cref="Invalid"/>: the tray answered with a message that failed the schema
/// (<see cref="InvalidReason"/> says why, as the pipe schema check put it);
/// <see cref="Lost"/>: the tray left or did not answer in time (the round is abandoned).
/// </summary>
public readonly record struct MirrorTrayResult(PipeMessage? Reply, string? Lost, bool Invalid = false, string? InvalidReason = null)
{
    public static MirrorTrayResult Gone(string why) => new(null, why);
}

/// <summary>The tray side of one round, bound to one tray connection (<see cref="TrayHub.OpenMirror"/>).</summary>
public interface IMirrorTray
{
    bool Alive { get; }
    /// <summary>Cancelled once that tray connection ends (also when the service closes it).</summary>
    CancellationToken Ended { get; }
    Task<MirrorTrayResult> ScanAsync(MirrorRoot root, TimeSpan timeout, CancellationToken ct);
    /// <summary>Sends one chunk; a final one waits for its <c>mirror_ack</c>.</summary>
    Task<MirrorTrayResult> PutAsync(PipeMirrorPut put, TimeSpan timeout, CancellationToken ct);
    Task<MirrorTrayResult> DeleteAsync(MirrorRoot root, string path, TimeSpan timeout, CancellationToken ct);
}

/// <summary>Relative mirror paths as the service accepts them from the Core and the tray (docs/13 §7.4, §8.5).</summary>
public static class MirrorPath
{
    public const int MaxChars = PipeSerializer.MaxPathChars;

    private static readonly HashSet<string> ReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    /// <summary>
    /// Forward-slash relative path: not empty, at most <see cref="MaxChars"/>, no backslash, no
    /// leading <c>/</c>, no empty / <c>.</c> / <c>..</c> segment, no <c>:</c> (drive, stream), no
    /// control character or other character Windows cannot store (<c>&lt;&gt;"|?*</c>), no
    /// reserved device name (<c>CON</c>, <c>NUL.txt</c>, ...), no segment ending in a dot or a
    /// space, and not under the top-level <c>dev</c> folder (any case). The trailing dot / space
    /// rule is there because Windows drops them: <c>dev./x</c> or <c>dev /x</c> would land in
    /// <c>dev\</c>, and <c>a.</c> is the same file as <c>a</c>. A path this rejects is never
    /// fetched and never deleted (a name the PC cannot hold would otherwise be fetched again and
    /// refused by the tray every round).
    /// </summary>
    public static bool IsValid(string? path)
    {
        if (string.IsNullOrEmpty(path) || path.Length > MaxChars) return false;
        if (path[0] == '/') return false;
        foreach (var c in path)
        {
            if (c < 0x20 || c == 0x7f || c is '\\' or ':' or '<' or '>' or '"' or '|' or '?' or '*') return false;
        }
        var segments = path.Split('/');
        foreach (var s in segments)
        {
            if (s.Length == 0 || s is "." or "..") return false;
            if (s[^1] is '.' or ' ') return false;
            var dot = s.IndexOf('.');
            if (ReservedNames.Contains(dot < 0 ? s : s[..dot])) return false;
        }
        return !string.Equals(segments[0], "dev", StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>
/// The service side of the mirror (docs/13 §7.4, M6, T14.6): compares the tray's target folder
/// with the Pi's listing per root, fetches new and changed files from the Core chunk by chunk,
/// hands them to the tray and asks it to delete files the Pi no longer has.
/// </summary>
/// <remarks>
/// <para>
/// One round at a time, run by <see cref="RunAsync"/>: after <see cref="Trigger"/> (a welcomed
/// session with the Pi, a tray attaching) and <see cref="MirrorOptions.Interval"/> after the
/// previous round ended. A round binds to one Pi session and one tray connection; either ending,
/// the development switch going on, or an answer not arriving in time, abandons it at once: one
/// cancellation token per round is linked to all of them (a wait for either side ends with it),
/// and before every message to either side both must still be live, so nothing more is sent.
/// The next round recomputes everything. Nothing is queued between rounds.
/// </para>
/// <para>
/// Flow control: one request in flight. Chunks of a file go to the tray one at a time (the pipe
/// write is the back-pressure); the next file starts only after the tray's <c>mirror_ack</c> of
/// the previous one.
/// </para>
/// <para>
/// Never against the development Core: <see cref="AgentLink.OpenMirror"/> gives no session while
/// the switch is on or the welcomed Core is not the Pi's production Core.
/// </para>
/// <para>
/// Deletes: only for a root whose Pi listing arrived and names that root (an <c>error</c>, an
/// unreadable listing or one for another root skips the root for this round: a failed list is
/// not "everything deleted"), only for valid
/// paths (<see cref="MirrorPath.IsValid"/>, never <c>dev/</c>), and never for a path the Pi lists
/// in any case spelling (the PC target is case-insensitive) or lists with unusable fields.
/// </para>
/// </remarks>
public sealed class MirrorSync
{
    private enum Outcome
    {
        Done,
        /// <summary>This file or root is left for the next round; the round goes on.</summary>
        Skipped,
        /// <summary>The round ends now.</summary>
        Abandon,
    }

    private sealed class RoundStats
    {
        public int Put;
        public int Refused;
        public int Dropped;
        public int Deleted;
        public readonly List<string> SkippedRoots = [];
        /// <summary>Why the round was abandoned, as the lost request said.</summary>
        public string? Lost;
        public bool AnyWork => Put + Refused + Dropped + Deleted > 0 || SkippedRoots.Count > 0;
    }

    private readonly MirrorOptions _opts;
    private readonly Func<IMirrorCore?> _core;
    private readonly Func<IMirrorTray?> _tray;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    private readonly object _gate = new();
    private TaskCompletionSource _signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // Last error code per root, so an unavailable root (daily without SHADOW_ASSISTANT_DIR) is
    // logged once as a warning, not every minute. Only touched by the round.
    private readonly Dictionary<MirrorRoot, string> _rootProblem = [];
    // Per root: why the tray's last mirror_scan was unreadable, and when (monotonic timestamp)
    // that was last warned about. A root that is off on the tray is answered with a scan the
    // schema refuses, every round (docs/13 §3.2, T16.3): one warning, then debug until the
    // reason changes or the scan is readable again, plus a reminder every UnreadableScanReminder.
    // Only touched by the round.
    private readonly Dictionary<MirrorRoot, (string Reason, long WarnedAt)> _unreadableScan = [];

    /// <summary>How often an unchanged unreadable <c>mirror_scan</c> of a root is warned about again.</summary>
    internal static readonly TimeSpan UnreadableScanReminder = TimeSpan.FromHours(1);

    public MirrorSync(MirrorOptions opts, Func<IMirrorCore?> core, Func<IMirrorTray?> tray, TimeProvider time, ILogger log)
    {
        _opts = opts ?? throw new ArgumentNullException(nameof(opts));
        _core = core ?? throw new ArgumentNullException(nameof(core));
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    private int _rounds;
    private int _finished;

    /// <summary>Rounds started that found both a Pi session and a tray.</summary>
    public int Rounds => Volatile.Read(ref _rounds);

    /// <summary>Of <see cref="Rounds"/>, those that have ended (done or abandoned).</summary>
    public int Finished => Volatile.Read(ref _finished);

    /// <summary>Asks for a round now (or right after the running one). Safe from any thread; repeated calls coalesce.</summary>
    public void Trigger()
    {
        lock (_gate) _signal.TrySetResult();
    }

    /// <summary>Runs rounds until <paramref name="stop"/>.</summary>
    public async Task RunAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            Task signal;
            lock (_gate) signal = _signal.Task;
            using (var tick = CancellationTokenSource.CreateLinkedTokenSource(stop))
            {
                var delay = Task.Delay(_opts.Interval, _time, tick.Token);
                await Task.WhenAny(signal, delay).ConfigureAwait(false);
                tick.Cancel();
                _ = delay.ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
            }
            if (stop.IsCancellationRequested) break;
            lock (_gate)
            {
                if (_signal.Task.IsCompleted) _signal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }
            try
            {
                await RunRoundAsync(stop).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                break;
            }
            catch (Exception e)
            {
                _log.LogError("mirror round failed: {Error}", AgentLink.Describe(e));
            }
        }
    }

    /// <summary>One round over all roots; nothing when there is no Pi session or no tray.</summary>
    internal async Task RunRoundAsync(CancellationToken ct)
    {
        var core = _core();
        var tray = _tray();
        if (core is null || tray is null)
        {
            _log.LogDebug("mirror round skipped: {Why}", core is null ? "no session with the Pi" : "no tray attached");
            return;
        }
        Interlocked.Increment(ref _rounds);
        try
        {
            // One token for the round: the service stopping, the Pi session ending (or the
            // development switch going on) and the tray leaving all end it, also mid-wait.
            using var round = CancellationTokenSource.CreateLinkedTokenSource(ct, core.Ended, tray.Ended);
            try
            {
                await RunRootsAsync(core, tray, round.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (round.IsCancellationRequested && !ct.IsCancellationRequested)
            {
                LogAbandoned(core, tray, null);
            }
        }
        finally
        {
            Interlocked.Increment(ref _finished);
        }
    }

    /// <summary>Both sides still take part in the round: checked before every message to either.</summary>
    private static bool Live(IMirrorCore core, IMirrorTray tray, CancellationToken round) =>
        !round.IsCancellationRequested && core.Alive && tray.Alive;

    private void LogAbandoned(IMirrorCore core, IMirrorTray tray, string? lost) =>
        _log.LogInformation("mirror round abandoned ({Why}); the next round starts over",
            lost == "no answer in time" ? lost : !tray.Alive ? "tray left" : !core.Alive ? "agent channel ended" : lost ?? "round ended");

    private async Task RunRootsAsync(IMirrorCore core, IMirrorTray tray, CancellationToken ct)
    {
        var stats = new RoundStats();
        foreach (var root in _opts.Roots)
        {
            if (await SyncRootAsync(root, core, tray, stats, ct).ConfigureAwait(false) == Outcome.Abandon)
            {
                LogAbandoned(core, tray, stats.Lost);
                return;
            }
        }
        if (stats.AnyWork)
        {
            _log.LogInformation("mirror round: {Put} written, {Refused} refused by the tray, {Dropped} left for the next round, {Deleted} deleted{Skipped}",
                stats.Put, stats.Refused, stats.Dropped, stats.Deleted,
                stats.SkippedRoots.Count > 0 ? $"; skipped {string.Join(", ", stats.SkippedRoots)}" : "");
        }
        else
        {
            _log.LogDebug("mirror round: nothing to do");
        }
    }

    private async Task<Outcome> SyncRootAsync(MirrorRoot root, IMirrorCore core, IMirrorTray tray, RoundStats stats, CancellationToken ct)
    {
        var wire = PipeSerializer.Wire(root);

        // 1. The tray's target folder.
        if (!Live(core, tray, ct)) return Outcome.Abandon;
        var scanResult = await tray.ScanAsync(root, _opts.TrayTimeout, ct).ConfigureAwait(false);
        if (Lost(scanResult.Lost, stats)) return Outcome.Abandon;
        if (scanResult.Reply is not PipeMirrorScan scan)
        {
            UnreadableScan(root, wire, scanResult.InvalidReason ?? "no readable answer");
            stats.SkippedRoots.Add(wire);
            return Outcome.Skipped;
        }
        if (_unreadableScan.Remove(root)) _log.LogInformation("mirror {Root}: the tray's mirror_scan is readable again", wire);
        // 2. The Pi's listing. Anything but a readable list of this very root skips the root: no
        // fetch, no delete (another root's list would make every file of this one look gone).
        if (!Live(core, tray, ct)) return Outcome.Abandon;
        var listResult = await core.ListAsync(root, ct).ConfigureAwait(false);
        if (Lost(listResult.Lost, stats)) return Outcome.Abandon;
        switch (listResult.Frame)
        {
            case AgentInbound.MirrorList list when list.Root == wire:
                if (_rootProblem.Remove(root)) _log.LogInformation("mirror {Root}: the Pi lists it again", wire);
                return await ApplyAsync(root, wire, list, scan, core, tray, stats, ct).ConfigureAwait(false);
            case AgentInbound.MirrorList:
                RootProblem(root, wire, "list_for_another_root");
                break;
            case AgentInbound.Error e:
                RootProblem(root, wire, e.Code);
                break;
            case AgentInbound.MirrorInvalid bad:
                RootProblem(root, wire, "unreadable_list");
                _log.LogDebug("mirror {Root}: unreadable mirror_list ({Reason})", wire, bad.Reason);
                break;
            default:
                RootProblem(root, wire, "unexpected_answer");
                break;
        }
        stats.SkippedRoots.Add(wire);
        return Outcome.Skipped;
    }

    /// <summary>Records why a request was lost; true when it was (the round is abandoned).</summary>
    private static bool Lost(string? lost, RoundStats stats)
    {
        if (lost is null) return false;
        stats.Lost ??= lost;
        return true;
    }

    /// <summary>
    /// The tray's scan of a root was unreadable: a warning when the reason is new or
    /// <see cref="UnreadableScanReminder"/> has passed since the last warning, debug otherwise.
    /// </summary>
    private void UnreadableScan(MirrorRoot root, string wire, string reason)
    {
        var now = _time.GetTimestamp();
        var known = _unreadableScan.TryGetValue(root, out var last) && last.Reason == reason;
        if (known && _time.GetElapsedTime(last.WarnedAt, now) < UnreadableScanReminder)
        {
            _log.LogDebug("mirror {Root}: the tray's mirror_scan was unreadable ({Reason}); root skipped this round", wire, reason);
            return;
        }
        _unreadableScan[root] = (reason, now);
        _log.LogWarning("mirror {Root}: the tray's mirror_scan was unreadable ({Reason}){Still}; root skipped until it is readable, warned again on a new reason or after {Minutes:0} min",
            wire, reason, known ? ", still" : "", UnreadableScanReminder.TotalMinutes);
    }

    /// <summary>A root's listing failed: a warning when the reason is new, quiet while it stays the same.</summary>
    private void RootProblem(MirrorRoot root, string wire, string code)
    {
        if (_rootProblem.TryGetValue(root, out var last) && last == code)
        {
            _log.LogDebug("mirror {Root} skipped ({Code})", wire, code);
            return;
        }
        _rootProblem[root] = code;
        _log.LogWarning("mirror {Root} skipped: the Pi answered {Code}; no file of it is written or deleted until it lists again", wire, code);
    }

    private async Task<Outcome> ApplyAsync(MirrorRoot root, string wire, AgentInbound.MirrorList list, PipeMirrorScan scan,
        IMirrorCore core, IMirrorTray tray, RoundStats stats, CancellationToken ct)
    {
        // Case-insensitive like the PC target. Paths the Pi lists twice in different case, or
        // with unusable fields, are neither fetched nor deleted.
        var protectedPaths = new HashSet<string>(list.Unusable, StringComparer.OrdinalIgnoreCase);
        var pi = new Dictionary<string, MirrorFile>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in list.Files)
        {
            if (!pi.TryAdd(f.Path, f)) protectedPaths.Add(f.Path);
        }
        foreach (var p in protectedPaths) pi.Remove(p);
        if (protectedPaths.Count > 0)
            _log.LogWarning("mirror {Root}: {Count} listed file(s) left alone (unusable entry or the same name in another case)", wire, protectedPaths.Count);

        var pc = new Dictionary<string, MirrorFile>(StringComparer.OrdinalIgnoreCase);
        var badTray = 0;
        foreach (var f in scan.Files)
        {
            if (MirrorPath.IsValid(f.Path)) pc.TryAdd(f.Path, f);
            else badTray++;
        }
        if (badTray > 0) _log.LogWarning("mirror {Root}: {Count} tray entries with an unusable path ignored", wire, badTray);

        // 3. New or changed files (sha256 decides; mtime is not compared).
        foreach (var f in pi.Values.OrderBy(f => f.Path, StringComparer.Ordinal))
        {
            if (pc.TryGetValue(f.Path, out var have) && have.Sha256 == f.Sha256 && have.Size == f.Size) continue;
            var outcome = await TransferAsync(root, wire, f, core, tray, stats, ct).ConfigureAwait(false);
            if (outcome == Outcome.Abandon) return Outcome.Abandon;
        }

        // 5. Files the Pi does not have (the tray deletes only what the mirror wrote itself).
        foreach (var f in pc.Values.OrderBy(f => f.Path, StringComparer.Ordinal))
        {
            if (pi.ContainsKey(f.Path) || protectedPaths.Contains(f.Path)) continue;
            if (!Live(core, tray, ct)) return Outcome.Abandon;
            var r = await tray.DeleteAsync(root, f.Path, _opts.TrayTimeout, ct).ConfigureAwait(false);
            if (Lost(r.Lost, stats)) return Outcome.Abandon;
            if (r.Reply is PipeMirrorAck { Ok: true }) stats.Deleted++;
            else _log.LogDebug("mirror {Root}: delete of {Path} not done ({Code})", wire, f.Path, (r.Reply as PipeMirrorAck)?.Code ?? "unreadable ack");
        }
        return Outcome.Done;
    }

    /// <summary>Fetches one file chunk by chunk and hands each chunk to the tray; the final one waits for the ack.</summary>
    private async Task<Outcome> TransferAsync(MirrorRoot root, string wire, MirrorFile entry, IMirrorCore core, IMirrorTray tray, RoundStats stats, CancellationToken ct)
    {
        long offset = 0;
        while (true)
        {
            if (!Live(core, tray, ct)) return Outcome.Abandon;
            var r = await core.GetAsync(root, entry.Path, offset, ct).ConfigureAwait(false);
            if (Lost(r.Lost, stats)) return Outcome.Abandon;
            if (r.Frame is not AgentInbound.MirrorChunk c)
            {
                var why = r.Frame is AgentInbound.Error e ? e.Code : "unreadable mirror_chunk";
                return Drop(wire, entry, why, stats);
            }
            // Every chunk must describe the file the listing named, at the offset asked for: a
            // different sha256 or size means the file changed since (the next round's listing
            // has the new state and the right mtime).
            if (c.Root != wire || c.Path != entry.Path || c.Offset != offset)
                return Drop(wire, entry, "chunk for another file or offset", stats);
            if (c.Sha256 != entry.Sha256 || c.Size != entry.Size)
                return Drop(wire, entry, "changed during the transfer", stats);
            var end = offset + c.DataLength;
            if (end > entry.Size || c.Final != (end == entry.Size) || (!c.Final && c.DataLength == 0))
                return Drop(wire, entry, "chunk does not fit the file size", stats);

            if (!Live(core, tray, ct)) return Outcome.Abandon;
            var put = new PipeMirrorPut(c.RequestId, root, entry.Path, entry.Sha256, entry.Size, offset, c.Data, c.Final, entry.Mtime);
            var pr = await tray.PutAsync(put, _opts.TrayTimeout, ct).ConfigureAwait(false);
            if (Lost(pr.Lost, stats)) return Outcome.Abandon;
            if (!c.Final)
            {
                offset = end;
                continue;
            }
            if (pr.Reply is PipeMirrorAck { Ok: true })
            {
                stats.Put++;
                return Outcome.Done;
            }
            stats.Refused++;
            var code = (pr.Reply as PipeMirrorAck)?.Code ?? "unreadable ack";
            _log.LogWarning("mirror {Root}: the tray did not write a file ({Code}); the next round tries again", wire, code);
            _log.LogDebug("mirror {Root}: refused file {Path}", wire, entry.Path);
            return Outcome.Skipped;
        }
    }

    private Outcome Drop(string wire, MirrorFile entry, string why, RoundStats stats)
    {
        stats.Dropped++;
        _log.LogInformation("mirror {Root}: a file is left for the next round ({Why})", wire, why);
        _log.LogDebug("mirror {Root}: left {Path}", wire, entry.Path);
        return Outcome.Skipped;
    }
}
