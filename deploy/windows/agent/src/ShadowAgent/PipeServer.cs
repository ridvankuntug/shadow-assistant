using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Extensions.Logging;
using Shadow.Pipe;

namespace ShadowAgent;

public sealed class PipeServerOptions
{
    /// <summary>Pipe name without <c>\\.\pipe\</c>; tests use their own.</summary>
    public string PipeName { get; init; } = PipeProtocol.PipeName;

    /// <summary>
    /// The SID granted full access besides the console user. Default (null): the pipe's owner,
    /// which for the installed service is <c>NT SERVICE\ShadowAgent</c> (see
    /// <see cref="PipeServer.ChooseOwner"/>), else the process's own user. Tests set
    /// another SID so the current user gets in only through the console-user entry.
    /// </summary>
    public SecurityIdentifier? ServiceSid { get; init; }

    /// <summary>How often the console user is compared with the one the pipe ACL was built for.</summary>
    public TimeSpan ConsolePoll { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>Wait before creating the pipe again after it could not be created (name taken) or failed.</summary>
    public TimeSpan CreateRetry { get; init; } = TimeSpan.FromSeconds(5);

    public int BufferBytes { get; init; } = 64 * 1024;
}

/// <summary>A verified tray connection handed to the message handler (T14.4).</summary>
public sealed record PipeConnection(Stream Stream, PipeClientInfo Client, ConsoleSession Console);

/// <summary>
/// The service end of <c>\\.\pipe\ShadowAssistant.Agent</c> (docs/13 §3.1, §8.4; T14.5).
/// </summary>
/// <remarks>
/// <para>
/// One pipe instance, created by <c>CreateNamedPipe</c> with <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c>
/// (if anyone else holds the name the creation fails instead of joining their pipe),
/// <c>PIPE_REJECT_REMOTE_CLIENTS</c>, one instance at most (a second tray gets "pipe busy") and
/// the <see cref="PipeAcl"/> descriptor for the current console user. Between two clients the
/// instance is disconnected and reused, so the name is never free while the service runs.
/// </para>
/// <para>
/// The ACL is fixed when the pipe is created, so a different console user (sign-out, user
/// switch; a lock changes nothing) means: cancel the connection, close the pipe, create it again
/// for the new user. The server notices the change on its own every
/// <see cref="PipeServerOptions.ConsolePoll"/>; <see cref="NotifyConsoleChanged"/> lets the
/// service's session-change events (T14.4) do it at once.
/// </para>
/// <para>
/// Every client is checked before the handler sees it (<see cref="PipeClientVerifier"/>); a
/// refused one is disconnected without a byte read or written, logged and audited.
/// </para>
/// </remarks>
[SupportedOSPlatform("windows")]
public sealed class PipeServer
{
    /// <summary><c>CreateNamedPipe</c> pipe mode: byte stream, blocking, remote clients refused.</summary>
    internal const uint PipeMode = PipeNative.PIPE_TYPE_BYTE | PipeNative.PIPE_READMODE_BYTE | PipeNative.PIPE_WAIT | PipeNative.PIPE_REJECT_REMOTE_CLIENTS;

    /// <summary><c>CreateNamedPipe</c> open mode: duplex, overlapped, and only if the name is not in use.</summary>
    internal const uint OpenMode = PipeNative.PIPE_ACCESS_DUPLEX | PipeNative.FILE_FLAG_OVERLAPPED | PipeNative.FILE_FLAG_FIRST_PIPE_INSTANCE;

    private readonly PipeServerOptions _opts;
    private readonly IConsoleSessionSource _console;
    private readonly IPipePeerInspector _peers;
    private readonly IClientImageCheck _images;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    private readonly IAuditLog _audit;
    private readonly SecurityIdentifier _owner;
    private readonly SecurityIdentifier _service;
    // Set when no safe pipe owner exists (ChooseOwner refused); the pipe is then never created.
    private readonly string? _ownerProblem;
    private readonly object _gate = new();
    private CancellationTokenSource? _generation;
    // The console the current generation's ACL was built for; meaningful only when _builtKnown.
    private ConsoleSession? _builtFor;
    private bool _builtKnown;

    public PipeServer(PipeServerOptions opts, IConsoleSessionSource console, IPipePeerInspector peers, IClientImageCheck images,
        TimeProvider time, ILogger log, IAuditLog audit)
    {
        _opts = opts ?? throw new ArgumentNullException(nameof(opts));
        _console = console ?? throw new ArgumentNullException(nameof(console));
        _peers = peers ?? throw new ArgumentNullException(nameof(peers));
        _images = images ?? throw new ArgumentNullException(nameof(images));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _audit = audit ?? throw new ArgumentNullException(nameof(audit));
        using var self = WindowsIdentity.GetCurrent();
        var user = self.User ?? throw new InvalidOperationException("process token has no user SID");
        try
        {
            _owner = ChooseOwner(user, self.Groups, Shadow.Pipe.ServiceSid.For(InstalledServiceCheck.DefaultServiceName));
        }
        catch (InvalidOperationException e)
        {
            // Not thrown here: the rest of the service (the Pi link) keeps running; RunAsync
            // reports it and never creates the pipe.
            _ownerProblem = e.Message;
            _owner = user;
        }
        _service = opts.ServiceSid ?? _owner;
    }

