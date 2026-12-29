using System.Text;
using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>What may be asked and what an answer must hold (T103); no git.</summary>
public sealed class VaultMergeTests
{
    private static VaultMerge.Merge? Of(string common, string local, string remote, string path = "a.md") =>
        VaultMerge.Merge.Of(path, Encoding.UTF8.GetBytes(common), Encoding.UTF8.GetBytes(local), Encoding.UTF8.GetBytes(remote));

    private static string Json(params (string Kept, string Text)[] regions) => JsonSerializer.Serialize(new
    {
        files = new[] { new { id = 1, regions = regions.Select((r, i) => new { region = i + 1, kept = r.Kept, text = r.Text, reason = "neden" }) } }, risk = false, reason = "",
    });

    /// <summary>The merged file with these texts for its regions, or null when the answer is refused.</summary>
    private static string? Decided(string common, string local, string remote, params (string Kept, string Text)[] regions) =>
        VaultMerge.Answer([Of(common, local, remote)!], Json(regions)).Files is [var bytes] ? Encoding.UTF8.GetString(bytes) : null;

    /// <summary>The same for one region of which all lines stay.</summary>
    private static string? Merged(string common, string local, string remote, string text, string path = "a.md") =>
        VaultMerge.Answer([Of(common, local, remote, path)!], Json(("both", text))).Files is [var bytes] ? Encoding.UTF8.GetString(bytes) : null;

    [Theory]
    [InlineData("a.md", true)]
    [InlineData("x/Private/a.YAML", true)]
    [InlineData("Privates/a.txt", true)]
    [InlineData("Private/a.md", false)]
    [InlineData("pRIVATE/x/a.md", false)]
    [InlineData("Private./a.md", false)]
    [InlineData("private", false)]
    [InlineData("a.png", false)]
    [InlineData("md", false)]
    public void Only_text_files_outside_Private(string path, bool allowed) => Assert.Equal(allowed, VaultMerge.Allowed(path));

    [Theory]
    [InlineData("x\ny\n", "a\nx\ny\nb\n")]
    [InlineData("y\nx", "a\ny\nx\nb\n")]
    [InlineData("x\r\n\r\ny", "a\nx\n\ny\nb\n")]
    [InlineData("x\n", null)] // a remote line lost
    [InlineData("y\n", null)] // a local line lost
    [InlineData("", null)]
    [InlineData("x\ny\nnew\n", null)] // invented
    [InlineData("x \ny\n", null)] // changed
    [InlineData("a\nx\ny\n", null)] // a line of another place repeated
    [InlineData("<<<<<<< here\nx\n=======\ny\n>>>>>>> there\n", null)]
    public void What_both_sides_added_stays_line_by_line(string answer, string? expected) =>
        Assert.Equal(expected, Merged("a\nb\n", "a\nx\nb\n", "a\ny\nb\n", answer));

    [Theory]
    [InlineData("local")]
    [InlineData("remote")]
    [InlineData("combined")]
    public void What_both_sides_added_or_a_file_both_added_has_no_choice(string kept)
    {
        var text = kept == "remote" ? "y" : "x";
        Assert.Null(Decided("a\nb\n", "a\nx\nb\n", "a\ny\nb\n", (kept, text)));
        Assert.Null(Decided("", "x\n", "y\n", (kept, text)));
        Assert.Null(Decided("", "x\n", "y\n", (kept, "x\ny")));
    }

    [Fact]
    public void Lines_are_counted_and_deletions_of_either_side_stay_possible()
    {
        Assert.Null(Merged("a\n", "a\n- x\n- x\n", "a\ny\n", "- x\ny\n"));
        Assert.Equal("a\n- x\n- x\ny\n", Merged("a\n", "a\n- x\n- x\n", "a\ny\n", "- x\n- x\ny\n"));
        Assert.Equal("a\nnew\n", Merged("a\nold\n", "a\n", "a\nold\nnew\n", "new\n"));
        Assert.Null(Merged("a\n", "a\nx\n", "a\ny\n", "x\ny\na\n"));
        // Both added the file.
        Assert.Equal("x\ny\n", Merged("", "x\n", "y\n", "x\ny\n"));
        Assert.Null(Merged("", "x\n", "y\n", ""));
    }

