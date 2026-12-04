using System.Reflection;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>The service's release version (docs/13 §6.4), set at build time from the repo-root VERSION.</summary>
public static partial class AgentVersion
{
    /// <summary>What a build without a usable VERSION reports (the Core's DEV_CORE_VERSION).</summary>
    public const string Dev = "0.0.0-dev";

    public static string Current { get; } = FromAssembly(typeof(AgentVersion).Assembly);

    internal static string FromAssembly(Assembly assembly)
    {
        var v = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion?.Trim();
        return v is not null && VersionRe().IsMatch(v) ? v : Dev;
    }

    [GeneratedRegex(@"^\d+\.\d+(\.\d+)?$")]
    private static partial Regex VersionRe();
}

/// <summary>
/// The service body: read agent.json and the token, then run the agent channel until stop.
/// </summary>
/// <remarks>
/// A missing or bad configuration does not stop the process. Exiting would hand the problem
/// to the SCM recovery actions (5 s / 10 s / 60 s, then every 60 s for good), which restart a
/// process that fails the same way each time; a running service that logs the problem once
/// and looks again every <see cref="ConfigRetry"/> picks up a fixed file without a restart and
/// keeps the event log quiet. It is also what the updater's health check will expect (§6.4:
/// "started" regardless of the Pi).
/// </remarks>
public sealed class AgentWorker(
    AgentPaths paths,
    TimeProvider time,
    IAgentSocketFactory sockets,
    IAuditLog audit,
    ILoggerFactory loggers) : BackgroundService
{
    public static readonly TimeSpan ConfigRetry = TimeSpan.FromSeconds(60);

    private readonly ILogger _log = loggers.CreateLogger("ShadowAgent.Worker");

    /// <summary>The running link (null until the configuration is usable); T14.5 will read its status.</summary>
    public AgentLink? Link { get; private set; }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _log.LogInformation("ShadowAgent {Version} starting (data {Data})", AgentVersion.Current, paths.DataRoot);
        AgentConfigResult config;
        string? lastProblem = null;
        while (true)
        {
            config = AgentConfigLoader.Load(paths);
            if (config.Ok) break;
            if (config.Problem != lastProblem)
            {
                _log.LogError("configuration not usable: {Problem}; checking again every {Seconds} s", config.Problem, ConfigRetry.TotalSeconds);
                lastProblem = config.Problem;
            }
            try
            {
                await Task.Delay(ConfigRetry, time, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                _log.LogInformation("ShadowAgent stopping (was waiting for its configuration)");
                return;
            }
        }
        if (lastProblem is not null) _log.LogInformation("configuration is usable now");

        var link = new AgentLink(
            new AgentLinkOptions
            {
                Endpoint = config.Settings!.AgentUri,
                Token = config.Token!,
                Version = AgentVersion.Current,
            },
            sockets, time, Random.Shared.NextDouble, loggers.CreateLogger("ShadowAgent.Link"), audit);
        Link = link;
        await link.RunAsync(stoppingToken).ConfigureAwait(false);
        _log.LogInformation("ShadowAgent stopped");
    }
}
