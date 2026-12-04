using System.Runtime.Versioning;
using System.ServiceProcess;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ShadowAgent;

/// <summary>One Windows session notification (<c>WTS_SESSION_*</c> reason and session id).</summary>
public readonly record struct SessionChange(int Reason, int SessionId)
{
    public override string ToString() => Reason switch
    {
        1 => $"console connect (session {SessionId})",
        2 => $"console disconnect (session {SessionId})",
        3 => $"remote connect (session {SessionId})",
        4 => $"remote disconnect (session {SessionId})",
        5 => $"logon (session {SessionId})",
        6 => $"logoff (session {SessionId})",
        7 => $"lock (session {SessionId})",
        8 => $"unlock (session {SessionId})",
        _ => $"session change {Reason} (session {SessionId})",
    };
}

/// <summary>
/// The service's session notifications (<c>SERVICE_CONTROL_SESSIONCHANGE</c>). An interface so
/// the reaction to them is tested without the service control manager.
/// </summary>
public interface ISessionEvents
{
    /// <summary>Raised on a thread-pool thread, never on the service control handler's.</summary>
    event Action<SessionChange>? Changed;
}

/// <summary>The <see cref="ISessionEvents"/> the service lifetime feeds (and tests raise by hand).</summary>
public sealed class SessionEvents : ISessionEvents
{
    public event Action<SessionChange>? Changed;

    /// <summary>Hands <paramref name="change"/> to the listeners on the thread pool and returns at once.</summary>
    public void Raise(SessionChange change) =>
        ThreadPool.QueueUserWorkItem(static s => s.Self.Changed?.Invoke(s.Change), (Self: this, Change: change), preferLocal: false);
}

/// <summary>
/// The Windows service lifetime of the generic host, plus session-change notifications
/// (<c>CanHandleSessionChangeEvent</c>, <c>OnSessionChange</c>): WTS logon / logoff / lock /
/// unlock and console connect / disconnect reach <see cref="SessionEvents"/>.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class SessionAwareServiceLifetime : WindowsServiceLifetime
{
    private readonly SessionEvents _events;

    public SessionAwareServiceLifetime(SessionEvents events, IHostEnvironment environment, IHostApplicationLifetime applicationLifetime,
        ILoggerFactory loggerFactory, IOptions<HostOptions> optionsAccessor, IOptions<WindowsServiceLifetimeOptions> windowsServiceOptionsAccessor)
        : base(environment, applicationLifetime, loggerFactory, optionsAccessor, windowsServiceOptionsAccessor)
    {
        _events = events ?? throw new ArgumentNullException(nameof(events));
        CanHandleSessionChangeEvent = true;
    }

    protected override void OnSessionChange(SessionChangeDescription changeDescription)
    {
        _events.Raise(new SessionChange((int)changeDescription.Reason, changeDescription.SessionId));
        base.OnSessionChange(changeDescription);
    }
}

/// <summary>
/// The docs/13 §1.6 report: <c>session</c> from the console session (re-read on every session
/// notification and every <see cref="Poll"/>), <c>tray</c> = a verified tray attached in that
/// same console session, <c>pc</c> = its last <c>tray_state</c> (null without a tray).
/// </summary>
/// <remarks>
/// The notification only says "look again": the state is read from WTS each time
/// (<see cref="IConsoleSessionSource"/>), so a missed or reordered notification cannot leave a
/// wrong state behind for longer than one poll. A lock is no change: a locked session is still
/// active with the same user (its <c>locked</c> flag comes from the tray's <c>tray_state</c>).
/// </remarks>
public sealed class AgentStateSource
{
    public static readonly TimeSpan Poll = TimeSpan.FromSeconds(5);

    private readonly IConsoleSessionSource _console;
    private readonly TrayHub _tray;
    private readonly ILogger _log;
    private readonly object _gate = new();
    private ConsoleSession? _session;
    private AgentStateReport? _announced;

    public AgentStateSource(IConsoleSessionSource console, TrayHub tray, ILogger log)
    {
        _console = console ?? throw new ArgumentNullException(nameof(console));
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _session = Read();
        _announced = Current;
        _tray.StateChanged += Announce;
    }

    /// <summary>Raised after <see cref="Current"/> changed. A throwing handler is logged and ignored.</summary>
    public event Action<AgentStateReport>? Changed;

    public AgentStateReport Current
    {
        get
        {
            ConsoleSession? session;
            lock (_gate) session = _session;
            var tray = _tray.Tray;
            var attached = session is not null && tray is not null && tray.Console.Equals(session);
            return new AgentStateReport(session is null ? "none" : "active", attached, attached ? tray!.Pc : null);
        }
    }

    /// <summary>Reads the console session again and announces a change.</summary>
    public void Refresh()
    {
        var now = Read();
        lock (_gate) _session = now;
        Announce();
    }

    /// <summary>Refreshes every <see cref="Poll"/> until <paramref name="ct"/>.</summary>
    public async Task RunAsync(TimeProvider time, CancellationToken ct)
    {
        try
        {
            while (true)
            {
                await Task.Delay(Poll, time, ct).ConfigureAwait(false);
                Refresh();
            }
        }
        catch (OperationCanceledException)
        {
        }
    }

    private ConsoleSession? Read()
    {
        try
        {
            return _console.GetActive();
        }
        catch (Exception e)
        {
            _log.LogWarning("console session not readable ({Error}); reporting no session", AgentLink.Describe(e));
            return null;
        }
    }

    private void Announce()
    {
        AgentStateReport now;
        // Read and compared under one lock, so a slower caller cannot record an older state as
        // the announced one. The listener itself reads Current again when it sends.
        lock (_gate)
        {
            now = Current;
            if (now.Equals(_announced)) return;
            _announced = now;
        }
        _log.LogInformation("PC state: session {Session}, tray {Tray}, pc {Pc}", now.Session, now.Tray, now.Pc?.ToString() ?? "null");
        try
        {
            Changed?.Invoke(now);
        }
        catch (Exception e)
        {
            _log.LogError("state listener failed: {Error}", AgentLink.Describe(e));
        }
    }
}