    /// <summary>
    /// The pipe's owner (and, unless <see cref="PipeServerOptions.ServiceSid"/> is set, the SID
    /// granted full access): the per-service SID when the process token carries it, else the
    /// token's user. The installed service runs as <c>NT AUTHORITY\LocalService</c> with a
    /// restricted service SID (docs/13 §8.2), so its token user is LocalService, shared by many
    /// other services; the service SID <c>NT SERVICE\ShadowAgent</c> is a token group with
    /// <c>SE_GROUP_OWNER</c> (SERVICE_SID_INFO), so it can own the pipe, and the tray accepts no
    /// other owner (<see cref="InstalledServiceCheck"/>, §8.4). Started by hand or in tests the
    /// token has no such group and the user is used, as before. A shared service account
    /// (LocalService, NetworkService, LocalSystem) without the service SID is refused: as owner
    /// and full-access SID it would let every other service of that account open or add
    /// instances of the pipe (e.g. <c>sc sidtype ShadowAgent none</c> set by hand).
    /// </summary>
    /// <exception cref="InvalidOperationException">The user is a shared service account and the token has no service SID (the constructor keeps it and <see cref="RunAsync"/> throws it, so the pipe is never created while the rest of the service runs).</exception>
    internal static SecurityIdentifier ChooseOwner(SecurityIdentifier user, IEnumerable<IdentityReference>? groups, SecurityIdentifier serviceSid)
    {
        ArgumentNullException.ThrowIfNull(user);
        ArgumentNullException.ThrowIfNull(serviceSid);
        if (user == serviceSid) return user;
        if (groups is not null && groups.Any(g => g is SecurityIdentifier sid && sid == serviceSid)) return serviceSid;
        if (user.IsWellKnown(WellKnownSidType.LocalServiceSid) || user.IsWellKnown(WellKnownSidType.NetworkServiceSid) ||
            user.IsWellKnown(WellKnownSidType.LocalSystemSid))
            throw new InvalidOperationException(
                $"running as the shared account {user.Value} without the service SID {serviceSid.Value} in the token " +
                "(sc sidtype ShadowAgent restricted missing?); the pipe is not created");
        return user;
    }

    /// <summary>Raised after the pipe was (re)created, with the console session its ACL admits (null: none). For tests and diagnostics.</summary>
    public event Action<ConsoleSession?>? Listening;

    /// <summary>
    /// The console user may have changed (session-change event, T14.4): look now instead of at
    /// the next poll. Only if it did change (another user, another session, nobody) is the
    /// current connection closed and the pipe created again with the new ACL; a lock, unlock or
    /// remote connect that leaves the console user as it was changes nothing. Thread-safe.
    /// </summary>
    public void NotifyConsoleChanged()
    {
        var now = CurrentConsole();
        CancellationTokenSource? current;
        lock (_gate)
        {
            current = _generation;
            // Not known yet: the generation is reading the console right now; recreating is the safe answer.
            if (_builtKnown && Equals(_builtFor, now)) return;
        }
        // Outside the lock: Cancel runs the server's continuations inline.
        try { current?.Cancel(); }
        catch (ObjectDisposedException) { } // that generation just ended; the next one reads the console afresh

    }

    /// <summary>
    /// Serves until <paramref name="stop"/>. <paramref name="handler"/> gets each verified
    /// connection and runs until it returns or its token is cancelled (stop or console change);
    /// it must not dispose the stream.
    /// </summary>
    public async Task RunAsync(Func<PipeConnection, CancellationToken, Task> handler, CancellationToken stop)
    {
        ArgumentNullException.ThrowIfNull(handler);
        if (_ownerProblem is not null) throw new InvalidOperationException(_ownerProblem);
        while (!stop.IsCancellationRequested)
        {
            using var generation = CancellationTokenSource.CreateLinkedTokenSource(stop);
            // Published before the console is read: a notification before this point is
            // answered by that read, one after it cancels this generation.
            lock (_gate)
            {
                _generation = generation;
                _builtKnown = false;
            }
            bool failed;
            try
            {
                var console = CurrentConsole();
                lock (_gate)
                {
                    _builtFor = console;
                    _builtKnown = true;
                }
                failed = !await RunGenerationAsync(console, handler, generation).ConfigureAwait(false);
            }
            finally
            {
                lock (_gate)
                {
                    _generation = null;
                    _builtKnown = false;
                }
            }
            if (failed && !stop.IsCancellationRequested)
            {
                try { await Task.Delay(_opts.CreateRetry, _time, stop).ConfigureAwait(false); }
                catch (OperationCanceledException) { }
            }
        }
    }

