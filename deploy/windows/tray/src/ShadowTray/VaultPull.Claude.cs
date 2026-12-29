using System.Globalization;
using System.Text;

namespace ShadowTray;

/// <summary>Lets <see cref="VaultPull"/> solve problems itself (T103).</summary>
/// <param name="Ask">Puts a question to Claude (<see cref="ClaudeCli.AskAsync"/>).</param>
/// <param name="DataDir">The tray's own folder for this: backups and temporary index files.</param>
/// <param name="Done">Shows a text about something that went well.</param>
public sealed record VaultClaude(Func<string, CancellationToken, Task<ClaudeReply>> Ask, string DataDir, Action<string> Done);

/// <summary>
/// The part that gets problems out of the way (T103): local changes are backed up and committed, a conflict is merged by
/// Claude. Whatever <see cref="VaultMerge"/> does not allow goes to the user as before. The result is always a commit made
/// beside the vault; the vault itself only ever moves to it through <see cref="MergeAsync"/> and its checks.
/// </summary>
public sealed partial class VaultPull
{
    /// <summary>A file changed this short ago is being written: it is left for a later round.</summary>
    public static readonly TimeSpan Settled = TimeSpan.FromMinutes(10);
    public static readonly TimeSpan OldLock = TimeSpan.FromHours(1);
    /// <summary>How often a question that got no answer is asked.</summary>
    public const int Attempts = 3;
    public const int BackupsKept = 20;
    private const int BalloonLength = 255; // Windows shows no more
    private static readonly TimeSpan HookLimit = TimeSpan.FromSeconds(180);
    private const string BackupName = "'vault-'yyyyMMdd-HHmmss-fff";

    /// <summary>The commit that merges <see cref="_trial"/> with Claude's texts: kept, so a skipped round does not ask again.</summary>
    /// <param name="Local">In how many places only the local version was kept, and in <paramref name="Remote"/> only the remote one.</param>
    private sealed record Solved(string Commit, IReadOnlyList<string> Paths, int Local, int Remote);
    private Solved? _solved;
    /// <summary>Questions about <see cref="_trial"/> without an answer, and those in a row whatever they were about.</summary>
    private int _asks, _unanswered;
    /// <summary>Local files committed since the last merge, for the notice.</summary>
    private readonly List<string> _committed = [];
    /// <summary>The state in which the user's git refused the local commit: not tried again until something changes.</summary>
    private string? _refusedCommit;
    private DateTime _toldLock;
    /// <summary>Since when a file in the way is found just changed in every round.</summary>
    private DateTimeOffset? _writingSince;
    private DateTimeOffset _writingSeen;

    // ------------------------------------------------------------------ local changes

