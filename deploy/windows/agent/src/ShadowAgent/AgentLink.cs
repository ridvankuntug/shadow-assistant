using Microsoft.Extensions.Logging;
using Shadow.Pipe;

namespace ShadowAgent;

/// <summary>
/// State of the agent channel as the tray will see it (docs/13 §3.2 <c>link</c>): phase, which
/// Core answered (<c>role</c> of <c>agent_welcome</c>) and its warnings.
/// </summary>
/// <param name="Dev">The channel points at the development Core (development switch on, docs/13 §2.3).</param>
public sealed record AgentLinkStatus(LinkPi Pi, string? Role, IReadOnlyList<string> Warnings, DateTimeOffset? ConnectedSince, string? CoreVersion, bool Dev = false)
{
    public static readonly AgentLinkStatus Initial = new(LinkPi.Connecting, null, [], null, null);

    /// <summary>
    /// <c>dev</c> while the development switch is on (also while still connecting to the
    /// development Core, so the tray shows the switch, T16.4) or when a development Core
    /// welcomed us; otherwise the Pi.
    /// </summary>
    public LinkTarget Target => Dev || Role == "dev" ? LinkTarget.Dev : LinkTarget.Pi;

    /// <summary>The pipe <c>link</c> message for this state (sent by T14.5).</summary>
    public PipeLink ToPipeLink() => new(Pi, Target, Warnings.Count > 0 ? Warnings : null);

    public bool Equals(AgentLinkStatus? other) =>
        other is not null && Pi == other.Pi && Role == other.Role && ConnectedSince == other.ConnectedSince &&
        CoreVersion == other.CoreVersion && Dev == other.Dev && Warnings.SequenceEqual(other.Warnings);

    public override int GetHashCode() => HashCode.Combine(Pi, Role, ConnectedSince, CoreVersion, Dev, Warnings.Count);
}

/// <summary>Entries of the Windows event log (docs/13 §8.6): channel connect / drop / reject only.</summary>
public enum AuditEvent
{
    Connected = 1000,
    Dropped = 1001,
    Rejected = 1002,
    /// <summary>A pipe client failed the docs/13 §8.4 check and was disconnected (T14.5).</summary>
    PipeClientRefused = 1003,
    /// <summary>A power action accepted, refused (rate limit), not started or failed (T14.3).</summary>
    PowerAction = 1004,
    /// <summary>A frame from the Core failed the §8.5 checks (T14.3, T14.4).</summary>
    FrameRejected = 1005,
}

/// <summary>Audit sink (the event log in the service, a list in tests). Never given tokens or bodies.</summary>
public interface IAuditLog
{
    void Write(AuditEvent kind, string message);
}