    /// <summary>
    /// One pipe for one console user: create, serve, close. False when the pipe could not be
    /// created or failed (the caller waits <see cref="PipeServerOptions.CreateRetry"/>); true
    /// when it ended by stop or console change (recreated at once).
    /// </summary>
    private async Task<bool> RunGenerationAsync(ConsoleSession? console, Func<PipeConnection, CancellationToken, Task> handler, CancellationTokenSource generation)
    {
        NamedPipeServerStream pipe;
        try
        {
            pipe = Create(console);
        }
        catch (Win32Exception e)
        {
            _log.LogError("pipe {Pipe} could not be created ({Error}); trying again in {Seconds} s",
                _opts.PipeName, e.NativeErrorCode is PipeNative.ERROR_ACCESS_DENIED or PipeNative.ERROR_PIPE_BUSY ? $"the name is in use by another process: {e.Message}" : e.Message,
                _opts.CreateRetry.TotalSeconds);
            return false;
        }
        using (pipe)
        {
            _log.LogInformation("pipe {Pipe} listening for {Console}", _opts.PipeName, console?.ToString() ?? "nobody (no console user)");
            Listening?.Invoke(console);
            var watch = WatchConsoleAsync(console, generation);
            try
            {
                return await ServeAsync(pipe, console, handler, generation.Token).ConfigureAwait(false);
            }
            finally
            {
                generation.Cancel();
                await watch.ConfigureAwait(false);
            }
        }
    }

    private ConsoleSession? CurrentConsole()
    {
        try
        {
            return _console.GetActive();
        }
        catch (Exception e)
        {
            _log.LogWarning("console session not readable ({Error}); only the service may open the pipe", AgentLink.Describe(e));
            return null;
        }
    }

    private NamedPipeServerStream Create(ConsoleSession? console)
    {
        var security = PipeAcl.Build(_owner, _service, console?.UserSid);
        var handle = PipeNative.CreatePipe(_opts.PipeName, OpenMode, PipeMode, _opts.BufferBytes, security.GetSecurityDescriptorBinaryForm());
        try
        {
            return new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, handle);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    /// <summary>Cancels <paramref name="generation"/> once the console session differs from <paramref name="built"/>.</summary>
    private async Task WatchConsoleAsync(ConsoleSession? built, CancellationTokenSource generation)
    {
        try
        {
            while (true)
            {
                await Task.Delay(_opts.ConsolePoll, _time, generation.Token).ConfigureAwait(false);
                var now = CurrentConsole();
                if (Equals(now, built)) continue;
                _log.LogInformation("console changed ({Old} -> {New}); recreating the pipe", built?.ToString() ?? "none", now?.ToString() ?? "none");
                generation.Cancel();
                return;
            }
        }
        catch (OperationCanceledException)
        {
        }
    }

    /// <summary>Accepts clients one after the other on <paramref name="pipe"/>. False when the instance failed and must be recreated after a pause.</summary>
    private async Task<bool> ServeAsync(NamedPipeServerStream pipe, ConsoleSession? console, Func<PipeConnection, CancellationToken, Task> handler, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await pipe.WaitForConnectionAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return true;
            }
            catch (IOException e)
            {
                // A client that connected and left before the wait completed (ERROR_NO_DATA).
                _log.LogInformation("pipe client left before it was served ({Error})", AgentLink.Describe(e));
                if (!TryDisconnect(pipe)) return false;
                continue;
            }

            try
            {
                PipeClientInfo? client = null;
                string? why;
                try
                {
                    client = _peers.Inspect(pipe);
                    why = PipeClientVerifier.Verify(client, console, _images);
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    // Fail closed, and still as a refusal (log + audit), not as a handler error.
                    why = $"client check failed ({AgentLink.Describe(e)})";
                }
                if (why is not null)
                {
                    var who = client?.ToString() ?? "client not inspected";
                    _log.LogWarning("pipe client refused: {Reason} ({Client})", why, who);
                    _audit.Write(AuditEvent.PipeClientRefused, $"Pipe client refused: {why} ({who}).");
                }
                else
                {
                    _log.LogInformation("tray attached ({Client})", client);
                    await handler(new PipeConnection(pipe, client!, console!), ct).ConfigureAwait(false);
                    _log.LogInformation("tray detached");
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                _log.LogInformation("tray connection closed (service stopping or console changed)");
            }
            catch (IOException e)
            {
                _log.LogInformation("tray connection ended ({Error})", AgentLink.Describe(e));
            }
            catch (Exception e)
            {
                _log.LogError("pipe handler failed ({Error}); connection closed", AgentLink.Describe(e));
            }
            if (!TryDisconnect(pipe)) return false;
        }
        return true;
    }

    /// <summary>DisconnectNamedPipe: drops the client (whatever it still has buffered) and makes the instance reusable.</summary>
    private bool TryDisconnect(NamedPipeServerStream pipe)
    {
        try
        {
            pipe.Disconnect();
            return true;
        }
        catch (InvalidOperationException)
        {
            return true; // never connected or already disconnected
        }
        catch (IOException e)
        {
            _log.LogWarning("pipe instance could not be reset ({Error}); recreating it", AgentLink.Describe(e));
            return false;
        }
    }
}
