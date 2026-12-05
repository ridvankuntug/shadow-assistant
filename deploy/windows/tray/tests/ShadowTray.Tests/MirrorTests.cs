using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>A unique folder under %TEMP% (never the real %LOCALAPPDATA%, the vault or OneDrive), removed afterwards.</summary>
internal sealed class TempDir : IDisposable
{
    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "shadow-mirror-tests-" + Guid.NewGuid().ToString("N")[..12]);

    public TempDir() => Directory.CreateDirectory(Path);

    public string Sub(params string[] parts) => System.IO.Path.Combine([Path, .. parts]);

    public void Dispose()
    {
        try
        {
            // Junctions first (rmdir removes the link, never what it points to).
            foreach (var d in Directory.EnumerateDirectories(Path, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0 })
                         .Where(d => (File.GetAttributes(d) & FileAttributes.ReparsePoint) != 0).ToList())
            {
                Directory.Delete(d);
            }
            Directory.Delete(Path, recursive: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Creates a directory junction <paramref name="link"/> -&gt; <paramref name="target"/> (no privilege needed).</summary>
    public static void Junction(string link, string target)
    {
        var psi = new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{link}\" \"{target}\"")
        {
            CreateNoWindow = true,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        using var p = Process.Start(psi)!;
        p.WaitForExit(10_000);
        Assert.True(Directory.Exists(link), "junction was not created");
    }
}

public sealed class MirrorTargetTests
{
    private static Func<string, string?> Settings(params (string Key, string Value)[] values)
    {
        var d = values.ToDictionary(v => v.Key, v => v.Value);
        return k => d.GetValueOrDefault(k);
    }

    [Fact]
    public void DefaultIsRehearsalUnderTheBaseFolder()
    {
        using var tmp = new TempDir();
        var t = MirrorTarget.Resolve(Settings(), tmp.Path);
        Assert.Equal(MirrorTargetKind.Rehearsal, t.Kind);
        Assert.Equal(tmp.Sub("mirror-rehearsal", "data"), t.DataDir);
        Assert.Equal(tmp.Sub("mirror-rehearsal", "daily"), t.DailyDir);
        Assert.Equal(tmp.Sub("mirror-state"), t.StateDir);
        Assert.Null(t.DataAnchor);
        Assert.Null(t.DailyAnchor);
        Assert.Equal(Path.GetFullPath(tmp.Path), t.LinkCheckFrom);
        Assert.Empty(t.Notes);
        Assert.Contains("rehearsal", t.Describe());
    }

    [Theory]
    [InlineData("LIVE ")]
    [InlineData("live")]
    public void LiveUsesTheVault(string value)
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var t = MirrorTarget.Resolve(Settings((MirrorTarget.SettingKey, value), (MirrorTarget.VaultKey, vault), (MirrorTarget.CompanionKey, "Comp anion/")), tmp.Path);
        Assert.Equal(MirrorTargetKind.Live, t.Kind);
        Assert.Equal(Path.Combine(vault, ".shadow-assistant"), t.DataDir);
        Assert.Equal(Path.Combine(vault, "Comp anion", "Assistant", "daily"), t.DailyDir);
        Assert.Equal(vault, t.DataAnchor);
        Assert.Equal(Path.Combine(vault, "Comp anion"), t.DailyAnchor);
        Assert.Equal(vault, t.LinkCheckFrom);
        Assert.Contains("live", t.Describe());
    }

    [Fact]
    public void LiveWithoutCompanionTurnsDailyOff()
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var t = MirrorTarget.Resolve(Settings((MirrorTarget.SettingKey, "live"), (MirrorTarget.VaultKey, vault)), tmp.Path);
        Assert.NotNull(t.DataDir);
        Assert.Null(t.DailyDir);
        Assert.Null(t.RootDir(MirrorRoot.Daily));
        Assert.Contains("daily -> off", t.Describe());
    }

    [Theory]
    [InlineData("..")]
    [InlineData("../outside")]
    [InlineData("a/../../x")]
    [InlineData("C:\\elsewhere")]
    [InlineData("\\\\server\\share")]
    [InlineData("/rooted")]
    [InlineData("a:stream")]
    [InlineData("NUL")]
    [InlineData("COMPAN~1")]
    public void LiveWithABadCompanionTurnsDailyOff(string companion)
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var t = MirrorTarget.Resolve(Settings((MirrorTarget.SettingKey, "live"), (MirrorTarget.VaultKey, vault), (MirrorTarget.CompanionKey, companion)), tmp.Path);
        Assert.Null(t.DailyDir);
        Assert.Contains(t.Notes, n => n.Contains(MirrorTarget.CompanionKey));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("relative\\vault")]
    [InlineData("\\\\server\\share\\vault")]
    public void LiveWithoutAUsableVaultTurnsBothRootsOff(string? vault)
    {
        using var tmp = new TempDir();
        var values = new List<(string, string)> { (MirrorTarget.SettingKey, "live"), (MirrorTarget.CompanionKey, "c") };
        if (vault is not null) values.Add((MirrorTarget.VaultKey, vault));
        var t = MirrorTarget.Resolve(Settings([.. values]), tmp.Path);
        Assert.Equal(MirrorTargetKind.Live, t.Kind);
        Assert.Null(t.DataDir);
        Assert.Null(t.DailyDir);
    }

    [Fact]
    public void LiveWithAMissingVaultFolderTurnsBothRootsOffAndCreatesNothing()
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("no-such-vault");
        var t = MirrorTarget.Resolve(Settings((MirrorTarget.SettingKey, "live"), (MirrorTarget.VaultKey, vault), (MirrorTarget.CompanionKey, "c")), tmp.Path);
        Assert.Null(t.DataDir);
        Assert.False(Directory.Exists(vault));
    }

    [Theory]
    [InlineData("prod")]
    [InlineData("rehersal")]
    [InlineData("1")]
    public void UnknownValueFallsBackToRehearsalWithANote(string value)
    {
        using var tmp = new TempDir();
        var t = MirrorTarget.Resolve(Settings((MirrorTarget.SettingKey, value)), tmp.Path);
        Assert.Equal(MirrorTargetKind.Rehearsal, t.Kind);
        Assert.Single(t.Notes);
        Assert.Contains("using rehearsal", t.Describe());
    }

    [Fact]
    public void FromSettingsReadsTheEnvFileAfterTheEnvironment()
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var envFile = tmp.Sub(".env");
        File.WriteAllText(envFile, $"{MirrorTarget.SettingKey}=live\n{MirrorTarget.VaultKey}={vault}\n");
        var env = new Dictionary<string, string> { ["LOCALAPPDATA"] = tmp.Path };
        var t = MirrorTarget.FromSettings(k => env.GetValueOrDefault(k), envFile);
        Assert.Equal(MirrorTargetKind.Live, t.Kind);

        env[MirrorTarget.SettingKey] = "rehearsal"; // the environment wins
        var t2 = MirrorTarget.FromSettings(k => env.GetValueOrDefault(k), envFile);
        Assert.Equal(MirrorTargetKind.Rehearsal, t2.Kind);
        Assert.Equal(Path.Combine(tmp.Path, "ShadowAssistant", "mirror-rehearsal", "data"), t2.DataDir);
    }
}

