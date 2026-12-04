using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace ShadowAgent;

/// <summary>One access entry of the pipe's DACL, in a form tests can compare.</summary>
public readonly record struct PipeAclEntry(string Sid, AccessControlType Type, PipeAccessRights Rights);

/// <summary>
/// The pipe's security descriptor (docs/13 §3.1, §8.4): owner the service, DACL protected and
/// holding exactly
/// <list type="bullet">
/// <item>deny NETWORK everything (on top of <c>PIPE_REJECT_REMOTE_CLIENTS</c>);</item>
/// <item>allow the service SID everything;</item>
/// <item>allow the active console user read/write, and only while there is one.</item>
/// </list>
/// Nobody else: no Everyone, Users, Authenticated Users, Administrators or SYSTEM. The console
/// user is not given <c>CreateNewInstance</c>, so a user process cannot add a server instance
/// to the service's pipe and receive the tray's connection.
/// </summary>
[SupportedOSPlatform("windows")]
public static class PipeAcl
{
    public static readonly SecurityIdentifier Network = new(WellKnownSidType.NetworkSid, null);

    /// <summary>
    /// The console user's rights: what <c>NamedPipeClientStream</c> asks for with
    /// <see cref="PipeDirection.InOut"/> (generic read and write, which include SYNCHRONIZE).
    /// </summary>
    public const PipeAccessRights ConsoleUserRights = PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize;

    public static PipeSecurity Build(SecurityIdentifier owner, SecurityIdentifier service, SecurityIdentifier? consoleUser)
    {
        ArgumentNullException.ThrowIfNull(owner);
        ArgumentNullException.ThrowIfNull(service);
        var security = new PipeSecurity();
        security.SetOwner(owner);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new PipeAccessRule(Network, PipeAccessRights.FullControl, AccessControlType.Deny));
        security.AddAccessRule(new PipeAccessRule(service, PipeAccessRights.FullControl, AccessControlType.Allow));
        if (consoleUser is not null) security.AddAccessRule(new PipeAccessRule(consoleUser, ConsoleUserRights, AccessControlType.Allow));
        return security;
    }

    /// <summary>Every explicit and inherited access entry, by SID, in DACL order.</summary>
    public static IReadOnlyList<PipeAclEntry> Entries(PipeSecurity security) =>
        security.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier))
            .Cast<PipeAccessRule>()
            .Select(r => new PipeAclEntry(r.IdentityReference.Value, r.AccessControlType, r.PipeAccessRights))
            .ToList();
}
