using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.Versioning;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>What a speech service's <c>/health</c> says; <see cref="Waiting"/> also when it does not answer yet.</summary>
public enum SpeechHealth { Waiting, Ready, Failed }

/// <summary>What the speech host asks of the machine (an interface so tests need no ports, ACLs or HTTP).</summary>
public interface ISpeechMachine
{
    /// <summary>Does anything listen on this port, on any address?</summary>
    bool PortInUse(int port);
    /// <summary>Why code may not be run from the installed folder, or null (<see cref="SpeechFolderCheck"/>).</summary>
    string? FolderProblem(SpeechHostPaths paths, string service, CancellationToken cancel);
    Task<SpeechHealth> HealthAsync(Uri address, CancellationToken cancel);
}

[SupportedOSPlatform("windows")]
public sealed class SpeechMachine : ISpeechMachine, IDisposable
{
    // Connections stay open between polls: with "Connection: close" the end of an answer of the
    // services can be lost on Windows (measured 2026-12-26).
    private readonly HttpClient _http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        PooledConnectionIdleTimeout = TimeSpan.FromSeconds(4), // below uvicorn's 5 s
    })
    {
        Timeout = TimeSpan.FromSeconds(3),
        MaxResponseContentBufferSize = 64 * 1024,
    };

    public bool PortInUse(int port) =>
        IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(e => e.Port == port);

    public string? FolderProblem(SpeechHostPaths paths, string service, CancellationToken cancel) =>
        SpeechFolderCheck.Problem(
            [paths.InstallRoot, paths.SpeechDir, Path.Combine(paths.SpeechDir, "models")],
            [paths.PythonDir, paths.ServiceDir(service), service == SpeechServices.Whisper ? paths.WhisperModelDir : paths.VoiceDir],
            cancel);

    public async Task<SpeechHealth> HealthAsync(Uri address, CancellationToken cancel)
    {
        try
        {
            using var response = await _http.GetAsync(new Uri(address, "/health"), cancel).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.OK) return SpeechHealth.Ready;
            using var body = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancel).ConfigureAwait(false));
            return body.RootElement.ValueKind == JsonValueKind.Object && body.RootElement.TryGetProperty("status", out var status) &&
                   status.ValueKind == JsonValueKind.String && status.GetString() == "error"
                ? SpeechHealth.Failed
                : SpeechHealth.Waiting;
        }
        catch (Exception e) when (!cancel.IsCancellationRequested && e is HttpRequestException or IOException or JsonException or OperationCanceledException)
        {
            return SpeechHealth.Waiting;
        }
    }

    public void Dispose() => _http.Dispose();
}

