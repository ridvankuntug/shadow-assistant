using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// The Pi side of the mirror as the scripted Core socket answers it (docs/13 §7.4): roots of
/// in-memory files, 1 MiB chunks, <c>error</c> codes. Requests are recorded.
/// </summary>
internal sealed class FakeMirrorCore
{
    public const int ChunkBytes = PipeProtocol.MaxMirrorChunkBytes;

    private readonly object _gate = new();
    private readonly Dictionary<string, Dictionary<string, (byte[] Data, long Mtime)>> _roots = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _rootErrors = new(StringComparer.Ordinal);

    public ConcurrentQueue<JsonElement> Requests { get; } = new();

    /// <summary>When set, <c>mirror_get</c> is recorded but not answered.</summary>
    public volatile bool HoldGets;

    /// <summary>Rewrites the <c>mirror_list</c> text for a root (requested root, json) before it is sent.</summary>
    public Func<string, string, string>? TamperList { get; set; }

    /// <summary>Called after a chunk was answered (root, path, offset), e.g. to change the file mid-transfer.</summary>
    public Action<string, string, long>? AfterChunk { get; set; }

    public void Set(string root, string path, byte[] data, long mtime = 1_700_000_000_000)
    {
        lock (_gate)
        {
            if (!_roots.TryGetValue(root, out var files)) _roots[root] = files = new(StringComparer.Ordinal);
            files[path] = (data, mtime);
        }
    }

    public void Remove(string root, string path)
    {
        lock (_gate) _roots[root].Remove(path);
    }

    public void FailRoot(string root, string code)
    {
        lock (_gate) _rootErrors[root] = code;
    }

    public void Attach(FakeSocket s) => s.OnSent = OnSent;

    public List<JsonElement> Gets() => Requests.Where(r => r.GetProperty("type").GetString() == "mirror_get").ToList();

    public List<JsonElement> Lists() => Requests.Where(r => r.GetProperty("type").GetString() == "mirror_list_request").ToList();

    private void OnSent(FakeSocket s, string text)
    {
        var e = JsonDocument.Parse(text).RootElement.Clone();
        var type = e.GetProperty("type").GetString();
        if (type is not ("mirror_list_request" or "mirror_get")) return;
        Requests.Enqueue(e);
        var id = e.GetProperty("requestId").GetString()!;
        var root = e.GetProperty("root").GetString()!;
        string reply;
        lock (_gate)
        {
            if (_rootErrors.TryGetValue(root, out var code))
            {
                s.PushText(JsonSerializer.Serialize(new { type = "error", requestId = id, code, message = "root unavailable" }));
                return;
            }
            var files = _roots.TryGetValue(root, out var f) ? f : new Dictionary<string, (byte[] Data, long Mtime)>();
            if (type == "mirror_list_request")
            {
                var list = files.OrderBy(kv => kv.Key, StringComparer.Ordinal)
                    .Select(kv => new { path = kv.Key, size = kv.Value.Data.LongLength, mtime = kv.Value.Mtime, sha256 = Sha(kv.Value.Data) });
                reply = JsonSerializer.Serialize(new { type = "mirror_list", requestId = id, root, files = list });
                if (TamperList is { } tamper) reply = tamper(root, reply);
            }
            else
            {
                if (HoldGets) return;
                var path = e.GetProperty("path").GetString()!;
                var offset = e.GetProperty("offset").GetInt64();
                if (!files.TryGetValue(path, out var file))
                {
                    s.PushText(JsonSerializer.Serialize(new { type = "error", requestId = id, code = "mirror_not_found", message = "not found" }));
                    return;
                }
                var length = (int)Math.Min(ChunkBytes, file.Data.LongLength - offset);
                var data = Convert.ToBase64String(file.Data, (int)offset, length);
                reply = JsonSerializer.Serialize(new
                {
                    type = "mirror_chunk", requestId = id, root, path, sha256 = Sha(file.Data), size = file.Data.LongLength, offset, data,
                    final = offset + length == file.Data.LongLength,
                });
            }
        }
        s.PushText(reply);
        if (type == "mirror_get") AfterChunk?.Invoke(root, e.GetProperty("path").GetString()!, e.GetProperty("offset").GetInt64());
    }

    public static string Sha(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
}

/// <summary>
/// The tray's mirror writer as docs/13 §7.4 describes it, over a temp folder: scan, chunked
/// writes checked by size and hash, a manifest of written files for deletes. Survives tray
/// reconnections (the folder and manifest are the tray's, not the connection's).
/// </summary>
internal sealed class FakeMirrorTray(string dir)
{
    private readonly object _gate = new();
    private MemoryStream? _current;
    private string? _currentKey;

    public HashSet<string> Manifest { get; } = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>"root:path" entries whose next final put is answered <c>ok:false</c>.</summary>
    public HashSet<string> RefuseOnce { get; } = new(StringComparer.Ordinal);
    /// <summary>A well-behaved tray skips <c>dev/</c>; false makes it list it (the service must still never delete it).</summary>
    public bool SkipDev { get; set; } = true;
    /// <summary>When set, final puts are not answered (and not written).</summary>
    public volatile bool HoldAcks;
    /// <summary>Roots answered as the tray answers a root that is off: one entry the pipe schema refuses (docs/13 §3.2).</summary>
    public HashSet<MirrorRoot> OffRoots { get; } = [];

    public string RootDir(string root) => Path.Combine(dir, root);

    public string FilePath(string root, string path) => Path.Combine(RootDir(root), path.Replace('/', '\\'));

