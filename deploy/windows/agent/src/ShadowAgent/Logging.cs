using System.Diagnostics;
using System.Runtime.Versioning;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>
/// Microsoft.Extensions.Logging into <see cref="RotatingLog"/>
/// (<c>%ProgramData%\ShadowAssistant\logs\agent.log</c>). Exceptions are written as type and
/// message only, no stack trace with argument values; nothing in this service passes the
/// token to a logger (tested in TokenSafetyTests).
/// </summary>
public sealed class RotatingFileLoggerProvider(RotatingLog log, LogLevel minimum = LogLevel.Information) : ILoggerProvider
{
    public ILogger CreateLogger(string categoryName) => new FileLogger(log, ShortCategory(categoryName), minimum);

    public void Dispose() => log.Dispose();

    private static string ShortCategory(string name)
    {
        var dot = name.LastIndexOf('.');
        return dot >= 0 ? name[(dot + 1)..] : name;
    }

    private sealed class FileLogger(RotatingLog log, string category, LogLevel minimum) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => logLevel >= minimum && logLevel != LogLevel.None;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel)) return;
            var text = $"[{Level(logLevel)}] {category}: {formatter(state, exception)}";
            if (exception is not null) text += $" ({AgentLink.Describe(exception)})";
            log.Info(text);
        }

        private static string Level(LogLevel l) => l switch
        {
            LogLevel.Trace => "trace",
            LogLevel.Debug => "debug",
            LogLevel.Information => "info",
            LogLevel.Warning => "warn",
            LogLevel.Error => "error",
            _ => "crit",
        };
    }
}

/// <summary>
/// Windows event log, source <c>ShadowAgent</c> (docs/13 §8.6), created by install-agent.ps1.
/// The service account cannot create a source; if it is missing the entry goes to the file
/// log only. Writing never throws.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class EventLogAudit(ILogger<EventLogAudit> log) : IAuditLog
{
    public const string Source = "ShadowAgent";
    private bool _warned;

    public void Write(AuditEvent kind, string message)
    {
        var type = kind is AuditEvent.Connected or AuditEvent.PowerAction ? EventLogEntryType.Information : EventLogEntryType.Warning;
        try
        {
            EventLog.WriteEntry(Source, message, type, (int)kind);
        }
        catch (Exception e)
        {
            if (_warned) return;
            _warned = true;
            log.LogWarning("event log source {Source} not usable ({Error}); audit entries go to this file only", Source, AgentLink.Describe(e));
        }
    }
}
