using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace ShadowAgent;

/// <summary>Win32 calls of the pipe server and its peer checks (docs/13 §8.4). Nothing here decides anything.</summary>
internal static class PipeNative
{
    // CreateNamedPipe open mode.
    public const uint PIPE_ACCESS_DUPLEX = 0x00000003;
    public const uint FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000;
    public const uint FILE_FLAG_OVERLAPPED = 0x40000000;

    // CreateNamedPipe pipe mode.
    public const uint PIPE_TYPE_BYTE = 0x00000000;
    public const uint PIPE_READMODE_BYTE = 0x00000000;
    public const uint PIPE_WAIT = 0x00000000;
    public const uint PIPE_REJECT_REMOTE_CLIENTS = 0x00000008;

    public const int ERROR_ACCESS_DENIED = 5;
    public const int ERROR_PIPE_BUSY = 231;

    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint PROCESS_NAME_NATIVE = 0x00000001;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenUser = 1;
    private const int TokenSessionId = 12;
    private const int SystemProcessIdInformation = 0x58;
    private const int STATUS_SUCCESS = 0;

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UNICODE_STRING
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_PROCESS_ID_INFORMATION
    {
        public IntPtr ProcessId;
        public UNICODE_STRING ImageName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateNamedPipeW")]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint maxInstances,
        uint outBufferSize, uint inBufferSize, uint defaultTimeout, ref SECURITY_ATTRIBUTES securityAttributes);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientSessionId(SafePipeHandle pipe, out uint sessionId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "QueryFullProcessImageNameW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, char[] buffer, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentThread();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenThreadToken(IntPtr thread, uint access, [MarshalAs(UnmanagedType.Bool)] bool openAsSelf, out SafeAccessTokenHandle token);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int infoClass, IntPtr info, int length, out int returned);

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, ref SYSTEM_PROCESS_ID_INFORMATION info, int length, out int returned);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "QueryDosDeviceW")]
    private static extern int QueryDosDevice(string deviceName, char[] targetPath, int max);

    /// <summary>
    /// <c>CreateNamedPipe</c> with <paramref name="securityDescriptor"/> (self-relative, binary).
    /// Throws <see cref="Win32Exception"/> on failure (access denied: the name exists already).
    /// </summary>
    public static SafePipeHandle CreatePipe(string name, uint openMode, uint pipeMode, int bufferBytes, byte[] securityDescriptor)
    {
        var pinned = GCHandle.Alloc(securityDescriptor, GCHandleType.Pinned);
        try
        {
            var sa = new SECURITY_ATTRIBUTES
            {
                nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(),
                lpSecurityDescriptor = pinned.AddrOfPinnedObject(),
                bInheritHandle = 0,
            };
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, openMode, pipeMode, 1, (uint)bufferBytes, (uint)bufferBytes, 0, ref sa);
            if (handle.IsInvalid)
            {
                var error = Marshal.GetLastPInvokeError();
                handle.Dispose();
                throw new Win32Exception(error);
            }
            return handle;
        }
        finally
        {
            pinned.Free();
        }
    }

    public static int? ClientProcessId(SafePipeHandle pipe) => GetNamedPipeClientProcessId(pipe, out var pid) ? (int)pid : null;

    public static int? ClientSessionId(SafePipeHandle pipe) => GetNamedPipeClientSessionId(pipe, out var id) ? (int)id : null;

    public static int? SessionOfProcess(int processId) => ProcessIdToSessionId((uint)processId, out var id) ? (int)id : null;

    /// <summary>
    /// User SID and session id of the thread's impersonation token. Called inside
    /// <c>RunAsClient</c>; <c>openAsSelf</c> so an identification-level token can be opened.
    /// </summary>
    public static (SecurityIdentifier? User, int? Session) ThreadTokenIdentity()
    {
        if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, out var token)) return (null, null);
        using (token)
        {
            return (TokenUserSid(token), TokenSession(token));
        }
    }

    private static SecurityIdentifier? TokenUserSid(SafeAccessTokenHandle token)
    {
        GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out var needed);
        if (needed <= 0) return null;
        var buffer = Marshal.AllocHGlobal(needed);
        try
        {
            if (!GetTokenInformation(token, TokenUser, buffer, needed, out _)) return null;
            // TOKEN_USER starts with SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; }.
            return new SecurityIdentifier(Marshal.ReadIntPtr(buffer));
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static int? TokenSession(SafeAccessTokenHandle token)
    {
        var buffer = Marshal.AllocHGlobal(sizeof(uint));
        try
        {
            return GetTokenInformation(token, TokenSessionId, buffer, sizeof(uint), out _) ? Marshal.ReadInt32(buffer) : null;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>
    /// The NT path (<c>\Device\HarddiskVolumeN\…</c>) of a process's image. First with a
    /// <c>PROCESS_QUERY_LIMITED_INFORMATION</c> handle; when the process's DACL does not give
    /// the caller that right (a user process seen from a virtual service account, docs/13 §8.4),
    /// through <c>SystemProcessIdInformation</c>, which needs no handle on the process.
    /// </summary>
    public static string? ProcessImageNtPath(int processId)
    {
        using (var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)processId))
        {
            if (!process.IsInvalid)
            {
                var buffer = new char[32768];
                var size = buffer.Length;
                if (QueryFullProcessImageName(process, PROCESS_NAME_NATIVE, buffer, ref size)) return new string(buffer, 0, size);
            }
        }
        return ProcessImageNtPathWithoutHandle(processId);
    }

    /// <summary>The fallback of <see cref="ProcessImageNtPath"/>, on its own so the tests can call it.</summary>
    internal static string? ProcessImageNtPathWithoutHandle(int processId)
    {
        const int maxBytes = ushort.MaxValue - 1; // UNICODE_STRING.MaximumLength is 16 bits, even
        var buffer = Marshal.AllocHGlobal(maxBytes);
        try
        {
            var info = new SYSTEM_PROCESS_ID_INFORMATION
            {
                ProcessId = processId,
                ImageName = new UNICODE_STRING { Length = 0, MaximumLength = maxBytes, Buffer = buffer },
            };
            var status = NtQuerySystemInformation(SystemProcessIdInformation, ref info, Marshal.SizeOf<SYSTEM_PROCESS_ID_INFORMATION>(), out _);
            if (status != STATUS_SUCCESS || info.ImageName.Length == 0) return null;
            return Marshal.PtrToStringUni(buffer, info.ImageName.Length / 2);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>
    /// <paramref name="path"/> (a full DOS path on a drive letter, <c>C:\…</c>) in the NT form
    /// <see cref="ProcessImageNtPath"/> returns (<c>\Device\HarddiskVolumeN\…</c>), or null.
    /// Only the drive letter is translated; junctions and links are deliberately <b>not</b>
    /// resolved now, so the comparison stays a pure string comparison with the path Windows
    /// recorded at process start (see <see cref="InstalledTrayImageCheck"/>).
    /// </summary>
    public static string? ToNtPath(string path)
    {
        string full;
        try { full = Path.GetFullPath(path); }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException) { return null; }
        if (full.Length < 3 || full[1] != ':' || full[2] != '\\' || !char.IsAsciiLetter(full[0])) return null;
        var buffer = new char[1024];
        var n = QueryDosDevice(full[..2], buffer, buffer.Length);
        if (n <= 0) return null;
        // The first of the NUL-separated targets is the current one.
        var end = Array.IndexOf(buffer, '\0', 0, n);
        var device = new string(buffer, 0, end >= 0 ? end : n);
        if (!device.StartsWith(@"\Device\", StringComparison.OrdinalIgnoreCase)) return null;
        return device + full[2..];
    }
}
