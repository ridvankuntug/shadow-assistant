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
/// <see cref="BlockedRetry"/>. Addresses are the forwarder's own (agent.json), so the two cannot differ.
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

    /// <summary>How often a taken port or an unsafe folder is looked at again.</summary>
    public static readonly TimeSpan BlockedRetry = TimeSpan.FromSeconds(60);

    /// <summary>How often <c>/health</c> is asked until the service is ready; not at all after that.</summary>
    public static readonly TimeSpan HealthPoll = TimeSpan.FromSeconds(2);

    private const long LogBytes = 5L * 1024 * 1024;
    private const int LogFiles = 3;

    /// <summary>Until <paramref name="stop"/>; returns at once when the speech host is off.</summary>
    /// <param name="bases">Service name -> address (<see cref="AgentSettings.Speech"/>).</param>
    public async Task RunAsync(IReadOnlyDictionary<string, Uri> bases, CancellationToken stop)
    {
        var settings = SpeechHostSettings.Load(paths.SettingsFile);
        if (settings.Problem is { } problem) log.LogWarning("{Problem}", problem);
        if (!settings.Enabled) return;
        log.LogInformation("speech host is on: {Services} run from {Dir}", string.Join(", ", bases.Keys), paths.SpeechDir);
        await Task.WhenAll(bases.Select(b => SuperviseAsync(settings, b.Key, b.Value, stop))).ConfigureAwait(false);
    }

    private async Task SuperviseAsync(SpeechHostSettings settings, string service, Uri address, CancellationToken stop)
    {
        // The services log sizes, times and requests, never what was said (docs/13 §5.4).
        using var output = new RotatingLog(logDir, service, LogBytes, LogFiles);
        var failures = 0;
        string? blocked = null;
        try
        {
            while (true)
            {
                if (Blocked(service, address, stop) is { } why)
                {
                    if (why != blocked) log.LogWarning("{Service} not started: {Reason}; looking again every {Seconds} s", service, why, BlockedRetry.TotalSeconds);
                    blocked = why;
                    await Task.Delay(BlockedRetry, time, stop).ConfigureAwait(false);
                    continue;
                }
                blocked = null;

                var started = time.GetTimestamp();
                var ended = await RunOnceAsync(settings, service, address, output, stop).ConfigureAwait(false);
                var ran = time.GetElapsedTime(started);
                if (ran >= StableAfter) failures = 0;
                var wait = RestartSteps[Math.Min(failures, RestartSteps.Count - 1)];
                failures++;
                log.LogWarning("{Service} {Ended} after {Ran:0} s (details in {File}); starting it again in {Wait:0} s",
                    service, ended, ran.TotalSeconds, output.CurrentFile, wait.TotalSeconds);
                await Task.Delay(wait, time, stop).ConfigureAwait(false);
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

    /// <summary>One life of the child; returns how it ended (for the log). Cancelling <paramref name="stop"/> ends the child and throws.</summary>
    private async Task<string> RunOnceAsync(SpeechHostSettings settings, string service, Uri address, RotatingLog output, CancellationToken stop)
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
        using (child)
        {
            var started = time.GetTimestamp();
            output.Info($"--- {service} started by ShadowAgent (process {child.Id})");
            log.LogInformation("{Service} started (process {Id}, {Address})", service, child.Id, address);
            while (!child.Exited.IsCompleted)
            {
                var health = await machine.HealthAsync(address, stop).ConfigureAwait(false);
                if (child.Exited.IsCompleted) break;
                if (health == SpeechHealth.Failed) return "could not load its model";
                if (health == SpeechHealth.Ready)
                {
                    log.LogInformation("{Service} ready after {Seconds:0} s", service, time.GetElapsedTime(started).TotalSeconds);
                    break;
                }
                await Task.WhenAny(child.Exited, Task.Delay(HealthPoll, time, stop)).ConfigureAwait(false);
                stop.ThrowIfCancellationRequested();
            }
            var code = await child.Exited.WaitAsync(stop).ConfigureAwait(false);
            return $"ended (exit code {code})";
        }
    }
}