public sealed class MirrorPathRulesTests
{
    [Theory]
    [InlineData("a.json")]
    [InlineData("agent/sessions/x.jsonl")]
    [InlineData("conversations/2026-12-05.corrupt-1733400000000")]
    [InlineData("Notlar/Özet ğüşiöç.md")]
    [InlineData("developer/x")]
    [InlineData("devx/x")]
    [InlineData("a/dev/x")]
    [InlineData(".gitignore")]
    [InlineData("CONSOLE.txt")]
    [InlineData("x.tmp-12-abcdef0")]
    [InlineData("a~b/c~.md")]
    public void Accepts(string path) => Assert.True(MirrorPathRules.IsValidRelative(path));

    [Theory]
    [InlineData("")]
    [InlineData("/a")]
    [InlineData("a/")]
    [InlineData("a//b")]
    [InlineData("./a")]
    [InlineData("a/./b")]
    [InlineData("..")]
    [InlineData("../a")]
    [InlineData("a/../b")]
    [InlineData("a\\b")]
    [InlineData("C:/x")]
    [InlineData("C:x")]
    [InlineData("//server/share/x")]
    [InlineData("a.txt:stream")]
    [InlineData("a.txt::$DATA")]
    [InlineData("CON")]
    [InlineData("con.txt")]
    [InlineData("a/NUL.json")]
    [InlineData("COM1")]
    [InlineData("lpt9.log")]
    [InlineData("COM¹")]
    [InlineData("CON .txt")]
    [InlineData("CONIN$")]
    [InlineData("a.")]
    [InlineData("a ")]
    [InlineData("dir./x")]
    [InlineData("dev")]
    [InlineData("dev/x")]
    [InlineData("DEV/x")]
    [InlineData("Dev/a/b")]
    [InlineData("a/x.json.tmp-123-0123abcd")]
    [InlineData("a\u0001b")]
    [InlineData("a<b")]
    [InlineData("a|b")]
    [InlineData("a?b")]
    [InlineData("a*b")]
    [InlineData("a\"b")]
    [InlineData("ABCDEF~1.MD")]
    [InlineData("PROGRA~1/x")]
    public void Refuses(string path) => Assert.False(MirrorPathRules.IsValidRelative(path));

    [Fact]
    public void RefusesAPathLongerThanThePipeLimit() =>
        Assert.False(MirrorPathRules.IsValidRelative(string.Join('/', Enumerable.Repeat("abcdefghi", 103))));

