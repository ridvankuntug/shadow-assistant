using System.IO.Pipes;
using System.Text.Json;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>What the tray shows about the service and the Pi (docs/13 §3.3).</summary>
public enum AgentPipeState
{
    /// <summary>No welcomed pipe: "Shadow servisi çalışmıyor". PC functions are unavailable.</summary>
    ServiceDown,

    /// <summary>Pipe up, but <c>link.pi</c> is not <c>connected</c> (or no <c>link</c> yet): "Pi'ye ulaşılamıyor".</summary>
    PiUnreachable,

    /// <summary>Pipe up and <c>link.pi:"connected"</c>; <see cref="AgentPipeStatus.Target"/> says Pi or development Core.</summary>
    Connected,
}

/// <summary>One snapshot of the pipe for the tray UI.</summary>
/// <param name="Pi">The last <c>link.pi</c> of this connection; null before the first <c>link</c> or without a pipe.</param>
/// <param name="Target">The last <c>link.target</c>; null as <paramref name="Pi"/>.</param>
/// <param name="Warnings">The last <c>link.warnings</c> (empty when none).</param>
/// <param name="ServiceVersion">The service's <c>pipe_welcome.version</c>; null without a pipe.</param>
/// <param name="VersionBaseDiffers">Tray and service differ in <c>X.Y</c> (M3): a warning only, the pipe keeps working.</param>
/// <param name="ProtocolMismatch">The last attempt ended because the service speaks another <c>pipeProtocol</c> (the pipe was closed).</param>
/// <param name="Problem">Why there is no pipe (for the log / a tooltip); null when connected.</param>
public sealed record AgentPipeStatus(
    AgentPipeState State,
    LinkPi? Pi = null,
    LinkTarget? Target = null,
    IReadOnlyList<string>? Warnings = null,
    string? ServiceVersion = null,
    bool VersionBaseDiffers = false,
    bool ProtocolMismatch = false,
    string? Problem = null)
{
    public static AgentPipeStatus Down(string? problem, bool protocolMismatch = false) =>
        new(AgentPipeState.ServiceDown, ProtocolMismatch: protocolMismatch, Problem: problem);

    public IReadOnlyList<string> Warnings { get; init; } = Warnings ?? [];

    public bool Equals(AgentPipeStatus? other) =>
        other is not null && State == other.State && Pi == other.Pi && Target == other.Target &&
        Warnings.SequenceEqual(other.Warnings) && ServiceVersion == other.ServiceVersion &&
        VersionBaseDiffers == other.VersionBaseDiffers && ProtocolMismatch == other.ProtocolMismatch && Problem == other.Problem;

    public override int GetHashCode() => HashCode.Combine(State, Pi, Target, Warnings.Count, ServiceVersion, VersionBaseDiffers, ProtocolMismatch, Problem);
}

/// <summary>A message from the service, with the connection it arrived on (an answer must go back on the same one).</summary>
public sealed record AgentPipeInbound(PipeMessage Message, long Connection);

/// <summary>A <c>pc_request</c> that failed the schema; only its (valid) <c>requestId</c> is passed on.</summary>
public sealed record AgentPipeInvalidRequest(string RequestId, long Connection);

/// <summary>Settings of <see cref="AgentPipe"/>.</summary>
public sealed class AgentPipeOptions
{
    /// <summary>The tray's version for <c>pipe_hello</c> (docs/13 §6.1).</summary>
    public string Version { get; init; } = TrayVersion.Current;

    /// <summary>Pipe name without <c>\\.\pipe\</c>. Tests use a unique name; production the service's.</summary>
    public string PipeName { get; init; } = PipeProtocol.PipeName;

    /// <summary>
    /// The server must be the installed service (docs/13 §3.1, §8.4) before anything is written.
    /// The default is the real check; only tests replace it.
    /// </summary>
    public IPipeServerCheck ServerCheck { get; init; } = new InstalledServiceCheck();

    /// <summary>How long one attempt waits for a free pipe instance (no pipe, or another tray attached).</summary>
    public TimeSpan ConnectTimeout { get; init; } = TimeSpan.FromSeconds(2);

