using System.Diagnostics;
using System.Text;

namespace ShadowTray;

/// <summary>What one git command did.</summary>
/// <param name="ExitCode">Null: it did not start, or it was ended at its time limit.</param>
/// <param name="Error">May name the remote or a file: read it, never log it.</param>
public sealed record GitResult(int? ExitCode, string Output, string Error)
{
    public bool Ok => ExitCode == 0;
}

/// <summary>
/// Runs git.exe directly in one folder: no shell, no window, no input, no question to the user, a time limit that
/// ends the processes it started too. The settings it passes hold for that one command, nothing is written to git's config.
/// </summary>
public sealed class GitRunner(string gitExe, string folder)
{
    /// <summary>How long an ended git may take to be gone, and its output to be read.</summary>
    private static readonly TimeSpan EndWait = TimeSpan.FromSeconds(5);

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
    public async Task<GitResult> RunAsync(TimeSpan limit, CancellationToken cancel, params string[] args)
    {
        cancel.ThrowIfCancellationRequested();
        var psi = new ProcessStartInfo(gitExe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = folder,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var a in Always.Concat(args)) psi.ArgumentList.Add(a);
        var env = psi.Environment;
        env["GIT_TERMINAL_PROMPT"] = "0";
        env["GCM_INTERACTIVE"] = "never";
        env["GIT_ASKPASS"] = ""; // set but empty: no askpass window either
        env["SSH_ASKPASS_REQUIRE"] = "never";
        env["GIT_OPTIONAL_LOCKS"] = "0"; // looking never takes the index lock from the user's git
        env["LANGUAGE"] = "en"; // for telling sign-in from network failures
        foreach (var other in new[] { "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE" }) env.Remove(other);

        using var p = new Process { StartInfo = psi };
        try
        {
            p.Start();
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or IOException)
        {
            return new GitResult(null, "", "");
        }
        using MemoryStream output = new(), error = new();
        var read = Task.WhenAll(p.StandardOutput.BaseStream.CopyToAsync(output, CancellationToken.None),
            p.StandardError.BaseStream.CopyToAsync(error, CancellationToken.None));
        p.StandardInput.Close();

        using var ended = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        ended.CancelAfter(limit);
        var inTime = true;
        try
        {
            await p.WaitForExitAsync(ended.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!p.HasExited)
        {
            inTime = false;
            await EndAsync(p).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Ended at the last moment: its exit code is the outcome.
        }
        try
        {
            await read.WaitAsync(EndWait, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception e) when (e is TimeoutException or IOException)
        {
            // Something a hook left running holds the output open; git's own part is there.
        }
        if (!inTime) cancel.ThrowIfCancellationRequested();
        return new GitResult(inTime ? p.ExitCode : null, Encoding.UTF8.GetString(output.ToArray()), Encoding.UTF8.GetString(error.ToArray()));
    }

    private static async Task EndAsync(Process p)
    {
        try
        {
            p.Kill(entireProcessTree: true);
            await p.WaitForExitAsync(CancellationToken.None).WaitAsync(EndWait).ConfigureAwait(false);
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or AggregateException or TimeoutException)
        {
            // Gone already, or Windows does not let it go: nothing more to do.
        }
    }
}