    [Fact]
    public void ADriveRootContainsItsFolders()
    {
        Assert.True(MirrorPathRules.IsStrictlyInside(@"D:\", @"D:\vault"));
        Assert.True(MirrorPathRules.IsStrictlyInside(@"D:\vault", @"D:\vault\x"));
        Assert.False(MirrorPathRules.IsStrictlyInside(@"D:\vault", @"D:\vault2\x"));
        Assert.False(MirrorPathRules.IsStrictlyInside(@"D:\vault", @"D:\vault"));
        Assert.Equal(@"D:\Comp", MirrorTarget.CompanionDir(@"D:\", "Comp"));
    }

    [Fact]
    public void ResolveStaysInsideTheRoot()
    {
        using var tmp = new TempDir();
        Assert.Equal(Path.Combine(tmp.Path, "a", "b.json"), MirrorPathRules.Resolve(tmp.Path, "a/b.json"));
        Assert.Null(MirrorPathRules.Resolve(tmp.Path, "../x"));
        Assert.Null(MirrorPathRules.Resolve(tmp.Path, "dev/x"));
    }

    [Fact]
    public void ProbeTellsAJunctionFromAFolder()
    {
        using var tmp = new TempDir();
        Directory.CreateDirectory(tmp.Sub("real"));
        TempDir.Junction(tmp.Sub("link"), tmp.Sub("real"));
        Assert.Equal(MirrorPathRules.Entry.Directory, MirrorPathRules.Probe(tmp.Sub("real")));
        Assert.Equal(MirrorPathRules.Entry.Link, MirrorPathRules.Probe(tmp.Sub("link")));
        Assert.Equal(MirrorPathRules.Entry.Missing, MirrorPathRules.Probe(tmp.Sub("none")));
        Assert.Equal(MirrorPathRules.Entry.Missing, MirrorPathRules.Probe(tmp.Sub("none", "deeper")));
        Assert.NotNull(MirrorPathRules.CheckNoLinks(tmp.Path, tmp.Sub("link", "x")));
        Assert.NotNull(MirrorPathRules.CheckNoLinks(tmp.Path, tmp.Sub("link")));
        Assert.Null(MirrorPathRules.CheckNoLinks(tmp.Path, tmp.Sub("real", "x")));
    }
}

public sealed class MirrorWriterTests : IDisposable
{
    private readonly TempDir _tmp = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly MirrorTarget _target;
    private MirrorWriter _writer;

    public MirrorWriterTests()
    {
        _target = MirrorTarget.Resolve(_ => null, _tmp.Path);
        _writer = new MirrorWriter(_target, _log.Enqueue);
    }

    public void Dispose()
    {
        _writer.Dispose();
        _tmp.Dispose();
    }

    private string Data => _target.DataDir!;
    private string DataFile(string rel) => Path.Combine(Data, rel.Replace('/', '\\'));

    private static string Sha(byte[] b) => Convert.ToHexStringLower(SHA256.HashData(b));

    private static long Ms(DateTime utc) => new DateTimeOffset(utc).ToUnixTimeMilliseconds();

    private static readonly long Mtime = Ms(new DateTime(2026, 11, 30, 10, 0, 0, DateTimeKind.Utc));

    private static PipeMirrorPut Put(string path, byte[] whole, long offset, int length, bool final, string? sha = null, long? size = null, MirrorRoot root = MirrorRoot.Data) =>
        new("r1", root, path, sha ?? Sha(whole), size ?? whole.Length, offset,
            Convert.ToBase64String(whole, (int)offset, length), final, Mtime);

    /// <summary>Writes the whole file in chunks of <paramref name="chunk"/> bytes; returns the final ack.</summary>
    private PipeMirrorAck WriteFile(string path, byte[] content, int chunk = 1 << 20, MirrorRoot root = MirrorRoot.Data)
    {
        long offset = 0;
        while (true)
        {
            var len = (int)Math.Min(chunk, content.Length - offset);
            var final = offset + len == content.Length;
            var ack = _writer.Put(Put(path, content, offset, len, final, root: root));
            if (final) return Assert.IsType<PipeMirrorAck>(ack);
            Assert.Null(ack);
            offset += len;
        }
    }

    private static byte[] Bytes(string s) => Encoding.UTF8.GetBytes(s);

    private string[] TempFiles() =>
        Directory.Exists(Data) ? Directory.GetFiles(Data, "*", SearchOption.AllDirectories).Where(f => MirrorPathRules.IsTempName(Path.GetFileName(f))).ToArray() : [];

    // ---------------------------------------------------------------- put

    [Fact]
    public void WritesAFileInChunksSetsMtimeAndListsIt()
    {
        var content = RandomNumberGenerator.GetBytes(3000);
        var ack = WriteFile("a/b/c.bin", content, chunk: 1000);
        Assert.True(ack.Ok, ack.Code);
        Assert.Equal(content, File.ReadAllBytes(DataFile("a/b/c.bin")));
        Assert.Equal(Mtime, Ms(File.GetLastWriteTimeUtc(DataFile("a/b/c.bin"))));
        Assert.Empty(TempFiles());

        var scan = _writer.Scan(MirrorRoot.Data);
        var f = Assert.Single(scan.Files!);
        Assert.Equal(new MirrorFile("a/b/c.bin", 3000, Mtime, Sha(content)), f);
    }

    [Fact]
    public void WritesAnEmptyFileAndReplacesAnExistingOne()
    {
        Directory.CreateDirectory(Data);
        File.WriteAllText(DataFile("x.json"), "old");
        Assert.True(WriteFile("x.json", []).Ok);
        Assert.Equal(0, new FileInfo(DataFile("x.json")).Length);
        Assert.True(WriteFile("x.json", Bytes("new")).Ok);
        Assert.Equal("new", File.ReadAllText(DataFile("x.json")));
    }

    [Fact]
    public void BadHashLeavesTheTargetUnchanged()
    {
        Directory.CreateDirectory(Data);
        File.WriteAllText(DataFile("x.json"), "old");
        var content = Bytes("new content");
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("x.json", content, 0, content.Length, true, sha: Sha(Bytes("other")))));
        Assert.False(ack.Ok);
        Assert.Equal(MirrorWriter.Codes.BadHash, ack.Code);
        Assert.Equal("old", File.ReadAllText(DataFile("x.json")));
        Assert.Empty(TempFiles());
    }

    [Fact]
    public void FinalBeforeTheSizeIsReachedIsBadSize()
    {
        var content = Bytes("0123456789");
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("x.json", content, 0, 5, true)));
        Assert.Equal(MirrorWriter.Codes.BadSize, ack.Code);
        Assert.False(File.Exists(DataFile("x.json")));
        Assert.Empty(TempFiles());
    }

