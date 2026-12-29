using System.Text;
using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>The pull with a stand-in for Claude (T103).</summary>
public abstract class VaultClaudeRepos : VaultRepos
{
    protected readonly VaultPull _pull;
    protected readonly List<string> _asked = [], _done = [];
    /// <summary>What the stand-in does; as set here it may not be asked.</summary>
    protected Func<string, ClaudeReply> _answer = _ => throw new InvalidOperationException("Claude was asked");

    protected string Data => Path.Combine(_root, "data");
    protected string[] Backups => Directory.Exists(Path.Combine(Data, "backup")) ? Directory.GetDirectories(Path.Combine(Data, "backup")) : [];

    protected VaultClaudeRepos() => _pull = new VaultPull(new GitRunner(GitExe, Vault), Vault, _told.Add, _log.Add, () => _paused, _time, new VaultClaude((question, _) =>
    {
        _asked.Add(question);
        return Task.FromResult(_answer(question));
    }, Data, _done.Add));

    /// <summary>For one file with one region.</summary>
    protected static ClaudeReply Answer(string text, bool risk = false, string reason = "", string kept = "both") =>
        new(ClaudeOutcome.Answered, JsonSerializer.Serialize(new { files = new[] { new { id = 1, regions = new[] { new { region = 1, kept, text, reason = "neden" } } } }, risk, reason }));

    /// <summary>The same place of the note changed on both sides.</summary>
    protected void Diverge(string here = "one\nhere\n", string there = "one\nthere\n", string path = Note)
    {
        Write(Vault, path, here);
        Commit(Vault, "here");
        Write(Pi, path, there);
        Push("pi");
    }

    /// <summary>A round that leaves HEAD, the index and every file as they are.</summary>
    protected async Task Leaves(VaultPullResult expected)
    {
        var before = Snapshot();
        Assert.Equal(expected, await _pull.RoundAsync());
        Assert.Equal(before, Snapshot());
        Assert.DoesNotContain(_log, l => l.Contains(".md", StringComparison.Ordinal) || l.Contains(_root, StringComparison.Ordinal));
    }
}