    public void Seed(string root, string path, byte[] data, bool mirrored = true)
    {
        var full = FilePath(root, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllBytes(full, data);
        if (mirrored) lock (_gate) Manifest.Add($"{root}:{path}");
    }

    public async Task HandleAsync(FakeTray tray, PipeMessage m)
    {
        switch (m)
        {
            case PipeMirrorScanRequest req:
                await tray.SendAsync(Scan(req.Root));
                break;
            case PipeMirrorPut put:
                if (Put(put) is { } ack) await tray.SendAsync(ack);
                break;
            case PipeMirrorDelete del:
                await tray.SendAsync(Delete(del));
                break;
        }
    }

    private PipeMirrorScan Scan(MirrorRoot root)
    {
        if (OffRoots.Contains(root)) return new PipeMirrorScan(root, [new MirrorFile("", 0, 0, "")]);
        var rootDir = RootDir(PipeSerializer.Wire(root));
        var files = new List<MirrorFile>();
        if (Directory.Exists(rootDir))
        {
            foreach (var full in Directory.EnumerateFiles(rootDir, "*", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(rootDir, full).Replace('\\', '/');
                if (SkipDev && rel.StartsWith("dev/", StringComparison.OrdinalIgnoreCase)) continue;
                var bytes = File.ReadAllBytes(full);
                files.Add(new MirrorFile(rel, bytes.LongLength, new DateTimeOffset(File.GetLastWriteTimeUtc(full)).ToUnixTimeMilliseconds(), FakeMirrorCore.Sha(bytes)));
            }
        }
        return new PipeMirrorScan(root, files);
    }

    private PipeMirrorAck? Put(PipeMirrorPut put)
    {
        var root = PipeSerializer.Wire(put.Root);
        var key = $"{root}:{put.Path}";
        lock (_gate)
        {
            // An unfinished file is discarded by a put at offset 0 (the service dropped it).
            if (put.Offset == 0)
            {
                _current = new MemoryStream();
                _currentKey = key;
            }
            if (_current is null || _currentKey != key || _current.Length != put.Offset)
                return new PipeMirrorAck(put.Root, put.Path, false, "bad_offset");
            _current.Write(Convert.FromBase64String(put.Data));
            if (!put.Final) return null;
            var bytes = _current.ToArray();
            _current = null;
            _currentKey = null;
            if (HoldAcks) return null;
            if (bytes.LongLength != put.Size || FakeMirrorCore.Sha(bytes) != put.Sha256)
                return new PipeMirrorAck(put.Root, put.Path, false, "bad_hash");
            if (RefuseOnce.Remove(key)) return new PipeMirrorAck(put.Root, put.Path, false, "bad_hash");
            var full = FilePath(root, put.Path);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            File.WriteAllBytes(full, bytes);
            File.SetLastWriteTimeUtc(full, DateTimeOffset.FromUnixTimeMilliseconds(put.Mtime).UtcDateTime);
            Manifest.Add(key);
            return new PipeMirrorAck(put.Root, put.Path, true);
        }
    }

    private PipeMirrorAck Delete(PipeMirrorDelete del)
    {
        var root = PipeSerializer.Wire(del.Root);
        lock (_gate)
        {
            if (!Manifest.Remove($"{root}:{del.Path}")) return new PipeMirrorAck(del.Root, del.Path, false, "not_mirrored");
            File.Delete(FilePath(root, del.Path));
            return new PipeMirrorAck(del.Root, del.Path, true);
        }
    }
}

/// <summary>
/// The service side of the mirror (docs/13 §7.4, T14.6): the whole service body between a
/// scripted Core (<see cref="FakeMirrorCore"/>) and a fake tray on a real pipe writing into a
/// temp folder (<see cref="FakeMirrorTray"/>). Manual clock; the 60 s interval is 4 s here.
/// </summary>
public sealed class MirrorTests : IAsyncDisposable
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;
    private static readonly SecurityIdentifier SystemSid = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly int MySession = PipeNative.SessionOfProcess(Environment.ProcessId)!.Value;
    private static readonly ConsoleSession MyConsole = new(MySession, Me);
    // A duration no other timer of the service uses, so FireAsync moves exactly the mirror's tick.
    private static readonly TimeSpan Interval = TimeSpan.FromSeconds(4);
    // The tray timeout (60 s in the service); also a duration no other timer uses.
    private static readonly TimeSpan TrayTimeout = TimeSpan.FromSeconds(7);

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-mirror-" + Guid.NewGuid().ToString("N"));
    private readonly string _pipeName = "ShadowAssistant.Test." + Guid.NewGuid().ToString("N");
    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly PipeServer _pipe;
    private readonly AgentWorker _worker;
    private readonly List<FakeTray> _trays = [];
    private readonly FakeMirrorCore _core = new();
    private readonly FakeMirrorTray _target;

    private static readonly byte[] Big = MakeBytes(FakeMirrorCore.ChunkBytes * 2 + 512 * 1024, 42);

    public MirrorTests()
    {
        var paths = new AgentPaths(Path.Combine(_dir, "service"));
        Directory.CreateDirectory(paths.AgentDir);
        File.WriteAllText(paths.SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700}}""");
        File.WriteAllBytes(paths.TokenFile, AgentConfigLoader.ProtectToken(AgentLinkTests.TokenValue));
        _target = new FakeMirrorTray(Path.Combine(_dir, "target"));
        _sockets = new FakeSocketFactory(_time) { Configure = _core.Attach };
        var console = new FakeConsole(MyConsole);
        _pipe = new PipeServer(
            new PipeServerOptions { PipeName = _pipeName, ServiceSid = SystemSid, ConsolePoll = TimeSpan.FromMinutes(10), CreateRetry = TimeSpan.FromMilliseconds(100) },
            console, new PipePeerInspector(), new FakeImageCheck(true), TimeProvider.System, _log, _audit);
        _worker = new AgentWorker(paths, _time, _sockets, _audit, _log,
            new AgentPcParts(console, new FakePower(), new SessionEvents(), _pipe, new TrayHubOptions { Version = "0.2.61" },
                new MirrorOptions { Interval = Interval, TrayTimeout = TrayTimeout }));
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var t in _trays) await t.DisposeAsync();
        await _worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
        _worker.Dispose();
        try { Directory.Delete(_dir, recursive: true); }
        catch (IOException) { }
        Assert.DoesNotContain(_log.Lines, l => l.Contains(AgentLinkTests.TokenValue, StringComparison.Ordinal));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("mirror round failed", StringComparison.Ordinal));
    }

    private static byte[] MakeBytes(int length, int seed)
    {
        var b = new byte[length];
        new Random(seed).NextBytes(b);
        return b;
    }

    private static byte[] Text(string s) => Encoding.UTF8.GetBytes(s);

    private MirrorSync Mirror => _worker.Mirror!;

    /// <summary>Starts the service body and welcomes socket <paramref name="index"/> as the Pi.</summary>
    private async Task<FakeSocket> StartAsync()
    {
        var listening = new TaskCompletionSource();
        _pipe.Listening += _ => listening.TrySetResult();
        await _worker.StartAsync(CancellationToken.None);
        await listening.Task.WaitAsync(TimeSpan.FromSeconds(30));
        return await WelcomeAsync(0);
    }

    private async Task<FakeSocket> WelcomeAsync(int index)
    {
        await Wait.UntilAsync(() => _sockets.Count > index && !_sockets[index].Sent.IsEmpty, $"hello on socket {index}");
        var s = _sockets[index];
        s.PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""");
        await Wait.UntilAsync(() => _worker.Link?.Status.Pi == LinkPi.Connected && _worker.Mirror is not null, "connected");
        return s;
    }

    private async Task<FakeTray> AttachAsync()
    {
        var tray = await FakeTray.ConnectAsync(_pipeName, onMessage: _target.HandleAsync);
        _trays.Add(tray);
        return tray;
    }

    private Task RoundsFinishedAsync(int n) => Wait.UntilAsync(() => Mirror.Finished >= n, $"{n} mirror round(s) finished");