    [Fact]
    public void MoreDataThanTheSizeIsBadSize()
    {
        var content = Bytes("0123456789");
        Assert.Null(_writer.Put(Put("x.json", content, 0, 10, false, size: 4)));
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("x.json", content, 10, 0, true, size: 4)));
        Assert.Equal(MirrorWriter.Codes.BadSize, ack.Code);
        Assert.False(File.Exists(DataFile("x.json")));
    }

    [Fact]
    public void AGapInTheOffsetsIsBadOffset()
    {
        var content = Bytes("0123456789");
        Assert.Null(_writer.Put(Put("x.json", content, 0, 3, false)));
        Assert.Null(_writer.Put(Put("x.json", content, 5, 3, false)));
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("x.json", content, 8, 2, true)));
        Assert.Equal(MirrorWriter.Codes.BadOffset, ack.Code);
        Assert.False(File.Exists(DataFile("x.json")));
        Assert.Empty(TempFiles());
    }

    [Fact]
    public void AContinuationWithoutAStartIsBadOffset()
    {
        var content = Bytes("0123456789");
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("x.json", content, 5, 5, true)));
        Assert.Equal(MirrorWriter.Codes.BadOffset, ack.Code);
        Assert.False(File.Exists(DataFile("x.json")));
    }

    [Fact]
    public void OffsetZeroDiscardsTheHalfFile()
    {
        var a = Bytes("aaaaaaaaaa");
        Assert.Null(_writer.Put(Put("a.json", a, 0, 5, false)));
        var half = _writer.UnfinishedTempPath;
        Assert.True(File.Exists(half));
        Assert.True(WriteFile("b.json", Bytes("b")).Ok);
        Assert.False(File.Exists(half));
        Assert.Empty(TempFiles());
        // The rest of a.json now has nothing to continue.
        Assert.Equal(MirrorWriter.Codes.BadOffset, _writer.Put(Put("a.json", a, 5, 5, true))!.Code);
        Assert.False(File.Exists(DataFile("a.json")));
    }

    [Fact]
    public void ScanDiscardsTheHalfFile()
    {
        var a = Bytes("aaaaaaaaaa");
        Assert.Null(_writer.Put(Put("a.json", a, 0, 5, false)));
        Assert.Single(TempFiles());
        var scan = _writer.Scan(MirrorRoot.Data);
        Assert.Empty(scan.Files!);
        Assert.Empty(TempFiles());
    }

    [Fact]
    public void DiscardUnfinishedRemovesTheHalfFile()
    {
        var a = Bytes("aaaaaaaaaa");
        Assert.Null(_writer.Put(Put("a.json", a, 0, 5, false)));
        _writer.DiscardUnfinished("test");
        Assert.Empty(TempFiles());
        Assert.False(File.Exists(DataFile("a.json")));
    }

    [Theory]
    [InlineData("../escape.json")]
    [InlineData("a/../../escape.json")]
    [InlineData("C:/escape.json")]
    [InlineData("//server/share/x")]
    [InlineData("x.json:ads")]
    [InlineData("NUL")]
    [InlineData("a/aux.txt")]
    [InlineData("dev/x.json")]
    [InlineData("DEV/x.json")]
    [InlineData("a\\b.json")]
    [InlineData("x.json.tmp-1-0123abcd")]
    [InlineData("a./b.json")]
    public void BadPathPutIsRefusedAndWritesNothing(string path)
    {
        var content = Bytes("x");
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put(path, content, 0, 1, true)));
        Assert.False(ack.Ok);
        Assert.Equal(MirrorWriter.Codes.BadPath, ack.Code);
        Assert.False(Directory.Exists(Data) && Directory.EnumerateFileSystemEntries(Data, "*", SearchOption.AllDirectories).Any());
        Assert.False(File.Exists(_tmp.Sub("mirror-rehearsal", "escape.json")));
        Assert.Contains(_log, l => l.Contains("refused (bad_path"));
    }

    [Fact]
    public void BadPathSwallowsLaterChunksAndAnswersOnlyTheFinal()
    {
        var content = Bytes("0123456789");
        Assert.Null(_writer.Put(Put("dev/x", content, 0, 5, false)));
        var ack = Assert.IsType<PipeMirrorAck>(_writer.Put(Put("dev/x", content, 5, 5, true)));
        Assert.Equal(MirrorWriter.Codes.BadPath, ack.Code);
    }

    [Fact]
    public void AJunctionOnTheWayIsRefused()
    {
        var outside = _tmp.Sub("outside");
        Directory.CreateDirectory(outside);
        Directory.CreateDirectory(Data);
        TempDir.Junction(DataFile("j"), outside);
        var ack = WriteFile("j/x.json", Bytes("x"));
        Assert.False(ack.Ok);
        Assert.Equal(MirrorWriter.Codes.BadPath, ack.Code);
        Assert.Empty(Directory.GetFileSystemEntries(outside));
    }

    [Fact]
    public void AJunctionAsTheRootIsRefused()
    {
        var outside = _tmp.Sub("outside");
        Directory.CreateDirectory(outside);
        Directory.CreateDirectory(Path.GetDirectoryName(Data)!);
        TempDir.Junction(Data, outside);
        Assert.Equal(MirrorWriter.Codes.BadPath, WriteFile("x.json", Bytes("x")).Code);
        Assert.Empty(Directory.GetFileSystemEntries(outside));
        Assert.Null(_writer.Scan(MirrorRoot.Data).Files);
    }

    [Fact]
    public void AFolderWhereTheFileShouldGoIsNotAFile()
    {
        Directory.CreateDirectory(DataFile("x.json"));
        Assert.Equal(MirrorWriter.Codes.NotAFile, WriteFile("x.json", Bytes("x")).Code);
        Assert.True(Directory.Exists(DataFile("x.json")));
    }

    [Fact]
    public void ARootThatIsOffRefusesPutsAndDeletes()
    {
        var vault = _tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var live = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            _ => null,
        }, _tmp.Path);
        using var w = new MirrorWriter(live, _log.Enqueue);
        var ack = w.Put(Put("x.md", Bytes("x"), 0, 1, true, root: MirrorRoot.Daily))!;
        Assert.Equal(MirrorWriter.Codes.RootUnavailable, ack.Code);
        Assert.Equal(MirrorWriter.Codes.RootUnavailable, w.Delete(new PipeMirrorDelete(MirrorRoot.Daily, "x.md")).Code);
        var scan = w.Scan(MirrorRoot.Daily);
        Assert.Null(scan.Files);
        Assert.NotNull(scan.Unavailable);
    }

    [Fact]
    public void LiveNeverCreatesAVaultThatWentAway()
    {
        var vault = _tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var live = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            _ => null,
        }, _tmp.Path);
        Directory.Delete(vault);
        using var w = new MirrorWriter(live, _log.Enqueue);
        Assert.Equal(MirrorWriter.Codes.RootUnavailable, w.Put(Put("x.json", Bytes("x"), 0, 1, true))!.Code);
        Assert.Null(w.Scan(MirrorRoot.Data).Files);
        Assert.False(Directory.Exists(vault));
    }

    // ---------------------------------------------------------------- scan

    [Fact]
    public void ScanOfAMissingRootIsEmptyNotUnavailable()
    {
        var scan = _writer.Scan(MirrorRoot.Daily);
        Assert.NotNull(scan.Files);
        Assert.Empty(scan.Files);
    }

    [Fact]
    public void ScanSkipsDevTempFilesAndJunctions()
    {
        Directory.CreateDirectory(DataFile("Dev"));
        File.WriteAllText(DataFile("Dev/secret.json"), "dev");
        Directory.CreateDirectory(DataFile("sub/dev"));
        File.WriteAllText(DataFile("sub/dev/kept.json"), "kept");
        File.WriteAllText(DataFile("x.json.tmp-1-0123abcd"), "temp");
        File.WriteAllText(DataFile("y.json"), "y");
        var outside = _tmp.Sub("outside");
        Directory.CreateDirectory(outside);
        File.WriteAllText(Path.Combine(outside, "leak.json"), "leak");
        TempDir.Junction(DataFile("j"), outside);

        var paths = _writer.Scan(MirrorRoot.Data).Files!.Select(f => f.Path).ToArray();
        Assert.Equal(["sub/dev/kept.json", "y.json"], paths);
    }

    [Fact]
    public void ScanNoticesAChangedFile()
    {
        Directory.CreateDirectory(Data);
        File.WriteAllText(DataFile("y.json"), "one");
        var first = Assert.Single(_writer.Scan(MirrorRoot.Data).Files!);
        File.WriteAllText(DataFile("y.json"), "two!");
        File.SetLastWriteTimeUtc(DataFile("y.json"), DateTime.UtcNow.AddMinutes(1));
        var second = Assert.Single(_writer.Scan(MirrorRoot.Data).Files!);
        Assert.NotEqual(first.Sha256, second.Sha256);
        Assert.Equal(Sha(Bytes("two!")), second.Sha256);
    }

    [Fact]
    public void ScanListingIsAcceptedByThePipeSchema()
    {
        Assert.True(WriteFile("a/b.json", Bytes("b")).Ok);
        var scan = _writer.Scan(MirrorRoot.Data);
        var msg = new PipeMirrorScan(MirrorRoot.Data, scan.Files!);
        var parsed = PipeSerializer.Parse(PipeSerializer.Serialize(msg), PipeSender.Tray);
        Assert.Equal(PipeParseKind.Message, parsed.Kind);
        Assert.Equal(msg, parsed.Message);
    }

    // ---------------------------------------------------------------- delete

    [Fact]
    public void DeletesOnlyWhatTheMirrorWrote()
    {
        Assert.True(WriteFile("a/mine.json", Bytes("m")).Ok);
        File.WriteAllText(DataFile("a/user.json"), "u");

        var refused = _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "a/user.json"));
        Assert.False(refused.Ok);
        Assert.Equal(MirrorWriter.Codes.NotMirrored, refused.Code);
        Assert.True(File.Exists(DataFile("a/user.json")));

        var ok = _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "A/MINE.json"));
        Assert.True(ok.Ok, ok.Code);
        Assert.False(File.Exists(DataFile("a/mine.json")));
        // Gone from the manifest too: a second delete is refused.
        Assert.Equal(MirrorWriter.Codes.NotMirrored, _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "a/mine.json")).Code);
    }

    [Fact]
    public void TheManifestSurvivesARestartAndIsPerRoot()
    {
        Assert.True(WriteFile("x.json", Bytes("x")).Ok);
        _writer.Dispose();
        _writer = new MirrorWriter(_target, _log.Enqueue);
        Assert.Equal(MirrorWriter.Codes.NotMirrored, _writer.Delete(new PipeMirrorDelete(MirrorRoot.Daily, "x.json")).Code);
        Assert.True(_writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Ok);
        Assert.False(File.Exists(DataFile("x.json")));
        Assert.Empty(Directory.GetFiles(Data, "*.json"));
        // The manifest is outside the target.
        Assert.True(Directory.Exists(_target.StateDir));
    }

    [Fact]
    public void AManifestOfAnotherFolderAuthorisesNothing()
    {
        Assert.True(WriteFile("x.json", Bytes("x")).Ok);
        _writer.ConnectionEnded(); // saves the manifest
        var file = MirrorManifest.FileFor(_target.StateDir, "data", Data);
        var other = _tmp.Sub("other-data");
        Directory.CreateDirectory(other);
        File.WriteAllText(Path.Combine(other, "x.json"), "user");
        // Same name a foreign root would get only on a hash collision; simulate it by copying.
        File.Copy(file, MirrorManifest.FileFor(_target.StateDir, "data", other));
        var foreign = MirrorManifest.Load(_target.StateDir, "data", other, _log.Enqueue);
        Assert.False(foreign.Contains("x.json"));
    }

    [Fact]
    public void ACorruptManifestAuthorisesNothing()
    {
        Assert.True(WriteFile("x.json", Bytes("x")).Ok);
        _writer.Dispose(); // saves the manifest
        File.WriteAllText(MirrorManifest.FileFor(_target.StateDir, "data", Data), "{not json");
        _writer = new MirrorWriter(_target, _log.Enqueue);
        Assert.Equal(MirrorWriter.Codes.NotMirrored, _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Code);
        Assert.True(File.Exists(DataFile("x.json")));
    }

    [Theory]
    [InlineData("dev/x.json")]
    [InlineData("DEV/x.json")]
    [InlineData("../x.json")]
    [InlineData("C:/x.json")]
    [InlineData("x.json:ads")]
    [InlineData("CON")]
    public void BadPathDeleteIsRefused(string path)
    {
        Directory.CreateDirectory(DataFile("dev"));
        File.WriteAllText(DataFile("dev/x.json"), "dev");
        var ack = _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, path));
        Assert.False(ack.Ok);
        Assert.Equal(MirrorWriter.Codes.BadPath, ack.Code);
        Assert.True(File.Exists(DataFile("dev/x.json")));
    }

    [Fact]
    public void DeleteThroughAJunctionIsRefusedEvenWhenListed()
    {
        Assert.True(WriteFile("j/x.json", Bytes("x")).Ok);
        // The folder is swapped for a junction to a place with a file of the same name.
        var outside = _tmp.Sub("outside");
        Directory.CreateDirectory(outside);
        File.WriteAllText(Path.Combine(outside, "x.json"), "keep");
        Directory.Delete(DataFile("j"), recursive: true);
        TempDir.Junction(DataFile("j"), outside);
        var ack = _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "j/x.json"));
        Assert.Equal(MirrorWriter.Codes.BadPath, ack.Code);
        Assert.Equal("keep", File.ReadAllText(Path.Combine(outside, "x.json")));
    }

    [Fact]
    public void AddsAreSavedInBatchesAndOnScanRemovesAtOnce()
    {
        Assert.True(WriteFile("x.json", Bytes("x")).Ok);
        var file = MirrorManifest.FileFor(_target.StateDir, "data", Data);
        Assert.False(File.Exists(file));
        _writer.Scan(MirrorRoot.Data);
        Assert.Contains("x.json", File.ReadAllText(file));
        Assert.True(_writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Ok);
        Assert.DoesNotContain("x.json", File.ReadAllText(file));

        for (var i = 0; i < MirrorManifest.SaveEvery; i++) Assert.True(WriteFile($"f{i}.json", Bytes("x")).Ok);
        Assert.Contains($"f{MirrorManifest.SaveEvery - 1}.json", File.ReadAllText(file));
    }

    [Fact]
    public void ARepeatedRefusalIsLoggedOnce()
    {
        Directory.CreateDirectory(Data);
        File.WriteAllText(DataFile("user.json"), "u");
        for (var i = 0; i < 3; i++) _writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "user.json"));
        Assert.Single(_log, l => l.Contains("not_mirrored"));
    }

    [Fact]
    public void DeleteDoesNotForgetAFileWhileTheVaultIsGone()
    {
        var vault = _tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var live = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            _ => null,
        }, _tmp.Path);
        using (var w = new MirrorWriter(live, _log.Enqueue))
        {
            Assert.True(w.Put(Put("x.json", Bytes("x"), 0, 1, true))!.Ok);
        }
        var parked = _tmp.Sub("vault-parked");
        Directory.Move(vault, parked);
        using (var w = new MirrorWriter(live, _log.Enqueue))
        {
            Assert.Equal(MirrorWriter.Codes.RootUnavailable, w.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Code);
        }
        Directory.Move(parked, vault);
        using (var w = new MirrorWriter(live, _log.Enqueue))
        {
            Assert.True(w.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Ok);
        }
        Assert.False(File.Exists(Path.Combine(vault, ".shadow-assistant", "x.json")));
    }

    [Fact]
    public void LiveDailyNeedsAnExistingCompanionFolder()
    {
        var vault = _tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var live = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            MirrorTarget.CompanionKey => "Typo",
            _ => null,
        }, _tmp.Path);
        using var w = new MirrorWriter(live, _log.Enqueue);
        Assert.Null(w.Scan(MirrorRoot.Daily).Files);
        Assert.Equal(MirrorWriter.Codes.RootUnavailable, w.Put(Put("d.md", Bytes("x"), 0, 1, true, root: MirrorRoot.Daily))!.Code);
        Assert.False(Directory.Exists(Path.Combine(vault, "Typo")));

        Directory.CreateDirectory(Path.Combine(vault, "Typo"));
        Assert.Empty(w.Scan(MirrorRoot.Daily).Files!);
        Assert.True(w.Put(Put("d.md", Bytes("x"), 0, 1, true, root: MirrorRoot.Daily))!.Ok);
        Assert.True(File.Exists(Path.Combine(vault, "Typo", "Assistant", "daily", "d.md")));
    }

    [Fact]
    public void AJunctionBetweenTheVaultAndTheRootIsRefused()
    {
        var vault = _tmp.Sub("vault");
        var outside = _tmp.Sub("outside");
        Directory.CreateDirectory(Path.Combine(vault, "Comp"));
        Directory.CreateDirectory(outside);
        TempDir.Junction(Path.Combine(vault, "Comp", "Assistant"), outside);
        var live = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            MirrorTarget.CompanionKey => "Comp",
            _ => null,
        }, _tmp.Path);
        using var w = new MirrorWriter(live, _log.Enqueue);
        Assert.Null(w.Scan(MirrorRoot.Daily).Files);
        Assert.Equal(MirrorWriter.Codes.BadPath, w.Put(Put("d.md", Bytes("x"), 0, 1, true, root: MirrorRoot.Daily))!.Code);
        Assert.Empty(Directory.GetFileSystemEntries(outside));
    }

    [Fact]
    public void DeleteOfAListedFileThatIsGoneIsOk()
    {
        Assert.True(WriteFile("x.json", Bytes("x")).Ok);
        File.Delete(DataFile("x.json"));
        Assert.True(_writer.Delete(new PipeMirrorDelete(MirrorRoot.Data, "x.json")).Ok);
    }
}

