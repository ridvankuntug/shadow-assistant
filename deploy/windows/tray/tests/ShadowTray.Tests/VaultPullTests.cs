using System.Diagnostics;
using System.Security.Cryptography;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>With real git repositories in a temp folder: a bare remote, the PC's vault and another clone that pushes (the Pi).</summary>
public sealed class VaultPullTests : IDisposable
{
    private const string Note = "🔮 Şadov/ığüşöç notu.md";

    private readonly string _root = Path.Combine(Path.GetTempPath(), "vault-pull-" + Guid.NewGuid().ToString("N"));
    private readonly string _git = GitRunner.Find(Environment.GetEnvironmentVariable) ?? throw new InvalidOperationException("git.exe is needed");
    private readonly List<string> _told = [], _log = [];
    private readonly SetTime _time = new();
    private readonly VaultPull _pull;
    private bool _paused;

    private sealed class SetTime : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private string Vault => Path.Combine(_root, "vault");
    private string Pi => Path.Combine(_root, "pi");
    private string Remote => Path.Combine(_root, "remote.git");

    public VaultPullTests()
    {
        Directory.CreateDirectory(_root);
        Git(_root, "init", "-q", "--bare", "-b", "main", Remote);
        Clone(Pi);
        Write(Pi, Note, "one\n");
        Write(Pi, "other.md", "other\n");
        Write(Pi, ".gitignore", "*.local\n");
        Push("start");
        Clone(Vault);
        _pull = new VaultPull(new GitRunner(_git, Vault), Vault, _told.Add, _log.Add, () => _paused, _time);
    }

    public void Dispose()
    {
        foreach (var f in Directory.EnumerateFiles(_root, "*", SearchOption.AllDirectories)) File.SetAttributes(f, FileAttributes.Normal);
        Directory.Delete(_root, recursive: true);
    }

    /// <summary>With its own settings, so the ones of the PC the tests run on do not matter.</summary>
    private void Clone(string dir) => Git(_root, "clone", "-q", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", "-c", "core.hooksPath=.git/hooks", Remote, dir);

    private static string Git(string dir, params string[] args)
    {
        var psi = new ProcessStartInfo("git") { WorkingDirectory = dir, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        var error = p.StandardError.ReadToEndAsync();
        var output = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        Assert.True(p.ExitCode == 0, $"git {string.Join(' ', args)}: {error.Result}");
        return output.Trim();
    }

    private static void Write(string dir, string path, string text)
    {
        var full = Path.Combine(dir, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, text);
    }

    private static void Commit(string dir, string message)
    {
        Git(dir, "add", "-A");
        Git(dir, "commit", "-q", "-m", message);
    }

    private void Push(string message)
    {
        Commit(Pi, message);
        Git(Pi, "push", "-q", "-u", "origin", "main");
    }

    private string Read(string path) => File.ReadAllText(Path.Combine(Vault, path));

    private string Head => Git(Vault, "rev-parse", "HEAD");

    /// <summary>Everything a refused round must leave alone: HEAD, the branch, the index and every file, byte for byte.</summary>
    private string Snapshot()
    {
        var git = Path.Combine(Vault, ".git");
        var files = Directory.EnumerateFiles(Vault, "*", SearchOption.AllDirectories).Where(f => !f.StartsWith(git + "\\", StringComparison.Ordinal))
            .Concat([Path.Combine(git, "HEAD"), Path.Combine(git, "index"), Path.Combine(git, "config"), Path.Combine(git, "refs", "heads", "main")]).Order(StringComparer.Ordinal);
        return string.Join('\n', files.Select(f => f + " " + Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(f)))))
            + $"\nstash {File.Exists(Path.Combine(git, "refs", "stash"))} merge {File.Exists(Path.Combine(git, "MERGE_HEAD"))}";
    }

    private async Task Refused(VaultPullResult expected)
    {
        var before = Snapshot();
        Assert.Equal(expected, await _pull.RoundAsync());
        Assert.Equal(before, Snapshot());
    }

