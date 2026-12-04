using Microsoft.Extensions.Logging;
using Shadow.Pipe;

namespace ShadowAgent;

/// <summary><c>dev_switch_result.code</c> values (docs/13 §3.2).</summary>
public static class DevSwitchCodes
{
    /// <summary>The Pi did not acknowledge <c>agent_mode</c> (no Pi session, error, or no ack within 5 s).</summary>
    public const string NoAck = "no_ack";
    /// <summary><c>agent.json</c> names no development Core (<c>dev.port</c>).</summary>
    public const string NotConfigured = "not_configured";
    /// <summary>No user at the console, or the asking tray is not the one attached in the active console session.</summary>
    public const string NoSession = "no_session";
    /// <summary>The service failed handling the request.</summary>
    public const string Failed = "failed";
    /// <summary>
    /// Sent unasked (<c>on:false</c>, <c>ok:false</c>): the development Core was not reached for
    /// <see cref="AgentLinkOptions.DevUnreachableLimit"/> and the service went back to the Pi.
    /// </summary>
    public const string DevUnreachable = "dev_unreachable";
}

/// <summary>A tray's <c>dev_switch</c>, with the console it was verified in and a token cancelled when that tray connection ends.</summary>
public sealed record DevSwitchRequest(bool On, ConsoleSession Console, CancellationToken TrayGone);

/// <summary>
/// The development switch (docs/13 §2.3, O4; T14.7): turns the tray's <c>dev_switch</c> into
/// <see cref="AgentLink.EnterDevAsync"/> / <see cref="AgentLink.ReturnToPi"/> and returns to the
/// Pi on its own when the switch is turned off, the tray that turned it on leaves, or the console
/// session ends.
/// </summary>
/// <remarks>
/// Requests are handled one at a time. "Session ended" is read from the PC report: a report
/// without an active console session or without the attached tray returns to the Pi. A user
/// change or sign-out also drops the tray's pipe connection (docs/13 §3.1), which ends the
/// tray's <see cref="DevSwitchRequest.TrayGone"/>; either is enough. The switch never survives a
/// service restart (the target is in memory only).
/// </remarks>
public sealed class DevSwitchController
{
    private readonly AgentLink _link;
    private readonly Uri? _devEndpoint;
    private readonly Func<AgentStateReport> _state;
    private readonly ILogger _log;
    private readonly SemaphoreSlim _op = new(1, 1);
    private readonly object _gate = new();
    private CancellationTokenRegistration _trayWatch;

    /// <param name="devEndpoint">The development Core's loopback <c>/agent</c>; null: not configured.</param>
    /// <param name="state">The current PC report (<see cref="AgentStateSource.Current"/>).</param>
    /// <param name="notify">
    /// Sends an unasked <c>dev_switch_result</c> to the attached tray (<see cref="TrayHub.NotifyDevSwitch"/>);
    /// the second argument says, at the moment of sending, whether the notice is still current.
    /// </param>
    public DevSwitchController(AgentLink link, Uri? devEndpoint, Func<AgentStateReport> state, ILogger log, Action<PipeDevSwitchResult, Func<bool>>? notify = null)
    {
        _link = link ?? throw new ArgumentNullException(nameof(link));
        _devEndpoint = devEndpoint;
        _state = state ?? throw new ArgumentNullException(nameof(state));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        // User decision 2026-12-04: the tray learns that the switch went off because the
        // development Core could not be reached (its link.target also turns to pi).
        _link.DevAbandoned += _ =>
        {
            StopWatch();
            // Stale once the switch went on again (a newer generation) by the time it is sent: a
            // successful "on" queued before it must not be followed by an old "off".
            var generation = _link.DevGeneration;
            notify?.Invoke(new PipeDevSwitchResult(false, false, DevSwitchCodes.DevUnreachable),
                () => _link.DevGeneration == generation && !_link.DevMode);
        };
    }

    /// <summary>Handles one <c>dev_switch</c> and returns the <c>dev_switch_result</c> for the tray.</summary>
    public async Task<PipeDevSwitchResult> HandleAsync(DevSwitchRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        await _op.WaitAsync().ConfigureAwait(false);
        try
        {
            if (!request.On)
            {
                StopWatch();
                _link.ReturnToPi("switch turned off");
                return new PipeDevSwitchResult(false, true);
            }
            if (_link.DevMode) return new PipeDevSwitchResult(true, true);
            if (_devEndpoint is null)
            {
                _log.LogWarning("development switch asked for, but agent.json names no development Core (dev.port)");
                return new PipeDevSwitchResult(true, false, DevSwitchCodes.NotConfigured);
            }
            if (request.TrayGone.IsCancellationRequested || !InSession(_state()))
                return new PipeDevSwitchResult(true, false, DevSwitchCodes.NoSession);

            // docs/13 §2.3 step 2-4: the Pi first; no ack, no switch.
            if (!await _link.EnterDevAsync(_devEndpoint, request.TrayGone).ConfigureAwait(false))
                return new PipeDevSwitchResult(true, false, DevSwitchCodes.NoAck);

            lock (_gate)
            {
                _trayWatch.Dispose();
                // Runs at once if the tray already left during the wait.
                _trayWatch = request.TrayGone.Register(() => _link.ReturnToPi("the tray left"));
            }
            // The session may have ended while waiting for the ack.
            OnStateChanged(_state());
            return _link.DevMode
                ? new PipeDevSwitchResult(true, true)
                : new PipeDevSwitchResult(true, false, DevSwitchCodes.NoSession);
        }
        catch (Exception e)
        {
            _log.LogError("development switch failed in the service: {Error}", AgentLink.Describe(e));
            return new PipeDevSwitchResult(request.On, false, DevSwitchCodes.Failed);
        }
        finally
        {
            _op.Release();
        }
    }

    /// <summary>The PC report changed: no active console session or no tray ends the switch (O4).</summary>
    public void OnStateChanged(AgentStateReport report)
    {
        ArgumentNullException.ThrowIfNull(report);
        if (!InSession(report) && _link.DevMode)
            _link.ReturnToPi(report.Session != "active" ? "the console session ended" : "no tray in the console session");
    }

    private static bool InSession(AgentStateReport r) => r.Session == "active" && r.Tray;

    private void StopWatch()
    {
        lock (_gate)
        {
            _trayWatch.Dispose();
            _trayWatch = default;
        }
    }
}
