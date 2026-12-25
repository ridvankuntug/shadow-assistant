using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>The service body's handling of an unusable configuration (stays up, looks again every 60 s).</summary>
public sealed class AgentWorkerTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-tests-" + Guid.NewGuid().ToString("N"));
    private readonly AgentPaths _paths;

    public AgentWorkerTests()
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
    public async Task A_lone_surrogate_in_agent_json_is_a_config_problem_retried_every_60_s()
    {
        // pi.host holds an escaped lone surrogate: JSON-valid, but GetString() throws on it.
        File.WriteAllText(_paths.SettingsFile, """{"pi":{"host":"192.0.2.\uD800","port":8700}}""");
        File.WriteAllBytes(_paths.TokenFile, AgentConfigLoader.ProtectToken(AgentLinkTests.TokenValue));
        var time = new ManualTime();
        var sockets = new FakeSocketFactory(time);
        var log = new ListLogger();
        using var worker = new AgentWorker(_paths, time, sockets, new ListAudit(), log);

        await worker.StartAsync(CancellationToken.None);
        try
        {
            await Wait.UntilAsync(() => log.Lines.Any(l => l.Contains("not valid UTF-16")), "config problem logged");
            await time.WaitArmedAsync(AgentWorker.ConfigRetry);
            Assert.False(worker.ExecuteTask!.IsCompleted);
            Assert.Equal(0, sockets.Count);

            File.WriteAllText(_paths.SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700}}""");
            time.Advance(AgentWorker.ConfigRetry);
            await Wait.UntilAsync(() => sockets.Count == 1, "link started after the file was fixed");
            Assert.Contains(log.Lines, l => l.Contains("configuration is usable now"));
        }
        finally
        {
            await worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(30));
        }
        Assert.DoesNotContain(log.Lines, l => l.Contains(AgentLinkTests.TokenValue, StringComparison.Ordinal));
    }
}