    // ------------------------------------------------------------------ the same line changed on both sides

    private const string Before = "# Plan\n- [ ] Ali'yi ara\nson\n", Here = "# Plan\n- [ ] Ali'yi 5 Mart ara\nson\n", There = "# Plan\n- [ ] Ali'yi akşam ara\nson\nek\n";

    [Theory]
    [InlineData("local", "- [ ] Ali'yi 5 Mart ara", true)]
    [InlineData("remote", "- [ ] Ali'yi akşam ara", true)]
    [InlineData("both", "- [ ] Ali'yi 5 Mart ara\n- [ ] Ali'yi akşam ara", true)]
    [InlineData("combined", "- [ ] Ali'yi 5 Mart akşam ara", true)]
    [InlineData("combined", "- [ ] Ali'yi 6 Mart akşam ara", false)] // another number
    [InlineData("combined", "- [ ] Ali'yi 5 Nisan akşam ara", false)]
    [InlineData("combined", "- [x] Ali'yi 5 Mart akşam ara", false)] // another mark
    [InlineData("combined", "- [ ] Ali'yi 5 Mart akşam mutlaka ara", false)] // a foreign word
    [InlineData("combined", "- [ ] Ali'yi 5 Mart ara", false)] // lost without saying so
    [InlineData("combined", "- [ ] Ali'yi 5 Mart akşam", false)] // a word of all three lost
    [InlineData("combined", "- [ ] ara 5 Mart Ali'yi akşam", false)] // moved
    [InlineData("combined", "  - [ ] Ali'yi 5 Mart akşam ara", false)] // below another item
    [InlineData("both", "- [ ] Ali'yi 5 Mart ara", false)]
    [InlineData("local", "- [ ] Ali'yi akşam ara", false)] // says the wrong side
    [InlineData("remote", "- [ ] Ali'yi 5 Mart ara", false)]
    [InlineData("local", "", false)]
    [InlineData("neither", "", false)]
    public void Of_a_line_both_sides_changed_only_what_the_decision_says_may_go(string kept, string text, bool holds) =>
        Assert.Equal(holds ? $"# Plan\n{text}\nson\nek\n" : null, Decided(Before, Here, There, (kept, text)));

    [Fact]
    public void Every_region_needs_its_answer_and_nothing_outside_can_change()
    {
        const string common = "a\nb\nc\nd\n", local = "a1\nb\nc1\nd\nl\n", remote = "a2\nb\nc2\nd2\nr\n";
        // d2 stands for itself: only the remote changed that line.
        Assert.Equal("a1\nb\nc2\nd2\nl\nr\n", Decided("a\nb\nc\ne\nd\nz\n", "a1\nb\nc1\ne\nd\nz\nl\n", "a2\nb\nc2\ne\nd2\nz\nr\n", ("local", "a1"), ("remote", "c2"), ("both", "l\nr"))?.Replace("e\n", "").Replace("z\n", ""));
        Assert.Null(Decided(common, local, remote, ("local", "a1")));
        Assert.Null(Decided(common, local, remote, ("local", "a1"), ("local", "c1"), ("both", "l\nr"), ("both", "")));
    }

    [Fact]
    public void Neighbouring_lines_changed_by_one_side_each_need_no_decision()
    {
        Assert.Equal("a1\nb2\n", Decided("a\nb\n", "a1\nb\n", "a\nb2\n"));
        // What only one side changed next to it is not for sale with the region.
        Assert.Equal("---\ntags: x\nupdated: 3\n---\n", Decided("---\ntags: a\nupdated: 1\n---\n", "---\ntags: x\nupdated: 2\n---\n", "---\ntags: a\nupdated: 3\n---\n", ("remote", "updated: 3")));
    }

