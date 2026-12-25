using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using ShadowAgent;

// ShadowAgent: the PC system service (docs/13 §1, §3, §8; T14.2-T14.5). Runs as the Windows service
// "ShadowAgent" (LocalService with the service SID NT SERVICE\ShadowAgent, install-agent.ps1); started by hand it runs in the
// console with the same code, e.g. `ShadowAgent.exe --data-dir C:\tmp\agent-test` against a
// folder holding agent\agent.json and agent\agent.token.

var builder = Host.CreateApplicationBuilder(args);
var dataDir = builder.Configuration["data-dir"];
var paths = string.IsNullOrWhiteSpace(dataDir) ? AgentPaths.Default() : new AgentPaths(Path.GetFullPath(dataDir));

builder.Services.AddWindowsService(o => o.ServiceName = "ShadowAgent");
// After AddWindowsService, which registers its own event-log provider: the event log gets only
// the audit entries (EventLogAudit), everything else goes to the rotating file.
builder.Logging.ClearProviders();
builder.Logging.SetMinimumLevel(LogLevel.Information);
builder.Logging.AddFilter("Microsoft", LogLevel.Warning);
builder.Logging.AddProvider(new RotatingFileLoggerProvider(new RotatingLog(paths.LogDir, "agent")));
if (!WindowsServiceHelpers.IsWindowsService()) builder.Logging.AddSimpleConsole(o => o.SingleLine = true);

builder.Services.Configure<HostOptions>(o => o.ShutdownTimeout = TimeSpan.FromSeconds(10));
builder.Services.AddSingleton(paths);
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<IAgentSocketFactory, ClientAgentSocketFactory>();
builder.Services.AddSingleton<IAuditLog, EventLogAudit>();
// The PC side (T14.3, T14.4): console session, power calls, session notifications, tray pipe.
builder.Services.AddSingleton<IConsoleSessionSource, WtsConsoleSessionSource>();
builder.Services.AddSingleton<IPowerActions, WindowsPowerActions>();
builder.Services.AddSingleton<SessionEvents>();
// Session notifications reach a service only through its control handler; started by hand
// (console) there are none and the 5 s poll alone follows the console.
if (WindowsServiceHelpers.IsWindowsService()) builder.Services.AddSingleton<IHostLifetime, SessionAwareServiceLifetime>();
builder.Services.AddSingleton(sp => new PipeServer(
    new PipeServerOptions(),
    sp.GetRequiredService<IConsoleSessionSource>(),
    new PipePeerInspector(),
    InstalledTrayImageCheck.ForServiceDirectory(AppContext.BaseDirectory),
    sp.GetRequiredService<TimeProvider>(),
    sp.GetRequiredService<ILoggerFactory>().CreateLogger("ShadowAgent.Pipe"),
    sp.GetRequiredService<IAuditLog>()));
builder.Services.AddSingleton(sp => new AgentPcParts(
    sp.GetRequiredService<IConsoleSessionSource>(),
    sp.GetRequiredService<IPowerActions>(),
    sp.GetRequiredService<SessionEvents>(),
    sp.GetRequiredService<PipeServer>()));
// docs/13 §5.4: whisper-svc and tts-svc as children, only for an installed service (off without speech\speech-host.json).
if (SpeechHostPaths.ForServiceDirectory(AppContext.BaseDirectory) is { } speechPaths)
{
    builder.Services.AddSingleton<ISpeechMachine, SpeechMachine>();
    builder.Services.AddSingleton(sp =>
    {
        var log = sp.GetRequiredService<ILoggerFactory>().CreateLogger("ShadowAgent.SpeechHost");
        return new SpeechHost(speechPaths, new JobSpeechLauncher(log), sp.GetRequiredService<ISpeechMachine>(), paths.LogDir, sp.GetRequiredService<TimeProvider>(), log);
    });
}
builder.Services.AddHostedService<AgentWorker>();

builder.Build().Run();
