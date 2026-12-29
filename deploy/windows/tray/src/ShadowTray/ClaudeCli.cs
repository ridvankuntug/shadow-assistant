using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace ShadowTray;

public enum ClaudeOutcome
{
    Answered,
    /// <summary>The PC's Claude Code has no sign-in (any more).</summary>
    SignedOut,
    /// <summary>Not installed, usage limit, network, time limit.</summary>
    NoAnswer,
}

/// <param name="Json">The structured answer, for <see cref="ClaudeOutcome.Answered"/>. Never for the log.</param>
public sealed record ClaudeReply(ClaudeOutcome Outcome, string? Json = null);

/// <summary>
/// One question to the Claude Code CLI of this PC, with the user's own sign-in (T103). It gets no tool, none of the user's
/// settings, plugins or MCP servers, and an empty folder to run in, so all it can do is answer.
/// </summary>
/// <param name="workDir">An empty folder; made when it is not there.</param>
public sealed class ClaudeCli(Func<string, string?> getEnv, string workDir)
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(180);

    /// <summary>What was asked is not here: other users' programs can read a command line.</summary>
    private static readonly string[] Args =
    [
        "-p", "--model", "sonnet", "--tools", "", "--safe-mode", "--restricted", "--strict-mcp-config", "--no-session-persistence",
        "--output-format", "json", "--json-schema", VaultMerge.Schema,
    ];

    /// <exception cref="OperationCanceledException"><paramref name="cancel"/>; the CLI is ended.</exception>
    public async Task<ClaudeReply> AskAsync(string question, CancellationToken cancel)
    {
        if (Find(getEnv) is not { } exe) return new ClaudeReply(ClaudeOutcome.NoAnswer);
        Directory.CreateDirectory(workDir);
        var (exitCode, output, _) = await ProcessRunner.RunAsync(StartInfo(exe, workDir), Encoding.UTF8.GetBytes(question), Limit, cancel).ConfigureAwait(false);
        return Read(exitCode, output);
    }

    /// <summary>claude.exe from PATH, else where its installer puts it.</summary>
    public static string? Find(Func<string, string?> getEnv)
    {
        if (TraySettings.FindOnPath("claude.exe", getEnv("PATH")) is { } onPath) return onPath;
        if (getEnv("USERPROFILE") is not { Length: > 0 } home) return null;
        var installed = Path.Combine(home, ".local", "bin", "claude.exe");
        return File.Exists(installed) ? installed : null;
    }

    public static ProcessStartInfo StartInfo(string exe, string workDir)
    {
        var psi = new ProcessStartInfo(exe) { WorkingDirectory = workDir };
        foreach (var a in Args) psi.ArgumentList.Add(a);
        // An API key or another provider would be billed instead of the subscription. What stays says where the sign-in is.
        foreach (var name in psi.Environment.Keys.Where(k => k.StartsWith("ANTHROPIC_", StringComparison.OrdinalIgnoreCase) || k.StartsWith("CLAUDE", StringComparison.OrdinalIgnoreCase)).ToList())
        {
            if (!name.Equals("CLAUDE_CONFIG_DIR", StringComparison.OrdinalIgnoreCase)) psi.Environment.Remove(name);
        }
        return psi;
    }

    /// <summary>Reads what <c>--output-format json</c> prints: one object, also for an error.</summary>
    public static ClaudeReply Read(int? exitCode, byte[] output)
    {
        try
        {
            if (exitCode is null) return new ClaudeReply(ClaudeOutcome.NoAnswer);
            using var parsed = JsonDocument.Parse(output);
            var root = parsed.RootElement;
            bool Is(string name, string value) => root.TryGetProperty(name, out var p) && p.ToString() == value;
            if (exitCode == 0 && Is("is_error", "False") && Is("subtype", "success") && root.TryGetProperty("structured_output", out var answer) && answer.ValueKind == JsonValueKind.Object)
                return new ClaudeReply(ClaudeOutcome.Answered, answer.GetRawText());
            var signedOut = Is("is_error", "True") && (Is("api_error", "no_credential") || Is("api_error_status", "401")
                || (root.TryGetProperty("result", out var text) && text.ToString().Contains("/login", StringComparison.Ordinal)));
            return new ClaudeReply(signedOut ? ClaudeOutcome.SignedOut : ClaudeOutcome.NoAnswer);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException)
        {
            return new ClaudeReply(ClaudeOutcome.NoAnswer);
        }
    }
}
