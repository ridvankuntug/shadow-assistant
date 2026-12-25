using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace ShadowAgent;

/// <summary>
/// May the service run code from a folder (docs/13 §8.3)? Only when nobody but Administrators, SYSTEM and
/// TrustedInstaller can change anything in it: whoever can write there would run code as the service.
/// The C# side of install-pc.ps1's Get-UnsafeFolderReason. Reads only.
/// </summary>
[SupportedOSPlatform("windows")]
public static class SpeechFolderCheck
{
    private static readonly HashSet<SecurityIdentifier> DefaultTrusted =
    [
        new(WellKnownSidType.BuiltinAdministratorsSid, null),
        new(WellKnownSidType.LocalSystemSid, null),
        new("S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"), // TrustedInstaller
    ];

    /// <summary>Rights that change a file or folder, or who may; the last two are GENERIC_ALL and GENERIC_WRITE.</summary>
    private const int UnsafeRights =
        (int)(FileSystemRights.WriteData | FileSystemRights.AppendData | FileSystemRights.WriteExtendedAttributes |
              FileSystemRights.WriteAttributes | FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.Delete |
              FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership) | 0x10000000 | 0x40000000;

    /// <summary>
    /// Null when every folder of <paramref name="folders"/> (itself only) and every file and folder under
    /// <paramref name="trees"/> is safe, else the first reason. A link or junction is refused, not followed.
    /// </summary>
    /// <param name="trusted">Tests only: accounts trusted besides the usual ones.</param>
    public static string? Problem(IEnumerable<string> folders, IEnumerable<string> trees, CancellationToken cancel, params SecurityIdentifier[] trusted)
    {
        var allowed = new HashSet<SecurityIdentifier>(DefaultTrusted);
        allowed.UnionWith(trusted);
        try
        {
            foreach (var folder in folders)
                if (EntryProblem(new DirectoryInfo(folder), allowed) is { } why) return why;
            foreach (var tree in trees)
            {
                var pending = new Stack<FileSystemInfo>([new DirectoryInfo(tree)]);
                while (pending.TryPop(out var entry))
                {
                    cancel.ThrowIfCancellationRequested();
                    if (EntryProblem(entry, allowed) is { } why) return why;
                    if (entry is not DirectoryInfo dir) continue;
                    foreach (var child in dir.EnumerateFileSystemInfos()) pending.Push(child);
                }
            }
            return null;
        }
        catch (Exception e) when (e is SystemException and not OperationCanceledException)
        {
            // Not readable is not checked, so not safe.
            return $"cannot be checked ({AgentLink.Describe(e)})";
        }
    }

    private static string? EntryProblem(FileSystemInfo entry, HashSet<SecurityIdentifier> trusted)
    {
        if (!entry.Exists) return $"{entry.FullName} is missing";
        if ((entry.Attributes & FileAttributes.ReparsePoint) != 0) return $"{entry.FullName} is a link or junction";
        const AccessControlSections sections = AccessControlSections.Owner | AccessControlSections.Access;
        FileSystemSecurity acl = entry is DirectoryInfo dir ? dir.GetAccessControl(sections) : ((FileInfo)entry).GetAccessControl(sections);
        // The owner can always rewrite the ACL.
        if (acl.GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier owner || !trusted.Contains(owner))
            return $"{entry.FullName} is owned by {acl.GetOwner(typeof(SecurityIdentifier))?.Value ?? "nobody"}, not Administrators or SYSTEM";
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType != AccessControlType.Allow || trusted.Contains((SecurityIdentifier)rule.IdentityReference)) continue;
            if (((int)rule.FileSystemRights & UnsafeRights) != 0) return $"{entry.FullName} can be changed by {rule.IdentityReference.Value}";
        }
        return null;
    }
}
