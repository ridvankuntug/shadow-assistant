using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using ShadowAgent;

// ShadowAgent: the PC system service (docs/13 §1, §8; T14.2). Runs as the Windows service
// "ShadowAgent" (NT SERVICE\ShadowAgent, install-agent.ps1); started by hand it runs in the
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
builder.Services.AddHostedService<AgentWorker>();

builder.Build().Run();
