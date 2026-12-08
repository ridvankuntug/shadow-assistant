using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>The active console session and the user signed in to it (docs/13 §3.1, §8.4).</summary>
public sealed record ConsoleSession(int SessionId, SecurityIdentifier UserSid)
{
    public override string ToString() => $"session {SessionId}, user {UserSid.Value}";
}

/// <summary>
/// Who is at the console now. The pipe ACL and the client check are built from it. The pipe
/// server asks again on its own timer and when <see cref="PipeServer.NotifyConsoleChanged"/> is
/// called (the hook for the service's session-change events, T14.4).
/// </summary>
public interface IConsoleSessionSource
{
    /// <summary>The active console session with a signed-in user, or null (nobody signed in, switching users).</summary>
    ConsoleSession? GetActive();

    /// <summary>
    /// Like <see cref="GetActive"/>, but a console that cannot be read throws instead of
    /// counting as "nobody signed in": for answers that would claim a state (a <c>pc_lock</c>
    /// reported as <c>already_locked</c>), where unknown must not look like a verified absence.
    /// </summary>
    ConsoleSession? GetActiveOrThrow() => GetActive();
}

/// <summary>
/// <see cref="IConsoleSessionSource"/> through WTS: <c>WTSGetActiveConsoleSessionId</c>, the
/// session's connect state, user and domain names, then the name -&gt; SID lookup.
/// </summary>
/// <remarks>
/// Not <c>WTSQueryUserToken</c>: it needs <c>SeTcbPrivilege</c>, which the service account does
/// not have (docs/13 §8.2). <c>WTSQuerySessionInformation</c> needs no privilege, but it needs
/// the "query information" permission on the session, which Windows gives LocalService and not
/// a virtual account: as <c>NT SERVICE\ShadowAgent</c> every query failed with "Access is denied"
/// and the console user stayed unknown (T14.8). That is why the service runs as
/// <c>NT AUTHORITY\LocalService</c> with the restricted service SID (§8.2). A locked session is
/// still active with the same user, so a lock is not a change (§3.1).
/// </remarks>
[SupportedOSPlatform("windows")]
public sealed class WtsConsoleSessionSource(ILogger<WtsConsoleSessionSource> log) : IConsoleSessionSource
{
    private const uint NoSession = 0xFFFFFFFF;
    private const int WTSUserName = 5;
    private const int WTSDomainName = 7;
    private const int WTSConnectState = 8;
    private const int WTSActive = 0;

    private string? _lastProblem;

    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "WTSQuerySessionInformationW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSQuerySessionInformation(IntPtr server, uint sessionId, int infoClass, out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr memory);

    public ConsoleSession? GetActive()
    {
        try
        {
            var session = GetActiveOrThrow();
            _lastProblem = null;
            return session;
        }
        catch (SystemException e) // IdentityNotMappedException, Win32Exception, …
        {
            // Fail closed: no console user means only the service may open the pipe.
            var problem = AgentLink.Describe(e);
            if (problem != _lastProblem) log.LogWarning("console user not known: {Problem}", problem);
            _lastProblem = problem;
            return null;
        }
    }

    /// <summary>
    /// Null only for a verified absence (no console session, not active, no user name); a
    /// failed WTS query or name -&gt; SID lookup throws.
    /// </summary>
    public ConsoleSession? GetActiveOrThrow()
    {
        var id = WTSGetActiveConsoleSessionId();
        if (id == NoSession) return null;
        try
        {
            if (QueryInt(id, WTSConnectState) != WTSActive) return null;
            var user = QueryString(id, WTSUserName);
            if (string.IsNullOrEmpty(user)) return null;
            var domain = QueryString(id, WTSDomainName);
            var account = string.IsNullOrEmpty(domain) ? new NTAccount(user) : new NTAccount(domain, user);
            var sid = (SecurityIdentifier)account.Translate(typeof(SecurityIdentifier));
            return new ConsoleSession((int)id, sid);
        }
        catch (SystemException e)
        {
            throw new InvalidOperationException($"console session {id}: {AgentLink.Describe(e)}", e);
        }
    }

    private static string? QueryString(uint session, int infoClass)
    {
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, infoClass, out var buffer, out _))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError());
        try { return Marshal.PtrToStringUni(buffer); }
        finally { WTSFreeMemory(buffer); }
    }

    private static int QueryInt(uint session, int infoClass)
    {
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, infoClass, out var buffer, out _))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError());
        try { return Marshal.ReadInt32(buffer); }
        finally { WTSFreeMemory(buffer); }
    }
}
