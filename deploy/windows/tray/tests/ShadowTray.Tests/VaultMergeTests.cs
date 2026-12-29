using System.Text;
using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>What may be asked and what an answer must hold (T103); no git.</summary>
public sealed class VaultMergeTests
{
    private static VaultMerge.Merge? Of(string common, string local, string remote, string path = "a.md") =>
        VaultMerge.Merge.Of(path, Encoding.UTF8.GetBytes(common), Encoding.UTF8.GetBytes(local), Encoding.UTF8.GetBytes(remote));

    /// <summary>The merged file, or null when the answer is refused.</summary>
    private static string? Merged(string common, string local, string remote, string answer, string path = "a.md")
    {
        var json = JsonSerializer.Serialize(new { files = new[] { new { id = 1, text = answer } }, risk = false, reason = "" });
        return VaultMerge.Answer([Of(common, local, remote, path)!], json).Files is [var bytes] ? Encoding.UTF8.GetString(bytes) : null;
    }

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
    [InlineData("a\nx\ny\nb\n", "a\nx\ny\nb\n")]
    [InlineData("a\ny\nx\nb", "a\ny\nx\nb\n")]
    [InlineData("a\r\nx\r\n\r\ny\r\nb", "a\nx\n\ny\nb\n")]
    [InlineData("a\nx\nb\n", null)] // a remote line lost
    [InlineData("a\ny\nb\n", null)] // a local line lost
    [InlineData("a\nx\ny\n", null)] // a line of both lost
    [InlineData("a\nx\ny\nb\nnew\n", null)] // invented
    [InlineData("a\nx \ny\nb\n", null)] // changed
    [InlineData("b\nx\ny\na\n", null)] // moved
    [InlineData("a\n<<<<<<< here\nx\n=======\ny\n>>>>>>> there\nb\n", null)]
    public void An_answer_keeps_every_line_and_adds_none(string answer, string? expected) =>
        Assert.Equal(expected, Merged("a\nb\n", "a\nx\nb\n", "a\ny\nb\n", answer));

    [Fact]
    public void Lines_are_counted_and_deletions_of_either_side_stay_possible()
    {
        Assert.Null(Merged("a\n", "a\n- x\n- x\n", "a\ny\n", "a\n- x\ny\n"));
        Assert.Equal("a\n- x\n- x\ny\n", Merged("a\n", "a\n- x\n- x\n", "a\ny\n", "a\n- x\n- x\ny\n"));
        Assert.Equal("a\nnew\n", Merged("a\nold\n", "a\n", "a\nold\nnew\n", "a\nnew\n"));
        Assert.Equal("new\nx\n", Merged("a\nold\n", "a\nnew\n", "old\nx\n", "new\nx\n"));
        // Repeated, and back although both took it out.
        Assert.Null(Merged("a\n", "a\nx\n", "a\ny\n", "a\nx\ny\na\n"));
        Assert.Null(Merged("a\nold\n", "a\nx\n", "a\ny\n", "a\nold\nx\ny\n"));
        // Both added the file.
        Assert.Equal("x\ny\n", Merged("", "x\n", "y\n", "x\ny\n"));
        Assert.Null(Merged("", "x\n", "y\n", ""));
    }

    [Fact]
    public void A_property_both_sides_set_stays_once_with_the_local_value()
    {
        const string common = "---\nupdated: 1\n---\na\n", local = "---\nupdated: 2\n---\na\nupdated: here\n", remote = "---\nupdated: 3\n---\na\ny\n";
        Assert.Equal("---\nupdated: 2\n---\na\nupdated: here\ny\n", Merged(common, local, remote, "---\nupdated: 2\n---\na\nupdated: here\ny\n"));
        Assert.Null(Merged(common, local, remote, "---\nupdated: 3\n---\na\nupdated: here\ny\n"));
        Assert.Null(Merged(common, local, remote, "---\nupdated: 2\nupdated: 3\n---\na\nupdated: here\ny\n"));
        // Any other property is text.
        Assert.Null(Merged("---\ntags: a\n---\n", "---\ntags: b\n---\n", "---\ntags: c\n---\n", "---\ntags: b\n---\n"));
        // Only there: below, the remote's line is text.
        Assert.Null(Merged("a\n", "a\nPlan: x\n", "a\nPlan: y\n", "a\nPlan: x\n"));
    }

