using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>"Yanlış uyandı" (docs/20 "False wakes"): the files. What is kept in memory: WakeListenerTests; the button: MiniTalkTests.</summary>
public sealed class FalseWakeStoreTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "shadow-false-wake-" + Guid.NewGuid().ToString("N"));
    private readonly List<string> _log = [];
    private readonly ManualTime _clock = new();

    private string Folder => Path.Combine(_root, "false-wakes");
    private string[] Files => [.. Directory.GetFiles(Folder).Select(p => Path.GetFileName(p)!).Order(StringComparer.Ordinal)];

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
    }

    private FalseWakeStore Store() => new(Folder, _log.Add, _clock);

    [Fact]
    public void A_wake_is_a_wav_file_and_its_score_and_model()
    {
        var sound = new WakeSound([1, 2, 3], 0.87654, "2026.12/../x");
        sound.Add([4]);
        Assert.True(Store().Save(sound));
        Assert.Equal(2, Files.Length);
        Assert.Matches(@"^false-wake-\d{8}T\d{9}Z\.json$", Files[0]);
        Assert.Equal(Path.ChangeExtension(Files[0], ".wav"), Files[1]);
        Assert.Equal(WakeListener.Wav([1, 2, 3, 4]), File.ReadAllBytes(Path.Combine(Folder, Files[1])));
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(Folder, Files[0])));
        Assert.Equal(0.8765, doc.RootElement.GetProperty("score").GetDouble());
        Assert.Equal("2026.12/../x", doc.RootElement.GetProperty("model").GetString());
    }

    [Fact]
    public void Only_the_newest_300_stay_and_nothing_else_is_deleted()
    {
        Directory.CreateDirectory(Folder);
        string[] others = ["a.wav", "false-wake-mine.wav", "false-wake-20000101T000000000Z.txt", "x-false-wake-20000101T000000000Z.wav"];
        foreach (var name in others) File.WriteAllText(Path.Combine(Folder, name), "x");
        Directory.CreateDirectory(Path.Combine(Folder, "false-wake-20000101T000000001Z.wav"));
        for (var i = 0; i < FalseWakeStore.Limit; i++)
        {
            foreach (var extension in new[] { "wav", "json" }) File.WriteAllText(Path.Combine(Folder, $"false-wake-20010101T{i:D9}Z.{extension}"), "x");
        }
        var before = Files;
        Assert.True(Store().Save(new WakeSound([1], 1, "1")));
        Assert.Equal(["false-wake-20010101T000000000Z.json", "false-wake-20010101T000000000Z.wav"], before.Except(Files));
        Assert.Equal(FalseWakeStore.Limit, Files.Count(f => f.EndsWith(".json", StringComparison.Ordinal)));
        Assert.True(Directory.Exists(Path.Combine(Folder, "false-wake-20000101T000000001Z.wav")));
    }

    [Fact]
    public void An_old_file_in_use_does_not_keep_the_other_old_ones()
    {
        Directory.CreateDirectory(Folder);
        for (var i = 0; i < FalseWakeStore.Limit + 2; i++) File.WriteAllText(Path.Combine(Folder, $"false-wake-20010101T{i:D9}Z.wav"), "x");
        var before = Files;
        // The newest of the three that go, so it is the first one tried.
        using (File.Open(Path.Combine(Folder, before[2]), FileMode.Open, FileAccess.Read, FileShare.None))
            Assert.True(Store().Save(new WakeSound([1], 1, "1")));
        Assert.Equal(before[..2], before.Except(Files));
        Assert.Single(_log, l => l.StartsWith("warning:", StringComparison.Ordinal));
    }

    [Fact]
    public void A_folder_that_cannot_be_written_gives_one_log_line()
    {
        Directory.CreateDirectory(_root);
        File.WriteAllText(Folder, "a file in its place");
        Assert.False(Store().Save(new WakeSound([1], 1, "1")));
        Assert.Single(_log);
    }
}