public sealed class MirrorCoordinatorTests
{
    private sealed class Sent
    {
        public readonly ConcurrentQueue<(PipeMessage Message, long Connection)> Items = new();
        public readonly SemaphoreSlim Signal = new(0);

        public Task<bool> Send(PipeMessage m, long conn)
        {
            Items.Enqueue((m, conn));
            Signal.Release();
            return Task.FromResult(true);
        }

        public async Task<(PipeMessage Message, long Connection)> NextAsync()
        {
            Assert.True(await Signal.WaitAsync(5000), "no answer");
            Assert.True(Items.TryDequeue(out var item));
            return item;
        }
    }

    private static string Sha(byte[] b) => Convert.ToHexStringLower(SHA256.HashData(b));

    [Fact]
    public async Task AnswersScanPutAndDeleteOnTheirConnection()
    {
        using var tmp = new TempDir();
        var target = MirrorTarget.Resolve(_ => null, tmp.Path);
        var sent = new Sent();
        var log = new ConcurrentQueue<string>();
        await using var c = new MirrorCoordinator(new MirrorWriter(target, log.Enqueue), sent.Send, log.Enqueue);

        c.OnReceived(new AgentPipeInbound(new PipeMirrorScanRequest(MirrorRoot.Data), 7));
        var (scan, conn) = await sent.NextAsync();
        Assert.Equal(7, conn);
        Assert.Empty(Assert.IsType<PipeMirrorScan>(scan).Files);

        var body = Encoding.UTF8.GetBytes("hello");
        c.OnReceived(new AgentPipeInbound(new PipeMirrorPut("r", MirrorRoot.Data, "a.txt", Sha(body), 5, 0, Convert.ToBase64String(body, 0, 2), false, 0), 7));
        c.OnReceived(new AgentPipeInbound(new PipeMirrorPut("r", MirrorRoot.Data, "a.txt", Sha(body), 5, 2, Convert.ToBase64String(body, 2, 3), true, 0), 7));
        var (ack, _) = await sent.NextAsync();
        Assert.True(Assert.IsType<PipeMirrorAck>(ack).Ok);
        Assert.Equal("hello", File.ReadAllText(Path.Combine(target.DataDir!, "a.txt")));

        c.OnReceived(new AgentPipeInbound(new PipeMirrorDelete(MirrorRoot.Data, "a.txt"), 7));
        Assert.True(Assert.IsType<PipeMirrorAck>((await sent.NextAsync()).Message).Ok);

        // Other messages are not the mirror's.
        c.OnReceived(new AgentPipeInbound(new PipePcRequest("q", "apps"), 7));
        await Task.Delay(100);
        Assert.Empty(sent.Items);
    }