    [Fact]
    public void A_version_that_holds_much_more_is_not_dropped()
    {
        // More lines than were replaced.
        Assert.Null(Decided("a\nold\nb\n", "a\nx\ny\nb\n", "a\nnew\nb\n", ("remote", "new")));
        Assert.Equal("a\nx\ny\nb\n", Decided("a\nold\nb\n", "a\nx\ny\nb\n", "a\nnew\nb\n", ("local", "x\ny")));
        // Many more words: 13 against 1.
        var much = string.Join(' ', Enumerable.Range(0, 13).Select(i => $"w{i}"));
        Assert.Null(Decided("a\nold\nb\n", $"a\n{much}\nb\n", "a\nnew\nb\n", ("remote", "new")));
        Assert.NotNull(Decided("a\nold\nb\n", $"a\n{much}\nb\n", "a\nnew\nb\n", ("local", much)));
    }

    [Fact]
    public void A_line_both_sides_still_have_does_not_go_with_a_region()
    {
        // The local side moved "x" to where both changed the line; dropping its version would drop "x" altogether.
        Assert.Null(Decided("x\na\nold\nb\n", "a\nx\nb\n", "x\na\nnew\nb\n", ("remote", "new")));
    }

    [Fact]
    public void A_region_is_checked_by_itself()
    {
        // Both took "x" out above, the local side put it here: the line gone there does not excuse the one missing here.
        const string common = "a\nx\nb\n", local = "a\nb\nx\n", remote = "a\nb\ny\n";
        Assert.Null(Merged(common, local, remote, "y"));
        Assert.Equal("a\nb\nx\ny\n", Merged(common, local, remote, "x\ny"));
        // Nor does a line move into the next region.
        const string two = "a\nl1\n\nl2\nb\n", others = "a\nr1\n\nr2\nb\n";
        Assert.Null(Decided("a\n\nb\n", two, others, ("both", ""), ("both", "l1\nr1\nl2\nr2")));
        Assert.Equal("a\nl1\nr1\n\nl2\nr2\nb\n", Decided("a\n\nb\n", two, others, ("both", "l1\nr1"), ("both", "l2\nr2")));
    }

