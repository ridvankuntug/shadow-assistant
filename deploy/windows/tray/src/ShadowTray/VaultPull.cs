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
/// checks out, cleans or pushes; what does not go in cleanly stays as it is and the user is told.
/// </summary>
/// <param name="vault">The mirror's live vault folder.</param>
/// <param name="tell">Shows a text to the user.</param>
/// <param name="paused">True while no round may run (the development switch, like the mirror).</param>
public sealed class VaultPull(GitRunner git, string vault, Action<string> tell, Action<string> log, Func<bool>? paused = null, TimeProvider? time = null)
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
    private sealed record Trial(string Head, string Upstream, TrialKind Kind, bool FastForward = false, IReadOnlyList<string>? Conflicts = null,
        IReadOnlyDictionary<string, bool>? Written = null, IReadOnlySet<string>? Deleted = null);

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private Trial? _trial;
    private string? _told, _lastNote;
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
            if (_failures >= TellAfterRounds && _time.GetUtcNow() - _failingSince >= TellAfter)
                Tell("offline", "Vault 24 saattir güncellenemiyor: uzak depoya ulaşılamıyor ya da giriş gerekiyor. Ayrıntı core.log'da.");
        }
        else if (result != VaultPullResult.Skipped)
        {
            _failures = 0;
            if (result != VaultPullResult.Problem) _told = null;
        }
        if (result is not (VaultPullResult.Skipped or VaultPullResult.Off)) _lastNote = null;
        return result;
    }

    private async Task<VaultPullResult> PullAsync(CancellationToken cancel)
    {
        if (!Path.Exists(Path.Combine(vault, ".git"))) return Off("the vault is not the top folder of a git clone");

        // One command for all of it. An error ends the list early, so what is missing says what is wrong.
        var where = await git.RunAsync(LocalLimit, cancel, "rev-parse", "--path-format=absolute", "--show-prefix", "--git-dir",
            "HEAD", "@{upstream}", "--symbolic-full-name", "@{upstream}").ConfigureAwait(false);
        if (where.ExitCode is null) return Failed("rev-parse", where);
        var lines = where.Output.Split('\n');
        if (lines.Length < 3 || lines[0].Length > 0) return Off("the vault is not the top folder of a git clone");
        var gitDir = lines[1];
        if (Busy(gitDir) is { } busy) return Skip(busy);
        if (!where.Ok || lines.Length < 5 || !lines[4].StartsWith("refs/remotes/", StringComparison.Ordinal)) return Off("the vault's branch has no upstream");
        var (head, upstream, upstreamRef) = (lines[2], lines[3], lines[4]);

        var fetch = await git.RunAsync(NetworkLimit, cancel, "fetch", "--porcelain", "--no-recurse-submodules", "--no-write-fetch-head").ConfigureAwait(false);
        if (!fetch.Ok) return Failed("fetch", fetch);
        // "<flag> <old> <new> <ref>" for each ref that moved.
        foreach (var line in fetch.Output.Split('\n'))
        {
            if (line.Length > 2 && line[0] is not ('!' or '-') && line[2..].Split(' ') is [_, var moved, var name] && name == upstreamRef) upstream = moved;
        }

        if (_trial?.Head != head || _trial.Upstream != upstream)
        {
            _trial = null;
            var (tried, failed) = await TryAsync(head, upstream, cancel).ConfigureAwait(false);
            if (tried is null) return failed;
            _trial = tried;
        }
        switch (_trial.Kind)
        {
            case TrialKind.UpToDate:
                return VaultPullResult.UpToDate;
            case TrialKind.Conflict:
                return Problem("conflict", "aynı yer hem burada hem uzakta değişmiş", _trial.Conflicts!, "Vault'ta elle birleştirin.");
            case TrialKind.Unrelated:
                return Problem("unrelated", "yerel ve uzak geçmişin ortak noktası yok", [], "Vault'a elle bakın.");
        }
        return await MergeAsync(_trial, gitDir, cancel).ConfigureAwait(false);
    }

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

        var diff = await git.RunAsync(LocalLimit, cancel, "diff-tree", "-r", "-z", "--no-renames", "--name-status", head, after).ConfigureAwait(false);
        if (!diff.Ok) return (null, Failed("diff-tree", diff));
        var fields = diff.Output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var written = new Dictionary<string, bool>();
        var deleted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i + 1 < fields.Length; i += 2)
        {
            if (fields[i] == "D") deleted.Add(fields[i + 1]);
            else written[fields[i + 1]] = fields[i] == "A";
        }
        return (new Trial(head, upstream, TrialKind.Clean, forward, Written: written, Deleted: deleted), default);
    }

    private async Task<VaultPullResult> MergeAsync(Trial trial, string gitDir, CancellationToken cancel)
    {
        // git refuses to write over an untracked file, but not over an ignored one: that one would be lost.
        var inTheWay = trial.Written!.Where(w => w.Value).Select(w => InTheWay(w.Key, trial.Deleted!)).OfType<string>().Distinct().ToList();
        if (inTheWay.Count > 0)
            return Problem("untracked", "gelen dosyanın yerinde git'te olmayan bir dosya var", inTheWay, "Taşıyın ya da adını değiştirin.");
        // git cannot replace a file another program holds; it would stop with the other files already written.
        if (trial.Written!.Where(w => !w.Value).Select(w => w.Key).Concat(trial.Deleted!).Any(InUse)) return Skip("a file to update is in use");

        // git would refuse these itself, but outside a fast-forward it then puts the local changes back with a hard reset
        // and a stash of its own. So it is not even asked. A merge commit also needs an index without changes.
        var status = await git.RunAsync(LocalLimit, cancel, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=no").ConfigureAwait(false);
        if (!status.Ok) return Failed("status", status);
        var incoming = new HashSet<string>(trial.Written!.Keys.Concat(trial.Deleted!), StringComparer.OrdinalIgnoreCase);
        var dirty = status.Output.Split('\0').Where(e => e.Length > 3 && (incoming.Contains(e[3..]) || (!trial.FastForward && e[0] != ' '))).Select(e => e[3..]).ToList();
        if (dirty.Count > 0) return Problem("dirty", "commit edilmemiş yerel değişiklik var", dirty, "Önce onları commit edin.");

        cancel.ThrowIfCancellationRequested();
        if (Busy(gitDir) is { } busy) return Skip(busy);
        // The options undo settings that would stash, squash or stop before the commit. Not cancelled at exit: half a merge is worse.
        var merge = await git.RunAsync(LocalLimit, CancellationToken.None, ["merge", "--no-autostash", "--no-squash", "--commit", "--no-overwrite-ignore",
            .. trial.FastForward ? new[] { "--ff-only" } : ["--ff", "--no-edit"], trial.Upstream]).ConfigureAwait(false);
        if (merge.Ok)
        {
            log($"vault pull: {trial.Written!.Count + trial.Deleted!.Count} file(s) updated ({(trial.FastForward ? "fast-forward" : "merge")})");
            return VaultPullResult.Merged;
        }

        log($"warning: vault pull: merge did not go through ({Outcome(merge)})");
        // None was there just before, so one with the tried commit is from the merge above.
        if (ReadGitFile(gitDir, "MERGE_HEAD") == trial.Upstream)
        {
            var abort = await git.RunAsync(LocalLimit, CancellationToken.None, "merge", "--abort").ConfigureAwait(false);
            if (!abort.Ok) return Problem("stuck", "birleştirme yarıda kaldı", [], "Vault'ta \"git merge --abort\" çalıştırın.");
            return await MovedAsync(trial, cancel).ConfigureAwait(false) ? Skip(BranchMoved)
                : Problem("undone", "birleştirme tamamlanamadı ve geri alındı", [], "Vault'ta elle birleştirin.");
        }
        if (merge.ExitCode is null) return Problem("stuck", "git zamanında bitmedi ve durduruldu", [], "Vault'ta \"git status\" ile bakın.");

        return await MovedAsync(trial, cancel).ConfigureAwait(false) ? Skip(BranchMoved)
            : Problem("refused", "git birleştirmeyi yapmadı", [], "Vault'ta elle birleştirin.");
    }

    private const string BranchMoved = "the branch moved during the round";

    /// <summary>Whether a commit came in between the trial and the merge: the next round tries that one.</summary>
    private async Task<bool> MovedAsync(Trial trial, CancellationToken cancel) =>
        await git.RunAsync(LocalLimit, cancel, "rev-parse", "HEAD").ConfigureAwait(false) is { Ok: true } now && now.Output.Trim() != trial.Head;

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

    private VaultPullResult Problem(string kind, string reason, IReadOnlyList<string> paths, string advice)
    {
        var names = paths.Take(NamesShown).Select(p => p[(p.LastIndexOf('/') + 1)..]).Select(n => n.Length <= NameLength ? n : n[..(NameLength - 1)] + "…").ToList();
        if (paths.Count > NamesShown) names.Add($"+{paths.Count - NamesShown}");
        var which = names.Count == 0 ? "" : $" ({string.Join(", ", names)})";
        if (Tell(kind + "\0" + string.Join('\0', paths.Order(StringComparer.Ordinal)), $"Vault güncellenemedi: {reason}{which}. {advice}"))
            log($"warning: vault pull: {kind}, {paths.Count} file(s); the user was told");
        return VaultPullResult.Problem;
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