public sealed class AgentLinkOptions
{
    public required Uri Endpoint { get; init; }
    public required AgentToken Token { get; init; }
    public required string Version { get; init; }
    /// <summary>What goes into <c>capabilities</c>, read at each hello (<c>desktop</c> only while a tray is attached).</summary>
    public Func<IReadOnlyList<string>> Capabilities { get; init; } = () => [];
    /// <summary>The PC report for <c>agent_hello.state</c> and every <c>agent_state</c> (<see cref="AgentLink.PublishStateAsync"/>).</summary>
    public Func<AgentStateReport> State { get; init; } = () => AgentStateReport.NoSession;
    /// <summary>
    /// Answers a <see cref="AgentInbound.PcRequest"/> or <see cref="AgentInbound.PcRejected"/>
    /// (docs/13 §1.7). Runs off the receive loop, so pings keep being answered while a command
    /// waits for the tray. Null: every command is answered <c>unsupported</c> (rejected ones
    /// <c>rejected</c>).
    /// </summary>
    public Func<AgentInbound, CancellationToken, Task<PcReply>>? Requests { get; init; }
    /// <summary>
    /// Runs one <c>http_request</c> (docs/13 §5.2, <see cref="SpeechForwarder.SendAsync"/>) off the
    /// receive loop. The token is cancelled by <c>http_cancel</c> and when the session ends. Null:
    /// every request is answered <c>not_allowed</c>.
    /// </summary>
    public Func<HttpForwardRequest, CancellationToken, Task<HttpForwardReply>>? Http { get; init; }
    /// <summary>After a planned goodbye for a power action (<see cref="AgentLink.ByeAsync"/>), wait this long before connecting again.</summary>
    public TimeSpan AfterGoodbye { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>docs/13 §1.4: the service closes its side after this long without a <c>ping</c>.</summary>
    public TimeSpan PingTimeout { get; init; } = TimeSpan.FromSeconds(15);
    public TimeSpan ConnectTimeout { get; init; } = TimeSpan.FromSeconds(10);
    /// <summary>Bound of every send, and of each step of the goodbye on stop.</summary>
    public TimeSpan SendTimeout { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan ByeTimeout { get; init; } = TimeSpan.FromSeconds(2);
    /// <summary>docs/13 §2.3: no <c>agent_mode_ack</c> within this time and the service does not switch.</summary>
    public TimeSpan ModeAckTimeout { get; init; } = TimeSpan.FromSeconds(5);
    /// <summary>
    /// User decision 2026-12-04 (T14.7): with the switch on, the development Core not reached (no
    /// welcome) for this long returns the link to the Pi on its own (<see cref="AgentLink.DevAbandoned"/>).
    /// </summary>
    public TimeSpan DevUnreachableLimit { get; init; } = TimeSpan.FromSeconds(60);
    /// <summary>docs/13 §7.4: wait for the Core's <c>mirror_list</c> / <c>mirror_chunk</c>; then the request is lost (the round is abandoned).</summary>
    public TimeSpan MirrorReplyTimeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>Only the integration test changes this, to see the Core's 4400 end to end.</summary>
    internal int AgentProtocol { get; init; } = AgentFrames.Protocol;
}

/// <summary>
/// The service's one outbound WebSocket to the Core (docs/13 §1): hello / welcome, ping / pong,
/// the 15 s ping watchdog, reconnect with backoff and jitter, the 5 min retry after a refusal,
/// and <c>agent_bye</c> on stop. Time and randomness come from outside so the whole loop runs
/// under a fake clock in tests.
/// </summary>
/// <remarks>
/// <para>
/// Development switch (docs/13 §2.3, T14.7): <see cref="EnterDevAsync"/> sends
/// <c>agent_mode</c> on the welcomed Pi session and, only when the matching
/// <c>agent_mode_ack</c> arrives within <see cref="AgentLinkOptions.ModeAckTimeout"/>, points the
/// link at the development Core: the Pi session closes with 4000 <c>dev_mode</c> and the next
/// session goes to the loopback endpoint at once. <see cref="ReturnToPi"/> points it back; the
/// development session closes and the next hello to the Pi ends <c>dev</c> there (the Pi keeps
/// <c>dev</c> until a new agent's hello, whatever the close code). The target is kept in memory
/// only: a service restart always starts on the Pi.
/// </para>
/// <para>
/// An <c>agent_mode_ack</c> that arrives on a Pi session with no switch waiting for it (it came
/// after the 5 s, or after the switch request was given up) means the Pi holds <c>dev</c> while
/// the service stays on the Pi, and only a new hello ends that: the session is closed and the
/// link reconnects to the Pi at once.
/// </para>
/// 4409 (<c>replaced</c>): the Core accepted another agent with the same token after us. One
/// service per PC means that is a second machine or a stray test agent, not our own reconnect
/// (a reconnect of ours replaces a socket we already gave up). Reconnecting at once would make
/// the two agents replace each other every few seconds and flap the PC state on the Pi, so we
/// wait <see cref="ReconnectPolicy.RefusedRetry"/> like after a refusal, log a warning, and
/// show <c>connecting</c> (the token is fine, so not <c>rejected</c>).
/// </remarks>
public sealed class AgentLink
{
    /// <summary><c>agent_welcome.warnings</c> entry for another <c>X.Y</c> base (docs/13 §1.3, M3).</summary>
    public const string VersionBaseWarning = "version_base";

    /// <summary>
    /// docs/13 §5.2: running <c>http_request</c>s; one more is answered <c>busy</c>. Enough for two
    /// health checks and a few sentences or utterances at once, and a bound for the bodies in memory.
    /// </summary>
    public const int MaxHttpRequests = 8;
    /// <summary>
    /// Slowest link a large frame is given time for (1 MiB/s, the Core's AGENT_BULK_BYTES_PER_MS): a
    /// send of N bytes, and every send waiting behind it, may take N / this longer.
    /// </summary>
    internal const int BulkBytesPerSecond = 1024 * 1024;
    /// <summary>A frame of this size can hold up the pings behind it, so its arrival counts for the ping watchdog.</summary>
    internal const int BulkFrameBytes = 64 * 1024;

    private enum EndKind
    {
        Stopped,
        /// <summary>No session came up (connect failed, refused upgrade, closed before welcome).</summary>
        Failed,
        /// <summary>A welcomed session ended.</summary>
        Dropped,
        Rejected,
        Replaced,
        /// <summary>We said goodbye with a reason other than stopping (a power action).</summary>
        Goodbye,
        /// <summary>The target changed (development switch) or the Pi's <c>dev</c> had to be reset: connect again at once.</summary>
        Switched,
    }

    /// <summary>One <c>agent_mode</c> waiting for its ack on <see cref="Socket"/>.</summary>
    private sealed class PendingMode(string id, IAgentSocket socket, Uri dev, long started)
    {
        public string Id { get; } = id;
        public IAgentSocket Socket { get; } = socket;
        public Uri Dev { get; } = dev;
        /// <summary>
        /// <see cref="TimeProvider.GetTimestamp"/> at creation (monotonic, like the waiter's timer; a
        /// change of the wall clock moves neither). An ack processed when the ack timeout has
        /// elapsed since then is late, even if the waiter has not cleaned up yet.
        /// </summary>
        public long Started { get; } = started;
        public TaskCompletionSource<bool> Result { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    /// <summary>One mirror request waiting for its answer on <see cref="Socket"/>.</summary>
    private sealed class MirrorWait(IAgentSocket socket)
    {
        public IAgentSocket Socket { get; } = socket;
        public TaskCompletionSource<MirrorCoreResult> Result { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    /// <summary>The Core side of a mirror round, bound to one welcomed Pi session (<see cref="OpenMirror"/>).</summary>
    private sealed class MirrorSession(AgentLink link, IAgentSocket socket, CancellationToken ended) : IMirrorCore
    {
        public bool Alive => link.MirrorSessionAlive(socket);

        public CancellationToken Ended => ended;

        public Task<MirrorCoreResult> ListAsync(MirrorRoot root, CancellationToken ct) =>
            link.MirrorRequestAsync(socket, id => AgentFrames.MirrorListRequest(id, root), ct);

        public Task<MirrorCoreResult> GetAsync(MirrorRoot root, string path, long offset, CancellationToken ct) =>
            link.MirrorRequestAsync(socket, id => AgentFrames.MirrorGet(id, root, path, offset), ct);
    }

    /// <summary>One running <c>http_request</c> of <see cref="Socket"/>.</summary>
    private sealed class HttpRun(IAgentSocket socket)
    {
        public IAgentSocket Socket { get; } = socket;
        public CancellationTokenSource Cancel { get; } = new();
    }

    private readonly record struct SessionEnd(EndKind Kind, string Why, TimeSpan ConnectedFor = default);

    private readonly AgentLinkOptions _opts;
    private readonly IAgentSocketFactory _sockets;
    private readonly TimeProvider _time;
    private readonly ReconnectPolicy _policy;
    private readonly ILogger _log;
    private readonly IAuditLog _audit;
    private readonly object _gate = new();
    // Serialises status changes with their announcement (SetStatus). Taken before _gate, never inside it.
    private readonly object _publish = new();
    private AgentLinkStatus _status = AgentLinkStatus.Initial;
    // One sender at a time on the socket (ClientWebSocket allows one send in flight): the loop's
    // pongs and closes, state reports and command answers from other threads.
    private readonly SemaphoreSlim _send = new(1, 1);
    // The session that may be written to from outside the loop: set once agent_hello is sent,
    // cleared when the session ends. Guarded by _gate.
    private IAgentSocket? _live;
    private TaskCompletionSource<string>? _byeRequest;
    private TaskCompletionSource? _sessionEnded;
    // The last report sent on the live session (hello or agent_state). Guarded by _send.
    private AgentStateReport? _stateSent;
    private CancellationToken _stop;
    // Development switch, all guarded by _gate. _devTarget: null = the Pi. _retarget is
    // cancelled (and replaced) whenever the target changes or the Pi session must be renewed;
    // each session and the wait after it watch the token they started with.
    private Uri? _devTarget;
    private CancellationTokenSource _retarget = new();
    private bool _liveWelcomed;
    private bool _liveDev;
    private PendingMode? _mode;
    private long _modeSeq;
    // Timestamp since which the development Core has not been reached (switch on, or its welcomed
    // session ended); null while a development session is welcomed or the switch is off.
    private long? _devTroubleSince;
    // Counts switches to the development Core (each accepted ack); guarded by _gate.
    private long _devGeneration;
    // The live session welcomed by the Pi's production Core (not a development Core); guarded by _gate.
    private bool _liveProd;
    // Cancelled when the live Pi session stops being usable for the mirror: the session ends or
    // the link is retargeted (the development switch going on). Set with _liveProd; guarded by _gate.
    private CancellationTokenSource? _mirrorScope;
    // Mirror requests waiting for the Core's answer, by requestId (docs/13 §7.4).
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, MirrorWait> _mirrorWaits = new(StringComparer.Ordinal);
    private long _mirrorSeq;
    // Running http_requests by requestId (docs/13 §5.2); guarded by _gate.
    private readonly Dictionary<string, HttpRun> _http = new(StringComparer.Ordinal);
    // One http_response at a time goes for the send gate, so a pong waits behind at most one body.
    private readonly SemaphoreSlim _bulk = new(1, 1);
    // Timestamp until which the http_response being sent may take (SendLimit); 0: none. Interlocked.
    private long _bulkUntil;

    public AgentLink(AgentLinkOptions opts, IAgentSocketFactory sockets, TimeProvider time, Func<double> random, ILogger log, IAuditLog audit)
    {
        _opts = opts ?? throw new ArgumentNullException(nameof(opts));
        _sockets = sockets ?? throw new ArgumentNullException(nameof(sockets));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _policy = new ReconnectPolicy(random);
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _audit = audit ?? throw new ArgumentNullException(nameof(audit));
    }

    public AgentLinkStatus Status
    {
        get { lock (_gate) return _status; }
    }

    /// <summary>Number of switches to the development Core so far; a notice about an older switch is stale once it changed.</summary>
    public long DevGeneration
    {
        get { lock (_gate) return _devGeneration; }
    }

    /// <summary>True while the development switch is on (the link targets the development Core).</summary>
    public bool DevMode
    {
        get { lock (_gate) return _devTarget is not null; }
    }

    /// <summary>
    /// Raised (with the reason) when the link left the development Core on its own because it was
    /// not reached for <see cref="AgentLinkOptions.DevUnreachableLimit"/>. A throwing handler is logged and ignored.
    /// </summary>
    public event Action<string>? DevAbandoned;

    /// <summary>Raised on every status change, in the order of the changes. A throwing handler is logged and ignored.</summary>
    public event Action<AgentLinkStatus>? StatusChanged;

    /// <summary>
    /// Raised with every valid <c>core_status</c> (docs/13 §1.8) of the live, welcomed session, in
    /// order with <see cref="StatusChanged"/> (same publish lock). A throwing handler is logged and ignored.
    /// </summary>
    public event Action<PipeCoreStatus>? CoreStatusReceived;

    /// <summary>Runs until <paramref name="stop"/>; on stop a welcomed session gets <c>agent_bye</c> <c>stopping</c>.</summary>
    public async Task RunAsync(CancellationToken stop)
    {
        _stop = stop;
        var attempt = 0;
        while (!stop.IsCancellationRequested)
        {
            if (AbandonDevIfUnreachable()) attempt = 0;
            Uri endpoint;
            bool dev;
            CancellationToken retarget;
            lock (_gate)
            {
                endpoint = _devTarget ?? _opts.Endpoint;
                dev = _devTarget is not null;
                retarget = _retarget.Token;
            }
            var end = await SessionAsync(endpoint, dev, retarget, stop).ConfigureAwait(false);
            if (end.Kind == EndKind.Stopped || stop.IsCancellationRequested) break;
            if (dev && end.Kind is EndKind.Failed or EndKind.Dropped or EndKind.Rejected or EndKind.Replaced)
            {
                // Not reached (or lost): the unreachable clock runs from the switch or from this drop.
                // A goodbye (power action) does not start it: the PC may sleep for hours.
                lock (_gate)
                {
                    if (_devTarget is not null) _devTroubleSince ??= _time.GetTimestamp();
                }
            }

            TimeSpan delay;
            switch (end.Kind)
            {
                case EndKind.Rejected:
                    attempt = 0;
                    delay = ReconnectPolicy.RefusedRetry;
                    _log.LogWarning("Core refused the agent ({Why}); retrying every {Minutes} min", end.Why, delay.TotalMinutes);
                    _audit.Write(AuditEvent.Rejected, $"Core refused the agent channel ({end.Why}); retry in {delay.TotalMinutes:0} min");
                    SetStatus(_ => Idle(LinkPi.Rejected));
                    break;
                case EndKind.Goodbye:
                    attempt = 0;
                    delay = _opts.AfterGoodbye;
                    _log.LogInformation("agent channel closed for {Why} (agent_bye sent); reconnecting in {Seconds:0} s", end.Why, delay.TotalSeconds);
                    _audit.Write(AuditEvent.Dropped, $"agent channel closed by the service (agent_bye {end.Why})");
                    SetStatus(_ => Idle());
                    break;
                case EndKind.Switched:
                    attempt = 0;
                    delay = TimeSpan.Zero;
                    _log.LogInformation("agent channel to {Endpoint} closed: {Why}; connecting to {Next}", endpoint, end.Why, DevMode ? "the development Core" : "the Pi");
                    _audit.Write(AuditEvent.Dropped, $"agent channel closed by the service ({end.Why})");
                    SetStatus(_ => Idle());
                    break;
                case EndKind.Replaced:
                    attempt = 0;
                    delay = ReconnectPolicy.RefusedRetry;
                    _log.LogWarning("another agent replaced this one on the Core (4409); retrying in {Minutes} min", delay.TotalMinutes);
                    _audit.Write(AuditEvent.Dropped, $"agent channel replaced by another agent (4409); retry in {delay.TotalMinutes:0} min");
                    SetStatus(_ => Idle());
                    break;
                default:
                    if (end.Kind == EndKind.Dropped)
                    {
                        _log.LogWarning("agent channel dropped ({Why}) after {Seconds:0} s", end.Why, end.ConnectedFor.TotalSeconds);
                        _audit.Write(AuditEvent.Dropped, $"agent channel dropped ({end.Why})");
                        if (end.ConnectedFor >= ReconnectPolicy.StableAfter) attempt = 0;
                    }
                    // A refusal sticks until a welcome: a network error in between does not
                    // speed the 5 min rhythm up (docs/13 §1.4).
                    var rejected = Status.Pi == LinkPi.Rejected;
                    if (!rejected) SetStatus(_ => Idle());
                    delay = rejected ? ReconnectPolicy.RefusedRetry : _policy.Delay(attempt);
                    if (!rejected) attempt++;
                    if (end.Kind == EndKind.Failed)
                        _log.LogInformation("cannot reach the Core ({Why}); next try in {Seconds:0.0} s", end.Why, delay.TotalSeconds);
                    break;
            }

            if (delay > TimeSpan.Zero && retarget.IsCancellationRequested)
            {
                // The target changed while this session ended: the old wait (backoff, refusal) was for the old target.
                attempt = 0;
                delay = TimeSpan.Zero;
                SetStatus(_ => Idle());
            }
            if (delay <= TimeSpan.Zero) continue;
            // Never wait past the unreachable limit (a 5 min refusal wait included): the check at
            // the top of the loop then returns to the Pi.
            if (DevUnreachableRemaining() is { } remaining && remaining < delay) delay = remaining;
            if (delay <= TimeSpan.Zero) continue;
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(stop, retarget);
            try
            {
                await Task.Delay(delay, _time, wait.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                break;
            }
            catch (OperationCanceledException)
            {
                // The development switch moved the target during the wait: connect there now.
                attempt = 0;
                SetStatus(_ => Idle());
            }
        }
    }

    /// <summary>Time left before the development Core counts as unreachable; null when the clock does not run.</summary>
    private TimeSpan? DevUnreachableRemaining()
    {
        lock (_gate)
        {
            if (_devTarget is null || _devTroubleSince is not { } since) return null;
            var left = _opts.DevUnreachableLimit - _time.GetElapsedTime(since);
            return left > TimeSpan.Zero ? left : TimeSpan.Zero;
        }
    }

    /// <summary>The development Core was not reached for the limit: back to the Pi, and say so (<see cref="DevAbandoned"/>).</summary>
    private bool AbandonDevIfUnreachable()
    {
        CancellationTokenSource old;
        lock (_gate)
        {
            if (_devTarget is null || _devTroubleSince is not { } since || _time.GetElapsedTime(since) < _opts.DevUnreachableLimit) return false;
            old = RetargetLocked(null);
        }
        var why = $"development Core not reached for {_opts.DevUnreachableLimit.TotalSeconds:0} s";
        _log.LogWarning("{Why}; returning to the Pi", why);
        _audit.Write(AuditEvent.Dropped, $"development switch ended by the service ({why})");
        SetStatus(_ => Idle());
        old.Cancel();
        try
        {
            DevAbandoned?.Invoke(why);
        }
        catch (Exception e)
        {
            _log.LogError("dev abandoned listener failed: {Error}", Describe(e));
        }
        return true;
    }

    /// <summary>The not-connected status for the current target (<paramref name="pi"/> connecting or rejected).</summary>
    private AgentLinkStatus Idle(LinkPi pi = LinkPi.Connecting) => AgentLinkStatus.Initial with { Pi = pi, Dev = DevMode };

    private async Task<SessionEnd> SessionAsync(Uri endpoint, bool dev, CancellationToken retarget, CancellationToken stop)
    {
        using var socket = _sockets.Create();
        // A development session not yet welcomed lives at most until the unreachable limit: its
        // connect and its welcome wait are cut to what is left (null: the clock does not run).
        var devLeft = dev ? DevUnreachableRemaining() : null;
        try
        {
            var connectFor = devLeft is { } left && left < _opts.ConnectTimeout ? left : _opts.ConnectTimeout;
            using var timeout = new CancellationTokenSource(connectFor, _time);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(stop, timeout.Token, retarget);
            await socket.ConnectAsync(endpoint, linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            return new SessionEnd(EndKind.Stopped, "stopping");
        }
        catch (OperationCanceledException) when (retarget.IsCancellationRequested)
        {
            return new SessionEnd(EndKind.Switched, "target changed while connecting");
        }
        catch (OperationCanceledException)
        {
            return new SessionEnd(EndKind.Failed, "connect timed out");
        }
        catch (AgentConnectRefusedException e)
        {
            return new SessionEnd(EndKind.Failed, $"HTTP {e.StatusCode}");
        }
        catch (Exception e)
        {
            return new SessionEnd(EndKind.Failed, Describe(e));
        }

        var byeSignal = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var sessionEnded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            await _send.WaitAsync(stop).ConfigureAwait(false);
            try
            {
                // The state is read under the send gate: a report published from now on is
                // compared with exactly what the hello carried, and goes out after it.
                var state = _opts.State();
                var hello = AgentFrames.Hello(_opts.Token, _opts.Version, _opts.Capabilities(), state, _opts.AgentProtocol);
                using (var cts = SendLimit())
                    await socket.SendTextAsync(hello, cts.Token).ConfigureAwait(false);
                _stateSent = state;
                lock (_gate)
                {
                    _live = socket;
                    _liveWelcomed = false;
                    _liveDev = dev;
                    _byeRequest = byeSignal;
                    _sessionEnded = sessionEnded;
                }
            }
            finally
            {
                _send.Release();
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            return new SessionEnd(EndKind.Stopped, "stopping");
        }
        catch (Exception e)
        {
            return new SessionEnd(EndKind.Failed, $"sending agent_hello failed: {Describe(e)}");
        }

        var stopSignal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var stopReg = stop.Register(() => stopSignal.TrySetResult());
        var retargetSignal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var retargetReg = retarget.Register(() => retargetSignal.TrySetResult());

        var welcomed = false;
        var connectedAt = DateTimeOffset.MinValue;
        // One deadline for the welcome and then for each ping (docs/13 §1.4).
        var deadline = _time.GetUtcNow() + (devLeft is { } welcomeLeft && welcomeLeft < _opts.PingTimeout ? welcomeLeft : _opts.PingTimeout);
        // MessageBytes when the watchdog last ran out during the frame being received.
        long arrived = 0;
        Task<AgentReceive>? receive = null;
        SessionEnd End(EndKind kind, string why) =>
            new(kind, why, welcomed ? _time.GetUtcNow() - connectedAt : TimeSpan.Zero);
        EndKind Lost() => welcomed ? EndKind.Dropped : EndKind.Failed;

        try
        {
            while (true)
            {
                // ClientWebSocket aborts the socket when a receive is cancelled, so the receive
                // is never cancelled: the watchdog and the stop race it instead.
                receive ??= socket.ReceiveAsync(CancellationToken.None);
                // Stop and the deadline are checked here, not only through Task.WhenAny: when
                // several tasks are already complete WhenAny returns the first in its argument
                // list, so a peer that keeps a frame always ready (non-ping frames back to back)
                // would otherwise win every round and hold off both the stop and the watchdog.
                var remaining = deadline - _time.GetUtcNow();
                using var timerCts = new CancellationTokenSource();
                Task timer, first;
                if (stop.IsCancellationRequested)
                {
                    timer = Task.CompletedTask;
                    first = stopSignal.Task;
                }
                else if (byeSignal.Task.IsCompleted)
                {
                    timer = Task.CompletedTask;
                    first = byeSignal.Task;
                }
                else if (retarget.IsCancellationRequested)
                {
                    timer = Task.CompletedTask;
                    first = retargetSignal.Task;
                }
                else if (remaining <= TimeSpan.Zero)
                {
                    first = timer = Task.CompletedTask;
                }
                else
                {
                    timer = Task.Delay(remaining, _time, timerCts.Token);
                    first = await Task.WhenAny(stopSignal.Task, byeSignal.Task, retargetSignal.Task, timer, receive).ConfigureAwait(false);
                    // Same priority on a tie: stop, then a goodbye, then a target change, then the watchdog, then a frame.
                    if (stop.IsCancellationRequested) first = stopSignal.Task;
                    else if (byeSignal.Task.IsCompleted) first = byeSignal.Task;
                    else if (retarget.IsCancellationRequested) first = retargetSignal.Task;
                }
                timerCts.Cancel();

                if (first == stopSignal.Task)
                {
                    await EndSessionAsync(socket, receive, welcomed ? ByeReason.Stopping : null, 1000, welcomed ? "bye" : "stopping").ConfigureAwait(false);
                    receive = null;
                    if (welcomed) _log.LogInformation("agent channel closed: service stopping (agent_bye sent)");
                    return new SessionEnd(EndKind.Stopped, "stopping");
                }
                if (first == byeSignal.Task)
                {
                    var reason = byeSignal.Task.Result;
                    await EndSessionAsync(socket, receive, welcomed ? reason : null, 1000, welcomed ? "bye" : "stopping").ConfigureAwait(false);
                    receive = null;
                    return End(EndKind.Goodbye, reason);
                }
                if (first == retargetSignal.Task)
                {
                    // docs/13 §2.3 step 4: leaving the Pi for the development Core closes with
                    // 4000 dev_mode. Every other case (back to the Pi, a reset of the Pi's dev,
                    // a switch on and off again before this session noticed) closes plainly; the
                    // next hello tells the Pi where the PC is.
                    bool toDev;
                    lock (_gate) toDev = _devTarget is not null;
                    var (code, why) = !dev && toDev
                        ? (AgentCloseCodes.DevMode, "dev_mode")
                        : (1000, dev ? "back_to_pi" : "mode_reset");
                    await EndSessionAsync(socket, receive, null, code, why).ConfigureAwait(false);
                    receive = null;
                    return End(EndKind.Switched, !dev && toDev ? "development switch on (4000 dev_mode)"
                        : dev ? "development switch off" : "Pi session renewed to end its dev state");
                }
                if (first == timer)
                {
                    // docs/13 §5.2: pings cannot pass a speech body. While a large frame is still
                    // arriving the Core is there; small frames never hold the watchdog off.
                    var bytes = socket.MessageBytes;
                    if (welcomed && bytes - arrived >= BulkFrameBytes)
                    {
                        arrived = bytes;
                        deadline = _time.GetUtcNow() + _opts.PingTimeout;
                        continue;
                    }
                    socket.Abort();
                    return welcomed
                        ? End(EndKind.Dropped, $"no ping for {_opts.PingTimeout.TotalSeconds:0} s")
                        : End(EndKind.Failed, $"no agent_welcome within {_opts.PingTimeout.TotalSeconds:0} s");
                }

                AgentReceive r;
                try
                {
                    r = await receive.ConfigureAwait(false);
                }
                catch (Exception e)
                {
                    receive = null;
                    return End(Lost(), $"socket error: {Describe(e)}");
                }
                receive = null;
                arrived = 0;

                switch (r.Kind)
                {
                    case AgentReceiveKind.Closed:
                    {
                        var code = r.CloseCode ?? 1005;
                        await TryCloseAsync(socket, 1000, "").ConfigureAwait(false);
                        return code switch
                        {
                            AgentCloseCodes.Unauthorized => End(EndKind.Rejected, "4401 unauthorized"),
                            AgentCloseCodes.Protocol => End(EndKind.Rejected,
                                $"4400 protocol: the Core does not speak agentProtocol {_opts.AgentProtocol}; update the older side"),
                            AgentCloseCodes.Replaced => End(EndKind.Replaced, "4409 replaced"),
                            _ => End(Lost(), $"closed {code}"),
                        };
                    }
                    case AgentReceiveKind.Binary:
                        _log.LogWarning("Core sent a binary frame (protocol error); closing");
                        await TryCloseAsync(socket, 1003, "binary frame").ConfigureAwait(false);
                        return End(Lost(), "binary frame");
                    case AgentReceiveKind.TooLarge:
                        _log.LogWarning("Core sent a frame above {Max} bytes; closing", AgentFrames.MaxFrameBytes);
                        await TryCloseAsync(socket, 1009, "frame too large").ConfigureAwait(false);
                        return End(Lost(), "frame too large");
                }

                var inbound = AgentFrames.Parse(r.Text ?? "");
                // The pings that waited behind a large frame come right after it.
                if (welcomed && r.Text is { Length: >= BulkFrameBytes }) deadline = _time.GetUtcNow() + _opts.PingTimeout;
                switch (inbound)
                {
                    case AgentInbound.Welcome w when !welcomed:
                        if (w.AgentProtocol != AgentFrames.Protocol)
                        {
                            await TryCloseAsync(socket, 1002, "protocol").ConfigureAwait(false);
                            return End(EndKind.Rejected,
                                $"protocol: the Core speaks agentProtocol {w.AgentProtocol}, this agent {_opts.AgentProtocol}; update the older side");
                        }
                        var tooLate = false;
                        lock (_gate)
                        {
                            // The development Core is reached: its unreachable clock stops, unless
                            // the limit has already passed (then the switch ends, as decided).
                            if (dev && _devTarget is not null && _devTroubleSince is { } since)
                            {
                                if (_time.GetElapsedTime(since) >= _opts.DevUnreachableLimit) tooLate = true;
                                else _devTroubleSince = null;
                            }
                            if (!tooLate && ReferenceEquals(_live, socket))
                            {
                                _liveWelcomed = true;
                                _liveProd = !dev && w.Role == "prod";
                                // Linked to this session's retarget token: an accepted agent_mode_ack
                                // cancels it before the session itself is torn down.
                                if (_liveProd) _mirrorScope ??= CancellationTokenSource.CreateLinkedTokenSource(retarget);
                            }
                        }
                        if (tooLate)
                        {
                            await TryCloseAsync(socket, 1000, "dev_unreachable").ConfigureAwait(false);
                            return End(EndKind.Failed, $"development Core welcomed after the {_opts.DevUnreachableLimit.TotalSeconds:0} s limit");
                        }
                        welcomed = true;
                        connectedAt = _time.GetUtcNow();
                        deadline = connectedAt + _opts.PingTimeout;
                        var warnings = w.Warnings.Count > 0 ? string.Join(",", w.Warnings) : "none";
                        _log.LogInformation("agent channel connected to {Endpoint} (role {Role}, Core {Version}, warnings {Warnings})",
                            endpoint, w.Role, w.Version, warnings);
                        _audit.Write(AuditEvent.Connected,
                            $"agent channel connected to {endpoint} (role {w.Role}, Core {w.Version}, warnings {warnings})");
                        // M3 (docs/13 §6.1): another X.Y is accepted, never a refusal. One warning per
                        // welcomed session (a second welcome is ignored below), so a reconnect warns again.
                        if (w.Warnings.Contains(VersionBaseWarning))
                            _log.LogWarning("Core {CoreVersion} and agent {AgentVersion} differ in X.Y (version_base); the channel keeps working, update the older side",
                                w.Version, _opts.Version);
                        // Logged first, then announced: a listener sees the change after the record of it.
                        SetStatus(_ => new AgentLinkStatus(LinkPi.Connected, w.Role, w.Warnings, connectedAt, w.Version, dev));
                        break;
                    case AgentInbound.Welcome:
                        _log.LogDebug("second agent_welcome ignored");
                        break;
                    case AgentInbound.Ping p:
                        try
                        {
                            await SendGatedAsync(socket, AgentFrames.Pong(p.N)).ConfigureAwait(false);
                        }
                        catch (Exception e)
                        {
                            socket.Abort();
                            return End(Lost(), $"sending pong failed: {Describe(e)}");
                        }
                        if (welcomed) deadline = _time.GetUtcNow() + _opts.PingTimeout;
                        break;
                    case AgentInbound.Error e:
                        // An error answering a mirror request is the mirror's to report (rate-limited there).
                        if (e.RequestId is { } mirrorErrId && CompleteMirror(socket, mirrorErrId, e))
                        {
                            _log.LogDebug("Core answered mirror request {RequestId} with {Code}", mirrorErrId, e.Code);
                            break;
                        }
                        _log.LogWarning("Core error frame: {Code} {Message}", e.Code, e.Message);
                        // An error naming the waiting agent_mode: the Core will not ack it, fail now.
                        if (e.RequestId is { } errId) FailMode(socket, errId);
                        break;
                    case AgentInbound.MirrorList list:
                        if (!CompleteMirror(socket, list.RequestId, list)) _log.LogDebug("mirror_list {RequestId} matches no open request; dropped", list.RequestId);
                        break;
                    case AgentInbound.MirrorChunk chunk:
                        if (!CompleteMirror(socket, chunk.RequestId, chunk)) _log.LogDebug("mirror_chunk {RequestId} matches no open request; dropped", chunk.RequestId);
                        break;
                    case AgentInbound.MirrorInvalid badMirror:
                        _log.LogWarning("unreadable mirror frame from the Core: {Reason}", badMirror.Reason);
                        CompleteMirror(socket, badMirror.RequestId, badMirror);
                        break;
                    case AgentInbound.ModeAck ack:
                        OnModeAck(socket, dev, ack.RequestId);
                        break;
                    case AgentInbound.CoreStatus core when welcomed:
                        PublishCoreStatus(socket, core.Status);
                        break;
                    case AgentInbound.CoreStatus:
                        _log.LogWarning("core_status before agent_welcome dropped");
                        break;
                    case AgentInbound.PcRequest or AgentInbound.PcRejected when welcomed:
                        StartRequest(socket, inbound);
                        break;
                    case AgentInbound.PcRequest or AgentInbound.PcRejected:
                        _log.LogWarning("pc_request before agent_welcome dropped");
                        break;
                    case AgentInbound.HttpRequest or AgentInbound.HttpRejected when welcomed:
                        StartHttp(socket, inbound);
                        break;
                    case AgentInbound.HttpRequest or AgentInbound.HttpRejected:
                        _log.LogWarning("http_request before agent_welcome dropped");
                        break;
                    case AgentInbound.HttpCancel cancel:
                        CancelHttp(socket, cancel.RequestId);
                        break;
                    case AgentInbound.Invalid bad when bad.Reason.StartsWith("pc_request:", StringComparison.Ordinal):
                        // No usable requestId: there is nobody to answer (docs/13 §8.5).
                        _log.LogWarning("unreadable pc_request from the Core dropped: {Reason}", bad.Reason);
                        _audit.Write(AuditEvent.FrameRejected, $"pc_request dropped: {bad.Reason}.");
                        break;
                    case AgentInbound.Invalid bad:
                        _log.LogWarning("unreadable frame from the Core dropped: {Reason}", bad.Reason);
                        break;
                    case AgentInbound.Ignored ignored:
                        _log.LogDebug("frame type {Type} ignored", ignored.Type);
                        break;
                }
            }
        }
        finally
        {
            CancellationTokenSource? mirrorScope = null;
            lock (_gate)
            {
                if (ReferenceEquals(_live, socket))
                {
                    _live = null;
                    _liveWelcomed = false;
                    _liveProd = false;
                    mirrorScope = _mirrorScope;
                    _mirrorScope = null;
                    _byeRequest = null;
                    _sessionEnded = null;
                }
                // A switch request on this session gets no ack any more (the reconnect's hello
                // ends a dev the Pi may have recorded).
                if (_mode is { } m && ReferenceEquals(m.Socket, socket))
                {
                    _mode = null;
                    m.Result.TrySetResult(false);
                }
            }
            sessionEnded.TrySetResult();
            // Nobody waits for the answers any more: the local requests end now (docs/13 §1.5, §5.2).
            CancelHttp(socket, null);
            // A mirror round on this session ends now, also while it waits for the tray (docs/13 §7.4).
            if (mirrorScope is not null)
            {
                mirrorScope.Cancel();
                mirrorScope.Dispose();
            }
            // Mirror requests of this session get no answer any more: the round is abandoned (docs/13 §7.4 step 6).
            foreach (var wait in _mirrorWaits.Values)
            {
                if (ReferenceEquals(wait.Socket, socket)) wait.Result.TrySetResult(MirrorCoreResult.Gone("session ended"));
            }
            if (receive is not null)
            {
                socket.Abort();
                // Observe the abandoned receive so its exception is not left unobserved.
                _ = receive.ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
            }
        }
    }

    /// <summary>
    /// Ends a session from our side: <c>agent_bye</c> with <paramref name="bye"/> when given
    /// (docs/13 §1.4 planned goodbye), our close with <paramref name="code"/>, then a short wait
    /// for the Core's close.
    /// </summary>
    private async Task EndSessionAsync(IAgentSocket socket, Task<AgentReceive> pending, string? bye, int code, string closeReason)
    {
        try
        {
            // Bounded: a send stuck in another thread must not hold the goodbye (the abort below ends it).
            using (var gate = new CancellationTokenSource(_opts.ByeTimeout, _time))
                await _send.WaitAsync(gate.Token).ConfigureAwait(false);
            try
            {
                if (bye is not null)
                {
                    using (var cts = new CancellationTokenSource(_opts.ByeTimeout, _time))
                        await socket.SendTextAsync(AgentFrames.Bye(bye), cts.Token).ConfigureAwait(false);
                }
                using (var cts = new CancellationTokenSource(_opts.ByeTimeout, _time))
                    await socket.CloseOutputAsync(code, closeReason, cts.Token).ConfigureAwait(false);
            }
            finally
            {
                // Nothing more goes out on this session: a late answer or report is dropped, not sent on a closed output.
                lock (_gate)
                {
                    if (ReferenceEquals(_live, socket)) _live = null;
                }
                _send.Release();
            }
            using var wait = new CancellationTokenSource();
            await Task.WhenAny(pending, Task.Delay(_opts.ByeTimeout, _time, wait.Token)).ConfigureAwait(false);
            wait.Cancel();
        }
        catch (Exception e)
        {
            _log.LogDebug("goodbye incomplete: {Error}", Describe(e));
        }
        finally
        {
            socket.Abort();
            _ = pending.ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
        }
    }

    /// <summary>One send under the send gate, bounded by <see cref="AgentLinkOptions.SendTimeout"/> (waiting for the gate included).</summary>
    private async Task SendGatedAsync(IAgentSocket socket, string text)
    {
        using var cts = SendLimit();
        await _send.WaitAsync(cts.Token).ConfigureAwait(false);
        try
        {
            await socket.SendTextAsync(text, cts.Token).ConfigureAwait(false);
        }
        finally
        {
            _send.Release();
        }
    }

    /// <summary>
    /// The bound of one send, waiting for the send gate included: <see cref="AgentLinkOptions.SendTimeout"/>,
    /// plus what a large <c>http_response</c> on its way out may still need.
    /// </summary>
    private CancellationTokenSource SendLimit()
    {
        var limit = _opts.SendTimeout;
        if (Interlocked.Read(ref _bulkUntil) is not 0 and var until)
        {
            var left = _time.GetElapsedTime(_time.GetTimestamp(), until);
            if (left > TimeSpan.Zero) limit += left;
        }
        return new CancellationTokenSource(limit, _time);
    }

    private async Task TryCloseAsync(IAgentSocket socket, int code, string reason)
    {
        try
        {
            using var cts = new CancellationTokenSource(_opts.ByeTimeout, _time);
            await _send.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                await socket.CloseOutputAsync(code, reason, cts.Token).ConfigureAwait(false);
            }
            finally
            {
                _send.Release();
            }
        }
        catch (Exception e)
        {
            _log.LogDebug("close failed: {Error}", Describe(e));
        }
    }

    /// <summary>
    /// Sends <c>agent_state</c> with the current <see cref="AgentLinkOptions.State"/> if a session
    /// is up and the Core does not have that report yet (docs/13 §1.6 "on every change"). Safe
    /// from any thread; concurrent calls send at most the latest report. A failed send aborts
    /// the session (the reconnect's hello carries the state).
    /// </summary>
    public async Task PublishStateAsync()
    {
        IAgentSocket? socket = null;
        try
        {
            using var cts = SendLimit();
            // The gate first, then the session: a hello being sent right now holds the gate, so
            // a change during it is compared with what the hello carried once it is out, never lost.
            await _send.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                lock (_gate) socket = _live;
                if (socket is null) return;
                var state = _opts.State();
                if (state.Equals(_stateSent)) return;
                await socket.SendTextAsync(AgentFrames.State(state), cts.Token).ConfigureAwait(false);
                _stateSent = state;
                _log.LogInformation("agent_state sent (session {Session}, tray {Tray})", state.Session, state.Tray);
            }
            finally
            {
                _send.Release();
            }
        }
        catch (Exception e)
        {
            _log.LogWarning("agent_state not sent ({Error}); dropping the session", Describe(e));
            socket?.Abort();
        }
    }

    /// <summary>
    /// Planned goodbye before a power action (docs/13 §1.4): the live session sends
    /// <c>agent_bye</c> with <paramref name="reason"/>, closes, and the link waits
    /// <see cref="AgentLinkOptions.AfterGoodbye"/> before connecting again. Completes when the
    /// session has ended (at once without a session).
    /// </summary>
    public Task ByeAsync(string reason)
    {
        ArgumentException.ThrowIfNullOrEmpty(reason);
        TaskCompletionSource<string>? request;
        TaskCompletionSource? ended;
        lock (_gate)
        {
            request = _byeRequest;
            ended = _sessionEnded;
        }
        if (request is null || ended is null) return Task.CompletedTask;
        request.TrySetResult(reason);
        return ended.Task;
    }

    /// <summary>
    /// docs/13 §2.3 steps 2-4: sends <c>agent_mode</c> <c>dev</c> on the welcomed Pi session and
    /// waits up to <see cref="AgentLinkOptions.ModeAckTimeout"/> for its ack. True: the Pi
    /// acknowledged and the link now targets <paramref name="devEndpoint"/> (the Pi session
    /// closes with 4000, the development session follows at once). False: no Pi session, the
    /// send failed, the session ended, the Core answered an error, or no ack in time; the link
    /// stays on the Pi. True at once when the switch is already on.
    /// </summary>
    public async Task<bool> EnterDevAsync(Uri devEndpoint, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(devEndpoint);
        PendingMode pending;
        lock (_gate)
        {
            if (_devTarget is not null) return true;
            if (_live is null || !_liveWelcomed || _liveDev || _mode is not null) return false;
            pending = new PendingMode($"m-{++_modeSeq}", _live, devEndpoint, _time.GetTimestamp());
            _mode = pending;
        }
        try
        {
            using var cts = SendLimit();
            await _send.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                bool live;
                lock (_gate) live = ReferenceEquals(_live, pending.Socket);
                if (live)
                {
                    await pending.Socket.SendTextAsync(AgentFrames.Mode(pending.Id), cts.Token).ConfigureAwait(false);
                    _log.LogInformation("agent_mode dev {RequestId} sent; waiting for the Pi's ack", pending.Id);
                }
                else
                {
                    FailMode(pending.Socket, pending.Id);
                }
            }
            finally
            {
                _send.Release();
            }
        }
        catch (Exception e)
        {
            // Same rule as every other send: a failed or stuck send drops the session (its
            // reconnect's hello ends a dev the Pi may have recorded from a partial frame).
            _log.LogWarning("agent_mode not sent ({Error}); dropping the session", Describe(e));
            pending.Socket.Abort();
            FailMode(pending.Socket, pending.Id);
        }
        try
        {
            await pending.Result.Task.WaitAsync(_opts.ModeAckTimeout, _time, ct).ConfigureAwait(false);
        }
        catch (Exception e) when (e is TimeoutException or OperationCanceledException)
        {
            // No ack in time (or stopping). A late ack renews the Pi session (OnModeAck).
        }
        lock (_gate)
        {
            if (ReferenceEquals(_mode, pending))
            {
                _mode = null;
                pending.Result.TrySetResult(false);
            }
        }
        // Awaited, not read: a matched ack completes it just outside the lock (OnModeAck).
        var ok = await pending.Result.Task.ConfigureAwait(false);
        if (ok) _log.LogInformation("Pi acknowledged the development switch ({RequestId}); switching to {Endpoint}", pending.Id, devEndpoint);
        else _log.LogWarning("Pi did not acknowledge the development switch ({RequestId}) within {Seconds:0} s; staying on the Pi",
            pending.Id, _opts.ModeAckTimeout.TotalSeconds);
        return ok;
    }

    /// <summary>
    /// docs/13 §2.3 step 5: points the link back at the Pi (switch off, tray gone, session
    /// ended). The development session closes and the link connects to the Pi at once; its
    /// hello ends <c>dev</c> there. Nothing happens when the switch is off.
    /// </summary>
    public void ReturnToPi(string why)
    {
        CancellationTokenSource? old;
        lock (_gate)
        {
            if (_devTarget is null) return;
            old = RetargetLocked(null);
        }
        _log.LogInformation("development switch off ({Why}); returning to the Pi", why);
        SetStatus(_ => Idle());
        // Not disposed: sessions and waits may still hold its token (no timer, nothing to release).
        old.Cancel();
    }

    /// <summary>Sets the target and replaces the retarget token; the caller cancels the returned old one outside the lock.</summary>
    private CancellationTokenSource RetargetLocked(Uri? dev)
    {
        _devTarget = dev;
        // The unreachable clock starts with the switch (nothing welcomed yet) and stops on the way back.
        _devTroubleSince = dev is null ? null : _time.GetTimestamp();
        if (dev is not null) _devGeneration++;
        var old = _retarget;
        _retarget = new CancellationTokenSource();
        return old;
    }

    private void OnModeAck(IAgentSocket socket, bool dev, string requestId)
    {
        CancellationTokenSource? old = null;
        PendingMode? matched = null;
        PendingMode? late = null;
        var stray = false;
        lock (_gate)
        {
            if (_mode is { } p && ReferenceEquals(p.Socket, socket) && p.Id == requestId)
            {
                _mode = null;
                if (_time.GetElapsedTime(p.Started) < _opts.ModeAckTimeout)
                {
                    // The target is set under the lock: a ReturnToPi after this sees it, so it cannot be lost.
                    matched = p;
                    old = RetargetLocked(p.Dev);
                }
                else
                {
                    // The 5 s have passed and the waiter has not cleaned up yet: as late as any later ack.
                    late = p;
                    stray = true;
                    old = RetargetLocked(null);
                }
            }
            else if (!dev && _devTarget is null && ReferenceEquals(_live, socket))
            {
                // The Pi recorded dev for a switch we gave up: only a new hello ends it.
                stray = true;
                old = RetargetLocked(null);
            }
        }
        if (matched is not null)
        {
            // docs/13 §2.3: link.target is dev from the ack on. Published before the result, so
            // whoever acts on "acknowledged" (the tray's dev_switch_result) already has it.
            SetStatus(_ => Idle());
            matched.Result.TrySetResult(true);
        }
        late?.Result.TrySetResult(false);
        if (stray)
        {
            _log.LogWarning("agent_mode_ack {RequestId} with no switch waiting for it; reconnecting to the Pi so it leaves dev", requestId);
        }
        else if (old is null)
        {
            _log.LogDebug("agent_mode_ack {RequestId} ignored", requestId);
            return;
        }
        old!.Cancel();
    }

    /// <summary>
    /// The Core side of a mirror round (docs/13 §7.4), bound to the live session; null unless that
    /// session is welcomed by the Pi's production Core and the development switch is off (the
    /// mirror never runs against the development Core, T14.7).
    /// </summary>
    public IMirrorCore? OpenMirror()
    {
        lock (_gate)
        {
            return _live is { } socket && _liveWelcomed && _liveProd && _devTarget is null && _mirrorScope is { } scope && !scope.IsCancellationRequested
                ? new MirrorSession(this, socket, scope.Token)
                : null;
        }
    }

    private bool MirrorSessionAlive(IAgentSocket socket)
    {
        lock (_gate) return ReferenceEquals(_live, socket) && _liveWelcomed && _liveProd && _devTarget is null;
    }

    /// <summary>
    /// Sends one mirror request on <paramref name="socket"/> and waits for the frame naming its
    /// requestId, at most <see cref="AgentLinkOptions.MirrorReplyTimeout"/>. Lost when the session is
    /// no longer the live Pi session, the send fails (the session is dropped, like every failed
    /// send), the session ends, or no answer comes in time.
    /// </summary>
    private async Task<MirrorCoreResult> MirrorRequestAsync(IAgentSocket socket, Func<string, string> frame, CancellationToken ct)
    {
        var id = $"mr-{Interlocked.Increment(ref _mirrorSeq)}";
        var wait = new MirrorWait(socket);
        // Registered before the liveness check: a session ending after it completes the wait.
        _mirrorWaits[id] = wait;
        try
        {
            try
            {
                using var cts = SendLimit();
                await _send.WaitAsync(cts.Token).ConfigureAwait(false);
                try
                {
                    if (!MirrorSessionAlive(socket)) return MirrorCoreResult.Gone("session ended");
                    await socket.SendTextAsync(frame(id), cts.Token).ConfigureAwait(false);
                }
                finally
                {
                    _send.Release();
                }
            }
            catch (Exception e)
            {
                _log.LogWarning("mirror request not sent ({Error}); dropping the session", Describe(e));
                socket.Abort();
                return MirrorCoreResult.Gone("send failed");
            }
            try
            {
                return await wait.Result.Task.WaitAsync(_opts.MirrorReplyTimeout, _time, ct).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                _log.LogWarning("no answer from the Core to mirror request {RequestId} within {Seconds:0} s", id, _opts.MirrorReplyTimeout.TotalSeconds);
                return MirrorCoreResult.Gone("no answer in time");
            }
        }
        finally
        {
            _mirrorWaits.TryRemove(id, out _);
        }
    }

    /// <summary>Hands a mirror answer to the request it names, if that request is open on this session.</summary>
    private bool CompleteMirror(IAgentSocket socket, string requestId, AgentInbound frame) =>
        _mirrorWaits.TryGetValue(requestId, out var wait) && ReferenceEquals(wait.Socket, socket) &&
        wait.Result.TrySetResult(new MirrorCoreResult(frame, null));

    /// <summary>The Core answered the waiting <c>agent_mode</c> with an error (or it could not be sent).</summary>
    private void FailMode(IAgentSocket socket, string requestId)
    {
        lock (_gate)
        {
            if (_mode is { } p && ReferenceEquals(p.Socket, socket) && p.Id == requestId)
            {
                _mode = null;
                p.Result.TrySetResult(false);
            }
        }
    }

    /// <summary>Answers one command off the receive loop; the answer goes out only on the session it came in on.</summary>
    private void StartRequest(IAgentSocket socket, AgentInbound frame)
    {
        var requestId = frame is AgentInbound.PcRequest pr ? pr.Command.RequestId : ((AgentInbound.PcRejected)frame).RequestId;
        var handler = _opts.Requests;
        var stop = _stop;
        _ = Task.Run(async () =>
        {
            PcReply reply;
            try
            {
                reply = handler is not null
                    ? await handler(frame, stop).ConfigureAwait(false)
                    : PcReply.Fail(requestId, frame is AgentInbound.PcRejected ? PcCodes.Rejected : PcCodes.Unsupported);
            }
            catch (Exception e)
            {
                _log.LogError("pc_request {RequestId} failed in the service: {Error}", requestId, Describe(e));
                reply = PcReply.Fail(requestId, PcCodes.Failed);
            }
            await SendReplyAsync(socket, reply).ConfigureAwait(false);
        });
    }

    private async Task SendReplyAsync(IAgentSocket socket, PcReply reply)
    {
        try
        {
            using var cts = SendLimit();
            await _send.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                lock (_gate)
                {
                    if (!ReferenceEquals(_live, socket))
                    {
                        // The Core has already ended this request with "interrupted" (docs/13 §1.5).
                        _log.LogWarning("pc_response {RequestId} ({Code}) not sent: its session has ended", reply.RequestId, reply.Code);
                        return;
                    }
                }
                await socket.SendTextAsync(AgentFrames.PcResponse(reply), cts.Token).ConfigureAwait(false);
            }
            finally
            {
                _send.Release();
            }
        }
        catch (Exception e)
        {
            _log.LogWarning("pc_response {RequestId} not sent ({Error}); dropping the session", reply.RequestId, Describe(e));
            socket.Abort();
        }
    }

    /// <summary>Runs one <c>http_request</c> off the receive loop (docs/13 §5.2); the answer goes out only on the session it came in on.</summary>
    private void StartHttp(IAgentSocket socket, AgentInbound frame)
    {
        if (frame is AgentInbound.HttpRejected bad)
        {
            _log.LogWarning("http_request {RequestId} answered {Error}: {Reason}", bad.RequestId, bad.Code, bad.Reason);
            _audit.Write(AuditEvent.FrameRejected, $"http_request rejected (requestId {bad.RequestId}): {bad.Reason}.");
            _ = SendHttpAsync(socket, bad.RequestId, HttpForwardReply.Fail(bad.Code), CancellationToken.None);
            return;
        }
        var request = ((AgentInbound.HttpRequest)frame).Request;
        var run = new HttpRun(socket);
        bool busy;
        lock (_gate)
        {
            busy = _http.Count >= MaxHttpRequests;
            if (!busy && !_http.TryAdd(request.RequestId, run))
            {
                // The Core never reuses an id; answering would end the request that runs under it.
                _log.LogWarning("http_request {RequestId} is already running; dropped", request.RequestId);
                return;
            }
        }
        if (busy)
        {
            _log.LogWarning("http_request {RequestId} answered busy: {Max} are running", request.RequestId, MaxHttpRequests);
            _ = SendHttpAsync(socket, request.RequestId, HttpForwardReply.Fail(HttpForwardErrors.Busy), CancellationToken.None);
            return;
        }
        var token = run.Cancel.Token;
        _ = Task.Run(async () =>
        {
            try
            {
                HttpForwardReply reply;
                try
                {
                    reply = _opts.Http is { } http
                        ? await http(request, token).ConfigureAwait(false)
                        : HttpForwardReply.Fail(HttpForwardErrors.NotAllowed);
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested)
                {
                    return; // http_cancel or the end of the session: no answer
                }
                catch (Exception e)
                {
                    // The type only: a message could quote the request.
                    _log.LogError("http_request {RequestId} failed in the service: {Error}", request.RequestId, e.GetType().Name);
                    reply = HttpForwardReply.Fail(HttpForwardErrors.Unreachable);
                }
                if (reply.Error == HttpForwardErrors.NotAllowed)
                    _audit.Write(AuditEvent.FrameRejected, $"http_request rejected (requestId {request.RequestId}): not on the allow-list.");
                await SendHttpAsync(socket, request.RequestId, reply, token).ConfigureAwait(false);
            }
            finally
            {
                lock (_gate) _http.Remove(request.RequestId);
            }
        });
    }

    /// <summary>Ends the running request <paramref name="requestId"/> of this session, or all of them (null).</summary>
    private void CancelHttp(IAgentSocket socket, string? requestId)
    {
        List<HttpRun> runs;
        lock (_gate)
        {
            runs = _http.Where(r => ReferenceEquals(r.Value.Socket, socket) && (requestId is null || r.Key == requestId))
                .Select(r => r.Value).ToList();
        }
        foreach (var run in runs) run.Cancel.Cancel();
    }

    /// <summary>
    /// Sends one <c>http_response</c>. <paramref name="cancel"/> drops an answer that has not started
    /// to go out; a frame on its way is never cut (that would end the session).
    /// </summary>
    private async Task SendHttpAsync(IAgentSocket socket, string requestId, HttpForwardReply reply, CancellationToken cancel)
    {
        try
        {
            await _bulk.WaitAsync(cancel).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        try
        {
            var text = AgentFrames.HttpResponse(requestId, reply);
            var needs = TimeSpan.FromSeconds((double)text.Length / BulkBytesPerSecond);
            // Set before the gate: whoever queues behind this frame gets the same allowance.
            Interlocked.Exchange(ref _bulkUntil, _time.GetTimestamp() + (long)(needs.TotalSeconds * _time.TimestampFrequency));
            using var cts = SendLimit();
            await _send.WaitAsync(cts.Token).ConfigureAwait(false);
            try
            {
                lock (_gate)
                {
                    if (!ReferenceEquals(_live, socket) || cancel.IsCancellationRequested) return;
                }
                await socket.SendTextAsync(text, cts.Token).ConfigureAwait(false);
            }
            finally
            {
                _send.Release();
            }
        }
        catch (Exception e)
        {
            _log.LogWarning("http_response {RequestId} not sent ({Error}); dropping the session", requestId, Describe(e));
            socket.Abort();
        }
        finally
        {
            Interlocked.Exchange(ref _bulkUntil, 0);
            _bulk.Release();
        }
    }

    /// <summary>
    /// Changes the status and announces it. Since T14.7 statuses are set from more than the
    /// link's loop (the ack, <see cref="ReturnToPi"/>), so change and announcement happen under one
    /// publish lock: listeners see the changes in the order they were made, and an older one
    /// (e.g. <c>dev</c>) can never arrive after a newer one (<c>pi</c>) and stay. Listeners must
    /// not wait for another thread that sets a status (the tray's listener only stores and
    /// starts a send).
    /// </summary>
    private void SetStatus(Func<AgentLinkStatus, AgentLinkStatus> change)
    {
        lock (_publish)
        {
            AgentLinkStatus next;
            lock (_gate)
            {
                next = change(_status);
                if (next.Equals(_status)) return;
                _status = next;
            }
            try
            {
                StatusChanged?.Invoke(next);
            }
            catch (Exception e)
            {
                _log.LogError("status listener failed: {Error}", Describe(e));
            }
        }
    }

    /// <summary>
    /// Announces a <c>core_status</c> of <paramref name="socket"/> while it is still the live session
    /// (a session being replaced or retargeted says nothing about the current Core). Under the publish
    /// lock, so a listener never sees it overtake a status change.
    /// </summary>
    private void PublishCoreStatus(IAgentSocket socket, PipeCoreStatus status)
    {
        lock (_publish)
        {
            lock (_gate)
            {
                if (!ReferenceEquals(_live, socket) || !_liveWelcomed) return;
            }
            try
            {
                CoreStatusReceived?.Invoke(status);
            }
            catch (Exception e)
            {
                _log.LogError("core_status listener failed: {Error}", Describe(e));
            }
        }
    }

    /// <summary>
    /// Exception type and message for the log. The token never reaches an exception: it is
    /// only in the hello frame's payload, which no exception message quotes.
    /// </summary>
    internal static string Describe(Exception e)
    {
        var inner = e;
        while (inner.InnerException is not null) inner = inner.InnerException;
        var text = ReferenceEquals(inner, e) ? $"{e.GetType().Name}: {e.Message}" : $"{e.GetType().Name}: {e.Message} ({inner.GetType().Name}: {inner.Message})";
        return text.Length <= 300 ? text : text[..300] + "…";
    }
}