    [Fact]
    public async Task Nothing_new_changes_nothing()
    {
        await Refused(VaultPullResult.UpToDate);
        Write(Vault, "mine.md", "mine\n");
        Commit(Vault, "only here");
        await Refused(VaultPullResult.UpToDate);
        Assert.Empty(_told);
    }

    [Fact]
    public async Task Fast_forward_takes_the_remote_commit_and_keeps_other_local_changes()
    {
        Write(Pi, Note, "one\ntwo\n");
        Write(Pi, "🔮 Şadov/yeni.md", "new\n");
        Push("pi");
        Write(Vault, "other.md", "not committed\n");
        Write(Vault, "loose.md", "untracked\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal(Git(Pi, "rev-parse", "HEAD"), Head);
        Assert.Equal(("one\ntwo\n", "new\n"), (Read(Note), Read("🔮 Şadov/yeni.md")));
        Assert.Equal(("not committed\n", "untracked\n"), (Read("other.md"), Read("loose.md")));
        Assert.Empty(_told);
        Assert.Equal(VaultPullResult.UpToDate, await _pull.RoundAsync());
    }

    [Fact]
    public async Task Diverged_but_clean_gets_a_merge_commit_that_is_not_pushed()
    {
        Write(Vault, "mine.md", "mine\n");
        Commit(Vault, "here");
        var mine = Head;
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, "other.md", "not committed\n");
        // Settings that would stash, or allow no merge commit.
        Git(Vault, "config", "merge.autoStash", "true");
        Git(Vault, "config", "merge.ff", "only");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        var pi = Git(Pi, "rev-parse", "HEAD");
        Assert.Equal($"{mine} {pi}", Git(Vault, "log", "-1", "--format=%P"));
        Assert.Equal(("one\ntwo\n", "mine\n", "not committed\n"), (Read(Note), Read("mine.md"), Read("other.md")));
        Assert.Equal(pi, Git(Remote, "rev-parse", "main"));
        Assert.Equal(VaultPullResult.UpToDate, await _pull.RoundAsync());
    }

    [Fact]
    public async Task A_conflict_changes_nothing_and_is_told_once_until_it_is_solved_or_another_one()
    {
        Write(Vault, Note, "here\n");
        Commit(Vault, "here");
        Write(Pi, Note, "there\n");
        Push("pi");
        Write(Vault, "other.md", "not committed\n");
        await Refused(VaultPullResult.Problem);
        await Refused(VaultPullResult.Problem);
        Assert.StartsWith("Vault güncellenemedi: ", Assert.Single(_told));
        Assert.Contains("(ığüşöç notu.md)", _told[0]);

        // More commits with the same conflict: the same problem. Another file in it: another one.
        Write(Pi, Note, "there again\n");
        Push("pi 2");
        await Refused(VaultPullResult.Problem);
        Assert.Single(_told);
        Write(Pi, "mine.md", "there\n");
        Push("pi 3");
        Write(Vault, "mine.md", "here\n");
        Git(Vault, "add", "mine.md");
        Git(Vault, "commit", "-q", "-m", "here 2");
        await Refused(VaultPullResult.Problem);
        Assert.Equal(2, _told.Count);

        // Solved by hand; the first conflict again is a new one.
        Git(Vault, "checkout", "-q", "other.md");
        Git(Vault, "merge", "-q", "-X", "ours", "--no-edit", "origin/main");
        Assert.Equal(VaultPullResult.UpToDate, await _pull.RoundAsync());
        Write(Vault, Note, "here 3\n");
        Commit(Vault, "here 3");
        Write(Pi, Note, "there 3\n");
        Push("pi 4");
        await Refused(VaultPullResult.Problem);
        Assert.Equal(3, _told.Count);
        Assert.DoesNotContain(_log, l => l.Contains(".md", StringComparison.Ordinal) || l.Contains(_root, StringComparison.Ordinal));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Local_changes_in_an_incoming_file_are_left_alone(bool diverged, bool staged)
    {
        if (diverged)
        {
            Write(Vault, "mine.md", "mine\n");
            Commit(Vault, "here");
        }
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, Note, "not committed\n");
        if (staged) Git(Vault, "add", "-A");
        await Refused(VaultPullResult.Problem);
        await Refused(VaultPullResult.Problem);
        Assert.Contains("commit edilmemiş yerel değişiklik var (ığüşöç notu.md)", Assert.Single(_told));

        Git(Vault, "checkout", "-q", "HEAD", "--", Note);
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("one\ntwo\n", Read(Note));
    }