    /// <summary>
    /// Backs up and commits exactly the files in the way, with the user's hooks and signing.
    /// </summary>
    /// <returns>Null when they are committed.</returns>
    private async Task<VaultPullResult?> CommitLocalAsync(Trial trial, Trial? half, Status now, IReadOnlyList<string> untracked, IReadOnlyList<string> dirty, string gitDir, CancellationToken cancel)
    {
        var paths = untracked.Concat(dirty).Distinct().ToList();
        var stopped = paths.Where(p => half is not null && Incoming(half, p)).ToList();
        var whole = stopped.Count == 0; // or shown to be, below
        VaultPullResult ToUser(string? why = null) => !whole ? CutOff(stopped) : untracked.Count > 0 ? Untracked(untracked, why) : Dirty(dirty, why);
        // Not the advice to commit: that would make the missing rest a deletion.
        VaultPullResult CutOff(IReadOnlyList<string> files) =>
            Problem("half", "git yarıda kaldı, dosya eksik yazılmış olabilir", files,
                files.All(untracked.Contains) ? "Eksikse commit etmeyin, vault dışına taşıyın." : "Eksikse commit etmeyin, \"git restore\" ile geri alın.");

        // The names first: nothing is opened when one of them is the user's alone. A file that would only run into a
        // deletion or a folder of the same name ends as a conflict for the user anyway.
        if (!paths.All(p => VaultMerge.Allowed(p) && trial.Written!.ContainsKey(p))) return ToUser();
        if (now.Changed.Any(c => !c.Plain && paths.Contains(c.Path)) || !paths.All(IsPlainFile)) return ToUser();

        var state = string.Join('\0', paths.Select(p => $"{p}\0{File.GetLastWriteTimeUtc(Full(p)).Ticks}").Prepend(now.Head));
        const string NoCommit = "Yerel commit yapılamadı";
        if (_refusedCommit == state)
        {
            whole = true;
            return ToUser(NoCommit);
        }
        if (paths.Any(JustChanged))
        {
            // A program that writes it all the time would keep the vault back without a word.
            if (_time.GetUtcNow() - _writingSeen > TellAfter / 2) _writingSince = null; // not every round since then
            _writingSeen = _time.GetUtcNow();
            _writingSince ??= _writingSeen;
            return _time.GetUtcNow() - _writingSince >= TellAfter ? ToUser("Dosya sürekli değişiyor") : Skip("a file in the way was changed minutes ago");
        }
        _writingSince = null;
        if (paths.Any(InUse)) return Skip("a file in the way is in use");

        var files = new List<(string Path, byte[] Bytes)>();
        long total = 0;
        foreach (var path in paths)
        {
            var size = new FileInfo(Full(path)).Length;
            if (size > VaultMerge.MaxFileBytes || (total += size) > VaultMerge.MaxTotalBytes) return ToUser();
            files.Add((path, await File.ReadAllBytesAsync(Full(path), cancel).ConfigureAwait(false)));
            if (VaultMerge.Text(files[^1].Bytes) is null) return ToUser();
        }

        if (untracked.Count > 0)
        {
            var ignored = await git.RunWithAsync(LocalLimit, cancel, ["check-ignore", "-z", "--stdin"], Lines(untracked, '\0')).ConfigureAwait(false);
            if (ignored.Ok) return ToUser();
            if (ignored.ExitCode != 1) return Failed("check-ignore", ignored);
        }
        // A git that was ended while it wrote a file leaves its beginning: as a local change that would delete the rest.
        // So of a file a stopped merge was to write, only the whole one is taken for a commit.
        var written = files.Where(f => half?.Written!.ContainsKey(f.Path) == true).ToList();
        if (written.Count > 0 && (await BlobsAsync(written.Select(f => $"{half!.Tree}:{f.Path}").ToList(), cancel).ConfigureAwait(false) is not { } meant
            || written.Zip(meant).Any(f => VaultMerge.Text(f.Second) != VaultMerge.Text(f.First.Bytes)))) return CutOff(stopped);
        // The same for one whose merge was not noted (made without this feature).
        var tracked = files.Where(f => !untracked.Contains(f.Path)).ToList();
        if (tracked.Count > 0)
        {
            if (await BlobsAsync(tracked.Select(f => $"{trial.Upstream}:{f.Path}").ToList(), cancel).ConfigureAwait(false) is not { } incoming) return ToUser();
            var parts = tracked.Zip(incoming).Where(f => VaultMerge.Text(f.Second) is { } whole && VaultMerge.Text(f.First.Bytes) is { } here
                && here.Length < whole.Length && whole.StartsWith(here, StringComparison.Ordinal)).Select(f => f.First.Path).ToList();
            if (parts.Count > 0) return CutOff(parts);
        }

        whole = true;
        cancel.ThrowIfCancellationRequested();
        if (!BackUp(files)) return ToUser("Yedek alınamadı");
        if (Busy(gitDir) is { } busy) return Skip(busy);

        // From here to the end like a merge: not cancelled at exit.
        var added = untracked.Where(p => now.Changed.All(c => c.Path != p)).ToList();
        if (added.Count == 0 || (await OnPathsAsync(added, "add").ConfigureAwait(false)).Ok)
        {
            var commit = await OnPathsAsync(paths, "commit", "--quiet", "--only", "-m", "Local changes, before the remote's are merged (Shadow tray)").ConfigureAwait(false);
            if (commit.Ok)
            {
                _committed.AddRange(paths);
                log($"vault pull: {paths.Count} local file(s) in the way committed");
                return null;
            }
            log($"warning: vault pull: local commit did not go through ({Outcome(commit)})");
        }
        // Takes back the adding, not a file; and only when there is surely no commit with it.
        if (added.Count > 0 && (await StatusAsync(CancellationToken.None).ConfigureAwait(false))?.Head == now.Head)
            await OnPathsAsync(added, "rm", "--cached", "--force", "--quiet", "--ignore-unmatch").ConfigureAwait(false);
        _refusedCommit = state;
        return ToUser(NoCommit);

        Task<GitResult> OnPathsAsync(IReadOnlyList<string> on, params string[] command) =>
            git.RunWithAsync(HookLimit, CancellationToken.None, ["--literal-pathspecs", .. command, "--pathspec-from-file=-", "--pathspec-file-nul"], Lines(on, '\0'));
    }

