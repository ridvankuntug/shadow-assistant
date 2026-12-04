using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Shadow.Pipe;

/// <summary>
/// The pipe server failed the tray's check (docs/13 §8.4 "Tray -&gt; server check"). The pipe
/// was closed before anything was written; <see cref="Exception.Message"/> says why (for the log).
/// </summary>
public sealed class PipeServerRejectedException(string reason) : IOException($"pipe server refused: {reason}")
{
    public string Reason { get; } = reason;
}

/// <summary>Decides whether the process at the other end of the pipe is the installed service. An interface so tests can fake it.</summary>
public interface IPipeServerCheck
{
    /// <summary>Null when the server is accepted, else why not.</summary>
    /// <param name="serverProcessId"><c>GetNamedPipeServerProcessId</c>.</param>
    /// <param name="pipeOwner">Owner of the pipe's security descriptor, or null if it could not be read.</param>
    string? Check(int serverProcessId, SecurityIdentifier? pipeOwner);
}

/// <summary>
/// The server must be the running <c>ShadowAgent</c> service: its process id from the service
/// control manager equals the pipe server's, and the pipe is owned by the service SID
/// (<c>NT SERVICE\ShadowAgent</c>). A user process that grabbed the pipe name first fails both:
/// it is not the process the SCM started for the service, and it cannot make the service SID
/// the owner of its pipe.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class InstalledServiceCheck(string serviceName = InstalledServiceCheck.DefaultServiceName) : IPipeServerCheck
{
    public const string DefaultServiceName = "ShadowAgent";

    public string? Check(int serverProcessId, SecurityIdentifier? pipeOwner)
    {
        var expectedOwner = ServiceSid.For(serviceName);
        if (pipeOwner is null) return "pipe owner not readable";
        if (pipeOwner != expectedOwner) return $"pipe owner {pipeOwner.Value} is not the {serviceName} service ({expectedOwner.Value})";
        var servicePid = ServiceProcess.ProcessId(serviceName, out var problem);
        if (servicePid is null) return problem;
        if (servicePid != serverProcessId) return $"pipe server is process {serverProcessId}, the {serviceName} service is process {servicePid}";
        return null;
    }
}

/// <summary>Per-service SIDs (<c>NT SERVICE\&lt;name&gt;</c>).</summary>
public static class ServiceSid
{
    /// <summary>
    /// S-1-5-80 followed by the SHA-1 of the upper-case service name (UTF-16LE) as five 32-bit
    /// sub-authorities: what <c>sc showsid</c> prints. Known without the service installed.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static SecurityIdentifier For(string serviceName)
    {
        ArgumentException.ThrowIfNullOrEmpty(serviceName);
        var hash = SHA1.HashData(Encoding.Unicode.GetBytes(serviceName.ToUpperInvariant()));
        var parts = Enumerable.Range(0, 5).Select(i => BitConverter.ToUInt32(hash, i * 4));
        return new SecurityIdentifier("S-1-5-80-" + string.Join('-', parts));
    }
}

/// <summary>Connects to the service's pipe and checks the server before anything is written (the tray's side of docs/13 §8.4).</summary>
[SupportedOSPlatform("windows")]
public static class PipeClient
{
    /// <summary>
    /// Opens <c>\\.\pipe\<paramref name="pipeName"/></c> at identification level (the service
    /// may read who the tray is, never act as the user), then runs
    /// <paramref name="check"/> on the server's process id and the pipe's owner. Returns the
    /// connected stream only if the check passes; otherwise closes it and throws
    /// <see cref="PipeServerRejectedException"/>.
    /// </summary>
    /// <exception cref="TimeoutException">No free pipe instance within <paramref name="timeout"/> (service not running, or a tray is attached).</exception>
    /// <exception cref="UnauthorizedAccessException">The pipe's ACL does not admit this user (not the console user).</exception>
    public static async Task<NamedPipeClientStream> ConnectAsync(IPipeServerCheck check, TimeSpan timeout, CancellationToken ct = default,
        string pipeName = PipeProtocol.PipeName)
    {
        ArgumentNullException.ThrowIfNull(check);
        var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
        try
        {
            await pipe.ConnectAsync(timeout, ct).ConfigureAwait(false);
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out var serverPid))
                throw new PipeServerRejectedException($"server process id not readable (error {Marshal.GetLastPInvokeError()})");
            var why = check.Check((int)serverPid, Owner(pipe));
            if (why is not null) throw new PipeServerRejectedException(why);
            return pipe;
        }
        catch
        {
            await pipe.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    private static SecurityIdentifier? Owner(NamedPipeClientStream pipe)
    {
        try
        {
            return pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
        }
        catch (SystemException)
        {
            return null;
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint processId);
}

/// <summary>Process id of a running service, from the service control manager (query-status access, which every user has by default).</summary>
[SupportedOSPlatform("windows")]
internal static class ServiceProcess
{
    private const uint SC_MANAGER_CONNECT = 0x0001;
    private const uint SERVICE_QUERY_STATUS = 0x0004;
    private const int SC_STATUS_PROCESS_INFO = 0;
    private const uint SERVICE_RUNNING = 4;
    private const int ERROR_SERVICE_DOES_NOT_EXIST = 1060;

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_STATUS_PROCESS
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
        public uint ProcessId;
        public uint ServiceFlags;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "OpenSCManagerW")]
    private static extern IntPtr OpenSCManager(string? machine, string? database, uint access);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "OpenServiceW")]
    private static extern IntPtr OpenService(IntPtr manager, string name, uint access);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatusEx(IntPtr service, int level, out SERVICE_STATUS_PROCESS status, int size, out int needed);

    [DllImport("advapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr handle);

    /// <summary>The running service's process id, or null with <paramref name="problem"/> set.</summary>
    public static int? ProcessId(string serviceName, out string? problem)
    {
        var manager = OpenSCManager(null, null, SC_MANAGER_CONNECT);
        if (manager == IntPtr.Zero)
        {
            problem = $"service control manager not reachable (error {Marshal.GetLastPInvokeError()})";
            return null;
        }
        try
        {
            var service = OpenService(manager, serviceName, SERVICE_QUERY_STATUS);
            if (service == IntPtr.Zero)
            {
                var error = Marshal.GetLastPInvokeError();
                problem = error == ERROR_SERVICE_DOES_NOT_EXIST
                    ? $"service {serviceName} is not installed"
                    : $"service {serviceName} not readable (error {error})";
                return null;
            }
            try
            {
                if (!QueryServiceStatusEx(service, SC_STATUS_PROCESS_INFO, out var status, Marshal.SizeOf<SERVICE_STATUS_PROCESS>(), out _))
                {
                    problem = $"status of service {serviceName} not readable (error {Marshal.GetLastPInvokeError()})";
                    return null;
                }
                if (status.CurrentState != SERVICE_RUNNING || status.ProcessId == 0)
                {
                    problem = $"service {serviceName} is not running";
                    return null;
                }
                problem = null;
                return (int)status.ProcessId;
            }
            finally
            {
                CloseServiceHandle(service);
            }
        }
        finally
        {
            CloseServiceHandle(manager);
        }
    }
}