    /// <summary>A ping first (the 15 s watchdog restarts), then the mirror's tick.</summary>
    private async Task TickAsync(FakeSocket s)
    {
        var pongs = s.Sent.Count(t => t.Contains("\"pong\"", StringComparison.Ordinal));
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => s.Sent.Count(t => t.Contains("\"pong\"", StringComparison.Ordinal)) > pongs, "pong");
        await _time.FireAsync(Interval);
    }

    private static List<T> Of<T>(FakeTray tray) => tray.All.OfType<T>().ToList();

    private static int MirrorMessages(FakeTray tray) =>
        tray.All.Count(m => m is PipeMirrorScanRequest or PipeMirrorPut or PipeMirrorDelete);

    private void SeedCore()
    {
        _core.Set("data", "a.json", Text("""{"a":1}"""));
        _core.Set("data", "notes/x.md", Text("# x"));
        _core.Set("data", "big.bin", Big);
        _core.Set("data", "empty.txt", []);
        _core.Set("daily", "2026/12/05.md", Text("today"));
    }

    [Fact]
    public async Task First_sync_to_an_empty_tray_writes_every_file_and_reassembles_a_chunked_one()
    {
        SeedCore();
        var s = await StartAsync();
        Assert.Empty(_core.Requests); // welcomed, but no tray yet: no round
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);

        Assert.Equal(Big, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
        Assert.Equal("""{"a":1}""", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal("# x", File.ReadAllText(_target.FilePath("data", "notes/x.md")));
        Assert.Empty(File.ReadAllBytes(_target.FilePath("data", "empty.txt")));
        Assert.Equal("today", File.ReadAllText(_target.FilePath("daily", "2026/12/05.md")));
        // mtime from the Core's listing.
        Assert.Equal(DateTimeOffset.FromUnixTimeMilliseconds(1_700_000_000_000).UtcDateTime, File.GetLastWriteTimeUtc(_target.FilePath("data", "a.json")));

        // The large file came in three chunks, each asked for at the next offset; one put per chunk.
        var bigGets = _core.Gets().Where(g => g.GetProperty("path").GetString() == "big.bin").Select(g => g.GetProperty("offset").GetInt64()).ToList();
        Assert.Equal([0L, FakeMirrorCore.ChunkBytes, 2L * FakeMirrorCore.ChunkBytes], bigGets);
        var bigPuts = Of<PipeMirrorPut>(tray).Where(p => p.Path == "big.bin").ToList();
        Assert.Equal([false, false, true], bigPuts.Select(p => p.Final));
        Assert.All(bigPuts, p => Assert.Equal(1_700_000_000_000, p.Mtime));
        // Scan before list, per root, data first.
        Assert.Equal([MirrorRoot.Data, MirrorRoot.Daily], Of<PipeMirrorScanRequest>(tray).Select(r => r.Root));
        Assert.Equal(["data", "daily"], _core.Lists().Select(l => l.GetProperty("root").GetString()));
        Assert.Empty(Of<PipeMirrorDelete>(tray));
        Assert.Equal(1, Mirror.Rounds);
        _ = s;
    }

    [Fact]
    public async Task The_next_round_fetches_only_new_and_changed_files_and_the_interval_drives_it()
    {
        SeedCore();
        var s = await StartAsync();
        await AttachAsync();
        await RoundsFinishedAsync(1);
        var getsBefore = _core.Gets().Count;

        // Nothing changed: the tick runs a round that fetches nothing.
        await TickAsync(s);
        await RoundsFinishedAsync(2);
        Assert.Equal(getsBefore, _core.Gets().Count);
        Assert.Equal(4, _core.Lists().Count);

        _core.Set("data", "a.json", Text("""{"a":2}"""), mtime: 1_700_000_100_000);
        _core.Set("daily", "2026/12/06.md", Text("tomorrow"));
        await TickAsync(s);
        await RoundsFinishedAsync(3);
        var newGets = _core.Gets().Skip(getsBefore).Select(g => g.GetProperty("path").GetString()).ToList();
        Assert.Equal(["a.json", "2026/12/06.md"], newGets);
        Assert.Equal("""{"a":2}""", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal("tomorrow", File.ReadAllText(_target.FilePath("daily", "2026/12/06.md")));
    }

    [Fact]
    public async Task Files_gone_from_the_Pi_are_deleted_but_never_under_dev_and_never_for_a_root_whose_list_failed()
    {
        _core.Set("data", "keep.json", Text("k"));
        _core.Set("data", "Notes.md", Text("same"));
        _core.FailRoot("daily", "mirror_root_unavailable");
        _target.Seed("data", "keep.json", Text("k"));
        _target.Seed("data", "notes.md", Text("same")); // the same file in another case: neither fetched nor deleted
        _target.Seed("data", "old.json", Text("gone on the Pi"));
        _target.Seed("data", "dev/x.json", Text("dev data"));
        _target.Seed("data", "DEV/y.json", Text("dev data"));
        _target.Seed("daily", "2026/12/01.md", Text("old day"));
        _target.SkipDev = false; // a tray that lists dev/ anyway: the service still never deletes it

        await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);

        Assert.Equal([new PipeMirrorDelete(MirrorRoot.Data, "old.json")], Of<PipeMirrorDelete>(tray));
        Assert.False(File.Exists(_target.FilePath("data", "old.json")));
        Assert.True(File.Exists(_target.FilePath("data", "dev/x.json")));
        Assert.True(File.Exists(_target.FilePath("daily", "2026/12/01.md")));
        Assert.Empty(Of<PipeMirrorPut>(tray));
        Assert.Empty(_core.Gets());
        Assert.Single(_log.Lines, l => l.Contains("mirror daily skipped: the Pi answered mirror_root_unavailable", StringComparison.Ordinal));
    }

    [Fact]
    public async Task An_unavailable_root_is_logged_once_and_still_skipped_every_round()
    {
        _core.Set("data", "a.json", Text("a"));
        _core.FailRoot("daily", "mirror_root_unavailable");
        _target.Seed("daily", "x.md", Text("x"));
        var s = await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);
        await TickAsync(s);
        await RoundsFinishedAsync(2);
        Assert.Single(_log.Lines, l => l.Contains("mirror daily skipped: the Pi answered", StringComparison.Ordinal));
        Assert.Empty(Of<PipeMirrorDelete>(tray));
        Assert.DoesNotContain(_log.Lines, l => l.StartsWith("Warning: Core error frame", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_root_that_is_off_on_the_tray_is_warned_about_once_with_the_reason_and_still_skipped_every_round()
    {
        _core.Set("data", "a.json", Text("a"));
        _core.Set("daily", "x.md", Text("x"));
        _target.OffRoots.Add(MirrorRoot.Daily);
        var s = await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);
        await TickAsync(s);
        await RoundsFinishedAsync(2);

        var warning = Assert.Single(_log.Lines, l => l.StartsWith("Warning:", StringComparison.Ordinal) && l.Contains("mirror_scan", StringComparison.Ordinal));
        Assert.Contains("mirror daily: the tray's mirror_scan was unreadable (", warning, StringComparison.Ordinal);
        // Written by the pipe read loop after it handed the answer on: it may come after the round ended.
        await Wait.UntilAsync(() => _log.Lines.Count(l => l.StartsWith("Debug: invalid tray message dropped (mirror_scan:", StringComparison.Ordinal)) == 2,
            "both refused scans logged at debug level");
        Assert.DoesNotContain(_log.Lines, l => l.StartsWith("Warning: invalid tray message dropped", StringComparison.Ordinal));
        Assert.Single(_log.Lines, l => l.StartsWith("Debug: mirror daily: the tray's mirror_scan was unreadable", StringComparison.Ordinal));
        // Still skipped: no list request, no fetch for daily; data goes on.
        Assert.DoesNotContain(_core.Lists(), r => r.GetProperty("root").GetString() == "daily");
        Assert.DoesNotContain(Of<PipeMirrorPut>(tray), p => p.Root == MirrorRoot.Daily);
        Assert.Contains(Of<PipeMirrorPut>(tray), p => p.Root == MirrorRoot.Data);
    }

    [Fact]
    public async Task A_refused_mirror_scan_no_request_waits_for_is_still_a_warning()
    {
        _core.Set("data", "a.json", Text("a"));
        await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);

        await tray.SendAsync(new PipeMirrorScan(MirrorRoot.Daily, [new MirrorFile("", 0, 0, "")]));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.StartsWith("Warning: invalid tray message dropped (mirror_scan:", StringComparison.Ordinal)),
            "unasked refused scan warned about");
        Assert.DoesNotContain(_log.Lines, l => l.StartsWith("Debug: invalid tray message dropped", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_file_the_tray_refuses_is_sent_again_in_the_next_round()
    {
        _core.Set("data", "a.json", Text("a"));
        _core.Set("data", "b.json", Text("b"));
        _target.RefuseOnce.Add("data:a.json");
        var s = await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);
        Assert.False(File.Exists(_target.FilePath("data", "a.json")));
        Assert.True(File.Exists(_target.FilePath("data", "b.json"))); // the round went on after the refusal

        await TickAsync(s);
        await RoundsFinishedAsync(2);
        Assert.Equal("a", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal(2, Of<PipeMirrorPut>(tray).Count(p => p.Path == "a.json"));
        Assert.Equal(1, Of<PipeMirrorPut>(tray).Count(p => p.Path == "b.json"));
    }

    [Fact]
    public async Task A_file_that_changes_during_its_transfer_is_dropped_this_round_and_fetched_whole_the_next()
    {
        _core.Set("data", "big.bin", Big);
        _core.Set("data", "z.json", Text("z"));
        var changed = MakeBytes(Big.Length, 7);
        _core.AfterChunk = (root, path, offset) =>
        {
            if (path == "big.bin" && offset == 0) _core.Set("data", "big.bin", changed, mtime: 1_700_000_200_000);
        };
        var s = await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);

        // The second chunk named another sha256: no final put for it, the next file still went.
        Assert.DoesNotContain(Of<PipeMirrorPut>(tray), p => p.Path == "big.bin" && p.Final);
        Assert.False(File.Exists(_target.FilePath("data", "big.bin")));
        Assert.Equal("z", File.ReadAllText(_target.FilePath("data", "z.json")));
        Assert.Contains(_log.Lines, l => l.Contains("changed during the transfer", StringComparison.Ordinal));

        _core.AfterChunk = null;
        await TickAsync(s);
        await RoundsFinishedAsync(2);
        Assert.Equal(changed, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
    }

    [Fact]
    public async Task A_drop_of_the_agent_channel_abandons_the_round_and_the_next_connection_recomputes()
    {
        SeedCore();
        _core.HoldGets = true;
        var s = await StartAsync();
        var tray = await AttachAsync();
        await Wait.UntilAsync(() => _core.Gets().Count == 1, "first mirror_get");
        var sentToTray = MirrorMessages(tray);

        s.PushClose(1006);
        await RoundsFinishedAsync(1);
        Assert.Single(_core.Gets()); // nothing more asked
        Assert.Equal(sentToTray, MirrorMessages(tray)); // nothing more sent to the tray
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (agent channel ended)", StringComparison.Ordinal));

        // Reconnect (the backoff runs on the manual clock), then a new round copies everything.
        _core.HoldGets = false;
        for (var i = 0; i < 10 && _sockets.Count < 2; i++)
        {
            _time.Advance(TimeSpan.FromSeconds(1));
            await Task.Delay(20);
        }
        await WelcomeAsync(1);
        await RoundsFinishedAsync(2);
        Assert.Equal(Big, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
        Assert.Equal("today", File.ReadAllText(_target.FilePath("daily", "2026/12/05.md")));
    }

    [Fact]
    public async Task A_tray_that_leaves_abandons_the_round_and_the_next_tray_connection_recomputes()
    {
        SeedCore();
        _target.HoldAcks = true;
        await StartAsync();
        var tray = await AttachAsync();
        await Wait.UntilAsync(() => Of<PipeMirrorPut>(tray).Any(p => p.Final), "first final put");
        var gets = _core.Gets().Count;

        await tray.DisposeAsync();
        await RoundsFinishedAsync(1);
        Assert.Equal(gets, _core.Gets().Count); // nothing more asked of the Core
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (tray left)", StringComparison.Ordinal));

        _target.HoldAcks = false;
        var second = await AttachAsync();
        await RoundsFinishedAsync(2);
        Assert.Equal(Big, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
        Assert.Equal("""{"a":1}""", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal([MirrorRoot.Data, MirrorRoot.Daily], Of<PipeMirrorScanRequest>(second).Select(r => r.Root));
    }

    /// <summary>The link reconnects (backoff on the manual clock) and socket <paramref name="index"/> is welcomed.</summary>
    private async Task<FakeSocket> ReconnectAsync(int index)
    {
        for (var i = 0; i < 10 && _sockets.Count <= index; i++)
        {
            _time.Advance(TimeSpan.FromSeconds(1));
            await Task.Delay(20);
        }
        return await WelcomeAsync(index);
    }

    [Fact]
    public async Task A_list_that_names_another_root_skips_the_root_and_deletes_nothing()
    {
        _core.Set("data", "keep.json", Text("k"));
        _target.Seed("data", "keep.json", Text("k"));
        _target.Seed("data", "old.json", Text("gone on the Pi"));
        // The data request answered by an (empty) daily list.
        _core.TamperList = (root, json) => root == "data"
            ? System.Text.RegularExpressions.Regex.Replace(json, "\"root\":\"data\",\"files\":\\[.*\\]", "\"root\":\"daily\",\"files\":[]")
            : json;
        var s = await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);
        Assert.Empty(Of<PipeMirrorDelete>(tray));
        Assert.True(File.Exists(_target.FilePath("data", "old.json")));
        Assert.Contains(_log.Lines, l => l.Contains("mirror data skipped: the Pi answered list_for_another_root", StringComparison.Ordinal));

        // The same tray state with a list of the right root deletes it: the skip was the root check.
        _core.TamperList = null;
        await TickAsync(s);
        await RoundsFinishedAsync(2);
        Assert.Equal([new PipeMirrorDelete(MirrorRoot.Data, "old.json")], Of<PipeMirrorDelete>(tray));
    }

    [Fact]
    public async Task A_list_with_an_entry_whose_path_cannot_be_read_skips_the_root_and_deletes_nothing()
    {
        _core.Set("data", "keep.json", Text("k"));
        _target.Seed("data", "keep.json", Text("k"));
        _target.Seed("data", "other.json", Text("may be the unreadable entry"));
        _core.TamperList = (root, json) => root != "data" ? json : json.Replace("\"files\":[", "\"files\":[{\"size\":1},7,", StringComparison.Ordinal);
        await StartAsync();
        var tray = await AttachAsync();
        await RoundsFinishedAsync(1);
        Assert.Empty(Of<PipeMirrorDelete>(tray));
        Assert.True(File.Exists(_target.FilePath("data", "other.json")));
        Assert.Contains(_log.Lines, l => l.Contains("mirror data skipped: the Pi answered unreadable_list", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_tray_that_stops_reading_is_closed_after_the_tray_timeout_and_the_next_connection_syncs()
    {
        _core.Set("data", "big.bin", Big);
        await StartAsync();
        var release = new TaskCompletionSource();
        // Stops reading at the first chunk: the next one (about 1.4 MB) cannot fit the 64 KiB pipe buffer.
        var tray = await FakeTray.ConnectAsync(_pipeName, onMessage: async (t, m) =>
        {
            if (m is PipeMirrorPut) await release.Task;
            await _target.HandleAsync(t, m);
        });
        _trays.Add(tray);
        // The second chunk is fetched only after the first put was written: the second put's write hangs.
        await Wait.UntilAsync(() => _core.Gets().Count >= 2, "second chunk fetched");
        await _time.FireAsync(TrayTimeout);
        await RoundsFinishedAsync(1);
        Assert.Contains(_log.Lines, l => l.Contains("closing the tray connection: it took no mirror_put within 7 s", StringComparison.Ordinal));
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (no answer in time)", StringComparison.Ordinal));
        Assert.Equal(2, _core.Gets().Count);

        release.TrySetResult();
        await tray.EndedAsync();
        var second = await AttachAsync();
        await RoundsFinishedAsync(2);
        Assert.Equal(Big, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
        Assert.Contains(second.All, m => m is PipeLink);
    }

    [Fact]
    public async Task A_tray_that_does_not_answer_in_time_is_closed_so_a_late_answer_cannot_reach_the_next_round()
    {
        _core.Set("data", "a.json", Text("a"));
        _target.Seed("data", "old.json", Text("gone on the Pi"));
        _target.HoldAcks = true;
        await StartAsync();
        // The tray seeing the put does not mean the service's write returned: wait for that, so
        // the deadline passes while the answer is awaited, not while the put is being written.
        var written = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _worker.Tray!.MirrorWritten = m => { if (m is PipeMirrorPut { Final: true }) written.TrySetResult(); };
        var tray = await AttachAsync();
        await written.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await _time.FireAsync(TrayTimeout);
        await RoundsFinishedAsync(1);
        await tray.EndedAsync();
        Assert.Contains(_log.Lines, l => l.Contains("closing the tray connection: no mirror_ack within 7 s", StringComparison.Ordinal));
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (no answer in time)", StringComparison.Ordinal));
        Assert.Empty(Of<PipeMirrorDelete>(tray));

        // The late answer has no connection to arrive on.
        await Assert.ThrowsAnyAsync<IOException>(() => tray.SendAsync(new PipeMirrorAck(MirrorRoot.Data, "a.json", true)));

        _target.HoldAcks = false;
        var second = await AttachAsync();
        await RoundsFinishedAsync(2);
        Assert.Equal("a", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal([new PipeMirrorDelete(MirrorRoot.Data, "old.json")], Of<PipeMirrorDelete>(second));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("answers no open mirror request", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_drop_of_the_agent_channel_while_the_tray_is_awaited_ends_the_round_at_once_and_its_late_answer_is_swallowed()
    {
        _core.Set("data", "a.json", Text("a"));
        _core.Set("data", "b.json", Text("b"));
        _target.HoldAcks = true;
        var s = await StartAsync();
        // As above: the tray seeing the final put does not mean the service's write returned.
        // Wait for that, so the channel drops while the ack is awaited, not while the put is
        // still being written.
        var written = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _worker.Tray!.MirrorWritten = m => { if (m is PipeMirrorPut { Final: true }) written.TrySetResult(); };
        var tray = await AttachAsync();
        await written.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await Wait.UntilAsync(() => Of<PipeMirrorPut>(tray).Any(p => p.Final), "final put");
        var toTray = MirrorMessages(tray);
        var toCore = _core.Requests.Count;

        s.PushClose(1006);
        // No tray timeout fires: the round ends with the session.
        await RoundsFinishedAsync(1);
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (agent channel ended)", StringComparison.Ordinal));

        // The answer the round gave up on comes late: it is swallowed, not taken by a later request.
        await tray.SendAsync(new PipeMirrorAck(MirrorRoot.Data, "a.json", true));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("late mirror_ack of an abandoned mirror round dropped", StringComparison.Ordinal)), "late ack swallowed");
        Assert.Equal(toTray, MirrorMessages(tray));
        Assert.Equal(toCore, _core.Requests.Count);
        Assert.False(tray.Ended); // the tray connection stays

        _target.HoldAcks = false;
        await ReconnectAsync(1);
        await RoundsFinishedAsync(2);
        Assert.Equal("a", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.Equal("b", File.ReadAllText(_target.FilePath("data", "b.json")));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("answers no open mirror request", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_second_abandoned_request_while_the_first_late_answer_is_still_due_closes_the_tray_so_no_round_takes_a_stale_scan()
    {
        _core.Set("data", "a.json", Text("a"));
        var s = await StartAsync();
        var scans = 0;
        _worker.Tray!.MirrorWritten = m => { if (m is PipeMirrorScanRequest) Interlocked.Increment(ref scans); };
        var hold = true;
        // A tray that does not answer yet: each abandoned scan leaves its answer due.
        var tray = await FakeTray.ConnectAsync(_pipeName, onMessage: (t, m) => Volatile.Read(ref hold) ? Task.CompletedTask : _target.HandleAsync(t, m));
        _trays.Add(tray);

        await Wait.UntilAsync(() => Volatile.Read(ref scans) == 1, "first scan request written");
        s.PushClose(1006);
        await RoundsFinishedAsync(1);
        Assert.False(tray.Ended); // one answer due: it would be swallowed, the connection stays

        var s1 = await ReconnectAsync(1);
        await Wait.UntilAsync(() => Volatile.Read(ref scans) == 2, "second scan request written");
        s1.PushClose(1006);
        await RoundsFinishedAsync(2);
        // Two answers due, one slot: the connection is closed rather than a late scan taken for a new round's.
        await tray.EndedAsync();
        Assert.Contains(_log.Lines, l => l.Contains("closing the tray connection: a second abandoned mirror request", StringComparison.Ordinal));

        Volatile.Write(ref hold, false);
        await ReconnectAsync(2);
        await AttachAsync();
        await RoundsFinishedAsync(3);
        Assert.Equal("a", File.ReadAllText(_target.FilePath("data", "a.json")));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("answers no open mirror request", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_drop_of_the_agent_channel_while_a_mirror_write_is_under_way_closes_the_tray_at_once()
    {
        _core.Set("data", "big.bin", Big);
        await StartAsync();
        var s = _sockets[0];
        var puts = 0;
        _worker.Tray!.MirrorWriteStarting = m => { if (m is PipeMirrorPut) Interlocked.Increment(ref puts); };
        var release = new TaskCompletionSource();
        // Stops reading at the first chunk: the second put's write hangs (the pipe buffer is 64 KiB).
        var tray = await FakeTray.ConnectAsync(_pipeName, onMessage: async (t, m) =>
        {
            if (m is PipeMirrorPut) await release.Task;
            await _target.HandleAsync(t, m);
        });
        _trays.Add(tray);
        await Wait.UntilAsync(() => Volatile.Read(ref puts) == 2, "second put being written");

        s.PushClose(1006);
        // No tray timeout fires: the round's end cuts the write, and the half frame closes the connection.
        await RoundsFinishedAsync(1);
        Assert.Contains(_log.Lines, l => l.Contains("closing the tray connection: the mirror round ended while a mirror_put was being written", StringComparison.Ordinal));
        release.TrySetResult();
        await tray.EndedAsync();

        await ReconnectAsync(1);
        await AttachAsync();
        await RoundsFinishedAsync(2);
        Assert.Equal(Big, File.ReadAllBytes(_target.FilePath("data", "big.bin")));
    }

    [Fact]
    public async Task No_round_runs_without_a_tray()
    {
        SeedCore();
        var s = await StartAsync();
        await TickAsync(s);
        await TickAsync(s);
        await Task.Delay(50);
        Assert.Equal(0, Mirror.Rounds);
        Assert.Empty(_core.Requests);
    }
}

/// <summary>The mirror against the development Core, frame checks and path rules (docs/13 §7.4, §8.5, T14.7).</summary>
public sealed class MirrorUnitTests : IAsyncDisposable
{
    private static readonly Uri Pi = new("ws://192.0.2.10:8700/agent");
    private static readonly Uri Dev = new("ws://127.0.0.1:8710/agent");
    // Below the 15 s watchdog and equal to no other timer of the link.
    private static readonly TimeSpan ReplyTimeout = TimeSpan.FromSeconds(9);

    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly AgentLink _link;
    private readonly FakeMirrorCore _core = new();
    private Task? _run;

    public MirrorUnitTests()
    {
        _sockets = new FakeSocketFactory(_time) { Configure = _core.Attach };
        Assert.True(AgentToken.TryCreate(AgentLinkTests.TokenValue, out var token, out _));
        _link = new AgentLink(new AgentLinkOptions { Endpoint = Pi, Token = token!, Version = "0.2.57", MirrorReplyTimeout = ReplyTimeout }, _sockets, _time, () => 0.5, _log, new ListAudit());
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(30));
    }

    private async Task<FakeSocket> WelcomeAsync(int index, string role)
    {
        _run ??= Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count > index && _sockets[index].Sent.Any(t => t.Contains("agent_hello")), $"hello on socket {index}");
        var s = _sockets[index];
        s.PushText($$"""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"{{role}}"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected && _sockets.Count == index + 1, $"welcomed on socket {index}");
        return s;
    }

    /// <summary>A tray handle that would answer everything; the test only checks it is never reached.</summary>
    private sealed class CountingTray : IMirrorTray
    {
        public int Calls;
        public bool Alive => true;
        public CancellationToken Ended => CancellationToken.None;
        public Task<MirrorTrayResult> ScanAsync(MirrorRoot root, TimeSpan timeout, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            return Task.FromResult(new MirrorTrayResult(new PipeMirrorScan(root, []), null));
        }
        public Task<MirrorTrayResult> PutAsync(PipeMirrorPut put, TimeSpan timeout, CancellationToken ct) => throw new InvalidOperationException();
        public Task<MirrorTrayResult> DeleteAsync(MirrorRoot root, string path, TimeSpan timeout, CancellationToken ct) => throw new InvalidOperationException();
    }

    /// <summary>A tray handle whose scan answer the test releases; it records every call.</summary>
    private sealed class HeldTray(bool honourCancel) : IMirrorTray
    {
        public int Calls;
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool Alive => true;
        public CancellationToken Ended => CancellationToken.None;

        public async Task<MirrorTrayResult> ScanAsync(MirrorRoot root, TimeSpan timeout, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            try
            {
                // Without honourCancel: an answer that comes after the round was abandoned.
                await (honourCancel ? Release.Task.WaitAsync(ct) : Release.Task);
            }
            catch (OperationCanceledException)
            {
                return MirrorTrayResult.Gone("round ended");
            }
            return new MirrorTrayResult(new PipeMirrorScan(root, [new MirrorFile("x.json", 1, 1, new string('a', 64))]), null);
        }

        public Task<MirrorTrayResult> PutAsync(PipeMirrorPut put, TimeSpan timeout, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            throw new InvalidOperationException("no put expected");
        }

        public Task<MirrorTrayResult> DeleteAsync(MirrorRoot root, string path, TimeSpan timeout, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            throw new InvalidOperationException("no delete expected");
        }
    }

    private async Task AckDevAsync(FakeSocket pi)
    {
        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        await Wait.UntilAsync(() => pi.Sent.Any(t => t.Contains("agent_mode")), "agent_mode");
        var id = JsonDocument.Parse(pi.Sent.Single(t => t.Contains("agent_mode"))).RootElement.GetProperty("requestId").GetString();
        pi.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
    }

    [Fact]
    public async Task The_development_switch_going_on_during_a_round_abandons_it_and_no_mirror_frame_reaches_the_dev_Core()
    {
        var pi = await WelcomeAsync(0, "prod");
        var tray = new HeldTray(honourCancel: true);
        var mirror = new MirrorSync(new MirrorOptions(), _link.OpenMirror, () => tray, _time, _log);
        var round = mirror.RunRoundAsync(CancellationToken.None);
        await Wait.UntilAsync(() => tray.Calls == 1, "scan asked");

        await AckDevAsync(pi);
        // The round ends on the switch itself, without its scan answer or any timeout.
        await round.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(1, mirror.Finished);
        var dev = await WelcomeAsync(1, "dev");
        tray.Release.TrySetResult();
        await Task.Delay(50);
        Assert.Equal(1, tray.Calls);
        Assert.Empty(_core.Requests);
        Assert.DoesNotContain(dev.Sent, t => t.Contains("mirror_"));
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (agent channel ended)", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_tray_answer_that_comes_after_the_session_ended_does_not_move_the_round_on()
    {
        var s = await WelcomeAsync(0, "prod");
        var tray = new HeldTray(honourCancel: false);
        var mirror = new MirrorSync(new MirrorOptions(), _link.OpenMirror, () => tray, _time, _log);
        var round = mirror.RunRoundAsync(CancellationToken.None);
        await Wait.UntilAsync(() => tray.Calls == 1, "scan asked");

        s.PushClose(1006);
        await Wait.UntilAsync(() => _link.Status.Pi != LinkPi.Connected, "session ended");
        tray.Release.TrySetResult(); // the late mirror_scan
        await round.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(1, tray.Calls); // no next request to the tray
        Assert.Empty(_core.Requests); // no mirror_list_request for the dead session
        Assert.Contains(_log.Lines, l => l.Contains("mirror round abandoned (agent channel ended)", StringComparison.Ordinal));
    }

    [Fact]
    public async Task No_mirror_session_while_the_link_targets_the_development_Core()
    {
        var pi = await WelcomeAsync(0, "prod");
        Assert.NotNull(_link.OpenMirror());

        var enter = _link.EnterDevAsync(Dev, CancellationToken.None);
        await Wait.UntilAsync(() => pi.Sent.Any(t => t.Contains("agent_mode")), "agent_mode");
        var id = JsonDocument.Parse(pi.Sent.Single(t => t.Contains("agent_mode"))).RootElement.GetProperty("requestId").GetString();
        pi.PushText($$"""{"type":"agent_mode_ack","requestId":"{{id}}"}""");
        Assert.True(await enter.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.Null(_link.OpenMirror()); // switching: no session
        var dev = await WelcomeAsync(1, "dev");
        Assert.Null(_link.OpenMirror());

        var tray = new CountingTray();
        var mirror = new MirrorSync(new MirrorOptions(), _link.OpenMirror, () => tray, _time, _log);
        await mirror.RunRoundAsync(CancellationToken.None);
        Assert.Equal(0, mirror.Rounds);
        Assert.Equal(0, tray.Calls);
        Assert.Empty(_core.Requests);
        Assert.DoesNotContain(dev.Sent, t => t.Contains("mirror_"));
    }

    [Fact]
    public async Task A_Core_that_welcomes_as_dev_on_the_Pi_address_gets_no_mirror_session()
    {
        await WelcomeAsync(0, "dev");
        Assert.Null(_link.OpenMirror());
    }

    [Fact]
    public async Task A_session_that_ends_makes_its_open_mirror_request_lost_and_the_handle_dead()
    {
        var s = await WelcomeAsync(0, "prod");
        _core.HoldGets = true;
        var handle = _link.OpenMirror()!;
        var get = handle.GetAsync(MirrorRoot.Data, "a.json", 0, CancellationToken.None);
        await Wait.UntilAsync(() => _core.Gets().Count == 1, "mirror_get sent");
        s.PushClose(1006);
        var r = await get.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.NotNull(r.Lost);
        Assert.False(handle.Alive);
        Assert.NotNull((await handle.ListAsync(MirrorRoot.Data, CancellationToken.None)).Lost);
    }

    [Fact]
    public async Task A_Core_that_does_not_answer_in_time_makes_the_request_lost()
    {
        await WelcomeAsync(0, "prod");
        _core.HoldGets = true;
        var get = _link.OpenMirror()!.GetAsync(MirrorRoot.Data, "a.json", 0, CancellationToken.None);
        await _time.FireAsync(ReplyTimeout);
        Assert.Equal("no answer in time", (await get.WaitAsync(TimeSpan.FromSeconds(30))).Lost);
    }

    [Theory]
    [InlineData("a.json", true)]
    [InlineData("notes/2026/x.md", true)]
    [InlineData("develop/x.md", true)]
    [InlineData("x/dev/y", true)]
    [InlineData("dev/x.json", false)]
    [InlineData("DEV/x.json", false)]
    [InlineData("dev", false)]
    [InlineData("dev./x", false)]
    [InlineData("dev /x", false)]
    [InlineData("a.", false)]
    [InlineData("", false)]
    [InlineData("/abs", false)]
    [InlineData("a\\b", false)]
    [InlineData("c:/x", false)]
    [InlineData("a/../b", false)]
    [InlineData("./a", false)]
    [InlineData("a//b", false)]
    [InlineData("a/", false)]
    [InlineData("a:stream", false)]
    [InlineData("a\u0001b", false)]
    [InlineData("what?.md", false)]
    [InlineData("a/b*.md", false)]
    [InlineData("con", false)]
    [InlineData("x/NUL.txt", false)]
    [InlineData("console.md", true)]
    public void Mirror_paths_are_relative_forward_slash_and_never_under_dev(string path, bool ok) =>
        Assert.Equal(ok, MirrorPath.IsValid(path));

    [Fact]
    public void A_mirror_list_keeps_good_entries_drops_bad_paths_and_marks_bad_fields_unusable()
    {
        var sha = new string('a', 64);
        var frame = $$"""
            {"type":"mirror_list","requestId":"mr-1","root":"data","files":[
              {"path":"ok.json","size":1,"mtime":2,"sha256":"{{sha}}"},
              {"path":"../escape","size":1,"mtime":2,"sha256":"{{sha}}"},
              {"path":"dev/x","size":1,"mtime":2,"sha256":"{{sha}}"},
              {"path":"badsha.json","size":1,"mtime":2,"sha256":"XYZ"},
              {"path":"negative.json","size":-1,"mtime":2,"sha256":"{{sha}}"}
            ]}
            """;
        var list = Assert.IsType<AgentInbound.MirrorList>(AgentFrames.Parse(frame));
        Assert.Equal([new MirrorFile("ok.json", 1, 2, sha)], list.Files);
        Assert.Equal(["badsha.json", "negative.json"], list.Unusable);
    }

    [Theory]
    [InlineData("7")]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("""{"size":1,"mtime":2}""")]
    [InlineData("""{"path":5,"size":1,"mtime":2}""")]
    [InlineData("""{"path":null,"size":1,"mtime":2}""")]
    public void A_mirror_list_with_an_entry_whose_path_cannot_be_read_is_unreadable_as_a_whole(string entry)
    {
        var sha = new string('a', 64);
        var frame = $$"""{"type":"mirror_list","requestId":"mr-1","root":"data","files":[{"path":"ok.json","size":1,"mtime":2,"sha256":"{{sha}}"},{{entry}}]}""";
        Assert.Equal("mr-1", Assert.IsType<AgentInbound.MirrorInvalid>(AgentFrames.Parse(frame)).RequestId);
    }

    [Theory]
    [InlineData("""{"type":"mirror_list","requestId":"mr-1","root":"data"}""")]
    [InlineData("""{"type":"mirror_chunk","requestId":"mr-1","root":"data","path":"a","sha256":"x","size":1,"offset":0,"data":"YQ==","final":true}""")]
    [InlineData("""{"type":"mirror_chunk","requestId":"mr-1","root":"data","path":"dev/a","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1,"offset":0,"data":"YQ==","final":true}""")]
    [InlineData("""{"type":"mirror_chunk","requestId":"mr-1","root":"data","path":"a","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1,"offset":0,"data":"not base64!","final":true}""")]
    public void A_mirror_answer_that_fails_its_schema_fails_its_request(string frame) =>
        Assert.Equal("mr-1", Assert.IsType<AgentInbound.MirrorInvalid>(AgentFrames.Parse(frame)).RequestId);

    [Fact]
    public void A_chunk_of_more_than_1_MiB_is_refused_and_1_MiB_is_accepted()
    {
        var sha = new string('a', 64);
        string Chunk(int bytes) =>
            $$"""{"type":"mirror_chunk","requestId":"mr-1","root":"data","path":"a","sha256":"{{sha}}","size":{{bytes}},"offset":0,"data":"{{Convert.ToBase64String(new byte[bytes])}}","final":true}""";
        var ok = Assert.IsType<AgentInbound.MirrorChunk>(AgentFrames.Parse(Chunk(PipeProtocol.MaxMirrorChunkBytes)));
        Assert.Equal(PipeProtocol.MaxMirrorChunkBytes, ok.DataLength);
        Assert.IsType<AgentInbound.MirrorInvalid>(AgentFrames.Parse(Chunk(PipeProtocol.MaxMirrorChunkBytes + 1)));
    }

    /// <summary>A stream whose first write hangs until released.</summary>
    private sealed class HeldStream : MemoryStream
    {
        private int _writes;
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref _writes) == 1)
            {
                Entered.TrySetResult();
                await Release.Task;
            }
            await base.WriteAsync(buffer, cancellationToken);
        }
    }

    [Fact]
    public async Task A_mirror_message_queued_behind_another_pipe_write_is_not_written_once_its_round_ended()
    {
        var stream = new HeldStream();
        var writer = new PipeFrameWriter(stream);
        var first = writer.WriteAsync(new PipeMirrorDelete(MirrorRoot.Data, "a"));
        await stream.Entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
        var wanted = true;
        var queued = writer.TryWriteAsync(new PipeMirrorDelete(MirrorRoot.Data, "b"), () => Volatile.Read(ref wanted));
        Volatile.Write(ref wanted, false); // the round ends while the delete waits for its turn
        stream.Release.TrySetResult();
        await first.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.False(await queued.WaitAsync(TimeSpan.FromSeconds(30)));
        Assert.True(await writer.TryWriteAsync(new PipeMirrorDelete(MirrorRoot.Data, "c"), () => true));

        var reader = new PipeFrameReader(new MemoryStream(stream.ToArray()));
        var sent = new List<PipeMessage>();
        while ((await reader.ReadAsync()) is { Status: PipeFrameStatus.Frame } f) sent.Add(PipeSerializer.Parse(f.Payload!, PipeSender.Service).Message!);
        Assert.Equal([new PipeMirrorDelete(MirrorRoot.Data, "a"), new PipeMirrorDelete(MirrorRoot.Data, "c")], sent);
    }
}

/// <summary>
/// The warning for an unreadable <c>mirror_scan</c> (a root that is off on the tray answers so
/// every round, docs/13 §3.2): once per root and reason, debug in between, again on a change,
/// after a readable scan, and as a reminder after <see cref="MirrorSync.UnreadableScanReminder"/>.
/// </summary>
public sealed class MirrorUnreadableScanLogTests
{
    private const string Refused = "mirror_scan: files[0].path is empty";

    private readonly ManualTime _time = new();
    private readonly ListLogger _log = new();
    private readonly ScriptedTray _tray = new();
    private readonly MirrorSync _mirror;

    public MirrorUnreadableScanLogTests()
    {
        _mirror = new MirrorSync(new MirrorOptions { Roots = [MirrorRoot.Daily] }, () => new EmptyCore(), () => _tray, _time, _log);
    }

    /// <summary>A Pi session that lists every root as empty.</summary>
    private sealed class EmptyCore : IMirrorCore
    {
        public bool Alive => true;
        public CancellationToken Ended => CancellationToken.None;
        public Task<MirrorCoreResult> ListAsync(MirrorRoot root, CancellationToken ct) =>
            Task.FromResult(new MirrorCoreResult(new AgentInbound.MirrorList("mr-1", PipeSerializer.Wire(root), [], []), null));
        public Task<MirrorCoreResult> GetAsync(MirrorRoot root, string path, long offset, CancellationToken ct) => throw new InvalidOperationException("no get expected");
    }

    /// <summary>A tray whose scan answer the test sets: refused with <see cref="Reason"/>, or an empty listing when null.</summary>
    private sealed class ScriptedTray : IMirrorTray
    {
        public string? Reason { get; set; } = Refused;
        public bool Alive => true;
        public CancellationToken Ended => CancellationToken.None;
        public Task<MirrorTrayResult> ScanAsync(MirrorRoot root, TimeSpan timeout, CancellationToken ct) =>
            Task.FromResult(Reason is null
                ? new MirrorTrayResult(new PipeMirrorScan(root, []), null)
                : new MirrorTrayResult(null, null, Invalid: true, InvalidReason: Reason));
        public Task<MirrorTrayResult> PutAsync(PipeMirrorPut put, TimeSpan timeout, CancellationToken ct) => throw new InvalidOperationException("no put expected");
        public Task<MirrorTrayResult> DeleteAsync(MirrorRoot root, string path, TimeSpan timeout, CancellationToken ct) => throw new InvalidOperationException("no delete expected");
    }

    private List<string> Lines(string level) =>
        _log.Lines.Where(l => l.StartsWith(level + ":", StringComparison.Ordinal) && l.Contains("mirror_scan was unreadable", StringComparison.Ordinal)).ToList();

    private Task RoundAsync() => _mirror.RunRoundAsync(CancellationToken.None);

    [Fact]
    public async Task The_first_unreadable_scan_of_a_root_is_a_warning_naming_the_reason_and_the_next_rounds_are_debug()
    {
        await RoundAsync();
        var warning = Assert.Single(Lines("Warning"));
        Assert.Contains("mirror daily", warning, StringComparison.Ordinal);
        Assert.Contains(Refused, warning, StringComparison.Ordinal);

        for (var i = 0; i < 5; i++)
        {
            _time.Advance(TimeSpan.FromMinutes(1));
            await RoundAsync();
        }
        Assert.Single(Lines("Warning"));
        Assert.Equal(5, Lines("Debug").Count);
    }

    [Fact]
    public async Task A_new_reason_warns_again()
    {
        await RoundAsync();
        await RoundAsync();
        _tray.Reason = "mirror_scan: another reason";
        await RoundAsync();
        var warnings = Lines("Warning");
        Assert.Equal(2, warnings.Count);
        Assert.Contains("another reason", warnings[1], StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_readable_scan_in_between_is_logged_and_the_next_unreadable_one_warns_again()
    {
        await RoundAsync();
        _tray.Reason = null;
        await RoundAsync();
        Assert.Single(_log.Lines, l => l.Contains("Information: mirror daily: the tray's mirror_scan is readable again", StringComparison.Ordinal));
        await RoundAsync(); // still readable: no second "readable again"
        Assert.Single(_log.Lines, l => l.Contains("readable again", StringComparison.Ordinal));

        _tray.Reason = Refused;
        await RoundAsync();
        Assert.Equal(2, Lines("Warning").Count);
    }

    [Fact]
    public async Task An_unchanged_unreadable_scan_is_warned_again_once_the_reminder_interval_has_passed()
    {
        await RoundAsync();
        _time.Advance(MirrorSync.UnreadableScanReminder - TimeSpan.FromSeconds(1));
        await RoundAsync();
        Assert.Single(Lines("Warning"));

        _time.Advance(TimeSpan.FromSeconds(1));
        await RoundAsync();
        var warnings = Lines("Warning");
        Assert.Equal(2, warnings.Count);
        Assert.Contains(", still", warnings[1], StringComparison.Ordinal);

        // The reminder starts the interval over.
        _time.Advance(TimeSpan.FromMinutes(30));
        await RoundAsync();
        Assert.Equal(2, Lines("Warning").Count);
    }

    [Fact]
    public async Task The_reminder_follows_the_monotonic_clock_not_a_wall_clock_jump()
    {
        await RoundAsync();
        _time.ShiftWallClock(TimeSpan.FromHours(5));
        await RoundAsync();
        Assert.Single(Lines("Warning"));
    }
}
