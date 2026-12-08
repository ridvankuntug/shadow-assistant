using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>The three power actions the service runs itself (docs/13 §1.7, §8.5).</summary>
public enum PowerAction
{
    Sleep,
    Shutdown,
    Restart,
}

/// <summary>
/// The operating system's power calls. An interface so that no test, and nothing but the
/// installed service, ever reaches the real ones: tests use a fake.
/// </summary>
public interface IPowerActions
{
    /// <summary>Starts <paramref name="action"/>. Throws when the system refused it.</summary>
    void Run(PowerAction action);
}

/// <summary>
/// The real calls: <c>SetSuspendState</c> (sleep, not hibernate) and <c>InitiateShutdown</c>
/// (power off / restart), after enabling <c>SeShutdownPrivilege</c> in the process token
/// (LocalService, the service account, holds it, and install-agent.ps1 also grants it to
/// <c>NT SERVICE\ShadowAgent</c>; a held privilege is disabled until the process enables it).
/// </summary>
/// <remarks>
/// <c>InitiateShutdown</c> gets <c>SHUTDOWN_FORCE_OTHERS</c>: from session 0 the signed-in console
/// user is an "other" user, and without the flag the call fails with
/// <c>ERROR_SHUTDOWN_USERS_LOGGED_ON</c>. The consequence is that apps in the user's session
/// cannot veto the shutdown (unsaved work can be lost); the Core asks for confirmation before
/// every power action (docs/11 D2 level <c>confirm</c>). Grace period 0, reason "other
/// (planned)". Not verified as the service account yet (docs/13 §8 "Not verified").
/// </remarks>
[SupportedOSPlatform("windows")]
public sealed class WindowsPowerActions : IPowerActions
{
    private const uint SHUTDOWN_FORCE_OTHERS = 0x00000001;
    private const uint SHUTDOWN_RESTART = 0x00000004;
    private const uint SHUTDOWN_POWEROFF = 0x00000008;
    private const uint SHTDN_REASON_FLAG_PLANNED = 0x80000000;

    private const uint TOKEN_ADJUST_PRIVILEGES = 0x0020;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint SE_PRIVILEGE_ENABLED = 0x00000002;
    private const int ERROR_NOT_ALL_ASSIGNED = 1300;

    public void Run(PowerAction action)
    {
        EnableShutdownPrivilege();
        switch (action)
        {
            case PowerAction.Sleep:
                // hibernate=false, forceCritical (ignored since Vista), disableWakeEvent=false.
                if (!SetSuspendState(false, false, false)) throw new Win32Exception(Marshal.GetLastPInvokeError());
                break;
            case PowerAction.Shutdown:
                Shutdown(SHUTDOWN_POWEROFF | SHUTDOWN_FORCE_OTHERS);
                break;
            case PowerAction.Restart:
                Shutdown(SHUTDOWN_RESTART | SHUTDOWN_FORCE_OTHERS);
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(action));
        }
    }

    private static void Shutdown(uint flags)
    {
        var error = InitiateShutdown(null, null, 0, flags, SHTDN_REASON_FLAG_PLANNED);
        if (error != 0) throw new Win32Exception((int)error);
    }

    private static void EnableShutdownPrivilege()
    {
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out var token))
            throw new Win32Exception(Marshal.GetLastPInvokeError());
        try
        {
            if (!LookupPrivilegeValue(null, "SeShutdownPrivilege", out var luid)) throw new Win32Exception(Marshal.GetLastPInvokeError());
            var privileges = new TOKEN_PRIVILEGES { PrivilegeCount = 1, Luid = luid, Attributes = SE_PRIVILEGE_ENABLED };
            if (!AdjustTokenPrivileges(token, false, ref privileges, 0, IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastPInvokeError());
            // AdjustTokenPrivileges succeeds without the privilege in the token; only the last error says so.
            var last = Marshal.GetLastPInvokeError();
            if (last == ERROR_NOT_ALL_ASSIGNED) throw new Win32Exception(last, "SeShutdownPrivilege is not held by the service account");
        }
        finally
        {
            CloseHandle(token);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_PRIVILEGES
    {
        public uint PrivilegeCount;
        public LUID Luid;
        public uint Attributes;
    }

    [DllImport("powrprof.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    private static extern bool SetSuspendState(
        [MarshalAs(UnmanagedType.U1)] bool hibernate,
        [MarshalAs(UnmanagedType.U1)] bool forceCritical,
        [MarshalAs(UnmanagedType.U1)] bool disableWakeEvent);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, EntryPoint = "InitiateShutdownW")]
    private static extern uint InitiateShutdown(string? machineName, string? message, uint gracePeriod, uint shutdownFlags, uint reason);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "LookupPrivilegeValueW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool LookupPrivilegeValue(string? system, string name, out LUID luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, [MarshalAs(UnmanagedType.Bool)] bool disableAll,
        ref TOKEN_PRIVILEGES newState, uint bufferLength, IntPtr previousState, IntPtr returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);
}