    [Theory]
    [InlineData("3 Ocak 2026", "5 Ocak 2026", "3 Ocak 2027", "5 Ocak 2027")]
    [InlineData("Ocak 2026", "Mart 2026", "Ocak 2027", "Mart 2027")]
    [InlineData("1 200 TL", "1 250 TL", "2 200 TL", "2 250 TL")]
    [InlineData("0532 123 45 67", "0532 124 45 67", "0532 123 45 68.", "0532 124 45 68.")]
    [InlineData("[[Proje Planı]]", "[[Proje Takvimi]]", "[[Ev Planı]]", "[[Ev Takvimi]]")]
    [InlineData("([a b](http://x/1))", "([a c](http://x/1))", "([a b](http://x/2))", "([a c](http://x/2))")]
    [InlineData("Toplantı 2026-12-30", "Toplantı 2027-12-30", "Toplantı 2026-11-15", "Toplantı 2027-11-15")]
    [InlineData("3 not 2026-12-30", "3 not 2027-12-30", "3 not 2026-11-15", "3 not 2027-11-15")]
    [InlineData("Tutar 1250,50", "Tutar 1350,50", "Tutar 1250,75", "Tutar 1350,75")]
    [InlineData("**5 Mart 2026**", "**6 Mart 2026**", "**5 Nisan 2026**", "**6 Nisan 2026**")]
    [InlineData("₺1 250", "₺2 250", "₺1 350", "₺2 350")]
    [InlineData("[[A b]][[C d]]", "[[A x]][[C d]]", "[[A b]][[C y]]", "[[A x]][[C y]]")]
    [InlineData("Ali 0532 123 45 67", "Ali 0533 123 45 67", "Ali 0532 123 45 68", "Ali 0533 123 45 68")]
    [InlineData("Tutar 1 250,50 TL", "Tutar 2 250,50 TL", "Tutar 1 350,50 TL", "Tutar 2 350,50 TL")]
    [InlineData("Not", "Not 1", "Not 250,50 TL", "Not 1 250,50 TL")]
    [InlineData("Tutar 1\u00A0250 TL", "Tutar 2\u00A0250 TL", "Tutar 1\u00A0350 TL", "Tutar 2\u00A0350 TL")]
    [InlineData("__5 Mart 2026__", "__6 Mart 2026__", "__5 Nisan 2026__", "__6 Nisan 2026__")]
    [InlineData("Tarih:5 Mart 2026", "Tarih:6 Mart 2026", "Tarih:5 Nisan 2026", "Tarih:6 Nisan 2026")]
    [InlineData("|a|5 Mart|", "|a|6 Mart|", "|a|5 Nisan|", "|a|6 Nisan|")]
    [InlineData("March 5, 2026", "April 5, 2026", "March 6, 2026", "April 6, 2026")]
    [InlineData("**1 250** TL", "**1 350** TL", "**1 250** USD", "**1 350** USD")]
    [InlineData("2 saat 30 dakika", "3 saat 30 dakika", "2 saat 45 dakika", "3 saat 45 dakika")]
    [InlineData("[a [b] c](url)", "[a [b] d](url)", "[a [b] c](other)", "[a [b] d](other)")]
    [InlineData("[Ev planı][ev]", "[Ev takvimi][ev]", "[Ev planı][iş]", "[Ev takvimi][iş]")]
    [InlineData("**5 Mart 2026** ara", "**5 Mart 2026** Ali'yi ara", "**5 Mart 2026** ara 10:30", "**5 Mart 2026** Ali'yi ara 10:30", true)]
    [InlineData("2,5 kg elma", "3,5 kg elma", "2,5 kg armut", "3,5 kg armut", true)]
    [InlineData("Ali gel", "Ali gel, 5 Mart 2026", "Ali gel. [[Ev Planı]]", "Ali gel, 5 Mart 2026. [[Ev Planı]]", true)]
    public void No_date_number_or_link_is_made_out_of_two(string common, string local, string remote, string combined, bool holds = false) =>
        Assert.Equal(holds ? combined : null, Decided(common, local, remote, ("combined", combined)));

    [Fact]
    public void Combining_is_not_offered_when_both_changed_a_number_or_a_link()
    {
        Assert.DoesNotContain("\"combined\"", Asked("5 kg", "6 kg", "7 kg"));
        Assert.DoesNotContain("\"combined\"", Asked("[[a]]", "[[b]]", "[[c]]"));
        Assert.Contains("\"combined\"", Asked("5 kg", "6 kg", "5 kg elma"));
        static string Asked(string common, string local, string remote) => VaultMerge.Question([Of(common, local, remote)!])!.Split("\n{")[^1];
    }

    [Fact]
    public void Where_only_both_can_be_chosen_no_line_goes_unsaid()
    {
        const string common = "a\n5 kg\n\nz\n", local = "a\n\n5 kg\n6 l\nz\n", remote = "a\n7 kg\n8 l\nz\n";
        Assert.Null(Decided(common, local, remote, ("both", "6 l\n7 kg\n8 l")));
        Assert.Contains("5 kg\n6 l\n7 kg\n8 l\n", Decided(common, local, remote, ("both", "5 kg\n6 l\n7 kg\n8 l")));
        // Nor a time of change that both replaced: a note cannot have two, so this one is the user's.
        const string times = "---\nupdated: 1\n---\n", here = "---\nupdated: 2\na: 1\n---\n", there = "---\nupdated: 3\nb: 2\n---\n";
        Assert.Null(Decided(times, here, there, ("both", "updated: 2\na: 1\nb: 2")));
    }

