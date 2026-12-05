using System.Security.Cryptography;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>Result of <see cref="MirrorWriter.Scan"/>: the listing, or why the root cannot be listed.</summary>
/// <param name="Files">Null when the root is off or its folder cannot be read: the service must skip the root (never an empty list).</param>
public sealed record MirrorScanResult(MirrorRoot Root, IReadOnlyList<MirrorFile>? Files, string? Unavailable = null);

/// <summary>
/// The tray's side of the mirror (docs/13 §7.4 steps 1, 4, 5, 6; T16.3): lists the target folder,
/// writes files chunk by chunk with an atomic replace, and deletes only files the mirror wrote
/// itself (<see cref="MirrorManifest"/>). Runs in the tray process, i.e. as the signed-in user.
/// </summary>
/// <remarks>
/// <para>
/// Not thread-safe: one caller (<see cref="MirrorCoordinator"/>'s worker) feeds it the messages
/// of the pipe in order.
/// </para>
/// <para>
/// Paths: every path the service names passes <see cref="MirrorPathRules"/> (relative, no
/// <c>..</c>, drive, UNC, stream, reserved name, never under <c>dev/</c>, never a temp-file
/// name) and the walk from the root down to it must meet no link or junction, checked again
/// right before a file is replaced or deleted. Anything else is answered <c>ok:false</c> and logged.
/// </para>
/// <para>
/// Writes: one unfinished file at a time, in a temp file next to the target named like the
/// Core's atomic writes (<c>&lt;name&gt;.tmp-&lt;pid&gt;-&lt;8 hex&gt;</c>), so neither side ever lists
/// it. The unfinished file is discarded on a <c>mirror_put</c> at offset 0, on a scan, and when
/// the connection ends (<see cref="DiscardUnfinished"/>). Size and sha256 are checked at the
/// final chunk; only then is the target replaced (same folder, so the move is atomic) and its
/// mtime set. A refused file leaves the target as it was.
/// </para>
/// </remarks>
public sealed class MirrorWriter : IDisposable
{
    /// <summary><c>mirror_ack.code</c> values the tray sends.</summary>
    public static class Codes
    {
        public const string RootUnavailable = "root_unavailable";
        public const string BadPath = "bad_path";
        public const string BadOffset = "bad_offset";
        public const string BadSize = "bad_size";
        public const string BadHash = "bad_hash";
        public const string NotMirrored = "not_mirrored";
        public const string NotAFile = "not_a_file";
        public const string Failed = "failed";
    }

    private sealed class Pending
    {
        public required MirrorRoot Root { get; init; }
        public required string Path { get; init; }
        public required string Sha256 { get; init; }
        public required long Size { get; init; }
        public string? RootDir { get; init; }
        public string? FinalPath { get; init; }
        public string? TempPath { get; set; }
        public FileStream? Stream { get; set; }
        public IncrementalHash? Hash { get; set; }
        public long Written { get; set; }
        /// <summary>Set once the file is refused: later chunks are swallowed, the final one is answered with it.</summary>
        public string? FailCode { get; set; }
    }

    private readonly record struct CachedHash(long Size, long MtimeTicks, string Sha256);

    private readonly MirrorTarget _target;
    private readonly Action<string> _log;
    private readonly Dictionary<MirrorRoot, MirrorManifest> _manifests = [];
    private readonly Dictionary<MirrorRoot, Dictionary<string, CachedHash>> _hashes = [];
    private readonly Dictionary<MirrorRoot, string> _lastUnavailable = [];
    private Pending? _pending;