    [Fact]
    public void Line_ends_mark_and_end_of_the_local_file_stay()
    {
        Assert.Equal("\uFEFFa\r\nx\r\ny", Merged("a\n", "\uFEFFa\r\nx", "a\ny\n", "a\nx\ny\n"));
        Assert.Equal("a\nx\ny\n\n", Merged("a\r\n", "a\nx\n\n", "a\r\ny\r\n", "a\nx\ny"));
    }

    [Fact]
    public void Json_must_still_be_json()
    {
        const string common = "{\n\"a\": 1\n}\n", local = "{\n\"b\": 1,\n\"a\": 1\n}\n", remote = "{\n\"c\": 1,\n\"a\": 1\n}\n";
        Assert.NotNull(Merged(common, local, remote, "{\n\"b\": 1,\n\"c\": 1,\n\"a\": 1\n}\n", "a.json"));
        Assert.Null(Merged(common, local, remote, "{\n\"b\": 1,\n\"c\": 1,\n\"a\": 1\n}\n}\n", "a.json"));
        Assert.Null(Merged(common, common.Replace("1", "2"), common.Replace("1", "3"), "{\n\"a\": 2\n\"a\": 3\n}\n", "a.json"));
        Assert.Null(Merged(common, "{\n\"b\": 1,\n\"a\": 1\n}\n", "{\n\"b\": 2,\n\"a\": 1\n}\n", "{\n\"b\": 1,\n\"b\": 2,\n\"a\": 1\n}\n", "a.json"));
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
    public void Only_the_part_that_differs_is_asked_and_the_rest_is_put_back()
    {
        var start = string.Concat(Enumerable.Range(0, 500).Select(i => $"start {i}\n"));
        var end = string.Concat(Enumerable.Range(0, 500).Select(i => $"end {i}\n"));
        var file = Of(start + end, start + "x\n" + end, start + "y\n" + end)!;
        var question = VaultMerge.Question([file])!;
        Assert.Contains("start 490\\n", question);
        Assert.DoesNotContain("start 489\\n", question);
        Assert.DoesNotContain("end 10\\n", question);
        string Part(string middle) => string.Concat(Enumerable.Range(490, 10).Select(i => $"start {i}\n")) + middle + string.Concat(Enumerable.Range(0, 10).Select(i => $"end {i}\n"));
        Assert.Equal(start + "x\ny\n" + end, Merged(start + end, start + "x\n" + end, start + "y\n" + end, Part("x\ny\n")));
        Assert.Null(Merged(start + end, start + "x\n" + end, start + "y\n" + end, "x\ny\n"));
    }

    [Theory]
    [InlineData("""{"files":[],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":2,"text":"a\nx\ny"}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"text":"a\nx\ny"},{"id":1,"text":"a\nx\ny"}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"text":null}],"risk":false,"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"text":"a\nx\ny"}],"reason":""}""")]
    [InlineData("""{"files":[{"id":1,"text":"a\nx\ny"}],"risk":"no","reason":""}""")]
    [InlineData("[]")]
    [InlineData("I merged it for you")]
    public void An_answer_of_another_shape_is_none(string json) => Assert.Equal(new VaultMerge.Verdict(null, ""), VaultMerge.Answer([Of("a", "a\nx", "a\ny")!], json));

    [Fact]
    public void A_risk_comes_with_a_short_plain_reason()
    {
        var json = JsonSerializer.Serialize(new { files = Array.Empty<object>(), risk = true, reason = "Tarih\r\n\u001b[31m\u202E çelişiyor " + new string('x', 500) });
        var (files, reason) = VaultMerge.Answer([Of("a", "a\nx", "a\ny")!], json);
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