public sealed class VaultClaudeConflictTests : VaultClaudeRepos
{
    [Fact]
    public async Task A_conflict_is_merged_and_other_local_changes_stay()
    {
        Diverge();
        var (mine, pi) = (Head, Git(Pi, "rev-parse", "HEAD"));
        Write(Vault, "other.md", "not committed\n");
        Write(Vault, "loose.md", "untracked\n");
        Write(Vault, "staged.md", "staged\n");
        Git(Vault, "add", "staged.md");
        _answer = _ => Answer("here\nthere\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("one\nhere\nthere\n", Read(Note));
        Assert.Equal($"{mine} {pi}", Git(Vault, "log", "-1", "--format=%P"));
        Assert.Equal(("not committed\n", "untracked\n", "staged\n"), (Read("other.md"), Read("loose.md"), Read("staged.md")));
        Assert.Equal("M other.md\nA  staged.md\n?? loose.md", Git(Vault, "status", "--porcelain"));
        Assert.Equal(pi, Git(Remote, "rev-parse", "main"));
        Assert.Equal("Vault güncellendi: Claude 1 notu birleştirdi (ığüşöç notu.md).", Assert.Single(_done));
        Assert.Empty(_told);
        Assert.Empty(Backups);
        Assert.Empty(Directory.GetFiles(Data));
        Assert.DoesNotContain("notu.md", Assert.Single(_asked));
        await Leaves(VaultPullResult.UpToDate);
    }

    [Theory]
    [InlineData("there\n", false, "denetimden geçmedi")] // the local line dropped
    [InlineData("here\nthere\nmore\n", false, "denetimden geçmedi")] // a line invented
    [InlineData("<<<<<<< a\nhere\n=======\nthere\n>>>>>>> b\n", false, "denetimden geçmedi")]
    [InlineData("here\nthere\n", true, "Claude: İki tarih çelişiyor. ")]
    [InlineData(null, false, "denetimden geçmedi")]
    public async Task An_answer_that_is_a_risk_or_fails_a_check_changes_nothing(string? text, bool risk, string says)
    {
        Diverge();
        _answer = _ => text is null ? new ClaudeReply(ClaudeOutcome.Answered, "{") : Answer(text, risk, "İki tarih çelişiyor.");
        await Leaves(VaultPullResult.Problem);
        await Leaves(VaultPullResult.Problem);
        Assert.Single(_asked);
        Assert.Contains(says, Assert.Single(_told));
        Assert.Empty(_done);

        // A new commit is a new question.
        Write(Pi, Note, "one\nthere\nthere 2\n");
        Push("pi 2");
        _answer = _ => Answer("here\nthere\nthere 2\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal(2, _asked.Count);
    }

    [Theory]
    [InlineData("local", "here", "here", "1 yerde yerel satır seçildi")]
    [InlineData("remote", "there", "there", "1 yerde uzaktaki satır seçildi")]
    [InlineData("combined", "here there", "here there", null)]
    public async Task A_line_both_sides_changed_is_decided_told_and_written_down(string kept, string text, string expected, string? says)
    {
        Diverge("here\n", "there\n");
        _answer = _ => Answer(text, kept: kept);
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal(expected + "\n", Read(Note));
        Assert.Equal($"Vault güncellendi: Claude 1 notu birleştirdi (ığüşöç notu.md){(says is null ? "" : ", " + says)}.", Assert.Single(_done));
        var report = File.ReadAllText(Path.Combine(Assert.Single(Backups), "claude-kararlar.md"));
        foreach (var part in new[] { Note, "    here\n", "    there\n", "neden" }) Assert.Contains(part, report);
        Assert.DoesNotContain(_log, l => l.Contains("neden", StringComparison.Ordinal) || l.Contains(".md", StringComparison.Ordinal));
        Assert.Equal(("here", "there"), (Git(Vault, "show", "HEAD^1:" + Note), Git(Vault, "show", "HEAD^2:" + Note)));
    }

    [Fact]
    public async Task Without_a_place_for_the_decisions_nothing_is_dropped()
    {
        Diverge("here\n", "there\n");
        File.WriteAllText(Data, "a file where the folder goes");
        _answer = _ => Answer("there", kept: "remote");
        await Leaves(VaultPullResult.Problem);
        Assert.Contains("Yedek alınamadı", Assert.Single(_told));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task The_history_goes_along_without_what_may_tell_about_Private(bool withPrivate)
    {
        Write(Pi, "other.md", "other 2\n");
        Push("subject of another file");
        Write(Pi, Note, "one\nfirst\n");
        if (withPrivate) Write(Pi, "private/diary.md", "secret text\n");
        Push("about the diary");
        Diverge();
        _answer = _ => Answer("here\nthere\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        var question = Assert.Single(_asked);
        var asked = question[question.LastIndexOf("\n{", StringComparison.Ordinal)..];
        using var json = JsonDocument.Parse(asked);
        var history = json.RootElement.GetProperty("files")[0].GetProperty("history").EnumerateArray()
            .Select(h => (h.GetProperty("side").GetString(), h.GetProperty("subject").GetString(), h.GetProperty("diff").GetString()?.Split('\n')[^1])).ToHashSet();
        Assert.Equal(withPrivate ? [("local", "here", null), ("remote", "pi", null), ("remote", null, null)] : [("local", "here", "+here"), ("remote", "pi", "+there"), ("remote", "about the diary", "+first")], history);
        foreach (var hidden in new[] { withPrivate ? "diary" : "secret", withPrivate ? "first" : "secret", "secret", "another file", "example.invalid" }) Assert.DoesNotContain(hidden, asked);
    }

    [Fact]
    public async Task A_conflict_with_a_file_in_Private_is_the_users()
    {
        Write(Vault, "pRivate/a.md", "here\n");
        Write(Vault, "b.md", "here\n");
        Commit(Vault, "here");
        Write(Pi, "pRivate/a.md", "there\n");
        Write(Pi, "b.md", "there\n");
        Push("pi");
        await Leaves(VaultPullResult.Problem);
        Assert.Empty(_asked);
        Assert.Empty(Backups);
        Assert.Contains("elle birleştirin", Assert.Single(_told));
    }

    [Theory]
    [InlineData("a.png")]
    [InlineData("binary.md")]
    [InlineData("large.md")]
    [InlineData("deleted.md")]
    public async Task Only_two_texts_are_asked_about(string path)
    {
        var (here, there) = path switch
        {
            "binary.md" => ("here\0\n", "there\0\n"),
            "large.md" => (new string('x', VaultMerge.MaxFileBytes + 1), "there\n"),
            _ => ("here\n", "there\n"),
        };
        if (path == "deleted.md")
        {
            Write(Pi, Note, "there\n");
            Push("pi");
            File.Delete(Path.Combine(Vault, Note));
            Commit(Vault, "deleted here");
        }
        else Diverge(here, there, path);
        await Leaves(VaultPullResult.Problem);
        Assert.Empty(_asked);
        Assert.Contains("elle birleştirin", Assert.Single(_told));
    }

    [Fact]
    public async Task A_closed_sign_in_is_told_at_once_and_asked_three_times()
    {
        Diverge();
        _answer = _ => new ClaudeReply(ClaudeOutcome.SignedOut);
        for (var round = 0; round < 5; round++) await Leaves(VaultPullResult.Problem);
        Assert.Contains("Claude oturumu kapanmış", Assert.Single(_told));
        Assert.Equal(VaultPull.Attempts, _asked.Count);
    }

    [Fact]
    public async Task No_answer_is_tried_three_times_and_then_told()
    {
        Diverge();
        _answer = _ => new ClaudeReply(ClaudeOutcome.NoAnswer);
        await Leaves(VaultPullResult.Skipped);
        await Leaves(VaultPullResult.Skipped);
        Assert.Empty(_told);
        await Leaves(VaultPullResult.Problem);
        await Leaves(VaultPullResult.Problem);
        Assert.Contains("yanıt alınamadı", Assert.Single(_told));
        Assert.Equal(VaultPull.Attempts, _asked.Count);
    }

    [Fact]
    public async Task A_branch_that_moved_meanwhile_is_left_alone_and_a_file_in_use_does_not_ask_again()
    {
        Diverge();
        Git(Vault, "branch", "side");
        _answer = _ =>
        {
            Write(Vault, ".git/HEAD", "ref: refs/heads/side\n");
            return Answer("here\nthere\n");
        };
        var main = Head;
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        Assert.Equal((main, main, "one\nhere\n"), (Git(Vault, "rev-parse", "main"), Head, Read(Note)));

        Write(Vault, ".git/HEAD", "ref: refs/heads/main\n");
        using (new FileStream(Path.Combine(Vault, Note), FileMode.Open, FileAccess.Read, FileShare.Read)) await Leaves(VaultPullResult.Skipped);
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Single(_asked);
        Assert.Empty(_told);
    }

    [Fact]
    public async Task A_commit_or_an_edit_made_meanwhile_is_not_written_over()
    {
        Diverge();
        _answer = _ =>
        {
            Write(Vault, "mine.md", "mine\n");
            Git(Vault, "add", "mine.md");
            Git(Vault, "commit", "-q", "-m", "meanwhile");
            return Answer("here\nthere\n");
        };
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        Assert.Equal(("one\nhere\n", "meanwhile"), (Read(Note), Git(Vault, "log", "-1", "--format=%s")));

        _answer = _ =>
        {
            Write(Vault, Note, "one\nhere\ntyping\n");
            _time.Now = DateTimeOffset.UtcNow;
            return Answer("here\nthere\n");
        };
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        Assert.Equal(("one\nhere\ntyping\n", "meanwhile"), (Read(Note), Git(Vault, "log", "-1", "--format=%s")));
    }
}

public sealed class VaultClaudeLocalTests : VaultClaudeRepos
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_local_change_in_the_way_is_backed_up_committed_and_merged_without_Claude(bool staged)
    {
        const string start = "1\n2\n3\n4\n5\n6\n7\n8\n";
        Write(Pi, Note, start);
        Push("longer");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Write(Pi, Note, start + "there\n");
        Push("pi");
        Write(Vault, Note, "here\n" + start);
        if (staged) Git(Vault, "add", Note);
        Write(Vault, "staged.md", "staged\n");
        Git(Vault, "add", "staged.md");
        Write(Vault, "other.md", "not committed\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("here\n" + start + "there\n", Read(Note));
        Assert.Equal("M other.md\nA  staged.md", Git(Vault, "status", "--porcelain"));
        Assert.Equal(("not committed\n", "staged\n"), (Read("other.md"), Read("staged.md")));
        Assert.Equal(Note, Git(Vault, "-c", "core.quotePath=false", "diff", "--name-only", "HEAD^1^", "HEAD^1"));
        Assert.Equal("here\n" + start, File.ReadAllText(Path.Combine(Assert.Single(Backups), Note)));
        Assert.Equal("Vault güncellendi: 1 yerel değişiklik commit edildi (ığüşöç notu.md).", Assert.Single(_done));
        Assert.Empty(_told);
    }

    [Fact]
    public async Task An_untracked_file_in_the_way_is_committed_and_the_conflict_asked()
    {
        Write(Pi, "new.md", "there\n");
        Push("pi");
        Write(Vault, "new.md", "here\n");
        _answer = _ => Answer("here\nthere\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("here\nthere\n", Read("new.md"));
        Assert.Equal("Vault güncellendi: Claude 1 notu birleştirdi (new.md), 1 yerel değişiklik commit edildi (new.md).", Assert.Single(_done));
        Assert.Single(Backups);
    }

    [Fact]
    public async Task A_change_in_a_conflicting_file_is_committed_before_the_question()
    {
        Diverge();
        Write(Vault, Note, "one\nhere\nhere 2\n");
        _answer = q => Answer(q.Contains("here 2", StringComparison.Ordinal) ? "here\nhere 2\nthere\n" : "");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal("one\nhere\nhere 2\nthere\n", Read(Note));
        Assert.Single(_asked);
    }

    [Fact]
    public async Task What_a_merge_that_stopped_left_is_cleared_up_in_the_next_round()
    {
        Write(Pi, "a-new.md", "new\n");
        Write(Pi, "z-other.md", "z\n");
        Push("pi");
        Write(Vault, ".git/info/attributes", "z-* filter=broken\n");
        Git(Vault, "config", "filter.broken.clean", "cat");
        Git(Vault, "config", "filter.broken.smudge", "false");
        Git(Vault, "config", "filter.broken.required", "true");
        Assert.Equal(VaultPullResult.Skipped, await _pull.RoundAsync());
        Assert.Equal("new\n", Read("a-new.md"));
        Assert.Empty(_told);
        Git(Vault, "config", "filter.broken.smudge", "cat");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Assert.Equal(("new\n", "z\n", ""), (Read("a-new.md"), Read("z-other.md"), Git(Vault, "status", "--porcelain")));
        Assert.Single(Backups);
    }

    [Theory]
    [InlineData(true, false, false)] // a commit made beside the vault
    [InlineData(true, true, false)]
    [InlineData(false, true, false)] // git's own merge
    [InlineData(false, true, true)] // whose tree is gone
    public async Task A_merged_file_that_was_cut_off_is_never_taken_for_a_local_change(bool staged, bool restarted, bool gone)
    {
        const string text = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
        Write(Pi, "other.md", text);
        Push("longer");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        Write(Vault, "other.md", "here\n" + text);
        Commit(Vault, "here");
        Write(Pi, "other.md", text.Replace("5", "five"));
        Write(Pi, "zz.md", "z\n");
        Push("pi");
        if (staged)
        {
            Write(Vault, "staged.md", "staged\n");
            Git(Vault, "add", "staged.md");
        }
        // Stopped as by a power cut: the tried merge is noted, git wrote a part of the file.
        var pull = _pull;
        if (staged)
        {
            Write(Vault, ".git/info/attributes", "zz.md filter=broken\n");
            Git(Vault, "config", "filter.broken.smudge", "false");
            Git(Vault, "config", "filter.broken.required", "true");
            Assert.Equal(VaultPullResult.Skipped, await pull.RoundAsync());
            Assert.Equal("here\n" + text.Replace("5", "five"), Read("other.md"));
        }
        else
        {
            Directory.CreateDirectory(Data);
            Git(Vault, "fetch", "-q");
            File.WriteAllText(Path.Combine(Data, "merging"), gone ? new string('1', 40) : Git(Vault, "merge-tree", "--write-tree", "main", "origin/main"));
        }
        Write(Vault, "other.md", "here\n1\n2\n3\n4\nfi");
        if (restarted) pull = new VaultPull(new GitRunner(GitExe, Vault), Vault, _told.Add, _log.Add, () => _paused, _time,
            new VaultClaude((_, _) => throw new InvalidOperationException("Claude was asked"), Data, _done.Add));
        var before = Snapshot();
        Assert.Equal(VaultPullResult.Problem, await pull.RoundAsync());
        Assert.Equal(before, Snapshot());
        Assert.Contains("(other.md). Eksikse commit etmeyin", Assert.Single(_told));
        Assert.Empty(Backups);

        // Put right by the user, it goes on and the stopped merge is forgotten.
        Git(Vault, "checkout", "-q", "HEAD", "--", "other.md");
        if (staged) Git(Vault, "config", "filter.broken.smudge", "cat");
        Assert.Equal(VaultPullResult.Merged, await pull.RoundAsync());
        Assert.Equal("here\n" + text.Replace("5", "five"), Read("other.md"));
        Assert.False(File.Exists(Path.Combine(Data, "merging")));
    }

    [Fact]
    public async Task A_file_that_never_rests_is_told_after_a_day()
    {
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        for (var hour = 0; hour <= 24; hour += 8)
        {
            Assert.Empty(_told);
            _time.Now = DateTimeOffset.UtcNow.AddHours(hour);
            Write(Vault, Note, "written again\n");
            File.SetLastWriteTimeUtc(Path.Combine(Vault, Note), _time.Now.UtcDateTime);
            await Leaves(hour < 24 ? VaultPullResult.Skipped : VaultPullResult.Problem);
        }
        Assert.Contains("sürekli değişiyor", Assert.Single(_told));
    }

    [Fact]
    public async Task A_file_changed_minutes_ago_waits()
    {
        Write(Pi, Note, "one\ntwo\n");
        Push("pi");
        Write(Vault, Note, "typing\n");
        _time.Now = DateTimeOffset.UtcNow;
        await Leaves(VaultPullResult.Skipped);
        Assert.Empty(Backups);
        Assert.Empty(_told);
        _time.Now += TimeSpan.FromMinutes(11);
        _answer = _ => Answer("", risk: true, "Emin değilim");
        Assert.Equal(VaultPullResult.Problem, await _pull.RoundAsync());
        Assert.Equal("typing\n", Read(Note));
        Assert.Contains("Emin değilim", Assert.Single(_told));
    }

    [Theory]
    [InlineData("private")]
    [InlineData("ignored")]
    [InlineData("binary")]
    [InlineData("large")]
    [InlineData("half staged")]
    [InlineData("deleted")]
    [InlineData("cut off")]
    [InlineData("other case")]
    [InlineData("no backup")]
    public async Task Some_local_changes_are_the_users(string kind)
    {
        var path = kind switch { "private" => "Private/a.md", "ignored" => "a.md", "other case" => "new.md", _ => Note };
        Write(Pi, path, "one\ntwo\nthree\n");
        Push("pi");
        switch (kind)
        {
            case "private": Write(Vault, path, "here\n"); break;
            case "ignored": Write(Vault, path, "here\n"); Write(Vault, ".git/info/exclude", "a.md\n"); break;
            case "binary": Write(Vault, path, "here\0"); break;
            case "large": Write(Vault, path, new string('x', VaultMerge.MaxFileBytes + 1)); break;
            case "half staged": Write(Vault, path, "here\n"); Git(Vault, "add", path); Write(Vault, path, "here 2\n"); break;
            case "deleted": File.Delete(Path.Combine(Vault, path)); break;
            case "cut off": Write(Vault, path, "one\ntw"); break;
            case "other case": Write(Vault, "New.md", "here\n"); break;
            case "no backup": Write(Vault, path, "here\n"); File.WriteAllText(Data, "a file where the folder goes"); break;
        }
        await Leaves(VaultPullResult.Problem);
        await Leaves(VaultPullResult.Problem);
        Assert.Equal(kind == "cut off", Assert.Single(_told).Contains("commit etmeyin", StringComparison.Ordinal));
        Assert.Empty(Backups);
        Assert.Empty(_asked);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_commit_the_users_hook_refuses_leaves_everything_and_is_not_repeated(bool untracked)
    {
        var path = untracked ? "new.md" : Note;
        Write(Pi, path, "there\n");
        Push("pi");
        Write(Vault, path, "here\n");
        Write(Vault, "staged.md", "staged\n");
        Git(Vault, "add", "staged.md");
        Write(Vault, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
        var (head, status) = (Head, Git(Vault, "status", "--porcelain"));
        Assert.Equal(VaultPullResult.Problem, await _pull.RoundAsync());
        Assert.Equal((head, status, "here\n"), (Head, Git(Vault, "status", "--porcelain"), Read(path)));
        Assert.Contains("Yerel commit yapılamadı", Assert.Single(_told));
        await Leaves(VaultPullResult.Problem);
        Assert.Single(Backups);
        Assert.Single(_told);
    }

    [Fact]
    public async Task Only_the_newest_backups_are_kept_and_nothing_else_is_deleted()
    {
        for (var i = 0; i < 25; i++) Directory.CreateDirectory(Path.Combine(Data, "backup", $"vault-20250101-0000{i:00}-000"));
        Directory.CreateDirectory(Path.Combine(Data, "backup", "a-mine"));
        Write(Pi, "new.md", "same\n");
        Push("pi");
        Write(Vault, "new.md", "same\n");
        Assert.Equal(VaultPullResult.Merged, await _pull.RoundAsync());
        var left = Backups.Select(b => Path.GetFileName(b)!).Order(StringComparer.Ordinal).ToList();
        Assert.Equal(VaultPull.BackupsKept + 1, left.Count);
        Assert.Equal(("a-mine", "vault-20250101-000006-000", "vault-20260101-000000-000"), (left[0], left[1], left[^1]));
    }

    [Fact]
    public async Task An_old_lock_is_named_once_and_not_deleted()
    {
        var file = Path.Combine(Vault, ".git", "index.lock");
        File.WriteAllText(file, "");
        _time.Now = DateTimeOffset.UtcNow;
        await Leaves(VaultPullResult.Skipped);
        Assert.Empty(_told);
        _time.Now += TimeSpan.FromHours(2);
        await Leaves(VaultPullResult.Skipped);
        await Leaves(VaultPullResult.Skipped);
        Assert.Contains("index.lock", Assert.Single(_told));
        Assert.True(File.Exists(file));
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData("on", true)]
    [InlineData("OFF", false)]
    [InlineData("maybe", false)]
    public void Can_be_switched_off(string? setting, bool on)
    {
        var env = new Dictionary<string, string?> { ["LOCALAPPDATA"] = _root, ["SHADOW_ENV_FILE"] = Path.Combine(_root, "none.env"), [TraySettings.VaultClaudeKey] = setting };
        var s = TraySettings.Resolve([], env.GetValueOrDefault, _root);
        Assert.Equal(on ? Path.Combine(_root, "ShadowAssistant", "vault-claude") : null, s.VaultClaudeDir);
        Assert.Equal(setting == "maybe", s.Warnings.Any(w => w.Contains(TraySettings.VaultClaudeKey, StringComparison.Ordinal)));
    }
}
