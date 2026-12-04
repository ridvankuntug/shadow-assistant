using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using Shadow.Pipe;

namespace ShadowAgent;

public sealed class TrayHubOptions
{
    /// <summary>The <c>version</c> of <c>pipe_welcome</c> (the service's release version).</summary>
    public required string Version { get; init; }

    /// <summary>A connected tray must send <c>pipe_hello</c> within this time, else it is closed.</summary>
    public TimeSpan HelloTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>docs/13 §1.7: the service's wait for the tray's answer (then <c>failed</c>), below the Core's 10 s.</summary>
    public TimeSpan TrayWait { get; init; } = TimeSpan.FromSeconds(9);
}

/// <summary>What the service knows of the attached tray.</summary>
/// <param name="Console">The console session the tray was verified in (docs/13 §8.4).</param>
/// <param name="Pc">Its last <c>tray_state</c>; null until the first one.</param>
public sealed record TrayInfo(ConsoleSession Console, PcDesktopState? Pc);

/// <summary>
/// The service side of the pipe messages (docs/13 §3.1-3.2), one verified tray at a time: the
/// <c>pipe_hello</c> / <c>pipe_welcome</c> handshake, <c>link</c> at attach and on change,
/// <c>tray_state</c> into the PC report, desktop commands to the tray and their answers back.
/// </summary>
/// <remarks>
/// <para>
/// <see cref="HandleAsync"/> is the <see cref="PipeServer"/> handler: the server has already
/// checked the client (user, session, image). A tray counts as attached only after a
/// <c>pipe_hello</c> with this <c>pipeProtocol</c>; another protocol closes the pipe without a
/// welcome. Every message is parsed against the fixed schema of <c>Shadow.Pipe</c>; unknown
/// and invalid messages are logged and dropped, and so are the known types this release does
/// not handle (mirror, T14.6). <c>core_status</c> is not sent yet. <c>dev_switch</c> goes to
/// <see cref="DevSwitch"/> off the read loop (it waits up to 5 s for the Pi) and its
/// <c>dev_switch_result</c> goes back to the same connection.
/// </para>
/// <para>
/// A forwarded command never reaches a tray whose user has left the console: right before
/// sending, the console session is read again and must still be the one the tray was verified
/// in; otherwise the command is answered as without a tray and <see cref="ConsoleMismatch"/>
/// asks the pipe server to drop the connection. Answers are matched by <c>requestId</c> among
/// the commands sent to this very connection; a tray that leaves fails its open commands
/// with <c>failed</c> at once.
/// </para>
/// </remarks>
public sealed class TrayHub
{
    private sealed class Peer(ConsoleSession console, PipeFrameWriter writer, CancellationToken ct)
    {
        public ConsoleSession Console { get; } = console;
        public PipeFrameWriter Writer { get; } = writer;
        /// <summary>
        /// Cancelled first when this connection ends (also a plain disconnect, which does not
        /// cancel the server's generation token): no write of this peer can start after that, so
        /// nothing meant for it reaches the next client of the reused pipe instance.
        /// </summary>
        public CancellationTokenSource Closed { get; } = CancellationTokenSource.CreateLinkedTokenSource(ct);
        public CancellationToken Ct => Closed.Token;
        public PcDesktopState? Pc { get; set; }
        public ConcurrentDictionary<string, TaskCompletionSource<PcReply>> Open { get; } = new(StringComparer.Ordinal);
        public SemaphoreSlim LinkGate { get; } = new(1, 1);
        /// <summary>The last <c>dev_switch</c> run (or unasked result) of this connection; the next one runs after it. Guarded by the peer itself.</summary>
        public Task DevSwitchTail { get; set; } = Task.CompletedTask;
        public PipeLink? LinkSent { get; set; }
    }

    private readonly TrayHubOptions _opts;
    private readonly IConsoleSessionSource _console;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    private readonly object _gate = new();
    private Peer? _peer;
    private PipeLink _link = AgentLinkStatus.Initial.ToPipeLink();

