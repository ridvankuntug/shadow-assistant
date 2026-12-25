using System.Reflection;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Shadow.Pipe;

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
/// The PC side of the service (T14.3, T14.4): who is at the console, the power calls, the
/// session notifications and the tray pipe. Without it (tests of the connection alone) the
/// service reports no session, no tray, no capabilities and answers commands
/// <c>unsupported</c>.
/// </summary>
/// <param name="Mirror">Timing of the mirror (docs/13 §7.4); null: the defaults (60 s rounds).</param>
public sealed record AgentPcParts(IConsoleSessionSource Console, IPowerActions Power, ISessionEvents Events, PipeServer Pipe, TrayHubOptions? Tray = null, MirrorOptions? Mirror = null);

/// <summary>
/// The service body: open the tray pipe and watch the console session, read agent.json and the
/// token, then run the agent channel until stop.
/// </summary>
/// <remarks>
/// A missing or bad configuration does not stop the process. Exiting would hand the problem
/// to the SCM recovery actions (5 s / 10 s / 60 s, then every 60 s for good), which restart a
/// process that fails the same way each time; a running service that logs the problem once
/// and looks again every <see cref="ConfigRetry"/> picks up a fixed file without a restart and
/// keeps the event log quiet. The updater's health check (§6.4) needs exactly that: health.json is
/// written once the configuration is usable, regardless of the Pi.
/// </remarks>
public sealed class AgentWorker(
    AgentPaths paths,
    TimeProvider time,
    IAgentSocketFactory sockets,
    IAuditLog audit,
    ILoggerFactory loggers,
    AgentPcParts? pc = null,
    SpeechHost? speechHost = null) : BackgroundService
{
    public static readonly TimeSpan ConfigRetry = TimeSpan.FromSeconds(60);

    private readonly ILogger _log = loggers.CreateLogger("ShadowAgent.Worker");

    /// <summary>The running link (null until the configuration is usable).</summary>
    public AgentLink? Link { get; private set; }

    /// <summary>The tray side (null without <see cref="AgentPcParts"/>).</summary>
    public TrayHub? Tray { get; private set; }

    /// <summary>The PC report (null without <see cref="AgentPcParts"/>).</summary>
    public AgentStateSource? State { get; private set; }

    /// <summary>Power commands (null until the link runs, or without <see cref="AgentPcParts"/>).</summary>
    public PowerController? Power { get; private set; }

    /// <summary>The development switch (null until the link runs, or without <see cref="AgentPcParts"/>).</summary>
    public DevSwitchController? DevSwitch { get; private set; }

    /// <summary>The mirror (null until the link runs, or without <see cref="AgentPcParts"/>).</summary>
    public MirrorSync? Mirror { get; private set; }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _log.LogInformation("ShadowAgent {Version} starting (data {Data})", AgentVersion.Current, paths.DataRoot);
        // The pipe and the session watch start before the configuration is read: the tray shows
        // "Pi'ye ulaşılamıyor" (link connecting), not "service not running", while it is missing.
        var background = new List<Task>();
        if (pc is not null)
        {
            var tray = new TrayHub(pc.Tray ?? new TrayHubOptions { Version = AgentVersion.Current }, pc.Console, time, loggers.CreateLogger("ShadowAgent.Tray"));
            State = new AgentStateSource(pc.Console, tray, loggers.CreateLogger("ShadowAgent.State"));
            Tray = tray;
            tray.ConsoleMismatch += pc.Pipe.NotifyConsoleChanged;
            pc.Events.Changed += OnSessionChange;
            background.Add(Guard("pipe server", pc.Pipe.RunAsync(tray.HandleAsync, stoppingToken)));
            background.Add(Guard("session poll", State.RunAsync(time, stoppingToken)));
        }
        try
        {
            await RunLinkAsync(stoppingToken).ConfigureAwait(false);
        }
        finally
        {
            if (pc is not null) pc.Events.Changed -= OnSessionChange;
            await Task.WhenAll(background).ConfigureAwait(false);
        }
        _log.LogInformation("ShadowAgent stopped");
    }

    /// <summary>
    /// A session notification: the console user may have changed. The pipe server drops a tray
    /// of a user who left (and rebuilds its ACL) first, then the report follows.
    /// </summary>
    private void OnSessionChange(SessionChange change)
    {
        _log.LogInformation("session notification: {Change}", change);
        try
        {
            pc!.Pipe.NotifyConsoleChanged();
        }
        catch (Exception e)
        {
            _log.LogError("pipe server console check failed: {Error}", AgentLink.Describe(e));
        }
        State?.Refresh();
    }

    private async Task Guard(string what, Task task)
    {
        try
        {
            await task.ConfigureAwait(false);
        }
        catch (Exception e)
        {
            _log.LogError("{What} ended with an error: {Error}", what, AgentLink.Describe(e));
        }
    }

    private async Task RunLinkAsync(CancellationToken stoppingToken)
    {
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
        if (config.Settings!.DevProblem is { } devProblem) _log.LogWarning("{Problem}", devProblem);
        // docs/13 §6.4 step 4: the start-up checks passed (the pipe and the session watch run, the
        // configuration and the token are usable); the Pi need not answer.
        if (AgentHealth.Write(paths.HealthFile, AgentVersion.Current, time.GetUtcNow(), _log))
            _log.LogInformation("health.json written (version {Version}, started)", AgentVersion.Current);

        var tray = Tray;
        var state = State;
        PowerController? power = null;
        CommandRouter? router = null;
        if (pc is not null)
        {
            power = new PowerController(pc.Power, time, loggers.CreateLogger("ShadowAgent.Power"), audit, stoppingToken);
            router = new CommandRouter(tray!, pc.Console, power, new RequestMemory(time), loggers.CreateLogger("ShadowAgent.Commands"), audit);
        }
        if (config.Settings.SpeechProblem is { } speechProblem) _log.LogWarning("{Problem}", speechProblem);
        using var speech = new SpeechForwarder(config.Settings.Speech, time, loggers.CreateLogger("ShadowAgent.Speech"));
        // docs/13 §1.3: `voice` tells the Core that this service has the forwarder (an older one has not).
        string[] always = speech.Enabled ? ["power", "voice"] : ["power"];
        var link = new AgentLink(
            new AgentLinkOptions
            {
                Endpoint = config.Settings!.AgentUri,
                Token = config.Token!,
                Version = AgentVersion.Current,
                // docs/13 §1.3: power always (the service runs it), desktop while a tray is attached.
                Capabilities = state is null ? () => [] : () => state.Current.Tray ? [.. always, "desktop"] : always,
                State = state is null ? () => AgentStateReport.NoSession : () => state.Current,
                Requests = router is null ? null : router.HandleAsync,
                Http = speech.SendAsync,
            },
            sockets, time, Random.Shared.NextDouble, loggers.CreateLogger("ShadowAgent.Link"), audit);
        if (power is not null) power.SayBye = link.ByeAsync;
        if (tray is not null)
        {
            link.StatusChanged += s => tray.SetLink(s.ToPipeLink());
            // docs/13 §1.8 / §3.2: the Core's last status for the tray (stale while the channel is down).
            link.CoreStatusReceived += tray.SetCoreStatus;
            tray.SetLink(link.Status.ToPipeLink());
        }
        if (tray is not null && state is not null)
        {
            // docs/13 §2.3 (T14.7): the switch, and the return to the Pi when the session ends.
            var devSwitch = new DevSwitchController(link, config.Settings.DevAgentUri, () => state.Current, loggers.CreateLogger("ShadowAgent.DevSwitch"), tray.NotifyDevSwitch);
            state.Changed += devSwitch.OnStateChanged;
            tray.DevSwitch = devSwitch.HandleAsync;
            DevSwitch = devSwitch;
        }
        if (state is not null) state.Changed += report => { _ = link.PublishStateAsync(); };
        MirrorSync? mirror = null;
        if (tray is not null)
        {
            // docs/13 §7.4 (T14.6): a round on every welcome by the Pi and every tray attach, then
            // every 60 s; never against the development Core (OpenMirror gives no session then).
            mirror = new MirrorSync(pc!.Mirror ?? new MirrorOptions(), link.OpenMirror, tray.OpenMirror, time, loggers.CreateLogger("ShadowAgent.Mirror"));
            link.StatusChanged += s =>
            {
                if (s.Pi == LinkPi.Connected && s.Target == LinkTarget.Pi) mirror.Trigger();
            };
            tray.Attached += mirror.Trigger;
        }
        Power = power;
        Mirror = mirror;
        Link = link;
        var mirrorRun = mirror is null ? Task.CompletedTask : Guard("mirror", mirror.RunAsync(stoppingToken));
        // docs/13 §5.4: on its own task, since checking the installed files takes a moment. The Pi is not waited for.
        var speechRun = speechHost is null
            ? Task.CompletedTask
            : Guard("speech host", Task.Run(() => RunSpeechHostAsync(speechHost, config.Settings.Speech, stoppingToken), CancellationToken.None));
        try
        {
            await link.RunAsync(stoppingToken).ConfigureAwait(false);
        }
        finally
        {
            await mirrorRun.ConfigureAwait(false);
            await speechRun.ConfigureAwait(false);
        }
    }

    /// <summary>The speech host, closed while the tray reports game mode (<see cref="SpeechPause"/>).</summary>
    private async Task RunSpeechHostAsync(SpeechHost host, IReadOnlyDictionary<string, Uri> bases, CancellationToken stop)
    {
        var tray = Tray;
        using var pause = new SpeechPause(() => tray?.Tray, signedIn: State?.Current.Session == "active", time, loggers.CreateLogger("ShadowAgent.SpeechHost"));
        if (tray is not null) tray.StateChanged += pause.Update;
        try
        {
            pause.Update(); // a report that came between the two lines above
            await host.RunAsync(bases, pause, stop).ConfigureAwait(false);
        }
        finally
        {
            if (tray is not null) tray.StateChanged -= pause.Update;
        }
    }
}
