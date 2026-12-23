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

    /// <summary>
    /// The same wait for the slow actions (<see cref="PcCommandRules.IsSlow"/>, T91): above the tray's own
    /// limit for docker (100 s), below the Core's 120 s, so each side gives up after the one behind it.
    /// </summary>
    public TimeSpan SlowTrayWait { get; init; } = TimeSpan.FromSeconds(110);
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
/// and invalid messages are logged and dropped. <c>dev_switch</c> goes to
/// <see cref="DevSwitch"/> off the read loop (it waits up to 5 s for the Pi) and its
/// <c>dev_switch_result</c> goes back to the same connection.
/// </para>
/// <para>
/// <c>core_status</c> (docs/13 §1.8, §3.2): the service keeps the Core's last frame
/// (<see cref="SetCoreStatus"/>) and sends it at attach and whenever it changes. While the agent
/// channel is not connected it is sent with <c>stale:true</c> (the counts are shown as not current,
/// not reset to 0); it stays stale until the Core sends a new one. Before the first frame nothing
/// is sent. <c>link</c> and <c>core_status</c> go out in that order, each only when it differs from
/// what the tray last got.
/// </para>
/// <para>
/// A forwarded command never reaches a tray whose user has left the console: right before
/// sending, the console session is read again and must still be the one the tray was verified
/// in; otherwise the command is answered as without a tray and <see cref="ConsoleMismatch"/>
/// asks the pipe server to drop the connection. Answers are matched by <c>requestId</c> among
/// the commands sent to this very connection; a tray that leaves fails its open commands
/// with <c>failed</c> at once.
/// </para>
/// <para>
/// Mirror (docs/13 §7.4, T14.6): <see cref="OpenMirror"/> gives <see cref="MirrorSync"/> a handle
/// bound to the attached connection. One mirror answer is awaited at a time (<c>mirror_scan</c>
/// of the root asked for, <c>mirror_ack</c> of the path sent); any other mirror answer is logged
/// and dropped, and the connection ending makes the waiting request lost. Writing a mirror
/// message and waiting for its answer share one deadline (the tray timeout); when it passes the
/// connection is closed: a cut write may have left half a frame, and a late answer must not
/// reach the next round. The same holds when an abandoned round's write was already under way, and
/// when a second request is abandoned while the late answer of the first is still due. A mirror
/// message queued behind another write is dropped if its round ended meanwhile. The tray
/// reconnects and its attach starts a fresh round.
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
        /// <summary>One <c>link</c> / <c>core_status</c> send at a time, in that order (<see cref="SendStateAsync"/>).</summary>
        public SemaphoreSlim StateGate { get; } = new(1, 1);
        /// <summary>The last <c>dev_switch</c> run (or unasked result) of this connection; the next one runs after it. Guarded by the peer itself.</summary>
        public Task DevSwitchTail { get; set; } = Task.CompletedTask;
        public PipeLink? LinkSent { get; set; }
        public PipeCoreStatus? CoreSent { get; set; }
        /// <summary>The one mirror answer awaited on this connection, or null. Guarded by the peer itself.</summary>
        public MirrorExpect? Mirror { get; set; }
        /// <summary>
        /// The answer an abandoned round (agent channel ended, development switch on) gave up
        /// waiting for, or null. The tray answers in order, so a late answer comes before any
        /// answer to a later request: it is swallowed here instead of reaching the next round;
        /// any other answer means it will not come. One slot: a second abandoned request while it
        /// is set closes the connection. Guarded by the peer itself.
        /// </summary>
        public MirrorExpect? MirrorStale { get; set; }
    }

    /// <summary>A mirror answer awaited: <c>mirror_scan</c> of <see cref="Root"/> (no path) or <c>mirror_ack</c> of <see cref="Path"/>.</summary>
    private sealed class MirrorExpect(MirrorRoot root, string? path)
    {
        public MirrorRoot Root { get; } = root;
        public string? Path { get; } = path;
        public TaskCompletionSource<MirrorTrayResult> Result { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public bool Matches(PipeMessage m) => m switch
        {
            PipeMirrorScan scan => Path is null && scan.Root == Root,
            PipeMirrorAck ack => Path is not null && ack.Root == Root && string.Equals(ack.Path, Path, StringComparison.Ordinal),
            _ => false,
        };
    }

    /// <summary>The tray side of a mirror round, bound to one connection.</summary>
    private sealed class MirrorSession(TrayHub hub, Peer peer) : IMirrorTray
    {
        public bool Alive => hub.IsAttached(peer);

        public CancellationToken Ended => peer.Ct;

        public Task<MirrorTrayResult> ScanAsync(MirrorRoot root, TimeSpan timeout, CancellationToken ct) =>
            hub.MirrorAskAsync(peer, new PipeMirrorScanRequest(root), new MirrorExpect(root, null), timeout, ct);

        public Task<MirrorTrayResult> PutAsync(PipeMirrorPut put, TimeSpan timeout, CancellationToken ct) =>
            hub.MirrorAskAsync(peer, put, put.Final ? new MirrorExpect(put.Root, put.Path) : null, timeout, ct);

        public Task<MirrorTrayResult> DeleteAsync(MirrorRoot root, string path, TimeSpan timeout, CancellationToken ct) =>
            hub.MirrorAskAsync(peer, new PipeMirrorDelete(root, path), new MirrorExpect(root, path), timeout, ct);
    }

    private readonly TrayHubOptions _opts;
    private readonly IConsoleSessionSource _console;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    private readonly object _gate = new();
    private Peer? _peer;
    private PipeLink _link = AgentLinkStatus.Initial.ToPipeLink();
    // The Core's last core_status (stale while the link is not connected); null before the first. Guarded by _gate.
    private PipeCoreStatus? _core;

    public TrayHub(TrayHubOptions opts, IConsoleSessionSource console, TimeProvider time, ILogger log)
    {
        _opts = opts ?? throw new ArgumentNullException(nameof(opts));
        _console = console ?? throw new ArgumentNullException(nameof(console));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    /// <summary>Raised when a tray attaches or leaves and when its <c>tray_state</c> changes. A throwing handler is logged and ignored.</summary>
    public event Action? StateChanged;

    /// <summary>Raised when a tray has attached (after its <c>link</c>): a mirror round may start (docs/13 §7.4). A throwing handler is logged and ignored.</summary>
    public event Action? Attached;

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

    /// <summary>
    /// The agent channel state to show the tray; sent now if a tray is attached and it differs from
    /// what it has. A link that is not connected marks the last <c>core_status</c> stale.
    /// </summary>
    public void SetLink(PipeLink link)
    {
        ArgumentNullException.ThrowIfNull(link);
        Peer? peer;
        lock (_gate)
        {
            _link = link;
            if (link.Pi != LinkPi.Connected && _core is { Stale: false } last) _core = last with { Stale = true };
            peer = _peer;
        }
        if (peer is not null) _ = SendStateAsync(peer);
    }

    /// <summary>
    /// The Core's latest <c>core_status</c> (docs/13 §1.8); kept and sent now if a tray is attached
    /// and it differs from what it has. Stale when it arrives while the link is not connected.
    /// </summary>
    public void SetCoreStatus(PipeCoreStatus status)
    {
        ArgumentNullException.ThrowIfNull(status);
        Peer? peer;
        lock (_gate)
        {
            _core = status with { Stale = _link.Pi != LinkPi.Connected };
            peer = _peer;
        }
        if (peer is not null) _ = SendStateAsync(peer);
    }

    /// <summary>The <c>core_status</c> the service holds for the tray (null before the first).</summary>
    public PipeCoreStatus? CoreStatus
    {
        get
        {
            lock (_gate) return _core;
        }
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
            await SendStateAsync(peer).ConfigureAwait(false);
            try
            {
                Attached?.Invoke();
            }
            catch (Exception e)
            {
                _log.LogError("tray attach listener failed: {Error}", AgentLink.Describe(e));
            }
            await ReadLoopAsync(reader, peer, ct).ConfigureAwait(false);
        }
        finally
        {
            peer.Closed.Cancel();
            lock (_gate)
            {
                if (ReferenceEquals(_peer, peer)) _peer = null;
            }
            MirrorExpect? mirror;
            lock (peer)
            {
                mirror = peer.Mirror;
                peer.Mirror = null;
            }
            mirror?.Result.TrySetResult(MirrorTrayResult.Gone("tray left"));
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
            PipeFrame frame;
            try
            {
                // The peer's token (linked to ct): CloseTray ends this loop, and so the connection.
                frame = await reader.ReadAsync(peer.Ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (peer.Ct.IsCancellationRequested && !ct.IsCancellationRequested)
            {
                return;
            }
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
                    // An unreadable answer to the awaited mirror request ends that request at once.
                    if (parsed.Type == PipeMirrorScan.TypeName && FailMirrorInvalid(peer, parsed.Type, parsed.Reason))
                    {
                        // The mirror round reports it (MirrorSync: one warning per root and reason,
                        // not every round; a root that is off on the tray answers so, docs/13 §3.2).
                        _log.LogDebug("invalid tray message dropped ({Type}: {Reason})", parsed.Type, parsed.Reason);
                        continue;
                    }
                    _log.LogWarning("invalid tray message dropped ({Type}: {Reason})", parsed.Type ?? "-", parsed.Reason);
                    if (parsed.Type is PipeMirrorAck.TypeName) FailMirrorInvalid(peer, parsed.Type, parsed.Reason);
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
                case PipeMirrorScan or PipeMirrorAck:
                    CompleteMirror(peer, parsed.Message);
                    break;
                default:
                    _log.LogInformation("tray message {Type} is not handled by this release; dropped", parsed.Type);
                    break;
            }
        }
    }

    /// <summary>
    /// Sends <paramref name="command"/> to the attached tray and waits for its answer, at most
    /// <see cref="TrayHubOptions.TrayWait"/> (<see cref="TrayHubOptions.SlowTrayWait"/> for a slow action; then <c>failed</c>). Null when there is no tray in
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
        var limit = PcCommandRules.IsSlow(command.Action) ? _opts.SlowTrayWait : _opts.TrayWait;
        using var wait = new CancellationTokenSource(limit, _time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, wait.Token, peer.Ct);
        try
        {
            await peer.Writer.WriteAsync(command.ToPipe(), linked.Token).ConfigureAwait(false);
            _log.LogInformation("pc_request {RequestId} {Op} {Action} forwarded to the tray", command.RequestId, command.Op, command.Action ?? "-");
            return await open.Task.WaitAsync(linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (wait.IsCancellationRequested)
        {
            _log.LogWarning("pc_request {RequestId}: no answer from the tray within {Seconds:0} s", command.RequestId, limit.TotalSeconds);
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

    /// <summary>The mirror side of the attached tray (docs/13 §7.4), or null without a tray.</summary>
    public IMirrorTray? OpenMirror()
    {
        lock (_gate) return _peer is { } p && !p.Ct.IsCancellationRequested ? new MirrorSession(this, p) : null;
    }

    private bool IsAttached(Peer peer)
    {
        lock (_gate) return ReferenceEquals(_peer, peer) && !peer.Ct.IsCancellationRequested;
    }

    /// <summary>
    /// Sends one mirror message to <paramref name="peer"/>; with <paramref name="expect"/>, waits for
    /// the matching answer. Writing and waiting share one deadline of <paramref name="timeout"/>;
    /// when it passes the connection is closed (<see cref="CloseTray"/>). Lost when the connection
    /// ends, the write fails, the deadline passes, or <paramref name="round"/> is cancelled (the
    /// round was abandoned: nothing is sent, and an answer still awaited is swallowed when it
    /// comes, see <see cref="Peer.MirrorStale"/>).
    /// </summary>
    /// <remarks>
    /// The write waits for its turn behind other writes (a <c>pc_request</c>, a <c>link</c>); once
    /// its turn has come, the round and the connection are checked again, so a message of a round
    /// abandoned meanwhile is never written. A write that has started and is cut (round ended,
    /// deadline) may leave half a frame on the pipe: the connection is closed. A second
    /// abandoned request while the answer of the first is still due closes it too (see
    /// <see cref="Peer.MirrorStale"/>, one slot).
    /// </remarks>
    private async Task<MirrorTrayResult> MirrorAskAsync(Peer peer, PipeMessage message, MirrorExpect? expect, TimeSpan timeout, CancellationToken round)
    {
        if (round.IsCancellationRequested) return MirrorTrayResult.Gone("round ended");
        if (expect is not null)
        {
            lock (peer)
            {
                // MirrorSync has one request in flight; a leftover is a bug, and it is lost rather than mismatched.
                peer.Mirror?.Result.TrySetResult(MirrorTrayResult.Gone("replaced"));
                peer.Mirror = expect;
            }
        }
        var abandoned = false;
        try
        {
            if (!IsAttached(peer)) return MirrorTrayResult.Gone("tray left");
            using var deadline = new CancellationTokenSource(timeout, _time);
            using (var write = CancellationTokenSource.CreateLinkedTokenSource(peer.Ct, deadline.Token, round))
            {
                // Set under the writer's lock, right before the frame goes out: from then on, a cut write may leave half a frame.
                var started = false;
                try
                {
                    var sent = await peer.Writer.TryWriteAsync(message, () =>
                    {
                        started = !round.IsCancellationRequested && IsAttached(peer);
                        if (started) MirrorWriteStarting?.Invoke(message);
                        return started;
                    }, write.Token).ConfigureAwait(false);
                    if (!sent) return MirrorTrayResult.Gone(round.IsCancellationRequested ? "round ended" : "tray left");
                }
                catch (OperationCanceledException) when (!peer.Ct.IsCancellationRequested && deadline.IsCancellationRequested)
                {
                    CloseTray(peer, $"it took no {message.Type} within {timeout.TotalSeconds:0} s");
                    return MirrorTrayResult.Gone("no answer in time");
                }
                catch (OperationCanceledException) when (!peer.Ct.IsCancellationRequested && round.IsCancellationRequested)
                {
                    // Cut while waiting for its turn: nothing was written. Cut after it started: half a frame may be on the pipe.
                    if (started) CloseTray(peer, $"the mirror round ended while a {message.Type} was being written");
                    return MirrorTrayResult.Gone("round ended");
                }
                catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException or OperationCanceledException)
                {
                    _log.LogDebug("{Type} not sent to the tray ({Error})", message.Type, AgentLink.Describe(e));
                    return MirrorTrayResult.Gone("tray left");
                }
            }
            MirrorWritten?.Invoke(message);
            if (expect is null) return new MirrorTrayResult(null, null);
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(round, deadline.Token);
            try
            {
                return await expect.Result.Task.WaitAsync(wait.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (round.IsCancellationRequested)
            {
                abandoned = true;
                return MirrorTrayResult.Gone("round ended");
            }
            catch (OperationCanceledException) when (deadline.IsCancellationRequested)
            {
                CloseTray(peer, $"no {(expect.Path is null ? "mirror_scan" : "mirror_ack")} within {timeout.TotalSeconds:0} s");
                return MirrorTrayResult.Gone("no answer in time");
            }
        }
        finally
        {
            var secondStale = false;
            if (expect is not null)
            {
                lock (peer)
                {
                    if (ReferenceEquals(peer.Mirror, expect))
                    {
                        peer.Mirror = null;
                        // One slot: overwriting it would take the first late answer for the second
                        // and the second for the next round's. The connection is closed instead.
                        if (abandoned && peer.MirrorStale is null) peer.MirrorStale = expect;
                        else if (abandoned) secondStale = true;
                    }
                }
            }
            if (secondStale) CloseTray(peer, "a second abandoned mirror request while the answer of the first is still due");
        }
    }

    /// <summary>Test hook: called under the pipe writer's lock right before a mirror message's frame goes out.</summary>
    internal Action<PipeMessage>? MirrorWriteStarting { get; set; }

    /// <summary>Test hook: called after a mirror message was written to the tray, before its answer is awaited.</summary>
    internal Action<PipeMessage>? MirrorWritten { get; set; }

    /// <summary>
    /// Closes this tray connection (the read loop ends and the pipe server disconnects it). Used
    /// when a mirror write or answer misses its deadline: the pipe may hold half a frame, and a
    /// late answer must not be taken for an answer of the next round.
    /// </summary>
    private void CloseTray(Peer peer, string why)
    {
        if (peer.Ct.IsCancellationRequested) return;
        _log.LogWarning("closing the tray connection: {Why}; the tray reconnects and the mirror starts over", why);
        peer.Closed.Cancel();
    }

    private void CompleteMirror(Peer peer, PipeMessage message)
    {
        MirrorExpect? expect;
        bool stale;
        lock (peer)
        {
            stale = peer.MirrorStale is { } old && old.Matches(message);
            // Any answer ends the wait for the stale one: in order, it would have come first.
            peer.MirrorStale = null;
            expect = !stale && peer.Mirror is { } m && m.Matches(message) ? m : null;
            if (expect is not null) peer.Mirror = null;
        }
        if (stale) _log.LogDebug("late {Type} of an abandoned mirror round dropped", message.Type);
        else if (expect is not null) expect.Result.TrySetResult(new MirrorTrayResult(message, null));
        else _log.LogWarning("tray message {Type} answers no open mirror request; dropped", message.Type);
    }

    /// <summary>
    /// Ends the awaited mirror request of <paramref name="type"/>'s kind with an unreadable answer.
    /// True when the message was accounted for (it ended the awaited request, or it was the late
    /// answer of an abandoned one); false when no request of its kind was due.
    /// </summary>
    private bool FailMirrorInvalid(Peer peer, string type, string? reason)
    {
        MirrorExpect? expect;
        bool stale;
        lock (peer)
        {
            // Which root or path the unreadable answer named is unknown. A stale answer of its kind
            // still due is taken to be this one; else it ends the awaited request of its kind.
            stale = peer.MirrorStale is { } old && OfKind(old, type);
            peer.MirrorStale = null;
            expect = !stale && peer.Mirror is { } m && OfKind(m, type) ? m : null;
            if (expect is not null) peer.Mirror = null;
        }

        static bool OfKind(MirrorExpect m, string type) => (m.Path is null) == (type == PipeMirrorScan.TypeName);
        expect?.Result.TrySetResult(new MirrorTrayResult(null, null, Invalid: true, InvalidReason: reason));
        return stale || expect is not null;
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

    /// <summary>
    /// Sends the latest link state, then the latest <c>core_status</c>, to <paramref name="peer"/>;
    /// each only when it differs from what the peer already has. Both are read under one lock, so a
    /// stale mark that came with a link change goes out together with that change.
    /// </summary>
    private async Task SendStateAsync(Peer peer)
    {
        try
        {
            await peer.StateGate.WaitAsync(peer.Ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        try
        {
            PipeLink link;
            PipeCoreStatus? core;
            lock (_gate)
            {
                link = _link;
                core = _core;
            }
            if (!link.Equals(peer.LinkSent))
            {
                await peer.Writer.WriteAsync(link, peer.Ct).ConfigureAwait(false);
                peer.LinkSent = link;
            }
            if (core is not null && !core.Equals(peer.CoreSent))
            {
                await peer.Writer.WriteAsync(core, peer.Ct).ConfigureAwait(false);
                peer.CoreSent = core;
            }
        }
        catch (Exception e)
        {
            _log.LogDebug("link / core_status message not sent ({Error})", AgentLink.Describe(e));
        }
        finally
        {
            peer.StateGate.Release();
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
