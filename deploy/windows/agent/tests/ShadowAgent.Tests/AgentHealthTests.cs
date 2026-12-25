using System.Text.Json;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>health.json for the updater's health check (docs/13 §6.4 step 4).</summary>
public sealed class AgentHealthTests : IDisposable
{
    private static readonly DateTimeOffset At = new(2026, 12, 9, 10, 11, 12, TimeSpan.FromHours(3));
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-health-" + Guid.NewGuid().ToString("N"));
    private readonly AgentPaths _paths;

    public AgentHealthTests()
    {
        _paths = new AgentPaths(_dir);
        Directory.CreateDirectory(_paths.AgentDir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); }
        catch (IOException) { }
    }

    [Fact]
    public void Content_is_version_started_and_utc_time()
    {
        using var doc = JsonDocument.Parse(AgentHealth.Content("0.2.7", At));
        Assert.Equal("0.2.7", doc.RootElement.GetProperty("version").GetString());
        Assert.True(doc.RootElement.GetProperty("started").GetBoolean());
        Assert.Equal("2026-12-09T07:11:12Z", doc.RootElement.GetProperty("time").GetString());
    }

    [Fact]
    public void Write_replaces_longer_content_in_place()
    {
        var file = _paths.HealthFile;
        File.WriteAllText(file, new string('x', 4096));
        var created = File.GetCreationTimeUtc(file);
        File.SetCreationTimeUtc(file, created.AddDays(-1));

        Assert.True(AgentHealth.Write(file, "0.2.7", At, new ListLogger()));

        Assert.Equal(AgentHealth.Content("0.2.7", At), File.ReadAllBytes(file));
        // The same file (not a new one renamed over it): its ACL is the installer's.
        Assert.Equal(created.AddDays(-1), File.GetCreationTimeUtc(file));
    }

    [Fact]
    public void Write_creates_the_file_when_the_folder_allows_it()
    {
        Assert.True(AgentHealth.Write(_paths.HealthFile, "0.2.7", At, new ListLogger()));
        Assert.True(File.Exists(_paths.HealthFile));
    }

    [Fact]
    public void A_file_held_by_a_reader_is_retried_then_logged_without_throwing()
    {
        File.WriteAllText(_paths.HealthFile, "old");
        var log = new ListLogger();
        using (new FileStream(_paths.HealthFile, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Assert.False(AgentHealth.Write(_paths.HealthFile, "0.2.7", At, log, attempts: 2, retryDelay: TimeSpan.FromMilliseconds(10)));
        }
        Assert.Contains(log.Lines, l => l.Contains("health.json not written"));
        Assert.Equal("old", File.ReadAllText(_paths.HealthFile));
    }

    [Fact]
    public void A_missing_folder_is_logged_without_throwing()
    {
        var log = new ListLogger();
        Assert.False(AgentHealth.Write(Path.Combine(_dir, "missing", "health.json"), "0.2.7", At, log));
        Assert.Contains(log.Lines, l => l.Contains("health.json not written"));
    }

    [Fact]
    public async Task The_worker_writes_it_once_the_configuration_is_usable_and_not_before()
    {
        File.WriteAllText(_paths.SettingsFile, """{"pi":{"host":"192.0.2.","port":8700}}""");
        File.WriteAllBytes(_paths.TokenFile, AgentConfigLoader.ProtectToken(AgentLinkTests.TokenValue));
        var time = new ManualTime();
        var sockets = new FakeSocketFactory(time);
        var log = new ListLogger();
        using var worker = new AgentWorker(_paths, time, sockets, new ListAudit(), log);

        await worker.StartAsync(CancellationToken.None);
        try
        {
            await time.WaitArmedAsync(AgentWorker.ConfigRetry);
            Assert.False(File.Exists(_paths.HealthFile));

            File.WriteAllText(_paths.SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700}}""");
            time.Advance(AgentWorker.ConfigRetry);
            // The Pi never answers here (no socket is accepted): health.json is written all the same.
            await Wait.UntilAsync(() => File.Exists(_paths.HealthFile), "health.json written");
            using var doc = JsonDocument.Parse(File.ReadAllBytes(_paths.HealthFile));
            Assert.Equal(AgentVersion.Current, doc.RootElement.GetProperty("version").GetString());
            Assert.True(doc.RootElement.GetProperty("started").GetBoolean());
        }
        finally
        {
            await worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(30));
        }
    }
}