    [Fact]
    public async Task DetachDiscardsTheHalfFileAndANewConnectionDoesNotContinueIt()
    {
        using var tmp = new TempDir();
        var target = MirrorTarget.Resolve(_ => null, tmp.Path);
        var sent = new Sent();
        var log = new ConcurrentQueue<string>();
        await using var c = new MirrorCoordinator(new MirrorWriter(target, log.Enqueue), sent.Send, log.Enqueue);
        var body = Encoding.UTF8.GetBytes("0123456789");

        c.OnReceived(new AgentPipeInbound(new PipeMirrorPut("r", MirrorRoot.Data, "a.txt", Sha(body), 10, 0, Convert.ToBase64String(body, 0, 5), false, 0), 1));
        c.OnDetached();
        c.OnReceived(new AgentPipeInbound(new PipeMirrorPut("r", MirrorRoot.Data, "a.txt", Sha(body), 10, 5, Convert.ToBase64String(body, 5, 5), true, 0), 2));
        var (ack, conn) = await sent.NextAsync();
        Assert.Equal(2, conn);
        Assert.Equal(MirrorWriter.Codes.BadOffset, Assert.IsType<PipeMirrorAck>(ack).Code);
        Assert.Empty(Directory.GetFiles(target.DataDir!, "*", SearchOption.AllDirectories));
        Assert.Contains(log, l => l.Contains("unfinished file discarded (the pipe connection ended)"));
    }

