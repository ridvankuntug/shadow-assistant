using System.Diagnostics;
using System.Text;

namespace ShadowTray;

/// <summary>What one git command did.</summary>
/// <param name="ExitCode">Null: it did not start, or it was ended at its time limit.</param>
/// <param name="Error">May name the remote or a file: read it, never log it.</param>
/// <param name="Bytes"><paramref name="Output"/> before it was decoded.</param>
public sealed record GitResult(int? ExitCode, string Output, string Error, byte[] Bytes)
{
    public bool Ok => ExitCode == 0;
}

/// <summary>
/// Runs git.exe directly in one folder: no shell, no window, no input, no question to the user, a time limit that
/// ends the processes it started too. The settings it passes hold for that one command, nothing is written to git's config.
/// </summary>
public sealed class GitRunner(string gitExe, string folder)
{
    /// <summary>
    /// No housekeeping after a fetch or merge (the user's own git commands do it) and no file watcher left behind:
    /// both are more processes, and housekeeping could run into the time limit.
    /// </summary>
    private static readonly string[] Always = ["-c", "maintenance.auto=false", "-c", "core.fsmonitor=false"];

    /// <summary>git.exe from PATH, else Git for Windows' default install folder.</summary>
    public static string? Find(Func<string, string?> getEnv)
    {
        if (TraySettings.FindOnPath("git.exe", getEnv("PATH")) is { } onPath) return onPath;
        if (getEnv("ProgramFiles") is not { Length: > 0 } programFiles) return null;
        var installed = Path.Combine(programFiles, "Git", "cmd", "git.exe");
        return File.Exists(installed) ? installed : null;
    }

    /// <exception cref="OperationCanceledException"><paramref name="cancel"/>; git is ended.</exception>
    public Task<GitResult> RunAsync(TimeSpan limit, CancellationToken cancel, params string[] args) => RunWithAsync(limit, cancel, args);

    /// <param name="input">What git reads from its standard input.</param>
    /// <param name="indexFile">An index of its own instead of the clone's.</param>
    /// <exception cref="OperationCanceledException"><paramref name="cancel"/>; git is ended.</exception>
    public async Task<GitResult> RunWithAsync(TimeSpan limit, CancellationToken cancel, string[] args, byte[]? input = null, string? indexFile = null)
    {
        var psi = new ProcessStartInfo(gitExe) { WorkingDirectory = folder };
        foreach (var a in Always.Concat(args)) psi.ArgumentList.Add(a);
        var env = psi.Environment;
        env["GIT_TERMINAL_PROMPT"] = "0";
        env["GCM_INTERACTIVE"] = "never";
        env["GIT_ASKPASS"] = ""; // set but empty: no askpass window either
        env["SSH_ASKPASS_REQUIRE"] = "never";
        env["GIT_OPTIONAL_LOCKS"] = "0"; // looking never takes the index lock from the user's git
        env["LANGUAGE"] = "en"; // for telling sign-in from network failures
        foreach (var other in new[] { "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_LITERAL_PATHSPECS" }) env.Remove(other);
        if (indexFile is not null) env["GIT_INDEX_FILE"] = indexFile;

        var (exitCode, output, error) = await ProcessRunner.RunAsync(psi, input, limit, cancel).ConfigureAwait(false);
        return new GitResult(exitCode, Encoding.UTF8.GetString(output), Encoding.UTF8.GetString(error), output);
    }
}