    public MirrorWriter(MirrorTarget target, Action<string> log)
    {
        _target = target ?? throw new ArgumentNullException(nameof(target));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    /// <summary>The temp file of the unfinished file, or null (tests).</summary>
    public string? UnfinishedTempPath => _pending?.TempPath;

    // ------------------------------------------------------------------ scan (step 1)

    /// <summary>
    /// Lists the target folder of <paramref name="root"/>: every regular file below it with size,
    /// mtime (epoch ms) and sha256, skipping the top-level <c>dev</c> folder (any case), temp
    /// files, links and junctions (never followed) and names the mirror could not hold. Discards
    /// an unfinished file first. A missing root folder lists as empty (nothing written yet); a
    /// root that is off, or whose folder cannot be read, gives <see cref="MirrorScanResult.Files"/> null.
    /// </summary>
    public MirrorScanResult Scan(MirrorRoot root)
    {
        DiscardUnfinished("scan request");
        FlushManifests();
        var wire = PipeSerializer.Wire(root);
        var rootDir = _target.RootDir(root);
        if (rootDir is null) return Unavailable(root, "root is off");
        if (AnchorMissing(root)) return Unavailable(root, "the vault or companion folder is missing");
        if (MirrorPathRules.CheckNoLinks(LinkStart(rootDir), rootDir) is { } linkWhy) return Unavailable(root, $"the way to the target folder is not usable ({linkWhy})");

        switch (MirrorPathRules.Probe(rootDir))
        {
            case MirrorPathRules.Entry.Missing:
                ClearUnavailable(root);
                _hashes.Remove(root);
                return new MirrorScanResult(root, []);
            case MirrorPathRules.Entry.Directory:
                break;
            default:
                return Unavailable(root, "the target folder is a link, a file or cannot be checked");
        }

        var files = new List<MirrorFile>();
        var oldCache = _hashes.GetValueOrDefault(root) ?? [];
        var newCache = new Dictionary<string, CachedHash>(StringComparer.OrdinalIgnoreCase);
        int skippedLinks = 0, skippedNames = 0, unreadable = 0;
        var stack = new Stack<(string Dir, string Prefix)>();
        stack.Push((rootDir, ""));
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = false,
            IgnoreInaccessible = false,
            AttributesToSkip = 0,
            ReturnSpecialDirectories = false,
            MatchType = MatchType.Simple,
        };
        while (stack.Count > 0)
        {
            var (dir, prefix) = stack.Pop();
            List<FileSystemInfo> entries;
            try
            {
                entries = new DirectoryInfo(dir).EnumerateFileSystemInfos("*", options).ToList();
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException)
            {
                if (prefix.Length == 0) return Unavailable(root, $"the target folder cannot be read ({e.GetType().Name})");
                // A folder left out only makes its files look missing: the service writes them
                // again (refused if they cannot be written); it never deletes because of that.
                unreadable++;
                continue;
            }
            foreach (var info in entries)
            {
                var rel = prefix + info.Name;
                if (prefix.Length == 0 && string.Equals(info.Name, "dev", StringComparison.OrdinalIgnoreCase)) continue;
                if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    var probe = MirrorPathRules.Probe(info.FullName);
                    if (probe is MirrorPathRules.Entry.Link or MirrorPathRules.Entry.Unknown or MirrorPathRules.Entry.Missing)
                    {
                        skippedLinks++;
                        continue;
                    }
                }
                if ((info.Attributes & FileAttributes.Directory) != 0)
                {
                    stack.Push((info.FullName, rel + "/"));
                    continue;
                }
                if (MirrorPathRules.IsTempName(info.Name)) continue;
                if (!MirrorPathRules.IsValidRelative(rel))
                {
                    skippedNames++;
                    continue;
                }
                var fi = (FileInfo)info;
                try
                {
                    fi.Refresh();
                    var size = fi.Length;
                    var mtime = fi.LastWriteTimeUtc;
                    string sha;
                    if (oldCache.TryGetValue(fi.FullName, out var c) && c.Size == size && c.MtimeTicks == mtime.Ticks)
                    {
                        sha = c.Sha256;
                    }
                    else
                    {
                        using var fs = new FileStream(fi.FullName, FileMode.Open, FileAccess.Read,
                            FileShare.ReadWrite | FileShare.Delete, 81920, FileOptions.SequentialScan);
                        sha = Convert.ToHexStringLower(SHA256.HashData(fs));
                    }
                    newCache[fi.FullName] = new CachedHash(size, mtime.Ticks, sha);
                    files.Add(new MirrorFile(rel, size, EpochMs(mtime), sha));
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    // Left out: it looks missing to the service, which then rewrites it, never deletes it.
                    unreadable++;
                }
            }
        }
        _hashes[root] = newCache;
        ClearUnavailable(root);
        if (skippedLinks + skippedNames + unreadable > 0)
            _log($"mirror {wire}: scan left out {skippedLinks} link(s), {skippedNames} unusable name(s), {unreadable} unreadable entr(y/ies)");
        files.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        return new MirrorScanResult(root, files);
    }

    private MirrorScanResult Unavailable(MirrorRoot root, string why)
    {
        // Logged when the reason changes, not every round.
        if (!_lastUnavailable.TryGetValue(root, out var last) || last != why)
        {
            _lastUnavailable[root] = why;
            _log($"warning: mirror {PipeSerializer.Wire(root)}: {why}; the service skips this root");
        }
        return new MirrorScanResult(root, null, why);
    }

    private void ClearUnavailable(MirrorRoot root)
    {
        if (_lastUnavailable.Remove(root)) _log($"mirror {PipeSerializer.Wire(root)}: target available again");
    }

    // ------------------------------------------------------------------ put (step 4)

    /// <summary>
    /// One chunk of a file. Returns the <c>mirror_ack</c> for a final chunk, null for any other
    /// (non-final puts have no answer, docs/13 §3.2).
    /// </summary>
    public PipeMirrorAck? Put(PipeMirrorPut put)
    {
        ArgumentNullException.ThrowIfNull(put);
        Pending p;
        if (put.Offset == 0)
        {
            DiscardUnfinished("a new file starts");
            p = Start(put);
            _pending = p;
        }
        else if (_pending is { } cur && cur.Root == put.Root && cur.Path == put.Path && cur.Sha256 == put.Sha256 && cur.Size == put.Size)
        {
            p = cur;
            if (p.FailCode is null && p.Written != put.Offset) Fail(p, Codes.BadOffset, $"chunk at {put.Offset}, expected {p.Written}");
        }
        else
        {
            // A continuation of nothing (discarded by a scan or a reconnect) or of another file.
            DiscardUnfinished("a chunk of another file");
            p = new Pending { Root = put.Root, Path = put.Path, Sha256 = put.Sha256, Size = put.Size };
            _pending = p;
            Fail(p, Codes.BadOffset, "no file was started at offset 0");
        }

        if (p.FailCode is null) Append(p, put);
        if (!put.Final) return null;

        _pending = null;
        var code = p.FailCode ?? Complete(p, put.Mtime);
        CloseAndDelete(p);
        return new PipeMirrorAck(put.Root, put.Path, code is null, code);
    }

    private Pending Start(PipeMirrorPut put)
    {
        var p = new Pending { Root = put.Root, Path = put.Path, Sha256 = put.Sha256, Size = put.Size };
        var rootDir = _target.RootDir(put.Root);
        if (rootDir is null)
        {
            Fail(p, Codes.RootUnavailable, "root is off");
            return p;
        }
        var full = MirrorPathRules.Resolve(rootDir, put.Path);
        if (full is null)
        {
            Fail(p, Codes.BadPath, "path breaks the mirror path rules");
            return p;
        }
        if (AnchorMissing(put.Root))
        {
            Fail(p, Codes.RootUnavailable, "the vault or companion folder is missing");
            return p;
        }
        p = new Pending { Root = put.Root, Path = put.Path, Sha256 = put.Sha256, Size = put.Size, RootDir = rootDir, FinalPath = full };
        try
        {
            var parent = Path.GetDirectoryName(full)!;
            if (MirrorPathRules.CheckNoLinks(LinkStart(rootDir), full) is { } why)
            {
                Fail(p, Codes.BadPath, why);
                return p;
            }
            Directory.CreateDirectory(parent);
            // Again after creating: a link could have been put in place meanwhile.
            if (MirrorPathRules.CheckNoLinks(LinkStart(rootDir), full) is { } why2)
            {
                Fail(p, Codes.BadPath, why2);
                return p;
            }
            if (MirrorPathRules.Probe(full) is not (MirrorPathRules.Entry.Missing or MirrorPathRules.Entry.File))
            {
                Fail(p, Codes.NotAFile, "a folder of that name exists");
                return p;
            }
            p.TempPath = $"{full}.tmp-{Environment.ProcessId}-{RandomNumberGenerator.GetHexString(8, lowercase: true)}";
            p.Stream = new FileStream(p.TempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            p.Hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            Fail(p, Codes.Failed, $"cannot start the file ({e.GetType().Name})");
        }
        return p;
    }

    private void Append(Pending p, PipeMirrorPut put)
    {
        byte[] data;
        try
        {
            data = Convert.FromBase64String(put.Data);
        }
        catch (FormatException)
        {
            Fail(p, Codes.BadSize, "chunk data is not base64");
            return;
        }
        if (data.Length > PipeProtocol.MaxMirrorChunkBytes)
        {
            Fail(p, Codes.BadSize, "chunk larger than 1 MiB");
            return;
        }
        if (p.Written + data.Length > p.Size)
        {
            Fail(p, Codes.BadSize, "more data than the file size");
            return;
        }
        try
        {
            p.Stream!.Write(data);
            p.Hash!.AppendData(data);
            p.Written += data.Length;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Fail(p, Codes.Failed, $"write failed ({e.GetType().Name})");
        }
    }

    /// <summary>Checks and moves the finished temp file into place; null on success, else the code.</summary>
    private string? Complete(Pending p, long mtime)
    {
        if (p.Written != p.Size)
        {
            Fail(p, Codes.BadSize, $"final chunk at {p.Written} of {p.Size} bytes");
            return p.FailCode;
        }
        var sha = Convert.ToHexStringLower(p.Hash!.GetHashAndReset());
        if (!string.Equals(sha, p.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            Fail(p, Codes.BadHash, "sha256 does not match");
            return p.FailCode;
        }
        try
        {
            p.Stream!.Flush(flushToDisk: true);
            p.Stream.Dispose();
            p.Stream = null;
            var stamp = FromEpochMs(mtime);
            if (stamp is { } t) File.SetLastWriteTimeUtc(p.TempPath!, t);
            // Right before the replace: no link may have appeared on the way, and the target is a file or nothing.
            if (MirrorPathRules.CheckNoLinks(LinkStart(p.RootDir!), p.FinalPath!) is { } why)
            {
                Fail(p, Codes.BadPath, why);
                return p.FailCode;
            }
            if (MirrorPathRules.Probe(p.FinalPath!) is not (MirrorPathRules.Entry.Missing or MirrorPathRules.Entry.File))
            {
                Fail(p, Codes.NotAFile, "a folder of that name exists");
                return p.FailCode;
            }
            File.Move(p.TempPath!, p.FinalPath!, overwrite: true);
            p.TempPath = null;
            if (stamp is { } t2 && File.GetLastWriteTimeUtc(p.FinalPath!) != t2) File.SetLastWriteTimeUtc(p.FinalPath!, t2);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            Fail(p, Codes.Failed, $"replace failed ({e.GetType().Name})");
            return p.FailCode;
        }

        if (!Manifest(p.Root, p.RootDir!).Add(p.Path))
            _log($"warning: mirror {PipeSerializer.Wire(p.Root)}: a written file is not in the saved manifest (it will not be deleted after a restart)");
        try
        {
            var fi = new FileInfo(p.FinalPath!);
            if (!_hashes.TryGetValue(p.Root, out var cache)) _hashes[p.Root] = cache = new(StringComparer.OrdinalIgnoreCase);
            cache[fi.FullName] = new CachedHash(fi.Length, fi.LastWriteTimeUtc.Ticks, sha);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return null;
    }

    // ------------------------------------------------------------------ delete (step 5)

    /// <summary>Deletes a file the mirror wrote before; anything else is refused (<c>ok:false</c>).</summary>
    public PipeMirrorAck Delete(PipeMirrorDelete delete)
    {
        ArgumentNullException.ThrowIfNull(delete);
        var code = DeleteCore(delete.Root, delete.Path);
        return new PipeMirrorAck(delete.Root, delete.Path, code is null, code);
    }

    private string? DeleteCore(MirrorRoot root, string path)
    {
        var wire = PipeSerializer.Wire(root);
        var rootDir = _target.RootDir(root);
        if (rootDir is null) return Refuse(wire, "delete", path, Codes.RootUnavailable, "root is off");
        var full = MirrorPathRules.Resolve(rootDir, path);
        if (full is null) return Refuse(wire, "delete", path, Codes.BadPath, "path breaks the mirror path rules");
        // A vault that went away would make the file look gone and drop it from the manifest.
        if (AnchorMissing(root)) return Refuse(wire, "delete", path, Codes.RootUnavailable, "the vault or companion folder is missing");
        var manifest = Manifest(root, rootDir);
        if (!manifest.Contains(path)) return Refuse(wire, "delete", path, Codes.NotMirrored, "not a file the mirror wrote");
        if (MirrorPathRules.CheckNoLinks(LinkStart(rootDir), full) is { } why) return Refuse(wire, "delete", path, Codes.BadPath, why);
        switch (MirrorPathRules.Probe(full))
        {
            case MirrorPathRules.Entry.Missing:
                manifest.Remove(path);
                return null;
            case MirrorPathRules.Entry.File:
                break;
            default:
                return Refuse(wire, "delete", path, Codes.NotAFile, "not a regular file");
        }
        try
        {
            File.Delete(full);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return Refuse(wire, "delete", path, Codes.Failed, $"delete failed ({e.GetType().Name})");
        }
        manifest.Remove(path);
        _hashes.GetValueOrDefault(root)?.Remove(full);
        return null;
    }

    // ------------------------------------------------------------------ unfinished file (step 6)

    /// <summary>
    /// Discards the unfinished file, if any (its temp file is deleted; the target is untouched).
    /// Called on a scan, on a put at offset 0, and by the pipe-detach path when the connection ends.
    /// </summary>
    public void DiscardUnfinished(string why)
    {
        var p = _pending;
        if (p is null) return;
        _pending = null;
        if (p.TempPath is not null && p.FailCode is null)
            _log($"mirror {PipeSerializer.Wire(p.Root)}: unfinished file discarded ({why})");
        CloseAndDelete(p);
    }

    /// <summary>The pipe connection ended: discards the unfinished file and saves the manifests.</summary>
    public void ConnectionEnded()
    {
        DiscardUnfinished("the pipe connection ended");
        FlushManifests();
    }

    public void Dispose()
    {
        DiscardUnfinished("closing");
        FlushManifests();
    }

    private void FlushManifests()
    {
        foreach (var m in _manifests.Values) m.Flush();
    }

    private bool AnchorMissing(MirrorRoot root) => _target.AnchorFor(root) is { } anchor && !Directory.Exists(anchor);

    /// <summary>Where the link walk starts: the target's trust anchor, else the root's parent (so the root itself is checked).</summary>
    private string LinkStart(string rootDir) =>
        _target.LinkCheckFrom ?? Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDir)))!;

    private void Fail(Pending p, string code, string why)
    {
        if (p.FailCode is not null) return;
        p.FailCode = code;
        Refuse(PipeSerializer.Wire(p.Root), "write", p.Path, code, why);
        CloseAndDelete(p);
    }

    private static void CloseAndDelete(Pending p)
    {
        try { p.Stream?.Dispose(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        p.Stream = null;
        p.Hash?.Dispose();
        p.Hash = null;
        if (p.TempPath is { } temp)
        {
            try { File.Delete(temp); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            p.TempPath = null;
        }
    }

    // Refusals already logged (root, what, path, code): a refusal that repeats every round is
    // logged once, not every 60 s. Bounded; cleared when full.
    private readonly HashSet<string> _refusalsLogged = new(StringComparer.OrdinalIgnoreCase);
    private const int MaxRefusalsRemembered = 2000;

    private string Refuse(string wire, string what, string path, string code, string why)
    {
        if (_refusalsLogged.Count >= MaxRefusalsRemembered) _refusalsLogged.Clear();
        if (_refusalsLogged.Add($"{wire}|{what}|{code}|{path}"))
            _log($"warning: mirror {wire}: {what} of \"{Printable(path)}\" refused ({code}: {why}); not logged again for this file");
        return code;
    }

    private MirrorManifest Manifest(MirrorRoot root, string rootDir)
    {
        if (!_manifests.TryGetValue(root, out var m))
            _manifests[root] = m = MirrorManifest.Load(_target.StateDir, PipeSerializer.Wire(root), rootDir, _log);
        return m;
    }

    /// <summary>Paths in the log: control characters replaced, at most 200 characters.</summary>
    private static string Printable(string s)
    {
        var chars = s.Take(200).Select(c => char.IsControl(c) ? '?' : c).ToArray();
        return s.Length > 200 ? new string(chars) + "…" : new string(chars);
    }

    private static long EpochMs(DateTime utc) => Math.Max(0, new DateTimeOffset(utc, TimeSpan.Zero).ToUnixTimeMilliseconds());

    private static DateTime? FromEpochMs(long ms)
    {
        try
        {
            return DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime;
        }
        catch (ArgumentOutOfRangeException)
        {
            return null;
        }
    }
}
