using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ShadowTray;

/// <summary>
/// The files the mirror itself wrote into one root's target folder (docs/13 §7.4 step 5): only
/// these may be deleted on the service's request. Case-insensitive like the PC file system.
/// </summary>
/// <remarks>
/// <para>
/// Kept in a tray-owned folder (<see cref="MirrorTarget.StateDir"/>), not inside the target:
/// the daily target lies inside the vault, which is synced (a manifest there could travel back
/// to the Pi's clone and be mirrored onto itself), and the live data target is the folder the
/// development Core reads. One file per root and per target folder: its name carries a hash of
/// the folder's full path, and the path itself is stored and compared on load, so switching
/// from rehearsal to live (T23.2) starts with an empty manifest and never authorises a delete
/// in a folder the mirror has not written to.
/// </para>
/// <para>
/// Small: just the relative paths. Written atomically (temp file in the same folder, then a
/// replace): removals at once, additions in batches (<see cref="Add"/>); a path already listed
/// causes no write, so a steady mirror rewrites nothing. An unreadable or foreign manifest loads as empty (the safe side: fewer deletes).
/// </para>
/// </remarks>
public sealed class MirrorManifest
{
    private const int FormatVersion = 1;

    private readonly string _file;
    private readonly string _rootDir;
    private readonly Action<string> _log;
    private readonly HashSet<string> _paths = new(StringComparer.OrdinalIgnoreCase);

    private MirrorManifest(string file, string rootDir, Action<string> log)
    {
        _file = file;
        _rootDir = rootDir;
        _log = log;
    }

    /// <summary>The manifest file (for tests and the log).</summary>
    public string FilePath => _file;

    public bool Contains(string relativePath) => _paths.Contains(relativePath);

    public int Count => _paths.Count;

    /// <summary>The manifest file of <paramref name="rootDir"/> under <paramref name="stateDir"/>.</summary>
    public static string FileFor(string stateDir, string rootName, string rootDir)
    {
        var key = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDir)).ToUpperInvariant();
        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..16];
        return Path.Combine(stateDir, $"{rootName}-{hash}.json");
    }

    /// <summary>Loads the manifest of <paramref name="rootDir"/>; empty when there is none or it cannot be used.</summary>
    public static MirrorManifest Load(string stateDir, string rootName, string rootDir, Action<string> log)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootDir));
        var m = new MirrorManifest(FileFor(stateDir, rootName, full), full, log);
        if (!File.Exists(m._file)) return m;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllBytes(m._file));
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object ||
                !o.TryGetProperty("version", out var v) || v.ValueKind != JsonValueKind.Number || v.GetInt32() != FormatVersion ||
                !o.TryGetProperty("root", out var r) || r.ValueKind != JsonValueKind.String ||
                !string.Equals(r.GetString(), full, StringComparison.OrdinalIgnoreCase) ||
                !o.TryGetProperty("paths", out var p) || p.ValueKind != JsonValueKind.Array)
            {
                log($"warning: mirror manifest {Path.GetFileName(m._file)} is not for this folder or not readable; starting empty (files written before are not deleted)");
                return m;
            }
            foreach (var e in p.EnumerateArray())
            {
                // An entry that is not a valid mirror path never authorises a delete.
                if (e.ValueKind == JsonValueKind.String && e.GetString() is { } s && MirrorPathRules.IsValidRelative(s)) m._paths.Add(s);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or FormatException or InvalidOperationException)
        {
            log($"warning: mirror manifest {Path.GetFileName(m._file)} unreadable ({e.GetType().Name}); starting empty (files written before are not deleted)");
            m._paths.Clear();
        }
        return m;
    }

    /// <summary>New entries saved together at most this many at a time (see <see cref="Add"/>).</summary>
    public const int SaveEvery = 64;

    private int _unsaved;

    /// <summary>
    /// Records a file the mirror wrote. New entries are saved in batches (every
    /// <see cref="SaveEvery"/>, and on <see cref="Flush"/>: each scan, connection end and
    /// shutdown), so a first sync of many files does not rewrite the manifest once per file.
    /// Losing unsaved entries in a crash is the safe side: those files are only never deleted.
    /// False when a save was due and failed (the entry stays in memory).
    /// </summary>
    public bool Add(string relativePath)
    {
        if (!_paths.Add(relativePath)) return true;
        return ++_unsaved < SaveEvery || Save();
    }

    /// <summary>
    /// Forgets a file (deleted or gone); saved at once when it was listed, so an entry never
    /// outlives its file across a crash (it would authorise deleting a later file of that name).
    /// </summary>
    public bool Remove(string relativePath) => !_paths.Remove(relativePath) || Save();

    /// <summary>Saves pending new entries, if any.</summary>
    public bool Flush() => _unsaved == 0 || Save();

    private bool Save()
    {
        _unsaved = 0;
        var dir = Path.GetDirectoryName(_file)!;
        var temp = $"{_file}.tmp-{Environment.ProcessId}-{RandomNumberGenerator.GetHexString(8, lowercase: true)}";
        try
        {
            Directory.CreateDirectory(dir);
            using (var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var w = new Utf8JsonWriter(fs))
            {
                w.WriteStartObject();
                w.WriteNumber("version", FormatVersion);
                w.WriteString("root", _rootDir);
                w.WriteStartArray("paths");
                foreach (var p in _paths.Order(StringComparer.OrdinalIgnoreCase)) w.WriteStringValue(p);
                w.WriteEndArray();
                w.WriteEndObject();
                w.Flush();
                fs.Flush(flushToDisk: true);
            }
            File.Move(temp, _file, overwrite: true);
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _log($"warning: mirror manifest could not be saved ({e.GetType().Name})");
            TryDelete(temp);
            _unsaved = Math.Max(_unsaved, 1); // retried on the next flush
            return false;
        }
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}