    /// <summary>The service must answer <c>pipe_hello</c> within this time.</summary>
    public TimeSpan WelcomeTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>A write that takes longer closes the connection (a cut write may leave half a frame).</summary>
    public TimeSpan SendTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>Reconnect backoff: first wait, doubled per failed attempt up to <see cref="MaxBackoff"/> (docs/11 D1: 1 s to 30 s).</summary>
    public TimeSpan MinBackoff { get; init; } = TimeSpan.FromSeconds(1);

    public TimeSpan MaxBackoff { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>Wait after a <c>pipeProtocol</c> mismatch (as the service's 5 min after a 4400): retrying sooner cannot help.</summary>
    public TimeSpan ProtocolMismatchWait { get; init; } = TimeSpan.FromMinutes(5);
}

/// <summary>
/// The tray's side of the service pipe (docs/13 §3.1-3.3; T16.2, T16.1a, T16.6): connect with the
/// server check of <see cref="PipeClient"/>, <c>pipe_hello</c> / <c>pipe_welcome</c>, then read
/// the service's messages until the pipe ends; reconnect with a bounded backoff for as long as
/// it runs.
/// </summary>
/// <remarks>
/// <para>
/// State: <see cref="AgentPipeState.ServiceDown"/> without a welcomed pipe (also while
/// connecting, after a refused server check and after a protocol mismatch);
/// <see cref="AgentPipeState.PiUnreachable"/> with a welcomed pipe whose <c>link.pi</c> is not
/// <c>connected</c> (or before the first <c>link</c>); <see cref="AgentPipeState.Connected"/> otherwise.
/// <c>link</c> and <c>core_status</c> are kept here (<see cref="Status"/>, <see cref="CoreStatus"/>);
/// when the pipe ends, the last <c>core_status</c> is kept with <c>stale:true</c> (counts shown as
/// not current, docs/13 §3.2). Every other service message is raised as <see cref="Received"/>.
/// </para>
/// <para>
/// Compatibility (docs/13 §6.1, M3): a <c>pipe_welcome</c> with another <c>pipeProtocol</c>
/// closes the pipe (<see cref="AgentPipeStatus.ProtocolMismatch"/>) and the next attempt waits
/// <see cref="AgentPipeOptions.ProtocolMismatchWait"/>; another <c>X.Y</c> of <c>version</c> is a
/// logged warning (<see cref="AgentPipeStatus.VersionBaseDiffers"/>), never a refusal. Restarting
/// from the installed path after an update (§6.4) is not done here.
/// </para>
/// <para>
/// Input (docs/13 §3.2, §8.5): every message is checked by <see cref="PipeSerializer"/> as sent
/// by the service; unknown types and invalid messages are logged (type and reason, never
/// values) and dropped. A frame that cannot be read (truncated, empty, above 8 MiB) ends the
/// connection, as the stream cannot be resynchronised.
/// </para>
/// <para>
/// Events run on the read loop, one at a time and in order (mirror chunks rely on that): a
/// handler must return quickly and hand longer work off. A handler that throws is logged; the
/// connection stays.
/// </para>
/// <para>
/// O5 (docs/13 §3.3): <see cref="SendAsync"/> writes nothing without a welcomed pipe, and no
/// <c>dev_switch {on:true}</c> unless the Pi link is up. <c>tray_state</c>, <c>pc_response</c>
/// and mirror answers still go out while the Pi is unreachable: they are for the service, which
/// keeps the last <c>tray_state</c> for its next <c>agent_hello</c> (docs/13 §3.2).
/// </para>
/// </remarks>
public sealed class AgentPipe : IAsyncDisposable
{
    private sealed class Connection(long id, PipeFrameWriter writer, CancellationToken ct)
    {
        public long Id { get; } = id;
        public PipeFrameWriter Writer { get; } = writer;
        /// <summary>Cancelled when the connection ends (or a write fails): no later write of it can start.</summary>
        public CancellationTokenSource Closed { get; } = CancellationTokenSource.CreateLinkedTokenSource(ct);
        /// <summary>
        /// Held for a whole frame write, including the closing after a cut write: the
        /// connection is closed before the next queued write may start, so nothing is ever
        /// written after half a frame. (The writer's own lock is released before
        /// <see cref="AgentPipe.SendAsync"/> sees the failure, so it cannot do this.)
        /// </summary>
        public SemaphoreSlim WriteLock { get; } = new(1, 1);
    }

    private enum End
    {
        /// <summary>Never welcomed or lost before the welcome: normal backoff.</summary>
        Failed,
        /// <summary>Welcomed, then lost: the backoff starts over.</summary>
        Lost,
        /// <summary>Another pipeProtocol: the long wait.</summary>
        ProtocolMismatch,
        Stopped,
    }

    private readonly AgentPipeOptions _opts;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly object _gate = new();
    private readonly CancellationTokenSource _stop = new();
    private Task? _run;
    private Connection? _conn;
    private long _lastConnectionId;
    private AgentPipeStatus _status = AgentPipeStatus.Down("not started");
    private PipeCoreStatus? _coreStatus;

    public AgentPipe(AgentPipeOptions options, Action<string> log, TimeProvider? time = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.ServerCheck);
        ArgumentException.ThrowIfNullOrEmpty(options.PipeName);
        ArgumentException.ThrowIfNullOrEmpty(options.Version);
        _opts = options;
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The state changed (raised on the read loop or the connect loop).</summary>
    public event Action<AgentPipeStatus>? StatusChanged;

    /// <summary>A new <c>core_status</c>, or the last one turned stale because the pipe ended.</summary>
    public event Action<PipeCoreStatus>? CoreStatusChanged;

    /// <summary>A welcomed connection started; its id is what <see cref="AgentPipeInbound.Connection"/> carries. Raised before the first message is read.</summary>
    public event Action<long>? Attached;

    /// <summary>A <c>pc_request</c> that failed the schema but has a valid <c>requestId</c>: answer it <c>rejected</c> on its connection.</summary>
    public event Action<AgentPipeInvalidRequest>? PcRequestInvalid;

    /// <summary>A service message other than <c>pipe_welcome</c>, <c>link</c> and <c>core_status</c> (<c>pc_request</c>, <c>dev_switch_result</c>, mirror messages).</summary>
    public event Action<AgentPipeInbound>? Received;

    public AgentPipeStatus Status
    {
        get { lock (_gate) return _status; }
    }

    /// <summary>The last <c>core_status</c> (stale once the pipe it came on ended); null before the first.</summary>
    public PipeCoreStatus? CoreStatus
    {
        get { lock (_gate) return _coreStatus; }
    }

    /// <summary>Id of the welcomed connection, or null.</summary>
    public long? CurrentConnection
    {
        get { lock (_gate) return _conn?.Id; }
    }

    /// <summary>Starts the connect loop (once).</summary>
    public void Start()
    {
        lock (_gate)
        {
            if (_run is not null) return;
            _run = Task.Run(() => RunAsync(_stop.Token));
        }
    }

    public async ValueTask DisposeAsync()
    {
        Task? run;
        lock (_gate) run = _run;
        _stop.Cancel();
        if (run is not null)
        {
            try { await run.ConfigureAwait(false); }
            catch (OperationCanceledException) { }
        }
        _stop.Dispose();
    }

    /// <summary>
    /// Writes <paramref name="message"/> (a tray message, not <c>pipe_hello</c>) to the welcomed
    /// pipe. False, with nothing written, when there is no welcomed pipe, when it is not
    /// <paramref name="connection"/> (an answer must not reach a newer connection), or when the
    /// write failed (the connection is then closed and reconnected).
    /// </summary>
    /// <exception cref="ArgumentException">A service message or <c>pipe_hello</c> (a bug of the caller).</exception>
    public async Task<bool> SendAsync(PipeMessage message, long? connection = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(message);
        if (message.Sender != PipeSender.Tray || message is PipeHello)
            throw new ArgumentException($"{message.Type} is not a message the tray sends here", nameof(message));
        Connection? conn;
        lock (_gate) conn = _conn;
        if (conn is null || (connection is { } want && conn.Id != want)) return false;
        // O5: turning development on needs the Pi (it must acknowledge, docs/13 §2.3); turning it
        // off is the way back and goes out whenever the pipe is up.
        var needsPi = message is PipeDevSwitch { On: true };
        if (!MayWrite(conn, needsPi)) return false;

        using var deadline = new CancellationTokenSource(_opts.SendTimeout, _time);
        CancellationTokenSource linked;
        try
        {
            linked = CancellationTokenSource.CreateLinkedTokenSource(conn.Closed.Token, deadline.Token, ct);
        }
        catch (ObjectDisposedException)
        {
            return false; // the connection ended between the lookup and here
        }
        using var linkedScope = linked;
        // Set once the frame starts going out: a write cut after that may have left half a
        // frame, so the connection must close (the stream cannot be resynchronised).
        var started = false;
        var locked = false;
        try
        {
            await conn.WriteLock.WaitAsync(linked.Token).ConfigureAwait(false);
            locked = true;
            // Checked again once this write's turn has come: the connection (or the Pi link) may
            // have ended while queued behind another write.
            return await conn.Writer.TryWriteAsync(message, () => started = MayWrite(conn, needsPi), linked.Token)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            _log($"warning: pipe write of {message.Type} took more than {_opts.SendTimeout.TotalSeconds:0} s; closing the pipe");
            CloseConnection(conn);
            return false;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            if (started)
            {
                _log($"warning: pipe write of {message.Type} cancelled while under way; closing the pipe");
                CloseConnection(conn);
            }
            throw;
        }
        catch (OperationCanceledException)
        {
            return false; // the connection ended meanwhile
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException)
        {
            _log($"warning: pipe write of {message.Type} failed ({e.GetType().Name}); closing the pipe");
            CloseConnection(conn);
            return false;
        }
        finally
        {
            // After the catch blocks above: a cut write has already closed the connection, so a
            // write queued on this lock finds it closed (MayWrite, or its cancelled wait).
            if (locked) conn.WriteLock.Release();
        }
    }

    /// <summary><paramref name="conn"/> is still the open, current connection (and, if <paramref name="needsPi"/>, the Pi link is up).</summary>
    private bool MayWrite(Connection conn, bool needsPi)
    {
        if (conn.Closed.IsCancellationRequested) return false;
        lock (_gate) return ReferenceEquals(_conn, conn) && (!needsPi || _status.State == AgentPipeState.Connected);
    }

    private static void CloseConnection(Connection conn)
    {
        try { conn.Closed.Cancel(); }
        catch (ObjectDisposedException) { }
    }

    // ------------------------------------------------------------------ connect loop

    private async Task RunAsync(CancellationToken ct)
    {
        var failures = 0;
        while (!ct.IsCancellationRequested)
        {
            End end;
            try
            {
                end = await AttemptAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                end = End.Stopped;
            }
            catch (Exception e)
            {
                // A bug, not a pipe condition; keep the tray alive and try again later.
                _log($"error: agent pipe attempt failed unexpectedly: {e.GetType().Name}: {e.Message}");
                SetStatus(AgentPipeStatus.Down("internal error"));
                end = End.Failed;
            }
            if (end == End.Stopped) break;

            TimeSpan wait;
            switch (end)
            {
                case End.ProtocolMismatch:
                    wait = _opts.ProtocolMismatchWait;
                    failures = 0;
                    break;
                case End.Lost:
                    failures = 0;
                    wait = _opts.MinBackoff;
                    break;
                default:
                    wait = Backoff(failures++);
                    break;
            }
            try
            {
                await Task.Delay(wait, _time, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        SetStatus(AgentPipeStatus.Down("stopped"));
    }

    /// <summary>MinBackoff * 2^failures, at most MaxBackoff.</summary>
    public TimeSpan Backoff(int failures)
    {
        var ticks = _opts.MinBackoff.Ticks;
        for (var i = 0; i < failures && ticks < _opts.MaxBackoff.Ticks; i++) ticks *= 2;
        return TimeSpan.FromTicks(Math.Min(ticks, _opts.MaxBackoff.Ticks));
    }

    private async Task<End> AttemptAsync(CancellationToken ct)
    {
        NamedPipeClientStream pipe;
        try
        {
            pipe = await PipeClient.ConnectAsync(_opts.ServerCheck, _opts.ConnectTimeout, ct, _opts.PipeName).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return End.Stopped;
        }
        catch (TimeoutException)
        {
            // No pipe (service not running) or no free instance (another tray attached).
            DownQuietly("service pipe not available");
            return End.Failed;
        }
        catch (PipeServerRejectedException e)
        {
            // Someone else holds the pipe name, or the service is not the installed one: nothing was written.
            _log($"error: agent pipe server refused, nothing sent: {e.Reason}");
            SetStatus(AgentPipeStatus.Down("pipe server is not the installed service"));
            return End.Failed;
        }
        catch (UnauthorizedAccessException)
        {
            // The pipe's ACL admits only the console user: this tray runs in another session or as another user.
            DownQuietly("access to the service pipe denied");
            return End.Failed;
        }
        catch (IOException e)
        {
            DownQuietly($"service pipe not usable ({e.GetType().Name})");
            return End.Failed;
        }

        await using (pipe.ConfigureAwait(false))
        {
            return await RunConnectionAsync(pipe, ct).ConfigureAwait(false);
        }
    }

    /// <summary>Sets ServiceDown; logs only when the problem is new (the loop retries every few seconds).</summary>
    private void DownQuietly(string problem)
    {
        bool changed;
        lock (_gate) changed = _status.Problem != problem;
        if (changed) _log($"agent pipe: {problem}; retrying");
        SetStatus(AgentPipeStatus.Down(problem));
    }

    private async Task<End> RunConnectionAsync(NamedPipeClientStream pipe, CancellationToken ct)
    {
        var reader = new PipeFrameReader(pipe);
        var writer = new PipeFrameWriter(pipe);

        PipeWelcome welcome;
        try
        {
            using var deadline = new CancellationTokenSource(_opts.WelcomeTimeout, _time);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
            await writer.WriteAsync(new PipeHello(PipeProtocol.Version, _opts.Version), linked.Token).ConfigureAwait(false);
            PipeFrame frame;
            try
            {
                frame = await reader.ReadAsync(linked.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (deadline.IsCancellationRequested && !ct.IsCancellationRequested)
            {
                _log($"warning: service sent no pipe_welcome within {_opts.WelcomeTimeout.TotalSeconds:0} s; closing");
                SetStatus(AgentPipeStatus.Down("no answer from the service"));
                return End.Failed;
            }
            if (frame.MustClose)
            {
                // The service closes without a welcome when it refuses this tray (check, protocol, second tray).
                _log($"warning: service closed the pipe before pipe_welcome ({frame.Status})");
                SetStatus(AgentPipeStatus.Down("service closed the pipe"));
                return End.Failed;
            }
            var parsed = PipeSerializer.Parse(frame.Payload, PipeSender.Service);
            if (parsed.Message is not PipeWelcome w)
            {
                _log($"warning: service's first message is not pipe_welcome ({parsed.Kind} {parsed.Type ?? "-"}: {parsed.Reason ?? "-"}); closing");
                SetStatus(AgentPipeStatus.Down("unexpected answer from the service"));
                return End.Failed;
            }
            welcome = w;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return End.Stopped;
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException)
        {
            _log($"warning: agent pipe handshake failed ({e.GetType().Name})");
            SetStatus(AgentPipeStatus.Down("service pipe broke"));
            return End.Failed;
        }

        if (welcome.PipeProtocol != PipeProtocol.Version)
        {
            _log($"error: the service speaks pipeProtocol {welcome.PipeProtocol}, this tray {PipeProtocol.Version}; closing (update the older side)");
            SetStatus(AgentPipeStatus.Down("service speaks another pipe protocol", protocolMismatch: true));
            return End.ProtocolMismatch;
        }
        var baseDiffers = TrayVersion.BaseDiffers(_opts.Version, welcome.Version);
        if (baseDiffers)
            _log($"warning: service {welcome.Version} and tray {_opts.Version} differ in X.Y (version_base); the pipe keeps working, update the older side");

        Connection conn;
        lock (_gate)
        {
            conn = new Connection(++_lastConnectionId, writer, ct);
            _conn = conn;
        }
        _log($"agent pipe connected (service {welcome.Version}, tray {_opts.Version})");
        SetStatus(new AgentPipeStatus(AgentPipeState.PiUnreachable, ServiceVersion: welcome.Version, VersionBaseDiffers: baseDiffers));
        try
        {
            Raise(Attached, conn.Id, "attach");
            await ReadLoopAsync(reader, conn, welcome.Version, baseDiffers).ConfigureAwait(false);
            return ct.IsCancellationRequested ? End.Stopped : End.Lost;
        }
        finally
        {
            CloseConnection(conn);
            PipeCoreStatus? stale = null;
            lock (_gate)
            {
                if (ReferenceEquals(_conn, conn)) _conn = null;
                if (_coreStatus is { Stale: false } last) stale = _coreStatus = last with { Stale = true };
            }
            conn.Closed.Dispose();
            if (!ct.IsCancellationRequested) _log("agent pipe lost; reconnecting");
            SetStatus(AgentPipeStatus.Down("service pipe closed"));
            if (stale is not null) Raise(CoreStatusChanged, stale, "core_status");
        }
    }

    private async Task ReadLoopAsync(PipeFrameReader reader, Connection conn, string serviceVersion, bool baseDiffers)
    {
        while (true)
        {
            PipeFrame frame;
            try
            {
                frame = await reader.ReadAsync(conn.Closed.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException)
            {
                _log($"warning: agent pipe read failed ({e.GetType().Name})");
                return;
            }
            if (frame.Status == PipeFrameStatus.EndOfStream) return;
            if (frame.MustClose)
            {
                _log($"warning: service message unreadable ({frame.Status}, {frame.DeclaredLength} bytes declared); closing");
                return;
            }
            var parsed = PipeSerializer.Parse(frame.Payload, PipeSender.Service);
            switch (parsed.Kind)
            {
                case PipeParseKind.Unknown:
                    _log($"warning: service message of unknown type {parsed.Type} dropped");
                    continue;
                case PipeParseKind.Invalid:
                    _log($"warning: invalid service message dropped ({parsed.Type ?? "-"}: {parsed.Reason})");
                    // A pc_request that fails the schema still gets its answer (rejected, docs/13
                    // §8.5) when its requestId is usable, so the service does not wait for it.
                    if (parsed.Type == PipePcRequest.TypeName && UsableRequestId(frame.Payload!) is { } id)
                        Raise(PcRequestInvalid, new AgentPipeInvalidRequest(id, conn.Id), "invalid pc_request");
                    continue;
            }
            switch (parsed.Message)
            {
                case PipeWelcome:
                    _log("warning: second pipe_welcome from the service ignored");
                    break;
                case PipeLink link:
                    SetStatus(new AgentPipeStatus(
                        link.Pi == LinkPi.Connected ? AgentPipeState.Connected : AgentPipeState.PiUnreachable,
                        link.Pi, link.Target, link.Warnings, serviceVersion, baseDiffers));
                    break;
                case PipeCoreStatus status:
                    bool changed;
                    lock (_gate)
                    {
                        changed = _coreStatus != status;
                        _coreStatus = status;
                    }
                    if (changed) Raise(CoreStatusChanged, status, "core_status");
                    break;
                default:
                    Raise(Received, new AgentPipeInbound(parsed.Message!, conn.Id), parsed.Type ?? "message");
                    break;
            }
        }
    }

    /// <summary>The <c>requestId</c> of a payload when it is a valid one (§8.5 format), else null. Never throws.</summary>
    internal static string? UsableRequestId(byte[] payload)
    {
        try
        {
            using var doc = JsonDocument.Parse(payload, new JsonDocumentOptions { MaxDepth = 32 });
            return doc.RootElement.ValueKind == JsonValueKind.Object &&
                   doc.RootElement.TryGetProperty("requestId", out var id) && id.ValueKind == JsonValueKind.String &&
                   id.GetString() is { } s && PcRequestRules.ValidRequestId(s)
                ? s
                : null;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or ArgumentException)
        {
            return null;
        }
    }

    private void SetStatus(AgentPipeStatus status)
    {
        lock (_gate)
        {
            if (_status == status) return;
            _status = status;
        }
        Raise(StatusChanged, status, "status");
    }

    private void Raise<T>(Action<T>? handler, T arg, string what)
    {
        if (handler is null) return;
        try
        {
            handler(arg);
        }
        catch (Exception e)
        {
            _log($"error: agent pipe {what} listener failed: {e.GetType().Name}: {e.Message}");
        }
    }
}