    [Fact]
    public async Task A_merge_commit_waits_for_an_index_without_changes()
    {
        Write(Vault, "mine.md", "mine\n");
        Commit(Vault, "here");
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, "other.md", "staged\n");
        Git(Vault, "add", "other.md");
        await Refused(VaultPullResult.Problem);
        Assert.Contains("(other.md)", Assert.Single(_told));
    }

    [Theory]
    [InlineData(false, "new.md")]
    [InlineData(true, "new.md")]
    [InlineData(false, "new.local")] // ignored: git itself would write over it
    [InlineData(true, "new.local")]
    [InlineData(true, "new.local/inside.md")] // the ignored file is where a folder comes
    public async Task A_file_git_does_not_track_is_never_written_over(bool diverged, string incoming)
    {
        if (diverged)
        {
            Write(Vault, "mine.md", "mine\n");
            Commit(Vault, "here");
        }
        Write(Pi, incoming, "there\n");
        Git(Pi, "add", "-f", incoming);
        Push("pi");
        var local = incoming.Split('/')[0];
        Write(Vault, local, "only here\n");
        await Refused(VaultPullResult.Problem);
        await Refused(VaultPullResult.Problem);
        Assert.Contains($"({local})", Assert.Single(_told));

        File.Delete(Path.Combine(Vault, local));
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
    }

    [Fact]
    public async Task A_renamed_case_and_a_file_that_becomes_a_folder_are_not_in_the_way()
    {
        Git(Pi, "mv", "other.md", "Other.md");
        Git(Pi, "rm", "-q", Note);
        Write(Pi, Note + "/inside.md", "in\n");
        Push("pi");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("in\n", Read(Note + "/inside.md"));
        Assert.Equal("", Git(Vault, "status", "--porcelain"));
        Assert.Empty(_told);
    }

    [Theory]
    [InlineData("index.lock")]
    [InlineData("MERGE_HEAD")]
    [InlineData("CHERRY_PICK_HEAD")]
    [InlineData("REVERT_HEAD")]
    [InlineData("rebase-merge/")]
    [InlineData("rebase-apply/")]
    public async Task Waits_for_another_git_operation(string marker)
    {
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        var path = Path.Combine(Vault, ".git", marker);
        if (marker.EndsWith('/')) Directory.CreateDirectory(path);
        else File.WriteAllText(path, "");
        await Refused(VaultPullResult.Skipped);
        await Refused(VaultPullResult.Skipped);
        Assert.Empty(_told);
        Assert.Single(_log);
        if (marker.EndsWith('/')) Directory.Delete(path);
        else File.Delete(path);
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
    }

    [Fact]
    public async Task Waits_while_no_branch_is_checked_out_a_file_is_open_or_development_is_on()
    {
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Git(Vault, "checkout", "-q", "--detach");
        await Refused(VaultPullResult.Skipped);
        Git(Vault, "checkout", "-q", "main");
        using (new FileStream(Path.Combine(Vault, Note), FileMode.Open, FileAccess.Read, FileShare.Read))
            await Refused(VaultPullResult.Skipped);
        _paused = true;
        await Refused(VaultPullResult.Skipped);
        _paused = false;
        Assert.Empty(_told);
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
    }

    [Fact]
    public async Task A_merge_that_fails_half_way_is_undone()
    {
        Write(Vault, "mine.md", "mine\n");
        Commit(Vault, "here");
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, "other.md", "not committed\n");
        // The user's own hook says no when the files are merged already.
        Write(Vault, ".git/hooks/commit-msg", "#!/bin/sh\nexit 1\n");
        var head = Head;
        Assert.Equal(VaultPullResult.Problem, await _pull.RoundAsync());
        Assert.Equal((head, "one\n", "not committed\n"), (Head, Read(Note), Read("other.md")));
        Assert.False(File.Exists(Path.Combine(Vault, ".git", "MERGE_HEAD")));
        Assert.Equal("M other.md", Git(Vault, "status", "--porcelain"));
        Assert.Contains("geri alındı", Assert.Single(_told));

        // Not run again every hour, only when there is something new to try.
        File.Delete(Path.Combine(Vault, ".git", "hooks", "commit-msg"));
        await Refused(VaultPullResult.Problem);
        Assert.Single(_told);
        Write(Pi, Note, "one\ntwo\nthree\n");
        Push("pi 2");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
    }

    [Fact]
    public async Task A_branch_changed_during_the_fetch_is_not_merged_into()
    {
        Git(Vault, "branch", "side");
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        // Runs in the vault during the fetch, as a checkout by the user would.
        Write(Vault, ".git/hooks/reference-transaction", "#!/bin/sh\n[ \"$1\" = committed ] && echo 'ref: refs/heads/side' > .git/HEAD\nexit 0\n");
        var side = Git(Vault, "rev-parse", "side");
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        Assert.Equal("ref: refs/heads/side", Read(".git/HEAD").Trim());
        Assert.Equal((side, side), (Git(Vault, "rev-parse", "side"), Git(Vault, "rev-parse", "main")));
        Assert.Equal("one\n", Read(Note));
        Assert.Empty(_told);
    }

    [Fact]
    public async Task A_merge_that_stops_half_way_says_what_it_changed()
    {
        Write(Pi, "a-new.md", "new\n");
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        // git cannot write the note, after it wrote the new file.
        Write(Vault, ".git/info/attributes", "*otu.md filter=broken\n");
        Git(Vault, "config", "filter.broken.clean", "cat");
        Git(Vault, "config", "filter.broken.smudge", "false");
        Git(Vault, "config", "filter.broken.required", "true");
        var head = Head;
        Assert.Equal(VaultPullResult.Problem, await _pull.RoundAsync());
        Assert.Equal(head, Head);
        await Refused(VaultPullResult.Problem);
        var told = Assert.Single(_told);
        Assert.Contains("yarıda kaldı, gelen bazı dosyalar değişti", told);
        Assert.Contains("a-new.md", told);
    }

    [Fact]
    public async Task Off_without_an_upstream_or_a_clone_of_its_own()
    {
        Git(Vault, "branch", "--unset-upstream");
        await Refused(VaultPullResult.Off);
        await Refused(VaultPullResult.Off);
        Assert.Contains("no upstream", Assert.Single(_log));

        var below = Path.Combine(Vault, "🔮 Şadov");
        Assert.Equal(VaultPullResult.Off, await new VaultPull(new GitRunner(_git, below), below, _told.Add, _log.Add).RoundAsync());
        Assert.Empty(_told);
    }

    [Fact]
    public async Task A_failing_fetch_is_told_once_after_a_day_of_failures()
    {
        Git(Vault, "remote", "set-url", "origin", Path.Combine(_root, "gone.git"));
        for (var hour = 0; hour < 24; hour++)
        {
            Assert.Equal(VaultPullResult.Failed, await _pull.RoundAsync());
            _time.Now += VaultPull.Every;
        }
        Assert.Empty(_told);
        await Refused(VaultPullResult.Failed);
        await Refused(VaultPullResult.Failed);
        Assert.Contains("24 saattir", Assert.Single(_told));
        Assert.DoesNotContain(_log, l => l.Contains("gone.git", StringComparison.Ordinal));

        // A skipped round is no failure, but the network is not back either.
        _paused = true;
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        _paused = false;

        // A good round starts the day again; so does a night's sleep between two failures not count as one.
        Git(Vault, "remote", "set-url", "origin", Remote);
        Assert.Equal(VaultPullResult.UpToDate, await _pull.RoundAsync());
        Git(Vault, "remote", "set-url", "origin", Path.Combine(_root, "gone.git"));
        await _pull.RoundAsync();
        _time.Now += TimeSpan.FromHours(30);
        await _pull.RoundAsync();
        Assert.Single(_told);
    }

    [Fact]
    public async Task Skipped_rounds_are_no_failures_and_an_outage_does_not_repeat_an_older_notice()
    {
        Write(Vault, Note, "here\n");
        Commit(Vault, "here");
        Write(Pi, Note, "there\n");
        Push("pi");
        await Refused(VaultPullResult.Problem);
        Assert.Single(_told);

        var gone = Path.Combine(_root, "gone.git");
        Git(Vault, "remote", "set-url", "origin", gone);
        await _pull.RoundAsync();
        await _pull.RoundAsync();
        _paused = true;
        _time.Now += TimeSpan.FromHours(30);
        await _pull.RoundAsync();
        _paused = false;
        await _pull.RoundAsync();
        Assert.Single(_told); // not every round of the day failed

        await _pull.RoundAsync();
        _time.Now += TimeSpan.FromHours(24);
        await _pull.RoundAsync();
        Assert.Equal(2, _told.Count);
        Git(Vault, "remote", "set-url", "origin", Remote);
        await Refused(VaultPullResult.Problem);
        Assert.Equal(2, _told.Count); // the conflict is the one told before
    }

    [Fact]
    public async Task A_lock_left_by_the_failed_merge_is_named_and_not_deleted()
    {
        Write(Vault, "mine.md", "mine\n");
        Commit(Vault, "here");
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, ".git/hooks/commit-msg", "#!/bin/sh\n: > .git/index.lock\nexit 1\n");
        Assert.Equal(VaultPullResult.Problem, await _pull.RoundAsync());
        Assert.True(File.Exists(Path.Combine(Vault, ".git", "index.lock")));
        Assert.Contains("index.lock", Assert.Single(_told));
        await Refused(VaultPullResult.Skipped);
        Assert.Single(_told);
    }

    [Fact]
    public async Task A_git_over_its_time_limit_is_ended_with_its_children()
    {
        var hung = Path.Combine(_root, "hung.cmd");
        File.WriteAllText(hung, "@ping -n 300 127.0.0.1 > \"%~dp0held.txt\"\r\n");
        var started = Stopwatch.StartNew();
        var result = await new GitRunner(hung, _root).RunAsync(TimeSpan.FromSeconds(2), CancellationToken.None, "fetch");
        Assert.Null(result.ExitCode);
        Assert.True(started.Elapsed < TimeSpan.FromSeconds(60));
        // Opens only when the child is gone.
        using var held = new FileStream(Path.Combine(_root, "held.txt"), FileMode.Open, FileAccess.Read, FileShare.None);
    }

    [Theory]
    [InlineData("live", null, true)]
    [InlineData("live", "on", true)]
    [InlineData("live", "off", false)]
    [InlineData("live", "maybe", false)]
    [InlineData("rehearsal", null, false)]
    public void Pulls_only_the_mirrors_live_vault(string target, string? setting, bool on)
    {
        var env = new Dictionary<string, string?>
        {
            ["LOCALAPPDATA"] = _root, ["SHADOW_ENV_FILE"] = Path.Combine(_root, "none.env"),
            [MirrorTarget.SettingKey] = target, [MirrorTarget.VaultKey] = Vault, [TraySettings.VaultPullKey] = setting,
        };
        var s = TraySettings.Resolve([], env.GetValueOrDefault, _root);
        Assert.Equal(on ? Vault : null, s.VaultPullDir);
        Assert.Equal(setting == "maybe", s.Warnings.Any(w => w.Contains(TraySettings.VaultPullKey, StringComparison.Ordinal)));
    }
}
