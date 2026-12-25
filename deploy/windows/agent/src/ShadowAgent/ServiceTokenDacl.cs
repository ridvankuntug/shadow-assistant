using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace ShadowAgent;

/// <summary>
/// Lets a service with a restricted service SID (docs/13 §8.2) start child processes.
/// </summary>
/// <remarks>
/// Under such a write-restricted token, write access needs an entry for one of the token's restricting SIDs too.
/// Objects created without a security descriptor of their own (the pipes for a child's output, the child process
/// and its threads) get the token's default DACL; when that names only the account, the process cannot open its
/// own objects again: .NET's pipe creation fails with "access denied", and a child ends in its start-up
/// (0xC0000142). Both were reproduced with such a token. The service SID added here is held by this service
/// alone, which owns those objects anyway, so nobody else gains access. Children inherit the default DACL.
/// </remarks>
[SupportedOSPlatform("windows")]
internal static class ServiceTokenDacl
{
    private const uint TOKEN_QUERY = 0x0008;
    private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
    private const int TokenDefaultDacl = 6;
    private const int TokenRestrictedSids = 11;
    private const int GENERIC_ALL = 0x10000000;

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeAccessTokenHandle token);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int infoClass, IntPtr info, int length, out int returned);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetTokenInformation(SafeAccessTokenHandle token, int infoClass, ref IntPtr defaultDacl, int length);

    /// <summary>
    /// Adds the service SIDs among the token's restricting SIDs to its default DACL. Returns whether anything was
    /// changed: false for a token without them (a console run) or whose DACL has them already.
    /// </summary>
    /// <exception cref="Win32Exception">The token could not be read or changed.</exception>
    public static bool GrantServiceSid()
    {
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out var query)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        using (query)
        {
            // TOKEN_GROUPS: a count, then pointer-aligned { PSID; DWORD } pairs.
            var sids = Read(query, TokenRestrictedSids, info => Enumerable.Range(0, Marshal.ReadInt32(info))
                .Select(i => new SecurityIdentifier(Marshal.ReadIntPtr(info, IntPtr.Size + i * 2 * IntPtr.Size)))
                .Where(s => s.Value.StartsWith("S-1-5-80-", StringComparison.Ordinal)).ToList());
            if (sids.Count == 0) return false;

            // TOKEN_DEFAULT_DACL: one pointer to an ACL, whose bytes 2-3 are its size.
            var acl = Read(query, TokenDefaultDacl, info =>
            {
                var dacl = Marshal.ReadIntPtr(info);
                if (dacl == IntPtr.Zero) return null; // no DACL: everyone has access already
                var bytes = new byte[(ushort)Marshal.ReadInt16(dacl, 2)];
                Marshal.Copy(dacl, bytes, 0, bytes.Length);
                return new RawAcl(bytes, 0);
            });
            if (acl is null) return false;
            var missing = sids.Where(sid => !acl.Cast<GenericAce>().OfType<CommonAce>().Any(a =>
                a.AceQualifier == AceQualifier.AccessAllowed && a.AccessMask == GENERIC_ALL && a.SecurityIdentifier == sid)).ToList();
            if (missing.Count == 0) return false;
            foreach (var sid in missing)
                acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GENERIC_ALL, sid, false, null));
            Write(acl);
            return true;
        }
    }

    private static void Write(RawAcl acl)
    {
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_DEFAULT, out var token)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        using (token)
        {
            var bytes = new byte[acl.BinaryLength];
            acl.GetBinaryForm(bytes, 0);
            var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            try
            {
                var pointer = pinned.AddrOfPinnedObject();
                // Windows copies the ACL into the token.
                if (!SetTokenInformation(token, TokenDefaultDacl, ref pointer, IntPtr.Size)) throw new Win32Exception(Marshal.GetLastPInvokeError());
            }
            finally
            {
                pinned.Free();
            }
        }
    }

    private static T Read<T>(SafeAccessTokenHandle token, int infoClass, Func<IntPtr, T> parse)
    {
        GetTokenInformation(token, infoClass, IntPtr.Zero, 0, out var length);
        if (length <= 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var buffer = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, infoClass, buffer, length, out _)) throw new Win32Exception(Marshal.GetLastPInvokeError());
            return parse(buffer);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
}