    [Fact]
    public async Task AnUnavailableRootGetsAScanTheServiceRefusesNeverAnEmptyList()
    {
        using var tmp = new TempDir();
        var vault = tmp.Sub("vault");
        Directory.CreateDirectory(vault);
        var target = MirrorTarget.Resolve(k => k switch
        {
            MirrorTarget.SettingKey => "live",
            MirrorTarget.VaultKey => vault,
            _ => null,
        }, tmp.Path);
        var sent = new Sent();
        var log = new ConcurrentQueue<string>();
        await using var c = new MirrorCoordinator(new MirrorWriter(target, log.Enqueue), sent.Send, log.Enqueue);

        c.OnReceived(new AgentPipeInbound(new PipeMirrorScanRequest(MirrorRoot.Daily), 3));
        var scan = Assert.IsType<PipeMirrorScan>((await sent.NextAsync()).Message);
        Assert.NotEmpty(scan.Files);
        // The service parses it as invalid: the root is skipped (no fetch, no delete).
        var parsed = PipeSerializer.Parse(PipeSerializer.Serialize(scan), PipeSender.Tray);
        Assert.Equal(PipeParseKind.Invalid, parsed.Kind);
        Assert.Equal(PipeMirrorScan.TypeName, parsed.Type);
    }
}