    // ------------------------------------------------------------------ a merge that was stopped

    /// <summary>
    /// Names the tree a merge is writing into the vault, from before its start until it is through. It outlives the tray and a
    /// power cut: by its content alone a file git wrote half cannot be told from the user's change.
    /// </summary>
    private string StartedFile => Path.Combine(claude!.DataDir, "merging");

    private void NoteStart(string tree)
    {
        Directory.CreateDirectory(claude!.DataDir);
        var next = StartedFile + ".new";
        using (var file = new FileStream(next, FileMode.Create, FileAccess.Write))
        {
            file.Write(Encoding.UTF8.GetBytes(tree));
            file.Flush(flushToDisk: true);
        }
        File.Move(next, StartedFile, overwrite: true);
    }

    private void NoteEnd() => File.Delete(StartedFile);

    /// <summary>What a merge that did not end was to change, or null; or how the round ends when git does not say.</summary>
    private async Task<(Trial? Half, VaultPullResult? Failed)> HalfAsync(Trial trial, CancellationToken cancel)
    {
        if (!File.Exists(StartedFile)) return (null, null);
        var tree = await File.ReadAllTextAsync(StartedFile, cancel).ConfigureAwait(false);
        var there = await git.RunAsync(LocalLimit, cancel, "cat-file", "-e", tree + "^{tree}").ConfigureAwait(false);
        if (there.ExitCode is null) return (null, Failed("cat-file", there));
        // Cleaned up by git meanwhile: no file in the way can be shown to be whole, so each of them is the user's.
        if (!there.Ok) return (trial with { Tree = "unknown" }, null);
        var (half, failed) = await ChangesAsync(trial with { Tree = tree }, cancel).ConfigureAwait(false);
        return half is null ? (null, failed) : (half, null);
    }

    /// <summary>A file with just this name, not reached through a link: that could lead into another folder.</summary>
    private bool IsPlainFile(string path)
    {
        var folder = new DirectoryInfo(vault);
        var parts = path.Split('/');
        for (var i = 0; i < parts.Length; i++)
        {
            if (folder.GetFileSystemInfos(parts[i]) is not [var found] || found.Name != parts[i] || found.LinkTarget is not null) return false;
            if (i == parts.Length - 1) return found is FileInfo;
            if (found is not DirectoryInfo next) return false;
            folder = next;
        }
        return false;
    }

    private bool JustChanged(string path)
    {
        var now = _time.GetUtcNow().UtcDateTime;
        // Created: a file copied here keeps the time of its last change.
        return (now - File.GetLastWriteTimeUtc(Full(path))).Duration() < Settled || (now - File.GetCreationTimeUtc(Full(path))).Duration() < Settled;
    }