    [Fact]
    public void Decisions_come_with_both_versions_and_are_reported()
    {
        var verdict = VaultMerge.Answer([Of(Before, Here, There)!], Json(("remote", "- [ ] Ali'yi akşam ara")));
        var decision = Assert.Single(Assert.Single(verdict.Decisions));
        Assert.Equal(("remote", "neden"), (decision.Kept, decision.Reason));
        var report = VaultMerge.Report(["x/a.md"], verdict.Decisions)!;
        foreach (var part in new[] { "x/a.md", "uzaktaki satır seçildi", "neden", "    - [ ] Ali'yi 5 Mart ara\n", "    - [ ] Ali'yi akşam ara\n" }) Assert.Contains(part, report);
        Assert.Null(VaultMerge.Report(["a.md"], VaultMerge.Answer([Of("a", "a\nx", "a\ny")!], Json(("both", "x\ny"))).Decisions));
    }

    [Fact]
    public void A_property_is_there_once()
    {
        const string common = "---\nupdated: 1\n---\na\n", local = "---\nupdated: 2\n---\na\n", remote = "---\nupdated: 3\n---\na\ny\n";
        Assert.Equal("---\nupdated: 3\n---\na\ny\n", Decided(common, local, remote, ("remote", "updated: 3")));
        Assert.Null(Decided(common, local, remote, ("both", "updated: 2\nupdated: 3")));
        // Both added one: the local time of change is enough, any other property is text.
        Assert.Equal("---\nupdated: 2\nt: 1\n---\n", Decided("---\n---\n", "---\nupdated: 2\n---\n", "---\nupdated: 3\nt: 1\n---\n", ("both", "updated: 2\nt: 1")));
        Assert.Null(Decided("---\n---\n", "---\ntags: 2\n---\n", "---\ntags: 3\n---\n", ("both", "tags: 2")));
    }

    [Fact]
    public void Line_ends_mark_and_end_of_the_local_file_stay()
    {
        Assert.Equal("\uFEFFa\r\nx\r\ny", Merged("a\n", "\uFEFFa\r\nx", "a\ny\n", "x\ny\n"));
        Assert.Equal("a\n\nx\ny\n\n", Merged("a\r\n", "a\n\nx\n\n", "a\r\ny\r\n", "x\ny"));
    }

    [Fact]
    public void Json_must_still_be_json()
    {
        const string common = "{\n\"a\": 1\n}\n", local = "{\n\"b\": 1,\n\"a\": 1\n}\n", remote = "{\n\"c\": 1,\n\"a\": 1\n}\n";
        Assert.NotNull(Merged(common, local, remote, "\"b\": 1,\n\"c\": 1,", "a.json"));
        Assert.Null(Merged(common, local, remote.Replace("1,", "1"), "\"b\": 1,\n\"c\": 1", "a.json"));
        Assert.Null(Merged(common, common.Replace("1", "2"), common.Replace("1", "3"), "\"a\": 2\n\"a\": 3", "a.json"));
        Assert.Null(Merged(common, local, "{\n\"b\": 2,\n\"a\": 1\n}\n", "\"b\": 1,\n\"b\": 2,", "a.json"));
    }

    [Fact]
    public void Not_every_text_is_asked_about()
    {
        Assert.Null(Of("a", "a\0", "b"));
        Assert.Null(Of("a", "a\r\nb\n", "b"));
        Assert.Null(Of("a", "a\rb", "b"));
        Assert.Null(Of("a\n<<<<<<< x\n", "a", "b"));
        Assert.Null(VaultMerge.Merge.Of("a.md", [], [0xC3, 0x28], []));
        Assert.Null(VaultMerge.Question([Of("", new string('x', VaultMerge.MaxSentBytes), "y")!]));
    }

    [Fact]
    public void The_whole_texts_are_sent_when_they_fit_else_the_part_that_differs()
    {
        static string Lines(string name, int count) => string.Concat(Enumerable.Range(0, count).Select(i => $"{name} {i}\n"));
        Assert.Contains("start 0\\n", VaultMerge.Question([Of(Lines("start", 50), Lines("start", 50) + "x\n", Lines("start", 50) + "y\n")!]));

        string start = Lines("start", 4000), end = Lines("end", 4000);
        var question = VaultMerge.Question([Of(start + end, start + "x\n" + end, start + "y\n" + end)!])!;
        Assert.Contains("start 3990\\n", question);
        Assert.DoesNotContain("start 3989\\n", question);
        Assert.DoesNotContain("end 10\\n", question);
        Assert.Equal(start + "x\ny\n" + end, Merged(start + end, start + "x\n" + end, start + "y\n" + end, "x\ny\n"));
    }

