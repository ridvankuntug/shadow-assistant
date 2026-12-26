using System.Diagnostics;
using System.Text;

namespace ShadowTray;

/// <summary>
/// Starts/stops the speech containers (deploy\docker-compose.yml) by running
/// docker.exe directly, the same commands as docs/05-deploy.md:
/// <c>docker compose --env-file ..\.env up -d</c> / <c>down</c> (volumes are kept),
/// and the game-mode commands (<see cref="GameModeController"/>). Every command has a time limit: one that hangs
/// is ended with its child processes, so the tray's one-docker-command-at-a-time lock is always given back.
/// </summary>
/// <param name="time">For the time limit (tests).</param>
public sealed class DockerCompose(string? dockerExe, string? deployDir, string? envFile, RotatingLog log, TimeProvider? time = null) : IComposeRunner
{
    /// <summary>
    /// Limit of game mode's commands and of <c>down</c>. In core.log they took 1-7 s, the slowest 26 s (Docker Desktop
    /// still starting); docker itself gives a container 10 s to stop. With <see cref="KillWait"/> it stays below
    /// <see cref="PcGameModeControl.DockerWait"/>, so the Core is told what happened, not only that the tray gave up.
    /// </summary>
    public static readonly TimeSpan CommandLimit = TimeSpan.FromSeconds(90);

    /// <summary>Limit of the menu's <c>up -d</c>: with a missing image it builds it, which takes minutes. Nobody waits for its answer.</summary>
    public static readonly TimeSpan UpLimit = TimeSpan.FromMinutes(15);

    /// <summary>How long an ended docker may take to be gone.</summary>
    public static readonly TimeSpan KillWait = TimeSpan.FromSeconds(5);

    /// <summary>docker.exe from PATH, else Docker Desktop's default install folder.</summary>
    public static string? Find(Func<string, string?> getEnv)
    {
        var onPath = TraySettings.FindOnPath("docker.exe", getEnv("PATH"));
        if (onPath is not null) return onPath;
        var programFiles = getEnv("ProgramFiles");
        if (string.IsNullOrEmpty(programFiles)) return null;
        var candidate = Path.Combine(programFiles, "Docker", "Docker", "resources", "bin", "docker.exe");
        return File.Exists(candidate) ? candidate : null;
    }

    public bool Available => dockerExe is not null && deployDir is not null
                             && File.Exists(Path.Combine(deployDir, "docker-compose.yml"));

    /// <inheritdoc/>
    public bool EngineRunning
    {
        get
        {
            try
            {
                return IsEngineUp(Directory.EnumerateFiles(@"\\.\pipe\"));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                log.Info("warning: could not look for Docker's engine: " + ex.Message);
                return true; // unknown: docker itself will say
            }
        }
    }

    /// <summary>Docker Desktop's engine pipes (its two contexts) exist only while it runs. Asking docker instead could wait long for it.</summary>
    public static bool IsEngineUp(IEnumerable<string> pipes) => pipes.Any(p =>
        p.EndsWith(@"\docker_engine", StringComparison.OrdinalIgnoreCase) || p.EndsWith(@"\dockerDesktopLinuxEngine", StringComparison.OrdinalIgnoreCase));

    /// <summary>The compose command for <paramref name="verb"/> ("up" means <c>up -d</c>, "down").</summary>
    public static IReadOnlyList<string> Command(string verb) => verb == "up" ? ["up", "-d"] : [verb];

    /// <summary>Arguments for <paramref name="verb"/> ("up" or "down").</summary>
    public static IReadOnlyList<string> Arguments(string verb, string? envFile) => Arguments(Command(verb), envFile);

    /// <summary><c>compose [--env-file &lt;file&gt;] &lt;command...&gt;</c>.</summary>
    public static IReadOnlyList<string> Arguments(IReadOnlyList<string> command, string? envFile)
    {
        var args = new List<string> { "compose" };
        // --env-file fails when the file is missing; every compose value has a default.
        if (envFile is not null && File.Exists(envFile)) args.AddRange(["--env-file", envFile]);
        args.AddRange(command);
        return args;
    }

    /// <summary>The menu's <c>up</c> / <c>down</c>, with the limit for each; else as <see cref="RunAsync(IReadOnlyList{string})"/>.</summary>
    public Task<int> RunAsync(string verb) => RunAsync(Command(verb), verb == "up" ? UpLimit : CommandLimit);

    /// <inheritdoc/>
    public async Task<int> RunAsync(IReadOnlyList<string> command, TimeSpan? limit = null, CancellationToken cancel = default)
    {
        cancel.ThrowIfCancellationRequested();
        var allowed = limit ?? CommandLimit;
        if (!Available) return -1;
        var verb = string.Join(' ', command);
        var psi = new ProcessStartInfo(dockerExe!)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = deployDir!,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        foreach (var a in Arguments(command, envFile)) psi.ArgumentList.Add(a);

        log.Info($"docker compose {verb}: starting");
        using var p = new Process { StartInfo = psi };
        p.OutputDataReceived += (_, e) => { if (e.Data is not null) log.Info("docker: " + e.Data); };
        p.ErrorDataReceived += (_, e) => { if (e.Data is not null) log.Info("docker: " + e.Data); };
        try
        {
            p.Start();
        }
        catch (System.ComponentModel.Win32Exception ex)
        {
            log.Info($"docker compose {verb}: could not start docker.exe: {ex.Message}");
            return -1;
        }
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        using var expired = new CancellationTokenSource(allowed, time ?? TimeProvider.System);
        using var ended = CancellationTokenSource.CreateLinkedTokenSource(expired.Token, cancel);
        try
        {
            await p.WaitForExitAsync(ended.Token).ConfigureAwait(false);
        }
        // Ended at the last moment (or a child kept its output open): its exit code is the outcome.
        catch (OperationCanceledException) when (p.HasExited)
        {
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            log.Info($"docker compose {verb}: no longer wanted, ending it");
            await EndAsync(p, verb).ConfigureAwait(false);
            throw new OperationCanceledException(cancel);
        }
        catch (OperationCanceledException)
        {
            log.Info($"warning: docker compose {verb}: not finished after {allowed.TotalSeconds:0} s, ending it");
            await EndAsync(p, verb).ConfigureAwait(false);
            throw new TimeoutException($"docker compose {verb} did not finish within {allowed.TotalSeconds:0} s");
        }
        log.Info($"docker compose {verb}: exit code {p.ExitCode}");
        return p.ExitCode;
    }

    /// <summary>
    /// Ends the docker.exe this class started and the processes it started (the compose plugin); nothing else.
    /// Docker's engine is not one of them and may still finish what it was asked.
    /// </summary>
    private async Task EndAsync(Process p, string verb)
    {
        try
        {
            p.Kill(entireProcessTree: true);
            using var wait = new CancellationTokenSource(KillWait);
            await p.WaitForExitAsync(wait.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or AggregateException or OperationCanceledException)
        {
            log.Info($"warning: docker compose {verb}: could not be ended cleanly: {ex.Message}");
        }
    }
}
