namespace ShadowTray;

/// <summary>How a round of <see cref="VaultPull"/> ended.</summary>
public enum VaultPullResult
{
    /// <summary>The folder is not the top of a git clone with an upstream branch.</summary>
    Off,
    /// <summary>Not now (another git operation, a file in use, the development switch): the next round tries again.</summary>
    Skipped,
    UpToDate,
    Merged,
    /// <summary>Needs the user, who is told once.</summary>
    Problem,
    /// <summary>Network, sign-in, time limit: logged, told after <see cref="VaultPull.TellAfter"/>.</summary>
    Failed,
}

/// <summary>
/// Brings the PC's vault clone up to date with its remote, where the Pi pushes its notes (T102): fetch, try the merge in
/// memory, and only when that is clean merge exactly the commit that was tried. It never stashes, rebases, resets,
/// checks out, cleans or pushes; what does not go in cleanly stays as it is and the user is told. With <paramref name="claude"/>
/// (T103, VaultPull.Claude.cs) it first tries to get that out of the way itself.
/// </summary>
/// <param name="vault">The mirror's live vault folder.</param>
/// <param name="tell">Shows a text to the user.</param>
/// <param name="paused">True while no round may run (the development switch, like the mirror).</param>
/// <param name="claude">Null: every problem goes to the user.</param>
public sealed partial class VaultPull(GitRunner git, string vault, Action<string> tell, Action<string> log, Func<bool>? paused = null, TimeProvider? time = null,
    VaultClaude? claude = null)
{
    public static readonly TimeSpan FirstWait = TimeSpan.FromMinutes(1), Every = TimeSpan.FromHours(1);
    /// <summary>Rounds that fail this long without a good one between them are told.</summary>
    public static readonly TimeSpan TellAfter = TimeSpan.FromHours(24);
    /// <summary>And at least this many: a PC that slept a day failed only before and after it.</summary>
    public const int TellAfterRounds = 3;
    private static readonly TimeSpan LocalLimit = TimeSpan.FromSeconds(60), NetworkLimit = TimeSpan.FromSeconds(180);
    private static readonly string[] InProgress = ["index.lock", "MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
    private const int NamesShown = 3, NameLength = 40;

    private enum TrialKind { UpToDate, Conflict, Unrelated, Clean }

    /// <summary>What merging <paramref name="Upstream"/> into <paramref name="Head"/> would do. Kept, so an unchanged pair is not tried again.</summary>
    /// <param name="Conflicts">Paths, for <see cref="TrialKind.Conflict"/>.</param>
    /// <param name="Written">Paths a clean merge adds or changes, and whether it adds them.</param>
    /// <param name="Deleted">Paths a clean merge deletes.</param>
    /// <param name="Tree">What a clean merge ends in.</param>
    private sealed record Trial(string Head, string Upstream, TrialKind Kind, bool FastForward = false, IReadOnlyList<string>? Conflicts = null,
        IReadOnlyDictionary<string, bool>? Written = null, IReadOnlySet<string>? Deleted = null, string? Tree = null);

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private Trial? _trial;
    /// <summary>Set when merging <see cref="_trial"/> failed: says so again instead of merging again.</summary>
    private Func<VaultPullResult>? _stopped;
    private string? _told, _lastNote;
    private bool _toldOffline;
    private DateTimeOffset _failingSince;
    private int _failures;

    /// <summary>A first round soon after the start, then one every hour, until <paramref name="cancel"/>.</summary>
    public async Task RunAsync(CancellationToken cancel)
    {
        try
        {
            for (var wait = FirstWait; ; wait = Every)
            {
                await Task.Delay(wait, _time, cancel).ConfigureAwait(false);
                try
                {
                    await RoundAsync(cancel).ConfigureAwait(false);
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    log($"error: vault pull: {e.GetType().Name}"); // the message may hold a path of the vault
                }
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
        }
    }

    public async Task<VaultPullResult> RoundAsync(CancellationToken cancel = default)
    {
        var result = paused?.Invoke() == true ? Skip("the development switch is on") : await PullAsync(cancel).ConfigureAwait(false);
        if (result == VaultPullResult.Failed)
        {
            if (_failures++ == 0) _failingSince = _time.GetUtcNow();
            if (!_toldOffline && _failures >= TellAfterRounds && _time.GetUtcNow() - _failingSince >= TellAfter)
            {
                _toldOffline = true;
                tell("Vault 24 saattir güncellenemiyor: uzak depoya ulaşılamıyor ya da giriş gerekiyor. Ayrıntı core.log'da.");
            }
            return result;
        }
        _failures = 0;
        if (result != VaultPullResult.Skipped)
        {
            _toldOffline = false;
            if (result != VaultPullResult.Problem) _told = null;
        }
        if (result is not (VaultPullResult.Skipped or VaultPullResult.Off)) _lastNote = null;
        if (result is VaultPullResult.Merged or VaultPullResult.UpToDate) _writingSince = null;
        return result;
    }

    private async Task<VaultPullResult> PullAsync(CancellationToken cancel)
    {
        if (!Path.Exists(Path.Combine(vault, ".git"))) return Off("the vault is not the top folder of a git clone");

        // One command for all of it. An error ends the list early, so what is missing says what is wrong.
        var where = await git.RunAsync(LocalLimit, cancel, "rev-parse", "--path-format=absolute", "--show-prefix", "--git-dir",
            "HEAD", "@{upstream}", "--symbolic-full-name", "@{upstream}", "HEAD").ConfigureAwait(false);
        if (where.ExitCode is null) return Failed("rev-parse", where);
        var lines = where.Output.Split('\n');
        if (lines.Length < 3 || lines[0].Length > 0) return Off("the vault is not the top folder of a git clone");
        var gitDir = lines[1];
        if (Busy(gitDir) is { } busy)
        {
            if (claude is not null) TellOldLock(gitDir);
            return Skip(busy);
        }
        if (!where.Ok || lines.Length < 6 || !lines[4].StartsWith("refs/remotes/", StringComparison.Ordinal)) return Off("the vault's branch has no upstream");
        var (head, upstream, upstreamRef, branch) = (lines[2], lines[3], lines[4], lines[5]);

        var fetch = await git.RunAsync(NetworkLimit, cancel, "fetch", "--porcelain", "--no-recurse-submodules", "--no-write-fetch-head").ConfigureAwait(false);
        if (!fetch.Ok) return Failed("fetch", fetch);
        // "<flag> <old> <new> <ref>" for each ref that moved.
        foreach (var line in fetch.Output.Split('\n'))
        {
            if (line.Length > 2 && line[0] is not ('!' or '-') && line[2..].Split(' ') is [_, var moved, var name] && name == upstreamRef) upstream = moved;
        }

        // Again after each local commit that got something out of the way.
        for (var commits = 0; commits < 3; commits++)
        {
            if (await StepAsync(head, upstream, gitDir, branch, cancel).ConfigureAwait(false) is { } result) return result;
            if (await StatusAsync(cancel).ConfigureAwait(false) is not { } now) return VaultPullResult.Failed;
            if ("refs/heads/" + now.Branch != branch) return Skip(BranchMoved);
            head = now.Head;
        }
        return Skip("the vault keeps changing");
    }

    /// <summary>Tries the merge and carries it out; null when a local commit was made for it, so there is another one to try.</summary>
    private async Task<VaultPullResult?> StepAsync(string head, string upstream, string gitDir, string branch, CancellationToken cancel)
    {
        if (_trial?.Head != head || _trial.Upstream != upstream)
        {
            (_trial, _stopped, _solved, _asks) = (null, null, null, 0);
            var (tried, failed) = await TryAsync(head, upstream, cancel).ConfigureAwait(false);
            if (tried is null) return failed;
            _trial = tried;
        }
        switch (_trial.Kind)
        {
            case TrialKind.UpToDate:
                if (_committed.Count > 0) TellMerged(upstream); // the user merged by hand after a local commit
                // Nor is anything left of a merge that was stopped once no tracked file has a change.
                if (claude is not null && File.Exists(StartedFile) && await StatusAsync(cancel).ConfigureAwait(false) is { Changed.Count: 0 }) NoteEnd();
                return VaultPullResult.UpToDate;
            case TrialKind.Conflict when claude is null:
                return Conflict(_trial.Conflicts!);
            case TrialKind.Unrelated:
                return Problem("unrelated", "yerel ve uzak geçmişin ortak noktası yok", [], "Vault'a elle bakın.");
        }
        if (_stopped is not null) return _stopped();
        if (_trial.Kind == TrialKind.Conflict) return await SolveAsync(_trial, gitDir, branch, cancel).ConfigureAwait(false);
        return await MergeAsync(_trial, gitDir, branch, cancel).ConfigureAwait(false);
    }

    private VaultPullResult Conflict(IReadOnlyList<string> paths, string? why = null) =>
        Problem("conflict", "aynı yer hem burada hem uzakta değişmiş", paths, "Vault'ta elle birleştirin.", why);

    /// <summary>Works out the merge without touching the index or a file.</summary>
    private async Task<(Trial? Trial, VaultPullResult Failed)> TryAsync(string head, string upstream, CancellationToken cancel)
    {
        if (head == upstream) return (new Trial(head, upstream, TrialKind.UpToDate), default);
        var mergeBase = await git.RunAsync(LocalLimit, cancel, "merge-base", head, upstream).ConfigureAwait(false);
        if (mergeBase.ExitCode == 1) return (new Trial(head, upstream, TrialKind.Unrelated), default);
        if (!mergeBase.Ok) return (null, Failed("merge-base", mergeBase));
        var common = mergeBase.Output.Trim();
        if (common == upstream) return (new Trial(head, upstream, TrialKind.UpToDate), default);

        // A fast-forward ends in the upstream's own files and cannot conflict.
        var (forward, after) = (common == head, upstream);
        if (!forward)
        {
            var tree = await git.RunAsync(LocalLimit, cancel, "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", head, upstream).ConfigureAwait(false);
            var parts = tree.Output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
            if (tree.ExitCode == 1 && parts.Length > 0)
                return (new Trial(head, upstream, TrialKind.Conflict, Conflicts: parts.Skip(1).Distinct().ToList()), default);
            if (!tree.Ok || parts.Length == 0) return (null, Failed("merge-tree", tree));
            after = parts[0];
        }

        return await ChangesAsync(new Trial(head, upstream, TrialKind.Clean, forward, Tree: after), cancel).ConfigureAwait(false);
    }

    /// <summary>Adds which files change on the way from the trial's head to its tree.</summary>
    private async Task<(Trial? Trial, VaultPullResult Failed)> ChangesAsync(Trial trial, CancellationToken cancel)
    {
        var diff = await git.RunAsync(LocalLimit, cancel, "diff-tree", "-r", "-z", "--no-renames", "--name-status", trial.Head, trial.Tree!).ConfigureAwait(false);
        if (!diff.Ok) return (null, Failed("diff-tree", diff));
        var fields = diff.Output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var written = new Dictionary<string, bool>();
        var deleted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i + 1 < fields.Length; i += 2)
        {
            if (fields[i] == "D") deleted.Add(fields[i + 1]);
            else written[fields[i + 1]] = fields[i] == "A";
        }
        return (trial with { Written = written, Deleted = deleted }, default);
    }

    /// <summary>
    /// Looks for what a merge would run into. The status when there is nothing; else how the round ends, or null when a
    /// local commit took it out of the way.
    /// </summary>
    private async Task<(Status? Clear, VaultPullResult? Result)> LookAsync(Trial trial, string gitDir, string branch, CancellationToken cancel)
    {
        // git refuses to write over an untracked file, but not over an ignored one: that one would be lost.
        var inTheWay = trial.Written!.Where(w => w.Value).Select(w => InTheWay(w.Key, trial.Deleted!)).OfType<string>().Distinct().ToList();
        if (claude is null && inTheWay.Count > 0) return (null, Untracked(inTheWay));
        // git cannot replace a file another program holds; it would stop with the other files already written.
        if (trial.Written!.Where(w => !w.Value).Select(w => w.Key).Concat(trial.Deleted!).Any(InUse)) return (null, Skip("a file to update is in use"));

        // git would refuse these itself, but outside a fast-forward it then puts the local changes back with a hard reset
        // and a stash of its own. So it is not even asked. A merge commit also needs an index without changes.
        if (await StatusAsync(cancel).ConfigureAwait(false) is not { } now) return (null, VaultPullResult.Failed);
        // The fetch may have taken minutes: a commit or another branch since then was not tried.
        if (now.Head != trial.Head || "refs/heads/" + now.Branch != branch) return (null, Skip(BranchMoved));
        // With Claude, another staged file is not in the way: see MergeAsync.
        var dirty = now.Changed.Where(c => Incoming(trial, c.Path) || (claude is null && !trial.FastForward && c.Staged)).Select(c => c.Path).ToList();
        if (claude is not null)
        {
            var (half, failed) = await HalfAsync(trial, cancel).ConfigureAwait(false);
            if (failed is not null) return (null, failed);
            // What a stopped merge wrote is looked at also when it does not come in any more.
            if (half is not null) dirty = dirty.Union(now.Changed.Select(c => c.Path).Where(p => Incoming(half, p))).ToList();
            if (inTheWay.Count + dirty.Count > 0) return (null, await CommitLocalAsync(trial, half, now, inTheWay, dirty, gitDir, cancel).ConfigureAwait(false));
        }
        return dirty.Count > 0 ? (null, Dirty(dirty)) : (now, null);
    }

    private VaultPullResult Untracked(IReadOnlyList<string> paths, string? why = null) =>
        Problem("untracked", "gelen dosyanın yerinde git'te olmayan bir dosya var", paths, "Taşıyın ya da adını değiştirin.", why);

    private VaultPullResult Dirty(IReadOnlyList<string> paths, string? why = null) =>
        Problem("dirty", "commit edilmemiş yerel değişiklik var", paths, "Önce onları commit edin.", why);

    /// <returns>Null: see <see cref="StepAsync"/>.</returns>
    private async Task<VaultPullResult?> MergeAsync(Trial trial, string gitDir, string branch, CancellationToken cancel)
    {
        var (now, result) = await LookAsync(trial, gitDir, branch, cancel).ConfigureAwait(false);
        if (now is null) return result;
        if (!trial.FastForward && now.Changed.Any(c => c.Staged))
        {
            // git makes no merge commit while something is staged, but it does move to one that is there already.
            if (await CommitTreeAsync(trial, trial.Tree!, cancel).ConfigureAwait(false) is { } commit)
                return await MoveToAsync(trial.Head, commit, gitDir, branch, cancel).ConfigureAwait(false);
            _stopped = Refused;
            return Refused();
        }

        cancel.ThrowIfCancellationRequested();
        if (Busy(gitDir) is { } busy) return Skip(busy);
        if (claude is not null) NoteStart(trial.Tree!);
        // The options undo settings that would stash, squash or stop before the commit. Not cancelled at exit: half a merge is worse.
        var merge = await git.RunAsync(LocalLimit, CancellationToken.None, ["merge", "--no-autostash", "--no-squash", "--commit", "--no-overwrite-ignore",
            .. trial.FastForward ? new[] { "--ff-only" } : ["--ff", "--no-edit"], trial.Upstream]).ConfigureAwait(false);
        if (merge.Ok)
        {
            log($"vault pull: {trial.Written!.Count + trial.Deleted!.Count} file(s) updated ({(trial.FastForward ? "fast-forward" : "merge")})");
            if (claude is not null)
            {
                NoteEnd();
                TellMerged(trial.Upstream);
            }
            return VaultPullResult.Merged;
        }
        log($"warning: vault pull: merge did not go through ({Outcome(merge)})");
        return await AfterFailedMergeAsync(trial, gitDir).ConfigureAwait(false);
    }

    /// <summary>
    /// Undoes what can be undone and says what is left. The same merge is not run again: it would write the files into the
    /// vault every hour. A new commit on either side, or a new start of the tray, tries again.
    /// </summary>
    private async Task<VaultPullResult> AfterFailedMergeAsync(Trial trial, string gitDir)
    {
        // None was there just before, so one with the tried commit is from this round's merge.
        var undone = false;
        if (ReadGitFile(gitDir, "MERGE_HEAD") == trial.Upstream)
        {
            undone = (await git.RunAsync(LocalLimit, CancellationToken.None, "merge", "--abort").ConfigureAwait(false)).Ok;
            if (!undone)
                return Stop("stuck", "birleştirme yarıda kaldı", [], (Locked() ? "Çalışan git yoksa .git içindeki index.lock'u silin, sonra " : "") + "Vault'ta \"git merge --abort\" çalıştırın.");
        }
        if (Locked())
            return Stop("locked", "git yarıda kaldı", [], "Çalışan git yoksa .git içindeki index.lock'u silin, \"git status\" ile bakın.");

        var now = await StatusAsync(CancellationToken.None).ConfigureAwait(false);
        if (now is not null && now.Head != trial.Head) return Skip(BranchMoved);
        // No local change was in the way before: what is there now, git wrote before it stopped.
        var left = (now?.Changed.Select(c => c.Path).Where(p => Incoming(trial, p)) ?? [])
            .Concat(trial.Written!.Where(w => w.Value && InTheWay(w.Key, trial.Deleted!) is not null).Select(w => w.Key)).Distinct().ToList();
        if (left.Count > 0 && claude is not null) return Skip("a merge stopped half-way; the next round looks at the files it left");
        if (claude is not null && now is not null) NoteEnd(); // nothing of it is in the vault
        if (left.Count > 0) return Stop("half", "git yarıda kaldı, gelen bazı dosyalar değişti", left, "Vault'ta \"git status\" ile bakın.");
        return undone ? Stop("undone", "birleştirme tamamlanamadı ve geri alındı", [], "Vault'ta elle birleştirin.")
            : (_stopped = Refused)();

        // Left by a git that was ended. It is the user's to delete: another git may hold it by now.
        bool Locked() => File.Exists(Path.Combine(gitDir, "index.lock"));

        VaultPullResult Stop(string kind, string reason, IReadOnlyList<string> paths, string advice)
        {
            _stopped = () => Problem(kind, reason, paths, advice);
            return _stopped();
        }
    }

    private VaultPullResult Refused() => Problem("refused", "git birleştirmeyi yapmadı", [], "Vault'ta elle birleştirin.");

    private const string BranchMoved = "the branch moved during the round";

    private static bool Incoming(Trial trial, string path) =>
        trial.Deleted!.Contains(path) || trial.Written!.Keys.Contains(path, StringComparer.OrdinalIgnoreCase);

    private sealed record Status(string Head, string Branch, IReadOnlyList<Change> Changed);

    /// <param name="Plain">One changed version of a regular file: not staged and then changed again, deleted, a link or unmerged.</param>
    private sealed record Change(string Path, bool Staged, bool Plain);

    /// <summary>The branch and the tracked files with changes; null (logged) when git does not say.</summary>
    private async Task<Status?> StatusAsync(CancellationToken cancel)
    {
        var status = await git.RunAsync(LocalLimit, cancel, "status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no").ConfigureAwait(false);
        if (!status.Ok)
        {
            Failed("status", status);
            return null;
        }
        string head = "", branch = "";
        var changed = new List<Change>();
        foreach (var entry in status.Output.Split('\0'))
        {
            if (entry.StartsWith("# branch.oid ", StringComparison.Ordinal)) head = entry[13..];
            else if (entry.StartsWith("# branch.head ", StringComparison.Ordinal)) branch = entry[14..];
            // "1 <XY> <6 fields> <path>", unmerged "u <XY> <8 fields> <path>"; X is the index, "." is unchanged.
            else if (entry.StartsWith("1 ", StringComparison.Ordinal)) 
                changed.Add(new Change(entry.Split(' ', 9)[8], entry[2] != '.', (entry[2] == '.' || entry[3] == '.') && entry[5] == 'N' && entry.Split(' ')[5] is "100644" or "100755"));
            else if (entry.StartsWith("u ", StringComparison.Ordinal)) changed.Add(new Change(entry.Split(' ', 11)[10], true, false));
        }
        return new Status(head, branch, changed);
    }

    /// <summary>The path that would be lost if git wrote the new file <paramref name="path"/>, or null.</summary>
    private string? InTheWay(string path, IReadOnlySet<string> deleted)
    {
        // A tracked file that goes away in the same merge is not in the way (a new case of the name, a file that becomes a folder).
        for (var slash = path.IndexOf('/'); slash > 0; slash = path.IndexOf('/', slash + 1))
        {
            var parent = path[..slash];
            if (File.Exists(Full(parent))) return deleted.Contains(parent) ? null : parent;
        }
        var full = Full(path);
        if (File.Exists(full)) return deleted.Contains(path) ? null : path;
        if (!Directory.Exists(full)) return null;
        return Directory.EnumerateFiles(full, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0, IgnoreInaccessible = false })
            .Select(f => Path.GetRelativePath(vault, f).Replace('\\', '/')).FirstOrDefault(f => !deleted.Contains(f));
    }

    private bool InUse(string path)
    {
        try
        {
            using var file = new FileStream(Full(path), FileMode.Open, FileAccess.Read, FileShare.None);
            return false;
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException or UnauthorizedAccessException)
        {
            return false; // not a matter of another program: git decides
        }
        catch (IOException)
        {
            return true;
        }
    }

    private string Full(string path) => Path.Combine(vault, path.Replace('/', '\\'));

    /// <summary>Why git is not to be touched now, or null.</summary>
    private static string? Busy(string gitDir)
    {
        if (InProgress.FirstOrDefault(n => Path.Exists(Path.Combine(gitDir, n))) is { } found) return $"another git operation is in progress ({found})";
        return ReadGitFile(gitDir, "HEAD")?.StartsWith("ref:", StringComparison.Ordinal) == false ? "no branch is checked out" : null;
    }

    private static string? ReadGitFile(string gitDir, string name)
    {
        try
        {
            return File.ReadAllText(Path.Combine(gitDir, name)).Trim();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    // ------------------------------------------------------------------ what is said

    private VaultPullResult Off(string why) => Note(VaultPullResult.Off, $"vault pull: off, {why}");

    private VaultPullResult Skip(string why) => Note(VaultPullResult.Skipped, $"vault pull: skipped, {why}");

    /// <summary>One line, not one every hour.</summary>
    private VaultPullResult Note(VaultPullResult result, string line)
    {
        if (_lastNote != line) log(line);
        _lastNote = line;
        return result;
    }

    private VaultPullResult Failed(string command, GitResult result)
    {
        log($"warning: vault pull: git {command} failed ({Outcome(result)}); next try in an hour");
        return VaultPullResult.Failed;
    }

    /// <summary>For the log: git's own words can hold the remote's address or a note's name.</summary>
    private static string Outcome(GitResult r)
    {
        if (r.ExitCode is not { } code) return "not started or over its time limit";
        bool Says(params string[] texts) => texts.Any(t => r.Error.Contains(t, StringComparison.OrdinalIgnoreCase));
        var kind = Says("Authentication failed", "could not read Username", "could not read Password", "Permission denied", "error: 403") ? ", sign-in"
            : Says("Could not resolve host", "Failed to connect", "Could not connect", "timed out", "Connection was reset") ? ", network" : "";
        return $"exit code {code}{kind}";
    }

    /// <param name="why">What else there is to say: not for the log, it can be Claude's.</param>
    private VaultPullResult Problem(string kind, string reason, IReadOnlyList<string> paths, string advice, string? why = null)
    {
        var which = paths.Count == 0 ? "" : $" ({Names(paths)})";
        var text = $"Vault güncellenemedi: {reason}{which}. ";
        if (!string.IsNullOrEmpty(why))
        {
            var room = BalloonLength - text.Length - advice.Length - 2;
            text += (why.Length <= room ? why.TrimEnd('.') : why[..Math.Max(0, room - 1)] + "…") + ". ";
        }
        text += advice;
        if (Tell(kind + "\0" + string.Join('\0', paths.Order(StringComparer.Ordinal)), text))
            log($"warning: vault pull: {kind}, {paths.Count} file(s); the user was told");
        return VaultPullResult.Problem;
    }

    private static string Names(IReadOnlyList<string> paths)
    {
        var names = paths.Take(NamesShown).Select(p => p[(p.LastIndexOf('/') + 1)..]).Select(n => n.Length <= NameLength ? n : n[..(NameLength - 1)] + "…").ToList();
        if (paths.Count > NamesShown) names.Add($"+{paths.Count - NamesShown}");
        return string.Join(", ", names);
    }

    /// <summary>Tells a problem once; again only after it was solved or became another one.</summary>
    private bool Tell(string problem, string text)
    {
        if (_told == problem) return false;
        _told = problem;
        tell(text);
        return true;
    }
}