/// <summary>
/// Power commands from the Core (docs/13 §1.7, §8.5): at most one per
/// <see cref="RateWindow"/> (a second one is <c>rejected</c>); an accepted one is answered
/// <c>done</c> at once and started <see cref="StartDelay"/> later, after the planned goodbye
/// (<c>agent_bye</c> with the action's reason) so the answer and the goodbye both get out.
/// </summary>
/// <remarks>
/// The window counts from the accepted request, whether or not the system then carried it
/// out: a failing call is not retried in a loop by a repeating Core. A service stop before
/// the start cancels the action (the service is going away; nothing runs after the host
/// stopped). Every accepted, refused and failed action is written to the audit log (§8.6).
/// </remarks>
public sealed class PowerController(IPowerActions actions, TimeProvider time, ILogger log, IAuditLog audit, CancellationToken stopping)
{
    public static readonly TimeSpan RateWindow = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan StartDelay = TimeSpan.FromSeconds(2);
    /// <summary>Bound of the goodbye before the action starts anyway.</summary>
    public static readonly TimeSpan ByeBound = TimeSpan.FromSeconds(5);

    private readonly object _gate = new();
    private DateTimeOffset? _lastAccepted;
    private Task _running = Task.CompletedTask;

    /// <summary>Sends <c>agent_bye</c> with the given reason and closes the channel (the link's <see cref="AgentLink.ByeAsync"/>).</summary>
    public Func<string, Task>? SayBye { get; set; }

    /// <summary>The last scheduled action (tests wait for it).</summary>
    public Task Running
    {
        get { lock (_gate) return _running; }
    }

    /// <summary>Accepts or refuses <paramref name="command"/> (a power action); never blocks.</summary>
    public PcReply Request(PcCommand command)
    {
        if (command.Kind != PcActionKind.Power || command.Action is null || !PcCommandRules.PowerActions.TryGetValue(command.Action, out var action))
            throw new ArgumentException("not a power command", nameof(command));
        var now = time.GetUtcNow();
        lock (_gate)
        {
            if (_lastAccepted is { } last && now - last < RateWindow)
            {
                log.LogWarning("power action {Action} ({RequestId}) refused: another one {Seconds:0} s ago", command.Action, command.RequestId, (now - last).TotalSeconds);
                audit.Write(AuditEvent.PowerAction, $"Power action {command.Action} refused (requestId {command.RequestId}): at most one per {RateWindow.TotalSeconds:0} s.");
                return PcReply.Fail(command.RequestId, PcCodes.Rejected);
            }
            _lastAccepted = now;
            _running = RunLaterAsync(action, command);
        }
        log.LogWarning("power action {Action} ({RequestId}) accepted; starting in {Seconds:0} s", command.Action, command.RequestId, StartDelay.TotalSeconds);
        audit.Write(AuditEvent.PowerAction, $"Power action {command.Action} accepted (requestId {command.RequestId}).");
        return PcReply.Done(command.RequestId);
    }

    private async Task RunLaterAsync(PowerAction action, PcCommand command)
    {
        // Off the caller's thread at once: the reply must be returned before anything below.
        await Task.Yield();
        try
        {
            await Task.Delay(StartDelay, time, stopping).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            log.LogWarning("power action {Action} ({RequestId}) not started: the service is stopping", command.Action, command.RequestId);
            audit.Write(AuditEvent.PowerAction, $"Power action {command.Action} not started (requestId {command.RequestId}): service stopping.");
            return;
        }
        if (SayBye is { } bye)
        {
            try
            {
                await bye(ByeReasonOf(action)).WaitAsync(ByeBound, time).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                log.LogWarning("goodbye before {Action} incomplete ({Error}); starting it anyway", command.Action, AgentLink.Describe(e));
            }
        }
        try
        {
            actions.Run(action);
            log.LogWarning("power action {Action} ({RequestId}) started", command.Action, command.RequestId);
        }
        catch (Exception e)
        {
            log.LogError("power action {Action} ({RequestId}) failed: {Error}", command.Action, command.RequestId, AgentLink.Describe(e));
            audit.Write(AuditEvent.PowerAction, $"Power action {command.Action} failed (requestId {command.RequestId}): {AgentLink.Describe(e)}");
        }
    }

    public static string ByeReasonOf(PowerAction action) => action switch
    {
        PowerAction.Sleep => ByeReason.Sleep,
        PowerAction.Shutdown => ByeReason.Shutdown,
        PowerAction.Restart => ByeReason.Restart,
        _ => throw new ArgumentOutOfRangeException(nameof(action)),
    };
}