/// <summary>
/// Runs whisper-svc and tts-svc as children of the service (docs/13 §5.4, T95.3), so they work without Docker
/// Desktop and before anyone signs in. Off unless install-speech.ps1 installed them (<see cref="SpeechHostSettings"/>).
/// </summary>
/// <remarks>
/// Each service is supervised on its own: a child that ends, or whose first load failed (the GPU driver may not
/// be ready at boot; whisper-svc itself never tries again), is started again after <see cref="RestartSteps"/>.
/// A port someone else listens on (the Docker containers) is left to them and looked at again every
/// <see cref="BlockedRetry"/>. The setting is read again before every start, and as often while it is off, so
/// installing and removing the services needs no restart of this service; only a running child keeps the files it
/// started with. Game mode (<see cref="SpeechPause"/>) ends both children on purpose: that is no failure, and they
/// start at once when it is over. Addresses are the forwarder's own (agent.json), so the two cannot differ.
/// </remarks>
public sealed class SpeechHost(SpeechHostPaths paths, ISpeechLauncher launcher, ISpeechMachine machine, string logDir, TimeProvider time, ILogger log)
{
    /// <summary>Waits before the next start of a child that keeps ending; the last one repeats.</summary>
    public static readonly IReadOnlyList<TimeSpan> RestartSteps =
    [
        TimeSpan.FromSeconds(3), TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30),
        TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(5), TimeSpan.FromMinutes(15),
    ];

    /// <summary>A child that ran this long starts the steps from the beginning.</summary>
    public static readonly TimeSpan StableAfter = TimeSpan.FromMinutes(10);

    /// <summary>How often a taken port, an unsafe folder or a setting that is off is looked at again.</summary>
    public static readonly TimeSpan BlockedRetry = TimeSpan.FromSeconds(60);

    /// <summary>How often <c>/health</c> is asked until the service is ready; not at all after that.</summary>
    public static readonly TimeSpan HealthPoll = TimeSpan.FromSeconds(2);

    private const long LogBytes = 5L * 1024 * 1024;
    private const int LogFiles = 3;

    private readonly object _settingsGate = new();
    private bool _on;
    private string? _problem;

    /// <summary>Until <paramref name="stop"/>.</summary>
    /// <param name="bases">Service name -> address (<see cref="AgentSettings.Speech"/>).</param>
    public Task RunAsync(IReadOnlyDictionary<string, Uri> bases, SpeechPause pause, CancellationToken stop) =>
        Task.WhenAll(bases.Select(b => SuperviseAsync(b.Key, b.Value, pause, stop)));

    /// <summary>Reads speech-host.json; a change since the last time is logged once, not per service.</summary>
    private SpeechHostSettings ReadSettings()
    {
        lock (_settingsGate)
        {
            var settings = SpeechHostSettings.Load(paths.SettingsFile);
            if (settings.Problem is { } problem && problem != _problem) log.LogWarning("{Problem}", problem);
            _problem = settings.Problem;
            if (settings.Enabled != _on)
                log.LogInformation(settings.Enabled ? "speech host is on: the speech services run from {Dir}" : "speech host is off ({Dir}): nothing is started any more", paths.SpeechDir);
            _on = settings.Enabled;
            return settings;
        }
    }

    private async Task SuperviseAsync(string service, Uri address, SpeechPause pause, CancellationToken stop)
    {
        // The services log sizes, times and requests, never what was said (docs/13 §5.4).
        using var output = new RotatingLog(logDir, service, LogBytes, LogFiles);
        var failures = 0;
        string? blocked = null;
        try
        {
            while (true)
            {
                if (!ReadSettings().Enabled)
                {
                    failures = 0;
                    blocked = null;
                    await Task.Delay(BlockedRetry, time, stop).ConfigureAwait(false);
                    continue;
                }
                if (pause.Paused) log.LogInformation("{Service} waits (game mode, or the tray has not reported yet)", service);
                await pause.WhenRunning.WaitAsync(stop).ConfigureAwait(false);
                if (Blocked(service, address, stop) is { } why)
                {
                    if (why != blocked) log.LogWarning("{Service} not started: {Reason}; looking again every {Seconds} s", service, why, BlockedRetry.TotalSeconds);
                    blocked = why;
                    await Task.Delay(BlockedRetry, time, stop).ConfigureAwait(false);
                    continue;
                }
                blocked = null;

                // Both may have changed while the folder was checked.
                var settings = ReadSettings();
                if (!settings.Enabled || pause.Paused) continue;
                var started = time.GetTimestamp();
                var ended = await RunOnceAsync(settings, service, address, output, pause, stop).ConfigureAwait(false);
                var ran = time.GetElapsedTime(started);
                if (ran >= StableAfter) failures = 0;
                if (ended is null)
                {
                    log.LogInformation("{Service} closed (game mode)", service);
                    continue;
                }
                var wait = RestartSteps[Math.Min(failures, RestartSteps.Count - 1)];
                failures++;
                log.LogWarning("{Service} {Ended} after {Ran:0} s (details in {File}); starting it again in {Wait:0} s",
                    service, ended, ran.TotalSeconds, output.CurrentFile, wait.TotalSeconds);
                // Game mode ends the wait: once it is over the service starts at once, as after a start by hand.
                using var over = CancellationTokenSource.CreateLinkedTokenSource(stop);
                await Task.WhenAny(Task.Delay(wait, time, over.Token), pause.WhenPaused).ConfigureAwait(false);
                await over.CancelAsync().ConfigureAwait(false);
                stop.ThrowIfCancellationRequested();
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            log.LogInformation("{Service} stopped with the service", service);
        }
    }

    private string? Blocked(string service, Uri address, CancellationToken stop)
    {
        // The port first: while Docker has it, the folder with its thousands of files is not read every minute.
        try
        {
            if (machine.PortInUse(address.Port)) return $"port {address.Port} is in use (are the Docker containers still running?)";
        }
        catch (NetworkInformationException e)
        {
            return $"the listening ports cannot be read ({AgentLink.Describe(e)})";
        }
        return machine.FolderProblem(paths, service, stop) is { } why ? $"its folder is not safe to run from: {why}" : null;
    }

    /// <summary>
    /// One life of the child; returns how it ended (for the log), null when <paramref name="pause"/> ended it.
    /// Cancelling <paramref name="stop"/> ends the child and throws.
    /// </summary>
    private async Task<string?> RunOnceAsync(SpeechHostSettings settings, string service, Uri address, RotatingLog output, SpeechPause pause, CancellationToken stop)
    {
        ISpeechProcess child;
        try
        {
            child = launcher.Start(settings.Launch(service, paths, address), output.WriteRaw);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            return $"could not be started ({AgentLink.Describe(e)})";
        }
        try
        {
            var paused = pause.WhenPaused;
            var over = Task.WhenAny(child.Exited, paused);
            var started = time.GetTimestamp();
            output.Info($"--- {service} started by ShadowAgent (process {child.Id})");
            log.LogInformation("{Service} started (process {Id}, {Address})", service, child.Id, address);
            while (!over.IsCompleted)
            {
                var health = await machine.HealthAsync(address, stop).ConfigureAwait(false);
                if (over.IsCompleted) break;
                if (health == SpeechHealth.Failed) return "could not load its model";
                if (health == SpeechHealth.Ready)
                {
                    log.LogInformation("{Service} ready after {Seconds:0} s", service, time.GetElapsedTime(started).TotalSeconds);
                    break;
                }
                await Task.WhenAny(over, Task.Delay(HealthPoll, time, stop)).ConfigureAwait(false);
                stop.ThrowIfCancellationRequested();
            }
            await over.WaitAsync(stop).ConfigureAwait(false);
            return paused.IsCompleted ? null : $"ended (exit code {await child.Exited.ConfigureAwait(false)})";
        }
        finally
        {
            // Always on another thread: Dispose waits for the process to be gone, and when stop is cancelled this
            // runs inside Cancel(), on the thread that still has to say goodbye to the Core and close the other child.
            await Task.Run(child.Dispose).ConfigureAwait(false);
        }
    }
}
