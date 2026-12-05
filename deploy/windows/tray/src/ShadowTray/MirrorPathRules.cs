using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>
/// The tray's path rules for the mirror (docs/13 §7.4 "Path rules in the tray"). The tray checks
/// every path itself, independently of the service: what the service sends is input.
/// </summary>
public static partial class MirrorPathRules
{
    /// <summary>The pipe's path limit (a longer path would make a whole <c>mirror_scan</c> unreadable).</summary>
    public const int MaxChars = PipeSerializer.MaxPathChars;

    private static readonly HashSet<string> ReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
        "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³",
        "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
    };

    /// <summary>
    /// The atomic-write temp name of the Core (<c>core/src/atomic-file.ts</c>,
    /// <c>&lt;name&gt;.tmp-&lt;pid&gt;-&lt;8 hex&gt;</c>), which the tray uses for its own temp
    /// files too: the Pi never lists such a name, and the tray never lists, writes or deletes one.
    /// </summary>
    [GeneratedRegex(@"\.tmp-\d+-[0-9a-f]{8}$", RegexOptions.CultureInvariant)]
    private static partial Regex TempSuffix();

    [GeneratedRegex(@"~[0-9]", RegexOptions.CultureInvariant)]
    private static partial Regex ShortNameAlias();

    /// <summary>A file name the tray's (or the Core's) atomic write uses for its temp file.</summary>
    public static bool IsTempName(string name) => TempSuffix().IsMatch(name);

    /// <summary>
    /// A forward-slash relative path the tray accepts: not empty, at most <see cref="MaxChars"/>,
    /// no leading <c>/</c> (rooted, UNC), no backslash, no <c>:</c> (drive, alternate data stream),
    /// no control character or other character Windows cannot store (<c>&lt;&gt;"|?*</c>), no
    /// empty / <c>.</c> / <c>..</c> segment, no segment ending in a dot or a space (Windows drops
    /// them, so <c>dev./x</c> would land in <c>dev\</c>), no reserved device name (also with an
    /// extension or trailing spaces before it: <c>NUL.txt</c>, <c>CON .md</c>), no temp-file name
    /// as the last segment and, unless <paramref name="allowDev"/>, not under the top-level
    /// <c>dev</c> folder (any case).
    /// </summary>
    public static bool IsValidRelative(string? path, bool allowDev = false)
    {
        if (string.IsNullOrEmpty(path) || path.Length > MaxChars) return false;
        if (path[0] == '/') return false;
        foreach (var c in path)
        {
            if (c < 0x20 || c == 0x7f || c is '\\' or ':' or '<' or '>' or '"' or '|' or '?' or '*') return false;
        }
        var segments = path.Split('/');
        foreach (var s in segments)
        {
            if (s.Length == 0 || s is "." or "..") return false;
            if (s[^1] is '.' or ' ') return false;
            // An 8.3 short-name alias ("ABCDEF~1.MD") may name another, long-named file.
            if (ShortNameAlias().IsMatch(s)) return false;
            var dot = s.IndexOf('.');
            if (ReservedNames.Contains((dot < 0 ? s : s[..dot]).TrimEnd(' '))) return false;
        }
        if (IsTempName(segments[^1])) return false;
        return allowDev || !IsUnderDev(path);
    }

    /// <summary>The first segment is <c>dev</c> in any case (the development area, never mirrored).</summary>
    public static bool IsUnderDev(string path)
    {
        var slash = path.IndexOf('/');
        var first = slash < 0 ? path : path[..slash];
        return string.Equals(first, "dev", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary><paramref name="full"/> is below <paramref name="root"/> (not the root itself). Both full paths; case-insensitive like the PC file system.</summary>
    public static bool IsStrictlyInside(string root, string full)
    {
        // A drive root ("D:\\") keeps its separator when trimmed; add one only when missing.
        var r = Path.TrimEndingDirectorySeparator(root);
        if (!Path.EndsInDirectorySeparator(r)) r += Path.DirectorySeparatorChar;
        return full.Length > r.Length && full.StartsWith(r, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// The full path of <paramref name="relative"/> under <paramref name="rootDir"/>, or null when
    /// the path breaks <see cref="IsValidRelative"/> or would resolve outside the root.
    /// </summary>
    public static string? Resolve(string rootDir, string relative)
    {
        if (!IsValidRelative(relative)) return null;
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDir));
        var full = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        return IsStrictlyInside(root, full) ? full : null;
    }

    /// <summary>What is at one path, without following a link at the last component.</summary>
    public enum Entry
    {
        Missing,
        File,
        Directory,
        /// <summary>A symbolic link, a junction or another name-surrogate reparse point.</summary>
        Link,
        /// <summary>Could not be looked at (access denied, I/O error): treated like a link (refused).</summary>
        Unknown,
    }

    /// <summary>
    /// Looks at <paramref name="fullPath"/> itself (not its target). A reparse point counts as a
    /// link when its tag is a name surrogate (symbolic link, junction / mount point and the like);
    /// other reparse points (cloud-file placeholders, deduplicated files) are ordinary entries.
    /// </summary>
    public static Entry Probe(string fullPath)
    {
        var handle = FindFirstFileExW(LongPath(fullPath), FindExInfoBasic, out var data, FindExSearchNameMatch, IntPtr.Zero, 0);
        if (handle == InvalidHandle)
        {
            var error = Marshal.GetLastWin32Error();
            return error is ErrorFileNotFound or ErrorPathNotFound ? Entry.Missing : Entry.Unknown;
        }
        FindClose(handle);
        var attrs = (FileAttributes)data.dwFileAttributes;
        if ((attrs & FileAttributes.ReparsePoint) != 0 && (data.dwReserved0 & NameSurrogateBit) != 0) return Entry.Link;
        return (attrs & FileAttributes.Directory) != 0 ? Entry.Directory : Entry.File;
    }

    /// <summary>
    /// Walks from below <paramref name="start"/> down to <paramref name="full"/> (inclusive) and
    /// returns null when no existing component is a link (or unreadable) and every existing
    /// component above the last is a directory; otherwise why not. <paramref name="start"/>
    /// itself is the configured trust anchor (the vault, or the tray's own folder) and is not
    /// looked at; everything below it is, the target root included. Components that do not exist
    /// yet end the walk (nothing below them exists). Call again after creating folders: a
    /// junction may appear between the check and the use, so writers re-check right before the
    /// final move or delete.
    /// </summary>
    public static string? CheckNoLinks(string start, string full)
    {
        start = Path.TrimEndingDirectorySeparator(Path.GetFullPath(start));
        if (!IsStrictlyInside(start, full)) return "outside the root";
        var current = start;
        var skip = Path.EndsInDirectorySeparator(start) ? start.Length : start.Length + 1;
        var rest = full[skip..].Split(Path.DirectorySeparatorChar);
        for (var i = 0; i < rest.Length; i++)
        {
            current = Path.Combine(current, rest[i]);
            switch (Probe(current))
            {
                case Entry.Missing:
                    return null;
                case Entry.Link:
                    return "a link on the way";
                case Entry.Unknown:
                    return "a path component cannot be checked";
                case Entry.File when i < rest.Length - 1:
                    return "a file where a folder is expected";
            }
        }
        return null;
    }

    /// <summary>The <c>\\?\</c> form, so long paths work with the Win32 call.</summary>
    private static string LongPath(string full) =>
        full.StartsWith(@"\\?\", StringComparison.Ordinal) ? full
        : full.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + full[2..]
        : @"\\?\" + full;

    private const int FindExInfoBasic = 1;
    private const int FindExSearchNameMatch = 0;
    private const int ErrorFileNotFound = 2;
    private const int ErrorPathNotFound = 3;
    private const uint NameSurrogateBit = 0x20000000;
    private static readonly IntPtr InvalidHandle = new(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Win32FindData
    {
        public uint dwFileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        /// <summary>The reparse tag when the entry is a reparse point.</summary>
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr FindFirstFileExW(string lpFileName, int fInfoLevelId, out Win32FindData lpFindFileData,
        int fSearchOp, IntPtr lpSearchFilter, int dwAdditionalFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FindClose(IntPtr hFindFile);
}