    [Fact]
    public void History_is_the_last_three_commits_of_each_side_for_that_file_only()
    {
        static string Commit(char side, string id, int time, string subject, params string[] files) =>
            $"\u0001{side}\0{id}\0{time}\0{subject}\n\n" + string.Concat(files.Select(f => $"diff --git a/{f} b/{f}\nindex 1..2 100644\n--- a/{f}\n+++ b/{f}\n@@ -1 +1 @@\n-old\n+{id} in {f}\n"));
        var log = Commit('<', "l1", 0, "here\u001b[31m", "a.md", "secret-name.md") + Commit('>', "r1", 3600, "there", "a.md") + Commit('>', "r2", 60, "pRİvate/x", "a.md") + Commit('>', "r3", 60, "about the diary", "a.md", "ş b.md")
            + Commit('>', "r4", 60, "too many", "a.md") + Commit('<', "l2", 0, "long", "a.md").Replace("-old", "-" + new string('o', 3000));
        var found = VaultMerge.History(log, ["a.md", "ş b.md"], new HashSet<string> { "" }); // as from an empty output
        Assert.Equal([(true, "1970-01-01 00:00 UTC", "here [31m"), (false, "1970-01-01 01:00 UTC", "there"), (false, "1970-01-01 00:01 UTC", null), (false, "1970-01-01 00:01 UTC", "about the diary"), (true, "1970-01-01 00:00 UTC", "long")],
            found[0].Select(c => (c.Local, c.Time, c.Subject)));
        Assert.Equal("@@ -1 +1 @@\n-old\n+l1 in a.md", found[0][0].Diff);
        Assert.Null(found[0][4].Diff);
        Assert.Equal("@@ -1 +1 @@\n-old\n+r3 in ş b.md", Assert.Single(found[1]).Diff);
        Assert.Contains("r1 in a.md", VaultMerge.Question([Of("a", "a\nx", "a\ny")!, Of("a", "a\nx", "a\ny")!], found));

        // With a commit that touched Private: no subject of it and no diff at all, also when it changed none of the files.
        found = VaultMerge.History(log, ["a.md", "ş b.md"], new HashSet<string> { "r4" });
        Assert.All(found.SelectMany(f => f), c => Assert.Null(c.Diff));
        found = VaultMerge.History(log, ["a.md", "ş b.md"], new HashSet<string> { "elsewhere", "" });
        Assert.All(found.SelectMany(f => f), c => Assert.Null(c.Diff));
    }

    [Theory]
    [InlineData("""{"files":[],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":2,"regions":[{"region":1,"kept":"both","text":"x\ny","reason":""}]}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":1,"kept":"both","text":"x\ny","reason":""},{"region":1,"kept":"both","text":"x\ny","reason":""}]}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":2,"kept":"both","text":"x\ny","reason":""}]}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":1,"kept":"both","text":null,"reason":""}]}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":1,"text":"x\ny","reason":""}]}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":1,"kept":"both","text":"x\ny","reason":""}]}],"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"regions":[{"region":1,"kept":"both","text":"x\ny","reason":""}]}],"risk":"no","reason":""}""")]
    [InlineData("[]")]
    [InlineData("I merged it for you")]
    public void An_answer_of_another_shape_is_none(string json)
    {
        var verdict = VaultMerge.Answer([Of("a", "a\nx", "a\ny")!], json);
        Assert.Equal((null, ""), (verdict.Files, verdict.Reason));
    }

    [Fact]
    public void A_risk_comes_with_a_short_plain_reason()
    {
        var json = JsonSerializer.Serialize(new { files = Array.Empty<object>(), risk = true, reason = "Tarih\r\n\u001b[31m\u202E çelişiyor " + new string('x', 500) });
        var (files, reason, _) = VaultMerge.Answer([Of("a", "a\nx", "a\ny")!], json);
        Assert.Null(files);
        Assert.StartsWith("Tarih [31m çelişiyor xxx", reason);
        Assert.Equal(100, reason.Length);
    }