    public TrayHub(TrayHubOptions opts, IConsoleSessionSource console, TimeProvider time, ILogger log)
    {
        _opts = opts ?? throw new ArgumentNullException(nameof(opts));
        _console = console ?? throw new ArgumentNullException(nameof(console));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    /// <summary>Raised when a tray attaches or leaves and when its <c>tray_state</c> changes. A throwing handler is logged and ignored.</summary>
    public event Action? StateChanged;

    /// <summary>Raised when a command found the tray's console session gone (the pipe server should drop the connection now).</summary>
    public event Action? ConsoleMismatch;

    /// <summary>
    /// Handles the tray's <c>dev_switch</c> (T14.7; <see cref="DevSwitchController.HandleAsync"/>).
    /// Null until the agent channel runs: switching on then answers <c>no_ack</c> (the Pi was not
    /// asked), switching off <c>ok</c>.
    /// </summary>
    public Func<DevSwitchRequest, Task<PipeDevSwitchResult>>? DevSwitch { get; set; }

    /// <summary>The attached tray, or null.</summary>
    public TrayInfo? Tray
    {
        get
        {
            lock (_gate) return _peer is { } p ? new TrayInfo(p.Console, p.Pc) : null;
        }
    }

    /// <summary>The agent channel state to show the tray; sent now if a tray is attached and it differs from what it has.</summary>
    public void SetLink(PipeLink link)
    {
        ArgumentNullException.ThrowIfNull(link);
        Peer? peer;
        lock (_gate)
        {
            _link = link;
            peer = _peer;
        }
        if (peer is not null) _ = SendLinkAsync(peer);
    }

    /// <summary>Serves one verified tray connection until it ends or <paramref name="ct"/> is cancelled. Does not dispose the stream.</summary>
    public async Task HandleAsync(PipeConnection connection, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(connection);
        var reader = new PipeFrameReader(connection.Stream);
        var writer = new PipeFrameWriter(connection.Stream);

        if (await ReadHelloAsync(reader, ct).ConfigureAwait(false) is not { } hello) return;
        if (hello.PipeProtocol != PipeProtocol.Version)
        {
            _log.LogWarning("tray speaks pipeProtocol {Theirs}, the service {Ours}; closing", hello.PipeProtocol, PipeProtocol.Version);
            return;
        }
        await writer.WriteAsync(new PipeWelcome(PipeProtocol.Version, _opts.Version), ct).ConfigureAwait(false);

        var peer = new Peer(connection.Console, writer, ct);
        lock (_gate)
        {
            // The pipe has one instance, so one connection at a time; a leftover would be a bug.
            if (_peer is not null) _log.LogWarning("a tray was still registered; replacing it");
            _peer = peer;
        }
        _log.LogInformation("tray {Version} attached ({Console})", hello.Version, connection.Console);
        Announce();
        try
        {
            await SendLinkAsync(peer).ConfigureAwait(false);
            await ReadLoopAsync(reader, peer, ct).ConfigureAwait(false);
        }
        finally
        {
            peer.Closed.Cancel();
            lock (_gate)
            {
                if (ReferenceEquals(_peer, peer)) _peer = null;
            }
            foreach (var (id, open) in peer.Open)
            {
                if (open.TrySetResult(PcReply.Fail(id, PcCodes.Failed)))
                    _log.LogWarning("pc_request {RequestId}: the tray left before answering", id);
            }
            _log.LogInformation("tray left");
            Announce();
        }
    }

    private async Task<PipeHello?> ReadHelloAsync(PipeFrameReader reader, CancellationToken ct)
    {
        using var timeout = new CancellationTokenSource(_opts.HelloTimeout, _time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        PipeFrame frame;
        try
        {
            frame = await reader.ReadAsync(linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            _log.LogWarning("tray sent no pipe_hello within {Seconds:0} s; closing", _opts.HelloTimeout.TotalSeconds);
            return null;
        }
        if (frame.MustClose)
        {
            _log.LogWarning("tray connection ended before pipe_hello ({Status})", frame.Status);
            return null;
        }
        var parsed = PipeSerializer.Parse(frame.Payload, PipeSender.Tray);
        if (parsed.Message is PipeHello hello) return hello;
        _log.LogWarning("tray's first message is not pipe_hello ({Kind} {Type}: {Reason}); closing", parsed.Kind, parsed.Type ?? "-", parsed.Reason ?? "-");
        return null;
    }

    private async Task ReadLoopAsync(PipeFrameReader reader, Peer peer, CancellationToken ct)
    {
        while (true)
        {
            var frame = await reader.ReadAsync(ct).ConfigureAwait(false);
            if (frame.Status == PipeFrameStatus.EndOfStream) return;
            if (frame.MustClose)
            {
                _log.LogWarning("tray message unreadable ({Status}, {Length} bytes declared); closing", frame.Status, frame.DeclaredLength);
                return;
            }
            var parsed = PipeSerializer.Parse(frame.Payload, PipeSender.Tray);
            switch (parsed.Kind)
            {
                case PipeParseKind.Unknown:
                    _log.LogWarning("tray message of unknown type {Type} dropped", parsed.Type);
                    continue;
                case PipeParseKind.Invalid:
                    _log.LogWarning("invalid tray message dropped ({Type}: {Reason})", parsed.Type ?? "-", parsed.Reason);
                    continue;
            }
            switch (parsed.Message)
            {
                case PipeTrayState s:
                    bool changed;
                    lock (_gate)
                    {
                        changed = peer.Pc != s.Pc;
                        peer.Pc = s.Pc;
                    }
                    if (changed) Announce();
                    break;
                case PipePcResponse r:
                    if (peer.Open.TryRemove(r.RequestId, out var open)) open.TrySetResult(PcReply.FromPipe(r));
                    else _log.LogWarning("tray answered pc_request {RequestId}, which is not open; dropped", r.RequestId);
                    break;
                case PipeHello:
                    _log.LogWarning("second pipe_hello from the tray ignored");
                    break;
                case PipeDevSwitch d:
                    StartDevSwitch(peer, d.On);
                    break;
                default:
                    _log.LogInformation("tray message {Type} is not handled by this release; dropped", parsed.Type);
                    break;
            }
        }
    }

    /// <summary>
    /// Sends <paramref name="command"/> to the attached tray and waits for its answer, at most
    /// <see cref="TrayHubOptions.TrayWait"/> (then <c>failed</c>). Null when there is no tray in
    /// the current console session (the caller answers <c>no_session</c>, or <c>already_locked</c> for a lock with nobody at the console).
    /// </summary>
    public async Task<PcReply?> ForwardAsync(PcCommand command, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(command);
        Peer? peer;
        lock (_gate) peer = _peer;
        if (peer is null) return null;

        ConsoleSession? now;
        try { now = _console.GetActive(); }
        catch (Exception) { now = null; }
        if (!Equals(now, peer.Console))
        {
            _log.LogWarning("pc_request {RequestId} not sent: the tray's console session ({Tray}) is no longer the active one ({Now})",
                command.RequestId, peer.Console, now?.ToString() ?? "none");
            try { ConsoleMismatch?.Invoke(); }
            catch (Exception e) { _log.LogError("console mismatch listener failed: {Error}", AgentLink.Describe(e)); }
            return null;
        }

        var open = new TaskCompletionSource<PcReply>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!peer.Open.TryAdd(command.RequestId, open))
            return PcReply.Fail(command.RequestId, PcCodes.Failed); // same id in flight; RequestMemory prevents this
        if (peer.Ct.IsCancellationRequested)
        {
            // The tray left between the lookup and the registration; nothing was sent.
            peer.Open.TryRemove(command.RequestId, out _);
            return null;
        }
        using var wait = new CancellationTokenSource(_opts.TrayWait, _time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, wait.Token, peer.Ct);
        try
        {
            await peer.Writer.WriteAsync(command.ToPipe(), linked.Token).ConfigureAwait(false);
            _log.LogInformation("pc_request {RequestId} {Op} {Action} forwarded to the tray", command.RequestId, command.Op, command.Action ?? "-");
            return await open.Task.WaitAsync(linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (wait.IsCancellationRequested)
        {
            _log.LogWarning("pc_request {RequestId}: no answer from the tray within {Seconds:0} s", command.RequestId, _opts.TrayWait.TotalSeconds);
            return PcReply.Fail(command.RequestId, PcCodes.Failed);
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException or OperationCanceledException)
        {
            // The tray left (or the service is stopping) while sending or waiting.
            _log.LogWarning("pc_request {RequestId}: the tray connection ended ({Error})", command.RequestId, AgentLink.Describe(e));
            return open.Task.IsCompletedSuccessfully ? open.Task.Result : PcReply.Fail(command.RequestId, PcCodes.Failed);
        }
        finally
        {
            peer.Open.TryRemove(command.RequestId, out _);
        }
    }

    /// <summary>
    /// Runs one <c>dev_switch</c> off the read loop, but after the previous one of the same
    /// connection: an "on" then "off" is applied in that order (the last request wins), even
    /// though the "off" then waits for the "on"'s ack or its 5 s.
    /// </summary>
    private void StartDevSwitch(Peer peer, bool on)
    {
        var handler = DevSwitch;
        _log.LogInformation("tray asks for the development switch {State}", on ? "on" : "off");
        lock (peer) peer.DevSwitchTail = RunDevSwitchAsync(peer.DevSwitchTail, peer, handler, on);
    }

    /// <summary>
    /// Sends an unasked <c>dev_switch_result</c> (e.g. <c>dev_unreachable</c>) to the attached tray,
    /// after any result still on its way, so it cannot overtake one. Nothing without a tray.
    /// </summary>
    /// <param name="stillCurrent">Checked right before sending (after the results ahead of it); false drops the notice as stale.</param>
    public void NotifyDevSwitch(PipeDevSwitchResult result, Func<bool> stillCurrent)
    {
        ArgumentNullException.ThrowIfNull(result);
        ArgumentNullException.ThrowIfNull(stillCurrent);
        Peer? peer;
        lock (_gate) peer = _peer;
        if (peer is null) return;
        lock (peer) peer.DevSwitchTail = WriteAfterAsync(peer.DevSwitchTail, peer, result, stillCurrent);
    }

    private async Task WriteAfterAsync(Task previous, Peer peer, PipeDevSwitchResult result, Func<bool> stillCurrent)
    {
        await previous.ConfigureAwait(false);
        bool current;
        try { current = stillCurrent(); }
        catch (Exception) { current = false; }
        if (!current)
        {
            _log.LogInformation("unasked dev_switch_result {Code} dropped: the switch changed since", result.Code ?? "-");
            return;
        }
        _log.LogInformation("dev_switch_result on {On} ok {Ok} code {Code} (unasked)", result.On, result.Ok, result.Code ?? "-");
        try
        {
            await peer.Writer.WriteAsync(result, peer.Ct).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            _log.LogDebug("dev_switch_result not sent ({Error})", AgentLink.Describe(e));
        }
    }

    private Task RunDevSwitchAsync(Task previous, Peer peer, Func<DevSwitchRequest, Task<PipeDevSwitchResult>>? handler, bool on)
    {
        return Task.Run(async () =>
        {
            // The previous run catches everything itself; it never faults.
            await previous.ConfigureAwait(false);
            PipeDevSwitchResult result;
            try
            {
                result = handler is not null
                    ? await handler(new DevSwitchRequest(on, peer.Console, peer.Ct)).ConfigureAwait(false)
                    : on ? new PipeDevSwitchResult(true, false, DevSwitchCodes.NoAck) : new PipeDevSwitchResult(false, true);
            }
            catch (Exception e)
            {
                _log.LogError("development switch failed: {Error}", AgentLink.Describe(e));
                result = new PipeDevSwitchResult(on, false, DevSwitchCodes.Failed);
            }
            _log.LogInformation("dev_switch_result on {On} ok {Ok} code {Code}", result.On, result.Ok, result.Code ?? "-");
            try
            {
                await peer.Writer.WriteAsync(result, peer.Ct).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                _log.LogDebug("dev_switch_result not sent ({Error})", AgentLink.Describe(e));
            }
        });
    }

    /// <summary>Sends the latest link state to <paramref name="peer"/> unless it already has it.</summary>
    private async Task SendLinkAsync(Peer peer)
    {
        try
        {
            await peer.LinkGate.WaitAsync(peer.Ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        try
        {
            PipeLink link;
            lock (_gate) link = _link;
            if (link.Equals(peer.LinkSent)) return;
            await peer.Writer.WriteAsync(link, peer.Ct).ConfigureAwait(false);
            peer.LinkSent = link;
        }
        catch (Exception e)
        {
            _log.LogDebug("link message not sent ({Error})", AgentLink.Describe(e));
        }
        finally
        {
            peer.LinkGate.Release();
        }
    }

    private void Announce()
    {
        try
        {
            StateChanged?.Invoke();
        }
        catch (Exception e)
        {
            _log.LogError("tray state listener failed: {Error}", AgentLink.Describe(e));
        }
    }
}
