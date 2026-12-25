using System.ComponentModel;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using Shadow.Pipe;
using ShadowAgent;
using Xunit.Abstractions;

namespace ShadowAgent.Tests;

/// <summary>Console session that a test sets.</summary>
internal sealed class FakeConsole(ConsoleSession? session) : IConsoleSessionSource
{
    private volatile ConsoleSession? _session = session;
    public ConsoleSession? Session { get => _session; set => _session = value; }
    public ConsoleSession? GetActive() => _session;
}

/// <summary>The real inspector, with single fields replaced (a client "in another session" without a second session).</summary>
internal sealed class BentInspector(Func<PipeClientInfo, PipeClientInfo> bend) : IPipePeerInspector
{
    private readonly PipePeerInspector _real = new();
    public PipeClientInfo? Last { get; private set; }
    public PipeClientInfo Inspect(NamedPipeServerStream pipe) => Last = bend(_real.Inspect(pipe));
}

internal sealed class FakeImageCheck(bool ok) : IClientImageCheck
{
    public List<int> Checked { get; } = [];
    public ImageCheckResult Check(int processId)
    {
        lock (Checked) Checked.Add(processId);
        return new(ok, ok ? "fake ok" : "fake: not the tray");
    }
}

internal sealed class FakeServerCheck(string? answer) : IPipeServerCheck
{
    public (int Pid, SecurityIdentifier? Owner)? Seen { get; private set; }
    public string? Check(int serverProcessId, SecurityIdentifier? pipeOwner)
    {
        Seen = (serverProcessId, pipeOwner);
        return answer;
    }
}