    /// <summary>Copies the files to a new folder of the tray and drops the oldest ones there beyond <see cref="BackupsKept"/>.</summary>
    private bool BackUp(IReadOnlyList<(string Path, byte[] Bytes)> files)
    {
        var root = Path.Combine(claude!.DataDir, "backup");
        try
        {
            string folder;
            for (var at = _time.GetUtcNow(); Path.Exists(folder = Path.Combine(root, at.ToString(BackupName, CultureInfo.InvariantCulture))); at += TimeSpan.FromMilliseconds(1))
            {
            }
            foreach (var (path, bytes) in files)
            {
                var copy = Path.Combine(folder, path.Replace('/', '\\'));
                Directory.CreateDirectory(Path.GetDirectoryName(copy)!);
                File.WriteAllBytes(copy, bytes);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            log($"error: vault pull: backup failed: {e.GetType().Name}");
            return false;
        }
        try
        {
            foreach (var old in new DirectoryInfo(root).GetDirectories()
                .Where(d => DateTime.TryParseExact(d.Name, BackupName, CultureInfo.InvariantCulture, DateTimeStyles.None, out _) && d.LinkTarget is null)
                .OrderByDescending(d => d.Name, StringComparer.Ordinal).Skip(BackupsKept)) old.Delete(recursive: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            log($"warning: vault pull: an old backup stays: {e.GetType().Name}");
        }
        return true;
    }

    // ------------------------------------------------------------------ conflicts

    /// <returns>Null: see <see cref="StepAsync"/>.</returns>
    private async Task<VaultPullResult?> SolveAsync(Trial trial, string gitDir, string branch, CancellationToken cancel)
    {
        if (_solved is { } solved) return await MoveToAsync(trial.Head, solved.Commit, gitDir, branch, cancel).ConfigureAwait(false);

        // Without renames: what then conflicts are two versions of one file, or it is the user's.
        var tree = await git.RunAsync(LocalLimit, cancel, "merge-tree", "--write-tree", "-z", "--no-messages", "-X", "no-renames", trial.Head, trial.Upstream).ConfigureAwait(false);
        if (tree.ExitCode is null) return Failed("merge-tree", tree);
        var parts = tree.Output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var conflicts = tree.ExitCode == 1 && parts.Length > 0 ? VaultMerge.Conflicts(parts.Skip(1)) : null;
        if (conflicts is null || !conflicts.All(c => VaultMerge.Allowed(c.Path)) || !trial.Conflicts!.All(VaultMerge.Allowed)) return ToUser();
        var paths = conflicts.Select(c => c.Path).ToList();

        var names = conflicts.SelectMany(c => new[] { c.Base, c.Local, c.Remote }).OfType<string>().Distinct().ToList();
        if (await BlobsAsync(names, cancel).ConfigureAwait(false) is not { } blobs) return ToUser();
        byte[] Blob(string? name) => name is null ? [] : blobs[names.IndexOf(name)];
        var files = conflicts.Select(c => VaultMerge.Merge.Of(c.Path, Blob(c.Base), Blob(c.Local), Blob(c.Remote))).OfType<VaultMerge.Merge>().ToList();
        if (files.Count != conflicts.Count || VaultMerge.Question(files) is null) return ToUser();

        // What would keep the result out is cleared up first: a commit for it makes this another question.
        var (after, failed) = await ChangesAsync(trial with { Tree = parts[0] }, cancel).ConfigureAwait(false);
        if (after is null) return failed;
        var (clear, result) = await LookAsync(after, gitDir, branch, cancel).ConfigureAwait(false);
        if (clear is null) return result;

        var question = VaultMerge.Question(files, await HistoryAsync(trial, paths, cancel).ConfigureAwait(false))!;
        log($"vault pull: asking Claude to merge {paths.Count} file(s)");
        var reply = await claude!.Ask(question, cancel).ConfigureAwait(false);
        if (reply is not { Outcome: ClaudeOutcome.Answered, Json: { } json }) return NoAnswer(reply.Outcome, paths);
        _unanswered = 0;
        _stopped = () => Conflict(trial.Conflicts!); // whatever happens to the answer, it is not asked for again

        var verdict = VaultMerge.Answer(files, json);
        if (verdict.Files is null)
        {
            log($"vault pull: Claude's merge is not used ({(verdict.Reason.Length > 0 ? "it saw a risk" : "it did not pass the checks")})");
            return ToUser(verdict.Reason.Length > 0 ? "Claude: " + verdict.Reason : "Claude'un birleştirmesi denetimden geçmedi");
        }
        // A version that is dropped stays in the history of both sides; here the user finds it without looking there.
        if (VaultMerge.Report(paths, verdict.Decisions) is { } report && !BackUp([("claude-kararlar.md", Encoding.UTF8.GetBytes(report))])) return ToUser("Yedek alınamadı");
        if (await WriteTreeAsync(parts[0], conflicts, verdict.Files, cancel).ConfigureAwait(false) is not { } merged
            || await CommitTreeAsync(trial, merged, cancel).ConfigureAwait(false) is not { } commit) return ToUser();
        (_solved, _stopped) = (new Solved(commit, paths, Chosen("local"), Chosen("remote")), null);
        log($"vault pull: Claude merged {paths.Count} file(s), chose the local version {_solved.Local} time(s) and the remote one {_solved.Remote} time(s)");
        if (paused?.Invoke() == true) return Skip("the development switch is on");
        return await MoveToAsync(trial.Head, commit, gitDir, branch, cancel).ConfigureAwait(false);

        int Chosen(string side) => verdict.Decisions.Sum(f => f.Count(d => d.Kept == side));

        // The same for as long as neither side has a new commit.
        VaultPullResult ToUser(string? why = null)
        {
            _stopped = () => Conflict(trial.Conflicts!, why);
            return _stopped();
        }
    }

    /// <summary>What the last commits of each side did to the files, for a better answer; null when git does not say.</summary>
    private async Task<IReadOnlyList<IReadOnlyList<VaultMerge.PastChange>>?> HistoryAsync(Trial trial, IReadOnlyList<string> paths, CancellationToken cancel)
    {
        var sides = $"{trial.Head}...{trial.Upstream}";
        var touchPrivate = await git.RunAsync(LocalLimit, cancel, "log", "--full-history", "--format=%H", "--no-show-signature", sides, "--", ":(top,icase)Private").ConfigureAwait(false);
        if (!touchPrivate.Ok) return null;
        // Never along a rename: that could lead into another folder's text.
        var log = await git.RunAsync(LocalLimit, cancel, ["--literal-pathspecs", "-c", "log.follow=false", "-c", "core.quotePath=false", "log", "--full-history", "--left-right", "--format=" + VaultMerge.HistoryFormat,
            "--encoding=UTF-8", "--no-show-signature", "--patch", "--unified=1", "--no-color", "--no-renames", "--no-diff-merges", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
            sides, "--", .. paths]).ConfigureAwait(false);
        return log.Ok ? VaultMerge.History(log.Output, paths, touchPrivate.Output.Split('\n').ToHashSet()) : null;
    }

    private VaultPullResult NoAnswer(ClaudeOutcome outcome, IReadOnlyList<string> paths)
    {
        (_asks, _unanswered) = (_asks + 1, _unanswered + 1);
        var signedOut = outcome == ClaudeOutcome.SignedOut;
        log($"warning: vault pull: no answer from Claude ({(signedOut ? "not signed in" : "not installed, a limit, the network or too slow")})");
        VaultPullResult Say() => signedOut
            ? Problem("signed-out", "PC'deki Claude oturumu kapanmış, çakışma birleştirilemedi", paths, "Terminalde claude'u açıp giriş yapın, sonra Shadow tepsisini yeniden başlatın ya da elle birleştirin.")
            : Problem("unanswered", "aynı yer iki tarafta da değişmiş, Claude'dan yanıt alınamadı", paths, "Vault'ta elle birleştirin.");
        if (_asks >= Attempts) _stopped = Say;
        return signedOut || _asks >= Attempts || _unanswered >= Attempts ? Say() : Skip("no answer from Claude");
    }

    /// <summary>The objects with these names, or null when one is missing, no file or too large.</summary>
    private async Task<IReadOnlyList<byte[]>?> BlobsAsync(IReadOnlyList<string> names, CancellationToken cancel)
    {
        var input = Lines(names, '\n');
        var sizes = await git.RunWithAsync(LocalLimit, cancel, ["cat-file", "--batch-check=%(objecttype) %(objectsize)"], input).ConfigureAwait(false);
        var found = sizes.Output.Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(l => l.Split(' ') is ["blob", var n] && long.TryParse(n, CultureInfo.InvariantCulture, out var size) ? size : long.MaxValue).ToList();
        if (!sizes.Ok || found.Count != names.Count || found.Any(s => s > VaultMerge.MaxFileBytes) || found.Sum() > VaultMerge.MaxTotalBytes) return null;

        var all = await git.RunWithAsync(LocalLimit, cancel, ["cat-file", "--batch=%(objectsize)"], input).ConfigureAwait(false);
        if (!all.Ok) return null;
        var blobs = new List<byte[]>();
        var at = 0;
        foreach (var size in found)
        {
            // "<size>\n<content>\n"
            at += size.ToString(CultureInfo.InvariantCulture).Length + 1;
            if (at + size + 1 > all.Bytes.Length) return null;
            blobs.Add(all.Bytes[at..(at + (int)size)]);
            at += (int)size + 1;
        }
        return blobs;
    }

    /// <summary>The tried merge's tree with the merged files in it; null (logged) when git does not make it.</summary>
    private async Task<string?> WriteTreeAsync(string tree, IReadOnlyList<VaultMerge.Conflict> conflicts, IReadOnlyList<byte[]> files, CancellationToken cancel)
    {
        var entries = new List<string>();
        foreach (var (conflict, bytes) in conflicts.Zip(files))
        {
            var blob = await git.RunWithAsync(LocalLimit, cancel, ["hash-object", "-w", "--stdin"], bytes).ConfigureAwait(false);
            if (!blob.Ok) return Not("hash-object", blob);
            entries.Add($"{conflict.Mode} {blob.Output.Trim()}\t{conflict.Path}");
        }
        Directory.CreateDirectory(claude!.DataDir);
        var index = Path.Combine(claude.DataDir, $"index-{Guid.NewGuid():N}");
        try
        {
            var read = await git.RunWithAsync(LocalLimit, cancel, ["read-tree", tree], indexFile: index).ConfigureAwait(false);
            if (!read.Ok) return Not("read-tree", read);
            var update = await git.RunWithAsync(LocalLimit, cancel, ["update-index", "-z", "--index-info"], Lines(entries, '\0'), index).ConfigureAwait(false);
            if (!update.Ok) return Not("update-index", update);
            var written = await git.RunWithAsync(LocalLimit, cancel, ["write-tree"], indexFile: index).ConfigureAwait(false);
            return written.Ok ? written.Output.Trim() : Not("write-tree", written);
        }
        finally
        {
            foreach (var left in new[] { index, index + ".lock" }) File.Delete(left);
        }
    }

    /// <summary>A merge commit of the trial's two sides that no branch has yet; null (logged) when git does not make it.</summary>
    private async Task<string?> CommitTreeAsync(Trial trial, string tree, CancellationToken cancel)
    {
        // commit-tree is the one command that does not look at this setting itself.
        var sign = (await git.RunAsync(LocalLimit, cancel, "config", "--type=bool", "--get", "commit.gpgSign").ConfigureAwait(false)).Output.Trim() == "true";
        var commit = await git.RunAsync(HookLimit, cancel, ["commit-tree", .. sign ? new[] { "-S" } : [], "-p", trial.Head, "-p", trial.Upstream,
            "-m", "Merge the remote's changes (Shadow tray)", tree]).ConfigureAwait(false);
        return commit.Ok ? commit.Output.Trim() : Not("commit-tree", commit);
    }

    private string? Not(string command, GitResult result)
    {
        Failed(command, result);
        return null;
    }

    /// <summary>Moves the branch to a commit made here, on top of <paramref name="head"/>, with every check of a merge.</summary>
    private async Task<VaultPullResult?> MoveToAsync(string head, string commit, string gitDir, string branch, CancellationToken cancel)
    {
        var (trial, failed) = await ChangesAsync(new Trial(head, commit, TrialKind.Clean, FastForward: true, Tree: commit), cancel).ConfigureAwait(false);
        return trial is null ? failed : await MergeAsync(trial, gitDir, branch, cancel).ConfigureAwait(false);
    }

    private static byte[] Lines(IEnumerable<string> items, char end) => Encoding.UTF8.GetBytes(string.Concat(items.Select(i => i + end)));

    // ------------------------------------------------------------------ what is said

    private void TellMerged(string commit)
    {
        var did = new List<string>();
        if (_solved is { } solved && solved.Commit == commit) 
        {
            var chosen = new[] { (solved.Local, "yerel"), (solved.Remote, "uzaktaki") }.Where(c => c.Item1 > 0).Select(c => $", {c.Item1} yerde {c.Item2} satır seçildi");
            did.Add($"Claude {solved.Paths.Count} notu birleştirdi ({Names(solved.Paths)})" + string.Concat(chosen));
        }
        if (_committed.Count > 0) did.Add($"{_committed.Count} yerel değişiklik commit edildi ({Names(_committed)})");
        _committed.Clear();
        if (did.Count == 0) return;
        var text = $"Vault güncellendi: {string.Join(", ", did)}.";
        claude!.Done(text.Length <= BalloonLength ? text : text[..(BalloonLength - 1)] + "…");
    }

    /// <summary>One left by a git that was ended stops every round; it is only named, since a running git may hold it.</summary>
    private void TellOldLock(string gitDir)
    {
        var file = new FileInfo(Path.Combine(gitDir, "index.lock"));
        if (!file.Exists || file.LastWriteTimeUtc == _toldLock || _time.GetUtcNow().UtcDateTime - file.LastWriteTimeUtc < OldLock) return;
        _toldLock = file.LastWriteTimeUtc;
        tell("Vault güncellenemiyor: .git\\index.lock 1 saatten uzun süredir duruyor. Yalnız çalışan bir git yoksa silin.");
    }
}