    [Theory]
    [InlineData("100644 a 1\ta.md|100644 b 2\ta.md|100644 c 3\ta.md", true)]
    [InlineData("100644 b 2\ta.md|100644 c 3\ta.md", true)]
    [InlineData("100644 a 1\ta.md|100644 b 2\ta.md", false)] // deleted there
    [InlineData("100644 a 1\ta.md|100644 c 3\ta.md", false)] // deleted here
    [InlineData("100644 a 1\ta.md|100644 b 2\ta.md|100755 c 3\ta.md", false)]
    [InlineData("120000 a 1\ta.md|120000 b 2\ta.md|120000 c 3\ta.md", false)]
    [InlineData("160000 a 1\ta.md|160000 b 2\ta.md|160000 c 3\ta.md", false)]
    [InlineData("nonsense", false)]
    [InlineData("", false)]
    public void Only_two_versions_of_a_regular_file(string entries, bool plain) =>
        Assert.Equal(plain, VaultMerge.Conflicts(entries.Split('|', StringSplitOptions.RemoveEmptyEntries)) is not null);

    // ------------------------------------------------------------------ the CLI's side

    [Theory]
    [InlineData(0, """{"type":"result","subtype":"success","is_error":false,"structured_output":{"risk":true}}""", ClaudeOutcome.Answered)]
    [InlineData(0, """{"type":"result","subtype":"success","is_error":false,"result":"text only"}""", ClaudeOutcome.NoAnswer)]
    [InlineData(1, """{"type":"result","subtype":"success","is_error":true,"api_error":"no_credential","result":"Not logged in · Please run /login"}""", ClaudeOutcome.SignedOut)]
    [InlineData(1, """{"type":"result","subtype":"success","is_error":true,"api_error_status":401,"result":"x"}""", ClaudeOutcome.SignedOut)]
    [InlineData(1, """{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"limit"}""", ClaudeOutcome.NoAnswer)]
    [InlineData(1, "error: unknown option", ClaudeOutcome.NoAnswer)]
    [InlineData(0, "[]", ClaudeOutcome.NoAnswer)]
    [InlineData(null, "", ClaudeOutcome.NoAnswer)]
    public void Reads_what_the_cli_prints(int? exitCode, string output, ClaudeOutcome expected)
    {
        var reply = ClaudeCli.Read(exitCode, Encoding.UTF8.GetBytes(output));
        Assert.Equal((expected, expected == ClaudeOutcome.Answered ? """{"risk":true}""" : null), (reply.Outcome, reply.Json));
    }

    [Fact]
    public void The_cli_gets_no_tools_no_key_and_nothing_of_the_question()
    {
        Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY", "test");
        var psi = ClaudeCli.StartInfo("claude.exe", @"C:\empty");
        Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY", null);
        Assert.DoesNotContain(psi.Environment.Keys, k => k.StartsWith("ANTHROPIC", StringComparison.OrdinalIgnoreCase) || k is "CLAUDECODE");
        Assert.Equal("", psi.ArgumentList[psi.ArgumentList.IndexOf("--tools") + 1]);
        Assert.Equal("sonnet", psi.ArgumentList[psi.ArgumentList.IndexOf("--model") + 1]);
        foreach (var option in new[] { "-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence" }) Assert.Contains(option, psi.ArgumentList);
        Assert.DoesNotContain(psi.ArgumentList, a => a.Contains("permission", StringComparison.OrdinalIgnoreCase));
        Assert.Equal(@"C:\empty", psi.WorkingDirectory);
    }

    [Fact]
    public async Task A_missing_cli_is_no_answer() =>
        Assert.Equal(ClaudeOutcome.NoAnswer, (await new ClaudeCli(_ => null, Path.GetTempPath()).AskAsync("x", CancellationToken.None)).Outcome);
}