/// <summary>
/// docs/13 §3.1 / §8.4 (T14.5) on real named pipes in this process: ACL content, remote
/// clients, the client check (user, session, image), the server check, console changes. The
/// "service" SID is SYSTEM in these tests, so the test user gets in only through the
/// console-user entry, exactly as the tray will.
/// </summary>
public sealed class PipeSecurityTests(ITestOutputHelper output) : IAsyncDisposable
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier System = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly int MySession = PipeNative.SessionOfProcess(Environment.ProcessId)!.Value;
    private static readonly TimeSpan Short = TimeSpan.FromSeconds(2);

    private readonly string _name = "ShadowAssistant.Test." + Guid.NewGuid().ToString("N");
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly List<ConsoleSession?> _listening = [];
    private readonly List<PipeConnection> _handled = [];
    private Task? _run;

    private static ConsoleSession MyConsole => new(MySession, Me);

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(10));
    }

    private PipeServer Start(IConsoleSessionSource console, IClientImageCheck images, IPipePeerInspector? peers = null,
        TimeSpan? poll = null, Func<PipeConnection, CancellationToken, Task>? handler = null)
    {
        var server = new PipeServer(
            new PipeServerOptions { PipeName = _name, ServiceSid = System, ConsolePoll = poll ?? TimeSpan.FromMinutes(10), CreateRetry = TimeSpan.FromMilliseconds(100) },
            console, peers ?? new PipePeerInspector(), images, TimeProvider.System, _log, _audit);
        server.Listening += c => { lock (_listening) _listening.Add(c); };
        handler ??= async (conn, ct) =>
        {
            lock (_handled) _handled.Add(conn);
            await conn.Stream.WriteAsync(new byte[] { 42 }, ct);
            await conn.Stream.FlushAsync(ct);
            // Hold the connection until the client leaves or the server cancels.
            var buffer = new byte[1];
            while (await conn.Stream.ReadAsync(buffer, ct) > 0) { }
        };
        _run = server.RunAsync(handler, _stop.Token);
        return server;
    }

    private int ListeningCount { get { lock (_listening) return _listening.Count; } }

    private Task<NamedPipeClientStream> Connect(IPipeServerCheck? check = null, TimeSpan? timeout = null) =>
        PipeClient.ConnectAsync(check ?? new FakeServerCheck(null), timeout ?? Short, default, _name);

    /// <summary>
    /// Connects and reports whether the server closed the connection without serving it. The
    /// server may refuse and disconnect before the client has read the server's process id
    /// (ERROR_PIPE_NOT_CONNECTED, 233, inside <see cref="PipeClient.ConnectAsync"/>): that is the
    /// same refusal, seen earlier.
    /// </summary>
    private async Task<bool> RefusedByServer()
    {
        try
        {
            await using var client = await Connect();
            return await FirstByte(client) == -1;
        }
        catch (PipeServerRejectedException e) when (e.Reason.Contains("error 233"))
        {
            return true;
        }
    }

    /// <summary>What the client reads first: 42 from an accepted connection's handler, -1 when the server closed it.</summary>
    private static async Task<int> FirstByte(Stream s)
    {
        var buffer = new byte[1];
        try
        {
            var n = await s.ReadAsync(buffer).AsTask().WaitAsync(TimeSpan.FromSeconds(30));
            return n == 0 ? -1 : buffer[0];
        }
        catch (IOException)
        {
            return -1;
        }
    }

    // ------------------------------------------------------------------ ACL

    [Fact]
    public void Owner_is_the_service_sid_when_the_token_carries_it_else_the_token_user()
    {
        var service = ServiceSid.For(InstalledServiceCheck.DefaultServiceName);
        var localService = new SecurityIdentifier(WellKnownSidType.LocalServiceSid, null);
        var users = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
        // Installed: LocalService with the restricted service SID as a token group (docs/13 §8.2).
        Assert.Equal(service, PipeServer.ChooseOwner(localService, [users, service], service));
        // Virtual account: the service SID is the token user.
        Assert.Equal(service, PipeServer.ChooseOwner(service, [users], service));
        // Started by hand or in tests: no service SID, the token user as before.
        Assert.Equal(Me, PipeServer.ChooseOwner(Me, [users], service));
        // A shared service account without the service SID (sidtype none): refused, never the owner.
        foreach (var shared in new[] { WellKnownSidType.LocalServiceSid, WellKnownSidType.NetworkServiceSid, WellKnownSidType.LocalSystemSid })
            Assert.Throws<InvalidOperationException>(() => PipeServer.ChooseOwner(new SecurityIdentifier(shared, null), [users], service));
        Assert.Throws<InvalidOperationException>(() => PipeServer.ChooseOwner(localService, null, service));
    }

    [Fact]
    public void Acl_holds_exactly_deny_network_service_and_console_user()
    {
        var acl = PipeAcl.Build(Me, System, Me == System ? null : Me);
        Assert.Equal(
            [
                new PipeAclEntry(PipeAcl.Network.Value, AccessControlType.Deny, PipeAccessRights.FullControl),
                new PipeAclEntry(System.Value, AccessControlType.Allow, PipeAccessRights.FullControl),
                new PipeAclEntry(Me.Value, AccessControlType.Allow, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize),
            ],
            PipeAcl.Entries(acl));
        Assert.True(acl.AreAccessRulesProtected);
        Assert.Equal(Me, acl.GetOwner(typeof(SecurityIdentifier)));
        // The console user can never add a server instance to the pipe.
        Assert.False(PipeAcl.ConsoleUserRights.HasFlag(PipeAccessRights.CreateNewInstance));
    }

    [Fact]
    public void Acl_with_the_service_as_console_user_keeps_the_deny_first_and_adds_no_other_sid()
    {
        var entries = PipeAcl.Entries(PipeAcl.Build(Me, System, System));
        Assert.Equal(new PipeAclEntry(PipeAcl.Network.Value, AccessControlType.Deny, PipeAccessRights.FullControl), entries[0]);
        Assert.All(entries.Skip(1), e => Assert.Equal(System.Value, e.Sid));
    }

    [Fact]
    public void Acl_without_console_user_admits_only_the_service()
    {
        var entries = PipeAcl.Entries(PipeAcl.Build(Me, System, null));
        Assert.Equal(
            [
                new PipeAclEntry(PipeAcl.Network.Value, AccessControlType.Deny, PipeAccessRights.FullControl),
                new PipeAclEntry(System.Value, AccessControlType.Allow, PipeAccessRights.FullControl),
            ],
            entries);
    }

    [Fact]
    public async Task Live_pipe_has_exactly_the_built_acl_and_no_broad_entry()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true));
        await using var client = await Connect();
        Assert.Equal(42, await FirstByte(client));
        var live = client.GetAccessControl();
        Assert.Equal(PipeAcl.Entries(PipeAcl.Build(Me, System, Me)), PipeAcl.Entries(live));
        Assert.Equal(Me, live.GetOwner(typeof(SecurityIdentifier)));
        var broad = new[]
        {
            WellKnownSidType.WorldSid, WellKnownSidType.BuiltinUsersSid, WellKnownSidType.AuthenticatedUserSid,
            WellKnownSidType.AnonymousSid, WellKnownSidType.BuiltinAdministratorsSid, WellKnownSidType.InteractiveSid,
        }.Select(t => new SecurityIdentifier(t, null).Value);
        Assert.DoesNotContain(PipeAcl.Entries(live), e => broad.Contains(e.Sid));
    }

    // ------------------------------------------------------------------ remote clients

    [Fact]
    public void Pipe_is_created_rejecting_remote_clients_and_only_as_first_instance()
    {
        Assert.Equal(PipeNative.PIPE_REJECT_REMOTE_CLIENTS, PipeServer.PipeMode & PipeNative.PIPE_REJECT_REMOTE_CLIENTS);
        Assert.Equal(PipeNative.FILE_FLAG_FIRST_PIPE_INSTANCE, PipeServer.OpenMode & PipeNative.FILE_FLAG_FIRST_PIPE_INSTANCE);
    }

    /// <summary>
    /// The flag itself, without the ACL's help: two pipes with an ACL that lets the test user in from anywhere, one
    /// with <c>PIPE_REJECT_REMOTE_CLIENTS</c>, reached through <c>\\&lt;this machine&gt;\pipe\…</c>,
    /// which goes through the SMB server and so arrives as a remote client. Without the Server
    /// service the control pipe is unreachable too: then the test is reported as skipped.
    /// </summary>
    [RemotePipeFact]
    public async Task Remote_client_is_refused_by_the_pipe_mode()
    {
        var sd = RemotePipeFactAttribute.OnlyMe();
        var control = _name + ".control";
        using var controlPipe = new NamedPipeServerStream(PipeDirection.InOut, true, false,
            PipeNative.CreatePipe(control, PipeServer.OpenMode, PipeServer.PipeMode & ~PipeNative.PIPE_REJECT_REMOTE_CLIENTS, 4096, sd));
        using var guarded = new NamedPipeServerStream(PipeDirection.InOut, true, false,
            PipeNative.CreatePipe(_name, PipeServer.OpenMode, PipeServer.PipeMode, 4096, sd));
        _ = controlPipe.WaitForConnectionAsync();
        _ = guarded.WaitForConnectionAsync();

        var host = Environment.MachineName;
        // The control must get through, or the refusal below would prove nothing.
        using (var c = new NamedPipeClientStream(host, control, PipeDirection.InOut)) await c.ConnectAsync(3000);
        using var remote = new NamedPipeClientStream(host, _name, PipeDirection.InOut);
        var refused = await Record.ExceptionAsync(() => remote.ConnectAsync(3000));
        Assert.True(refused is UnauthorizedAccessException or IOException or TimeoutException, $"remote client was not refused: {refused}");
        Assert.False(guarded.IsConnected);
    }

    /// <summary>A Fact skipped (with the reason) when <c>\\&lt;this machine&gt;\pipe\</c> cannot be reached at all.</summary>
    public sealed class RemotePipeFactAttribute : FactAttribute
    {
        public RemotePipeFactAttribute()
        {
            if (Unreachable() is { } why) Skip = why;
        }

        /// <summary>A descriptor admitting only the test user (whose SMB loopback logon carries the same SID); no NETWORK deny.</summary>
        internal static byte[] OnlyMe()
        {
            var open = new PipeSecurity();
            open.AddAccessRule(new PipeAccessRule(Me, PipeAccessRights.FullControl, AccessControlType.Allow));
            return open.GetSecurityDescriptorBinaryForm();
        }

        private static string? Unreachable()
        {
            var name = "ShadowAssistant.Test.Probe." + Guid.NewGuid().ToString("N");
            try
            {
                using var server = new NamedPipeServerStream(PipeDirection.InOut, true, false,
                    PipeNative.CreatePipe(name, PipeServer.OpenMode, PipeServer.PipeMode & ~PipeNative.PIPE_REJECT_REMOTE_CLIENTS, 4096, OnlyMe()));
                _ = server.WaitForConnectionAsync();
                using var client = new NamedPipeClientStream(Environment.MachineName, name, PipeDirection.InOut);
                client.Connect(3000);
                return null;
            }
            catch (Exception e)
            {
                return $"pipes of this machine are not reachable through the SMB server ({e.GetType().Name}: {e.Message})";
            }
        }
    }

    // ------------------------------------------------------------------ client check

    [Fact]
    public async Task Installed_tray_image_in_the_console_session_is_accepted()
    {
        // The client is this process, so "the installed tray" is this process's image.
        var images = new InstalledTrayImageCheck(() => [Environment.ProcessPath!]);
        Start(new FakeConsole(MyConsole), images);
        await using var client = await Connect();
        Assert.Equal(42, await FirstByte(client));
        PipeConnection conn;
        lock (_handled) conn = Assert.Single(_handled);
        Assert.Equal(Environment.ProcessId, conn.Client.ProcessId);
        Assert.Equal(Me, conn.Client.TokenUser);
        Assert.Equal(MySession, conn.Client.TokenSessionId);
        Assert.Equal(MySession, conn.Client.PipeSessionId);
        Assert.Empty(_audit.Entries);
    }

    [Fact]
    public async Task Wrong_process_image_is_refused_closed_and_audited()
    {
        var other = Path.Combine(Environment.SystemDirectory, "notepad.exe");
        if (!File.Exists(other)) other = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        Start(new FakeConsole(MyConsole), new InstalledTrayImageCheck(() => [other]));
        Assert.True(await RefusedByServer(), "client was served");
        lock (_handled) Assert.Empty(_handled);
        var entry = Assert.Single(_audit.Entries);
        Assert.Equal(AuditEvent.PipeClientRefused, entry.Kind);
        Assert.Contains("not an installed tray", entry.Message);
        Assert.Contains(_log.Lines, l => l.Contains("pipe client refused") && l.Contains("not an installed tray"));
    }

    [Fact]
    public async Task Client_in_another_session_is_refused()
    {
        var images = new FakeImageCheck(true);
        Start(new FakeConsole(MyConsole), images, new BentInspector(i => i with { PipeSessionId = MySession + 1, TokenSessionId = MySession + 1 }));
        Assert.True(await RefusedByServer(), "client was served");
        lock (_handled) Assert.Empty(_handled);
        Assert.Contains("not the console session", Assert.Single(_audit.Entries).Message);
        // Refused before the image was even looked at.
        lock (images.Checked) Assert.Empty(images.Checked);
    }

    [Fact]
    public async Task Pipe_session_alone_differing_is_refused()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true), new BentInspector(i => i with { PipeSessionId = MySession + 1 }));
        Assert.True(await RefusedByServer(), "client was served");
        Assert.Contains("pipe session", Assert.Single(_audit.Entries).Message);
    }

    [Fact]
    public async Task Client_of_another_user_is_refused()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true), new BentInspector(i => i with { TokenUser = System }));
        Assert.True(await RefusedByServer(), "client was served");
        Assert.Contains("is not the console user", Assert.Single(_audit.Entries).Message);
    }

    [Fact]
    public async Task User_who_is_not_at_the_console_cannot_open_the_pipe()
    {
        // The console user is someone else: the ACL has no entry for the test user at all.
        Start(new FakeConsole(new ConsoleSession(MySession, new SecurityIdentifier(WellKnownSidType.LocalServiceSid, null))), new FakeImageCheck(true));
        await Wait.UntilAsync(() => ListeningCount == 1, "pipe created");
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => Connect());
    }

    [Fact]
    public async Task Nobody_at_the_console_means_nobody_but_the_service_can_open_the_pipe()
    {
        Start(new FakeConsole(null), new FakeImageCheck(true));
        await Wait.UntilAsync(() => ListeningCount == 1, "pipe created");
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => Connect());
    }

    [Fact]
    public async Task A_second_client_is_refused_while_one_is_attached()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true));
        await using var first = await Connect();
        Assert.Equal(42, await FirstByte(first));
        await Assert.ThrowsAsync<TimeoutException>(() => Connect(timeout: TimeSpan.FromMilliseconds(500)));
        // After the first leaves, the same instance takes the next client.
        await first.DisposeAsync();
        await using var next = await Connect();
        Assert.Equal(42, await FirstByte(next));
    }

    // ------------------------------------------------------------------ console changes

    [Fact]
    public async Task Console_change_closes_the_connection_and_rebuilds_the_acl()
    {
        var console = new FakeConsole(MyConsole);
        var server = Start(console, new FakeImageCheck(true));
        await using (var client = await Connect())
        {
            Assert.Equal(42, await FirstByte(client));
            console.Session = null; // sign-out
            server.NotifyConsoleChanged();
            Assert.Equal(-1, await FirstByte(client));
        }
        await Wait.UntilAsync(() => ListeningCount == 2, "pipe recreated");
        lock (_listening) Assert.Null(_listening[1]);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => Connect());

        console.Session = MyConsole; // signs in again
        server.NotifyConsoleChanged();
        await Wait.UntilAsync(() => ListeningCount == 3, "pipe recreated for the user");
        await using var again = await Connect();
        Assert.Equal(42, await FirstByte(again));
    }

    [Fact]
    public async Task Console_change_is_found_by_polling_without_a_notification()
    {
        var console = new FakeConsole(MyConsole);
        Start(console, new FakeImageCheck(true), poll: TimeSpan.FromMilliseconds(50));
        await using var client = await Connect();
        Assert.Equal(42, await FirstByte(client));
        console.Session = new ConsoleSession(MySession + 1, Me); // user switch to another session
        Assert.Equal(-1, await FirstByte(client));
        await Wait.UntilAsync(() => ListeningCount == 2, "pipe recreated");
    }

    [Fact]
    public async Task Same_console_user_after_a_notification_keeps_working()
    {
        // A lock, unlock or remote connect raises a session event but leaves the console user as it was.
        var server = Start(new FakeConsole(MyConsole), new FakeImageCheck(true));
        await using var client = await Connect();
        Assert.Equal(42, await FirstByte(client));
        server.NotifyConsoleChanged();
        await Task.Delay(200);
        Assert.Equal(1, ListeningCount);
        // Still attached: a write goes through and nothing closed the pipe.
        await client.WriteAsync(new byte[] { 1 });
        await client.FlushAsync();
        Assert.True(client.IsConnected);
        lock (_handled) Assert.Single(_handled);
    }

    [Fact]
    public async Task A_failing_client_inspection_is_a_refusal_with_an_audit_entry()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true), new BentInspector(_ => throw new InvalidOperationException("pipe broken")));
        Assert.True(await RefusedByServer(), "client was served");
        lock (_handled) Assert.Empty(_handled);
        var entry = Assert.Single(_audit.Entries);
        Assert.Equal(AuditEvent.PipeClientRefused, entry.Kind);
        Assert.Contains("client check failed", entry.Message);
    }

    [Fact]
    public async Task Name_taken_by_another_process_is_not_joined_and_is_retried()
    {
        // A squatter created the name first: FILE_FLAG_FIRST_PIPE_INSTANCE makes the service's
        // creation fail instead of adding an instance to the squatter's pipe.
        var squatter = new NamedPipeServerStream(_name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("could not be created")), "creation refused");
        Assert.Contains(_log.Lines, l => l.Contains("name is in use"));
        Assert.Equal(0, ListeningCount);
        await squatter.DisposeAsync();
        await Wait.UntilAsync(() => ListeningCount == 1, "pipe created after the squatter left");
    }

    // ------------------------------------------------------------------ server check (tray side)

    [Fact]
    public async Task Client_gets_the_server_process_and_owner_and_refuses_a_failed_check()
    {
        Start(new FakeConsole(MyConsole), new FakeImageCheck(true));
        var check = new FakeServerCheck("not the service");
        var e = await Assert.ThrowsAsync<PipeServerRejectedException>(() => Connect(check));
        Assert.Equal("not the service", e.Reason);
        Assert.Equal(Environment.ProcessId, check.Seen!.Value.Pid);
        Assert.Equal(Me, check.Seen!.Value.Owner);
        // The client closed without writing: the next client gets the instance.
        await using var next = await Connect();
        Assert.Equal(42, await FirstByte(next));
    }

    [Fact]
    public async Task Installed_service_check_refuses_a_user_process_holding_the_name()
    {
        // A user process that grabbed the name: its pipe is owned by the user, not NT SERVICE\ShadowAgent.
        using var squatter = new NamedPipeServerStream(_name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        _ = squatter.WaitForConnectionAsync();
        var e = await Assert.ThrowsAsync<PipeServerRejectedException>(() => Connect(new InstalledServiceCheck()));
        Assert.Contains("is not the ShadowAgent service", e.Reason);
    }

    [Fact]
    public void Installed_service_check_needs_the_right_owner_and_the_running_service()
    {
        var name = "ShadowAgentTestMissing" + Guid.NewGuid().ToString("N")[..8];
        var check = new InstalledServiceCheck(name);
        Assert.Equal("pipe owner not readable", check.Check(1234, null));
        Assert.Contains("is not the", check.Check(1234, Me));
        Assert.Equal($"service {name} is not installed", check.Check(1234, ServiceSid.For(name)));
    }

    [Fact]
    public void Installed_service_check_refuses_the_right_owner_with_another_server_process()
    {
        // EventLog always runs; its service SID as owner passes the owner test, so only the PID can refuse.
        var check = new InstalledServiceCheck("EventLog");
        var reason = check.Check(int.MaxValue - 3, ServiceSid.For("EventLog"));
        Assert.NotNull(reason);
        Assert.Contains("pipe server is process", reason);
    }

    [Fact]
    public void Service_sid_is_what_windows_computes()
    {
        // TrustedInstaller's service SID is fixed and documented.
        Assert.Equal("S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", ServiceSid.For("TrustedInstaller").Value);
        Assert.Equal(ServiceSid.For("ShadowAgent"), ServiceSid.For("shadowagent"));
    }

    // ------------------------------------------------------------------ pieces

    [Fact]
    public void Process_image_is_found_without_a_process_handle_too()
    {
        var withHandle = PipeNative.ProcessImageNtPath(Environment.ProcessId);
        var without = PipeNative.ProcessImageNtPathWithoutHandle(Environment.ProcessId);
        Assert.NotNull(withHandle);
        Assert.Equal(withHandle, without, ignoreCase: true);
        Assert.StartsWith(@"\Device\", without);
        Assert.Equal(PipeNative.ToNtPath(Environment.ProcessPath!), without, ignoreCase: true);
        Assert.Null(PipeNative.ProcessImageNtPathWithoutHandle(int.MaxValue - 3));
    }

    [Fact]
    public void Nt_path_translates_only_the_drive_letter()
    {
        var nt = PipeNative.ToNtPath(@"C:\Windows\System32\cmd.exe");
        Assert.NotNull(nt);
        Assert.Matches(@"^\\Device\\[^\\]+\\Windows\\System32\\cmd\.exe$", nt);
        Assert.Null(PipeNative.ToNtPath(@"\\server\share\ShadowTray.exe"));
        // A relative path is resolved against the current directory, never matched as given.
        Assert.Equal(PipeNative.ToNtPath(Path.GetFullPath("ShadowTray.exe")), PipeNative.ToNtPath("ShadowTray.exe"));
    }

    /// <summary>
    /// Review finding (T14.5 round 1): the check compares the recorded path as a string and never
    /// reopens it. A path through a user's junction that opens the installed file today is still
    /// not an installed path: refused. A copy elsewhere is refused too; the installed path in
    /// another case is accepted.
    /// </summary>
    [Fact]
    public void Image_check_compares_recorded_paths_not_what_they_open_now()
    {
        var root = Path.Combine(Path.GetTempPath(), "shadow-tray-junction-" + Guid.NewGuid().ToString("N"));
        var installed = Path.Combine(root, "installed");
        var junction = Path.Combine(root, "j");
        var copy = Path.Combine(root, "copy");
        try
        {
            Directory.CreateDirectory(installed);
            Directory.CreateDirectory(copy);
            File.WriteAllBytes(Path.Combine(installed, "ShadowTray.exe"), [1, 2, 3]);
            File.WriteAllBytes(Path.Combine(copy, "ShadowTray.exe"), [1, 2, 3]);
            MakeJunction(junction, installed);
            Assert.True(File.Exists(Path.Combine(junction, "ShadowTray.exe")), "setup: the junction does not open the installed file");

            string? recorded = null;
            var check = new InstalledTrayImageCheck(() => [Path.Combine(installed, "ShadowTray.exe")], _ => recorded);

            recorded = PipeNative.ToNtPath(Path.Combine(junction, "ShadowTray.exe"));
            Assert.False(check.Check(1).Ok);
            recorded = PipeNative.ToNtPath(Path.Combine(copy, "ShadowTray.exe"));
            Assert.False(check.Check(1).Ok);
            recorded = null;
            Assert.Contains("not readable", check.Check(1).Detail);
            recorded = PipeNative.ToNtPath(Path.Combine(installed, "ShadowTray.exe"))!.ToUpperInvariant();
            Assert.True(check.Check(1).Ok);
        }
        finally
        {
            if (Directory.Exists(junction)) Directory.Delete(junction); // removes the link only
            Directory.Delete(root, recursive: true);
        }
    }

    private static void MakeJunction(string link, string target)
    {
        var psi = new global::System.Diagnostics.ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var a in new[] { "/d", "/c", "mklink", "/J", link, target }) psi.ArgumentList.Add(a);
        using var p = global::System.Diagnostics.Process.Start(psi)!;
        var text = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
        p.WaitForExit(10_000);
        Assert.True(p.ExitCode == 0, $"mklink /J failed: {text}");
    }

    [Fact]
    public void Installed_trays_are_the_current_one_and_every_kept_release()
    {
        var root = Path.Combine(Path.GetTempPath(), "shadow-tray-test-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "current"));
            Directory.CreateDirectory(Path.Combine(root, "releases", "0.2.56"));
            Directory.CreateDirectory(Path.Combine(root, "releases", "0.2.57"));
            var trays = InstalledTrayImageCheck.InstalledTrays(Path.Combine(root, "current") + Path.DirectorySeparatorChar).ToList();
            Assert.Equal(
                [
                    Path.Combine(root, "current", "ShadowTray.exe"),
                    Path.Combine(root, "releases", "0.2.56", "ShadowTray.exe"),
                    Path.Combine(root, "releases", "0.2.57", "ShadowTray.exe"),
                ],
                trays.Order(StringComparer.OrdinalIgnoreCase));
            // Not an installation (a build folder): only the tray next to the service.
            Assert.Equal([Path.Combine(root, "releases", "0.2.57", "ShadowTray.exe")],
                InstalledTrayImageCheck.InstalledTrays(Path.Combine(root, "releases", "0.2.57")));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void Verifier_refuses_every_mismatch_in_order()
    {
        var ok = new PipeClientInfo(Environment.ProcessId, MySession, Me, MySession);
        var yes = new FakeImageCheck(true);
        Assert.Null(PipeClientVerifier.Verify(ok, MyConsole, yes));
        Assert.Equal("no user at the console", PipeClientVerifier.Verify(ok, null, yes));
        Assert.Equal("client token not readable", PipeClientVerifier.Verify(ok with { TokenUser = null }, MyConsole, yes));
        Assert.Equal("client token not readable", PipeClientVerifier.Verify(ok with { TokenSessionId = null }, MyConsole, yes));
        Assert.Contains("is not the console user", PipeClientVerifier.Verify(ok with { TokenUser = System }, MyConsole, yes));
        Assert.Contains("token session", PipeClientVerifier.Verify(ok with { TokenSessionId = MySession + 1 }, MyConsole, yes));
        Assert.Contains("pipe session ?", PipeClientVerifier.Verify(ok with { PipeSessionId = null }, MyConsole, yes));
        Assert.Equal("client process id not readable", PipeClientVerifier.Verify(ok with { ProcessId = null }, MyConsole, yes));
        Assert.Contains("fake: not the tray", PipeClientVerifier.Verify(ok, MyConsole, new FakeImageCheck(false)));
    }

    [Fact]
    public void Wts_console_source_reports_this_user_when_this_is_the_console_session()
    {
        var active = new WtsConsoleSessionSource(new Microsoft.Extensions.Logging.Abstractions.NullLogger<WtsConsoleSessionSource>()).GetActive();
        if (active is null || active.SessionId != MySession)
        {
            output.WriteLine($"not shown: this process is not in the active console session ({active?.ToString() ?? "none"})");
            return;
        }
        Assert.Equal(Me, active.UserSid);
    }
}
