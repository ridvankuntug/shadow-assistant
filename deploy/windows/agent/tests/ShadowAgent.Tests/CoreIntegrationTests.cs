using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// The real link (ClientWebSocket, system clock) against the real Core's AgentChannel, started
/// by tests/core-harness/agent-core.mts on 127.0.0.1 with <c>CORE_AGENT_SOURCE=127.0.0.1</c>
/// and a test token. Skipped when node or core/node_modules (tsx) is missing, or when
/// <c>SHADOW_AGENT_SKIP_CORE=1</c>. Requirements: Node 22+ on PATH and <c>npm ci</c> in core/.
/// With <c>SHADOW_REQUIRE_CORE_IT=1</c> (set in CI, .github/workflows/pc.yml) they are never
/// skipped: a missing requirement fails them instead, so CI cannot stay green without them.
/// </summary>
public sealed class CoreIntegrationTests
{
    private const string Token = AgentLinkTests.TokenValue;

    /// <summary>A Fact that is skipped (with the reason) when the local Core cannot be started.</summary>
    public sealed class CoreFactAttribute : FactAttribute
    {
        public CoreFactAttribute()
        {
            if (!CoreHarness.Required && CoreHarness.Unavailable() is { } why) Skip = why;
        }
    }

    [CoreFact]
    public async Task Hello_welcome_ping_pong_and_bye_against_the_core()
    {
        await using var core = await CoreHarness.StartAsync(pingMs: 1_000, pongTimeoutMs: 5_000);
        var (link, log, audit, stop, run) = StartLink(core.Port, Token);

        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Connected, "connected", 10_000);
        Assert.Equal("dev", link.Status.Role);
        Assert.Equal(LinkTarget.Dev, link.Status.Target);
        await core.WaitForAsync("PC no_session");
        Assert.Contains(audit.Entries, e => e.Kind == AuditEvent.Connected);

        // Two pong timeouts of the Core pass: the pings were answered with their n, or the Core would have
        // dropped the channel ("no pong"). There are five pings in a timeout. It is not shorter than 5 s,
        // since a busy CI machine can stand still for more than a second.
        await Task.Delay(11_000);
        Assert.Equal(LinkPi.Connected, link.Status.Pi);
        Assert.DoesNotContain(core.Lines, l => l.Contains("no pong") || l.Contains("agent disconnected"));

        stop.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        await core.WaitForAsync("agent disconnected (bye: stopping)");
        await core.WaitForAsync("PC off");
        AssertNoToken(log, audit, core);
    }

    [CoreFact]
    public async Task Speech_goes_through_the_forwarder_both_ways_with_the_largest_bodies()
    {
        // 25 MB in, 24 MB back, over the real channel on both ends (docs/13 §5.2). The voice list goes on
        // to a local HTTP server; the large bodies do not, their size is the channel's matter.
        const int audio = 25 * 1024 * 1024, wav = 24 * 1024 * 1024;
        await using var tts = new FakeHttp((_, _, _) => Task.FromResult(new FakeHttp.Reply(200, "application/json", """{"status":"ok","voice":"tr_TR-dfki-medium"}"""u8.ToArray())));
        await using var core = await CoreHarness.StartAsync(pingMs: 200, pongTimeoutMs: 2000, speechBytes: audio);
        var speechLog = new ListLogger();
        using var speech = new SpeechForwarder(new Dictionary<string, Uri> { ["tts-svc"] = tts.Base }, TimeProvider.System, speechLog);
        var (link, log, audit, stop, run) = StartLink(core.Port, Token, http: (r, ct) => r.Path switch
        {
            "/transcribe?language=tr" => Task.FromResult(new HttpForwardReply(200, "application/json", Encoding.UTF8.GetBytes($$"""{"text":"{{r.Body!.Length}} bayt"}"""))),
            "/synthesize" => Task.FromResult(new HttpForwardReply(200, "audio/wav", new byte[wav])),
            _ => speech.SendAsync(r, ct),
        });

        await Wait.UntilAsync(() => core.Lines.Any(l => l.StartsWith("SPEECH ")), "speech result", 60_000);
        Assert.Equal($$"""SPEECH {"text":"{{audio}} bayt","mime":"audio/wav","bytes":{{wav}},"voices":["tr_TR-dfki-medium"]}""", core.Lines.First(l => l.StartsWith("SPEECH ")));
        Assert.Equal(LinkPi.Connected, link.Status.Pi);
        Assert.DoesNotContain(core.Lines, l => l.Contains("agent disconnected"));
        Assert.Contains(speechLog.Lines, l => l.Contains("tts-svc /health: 200 (0 bytes in,"));

        stop.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        AssertNoToken(log, audit, core);
    }

    [CoreFact]
    public async Task Wrong_token_is_refused_4401_and_shows_rejected()
    {
        await using var core = await CoreHarness.StartAsync();
        var (link, log, audit, stop, run) = StartLink(core.Port, "wrong-token-0123456789abcdef0123456789");
        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Rejected, "rejected", 10_000);
        await core.WaitForAsync("rejected agent: invalid agent token");
        Assert.Contains(audit.Entries, e => e.Kind == AuditEvent.Rejected && e.Message.Contains("4401"));
        stop.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        AssertNoToken(log, audit, core);
    }

    [CoreFact]
    public async Task Wrong_protocol_is_refused_4400_and_shows_rejected()
    {
        await using var core = await CoreHarness.StartAsync();
        var (link, log, audit, stop, run) = StartLink(core.Port, Token, protocol: 2);
        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Rejected, "rejected", 10_000);
        await core.WaitForAsync("rejected agent: unsupported agentProtocol");
        Assert.Contains(audit.Entries, e => e.Kind == AuditEvent.Rejected && e.Message.Contains("4400"));
        stop.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        AssertNoToken(log, audit, core);
    }

    [CoreFact]
    public async Task Development_switch_against_the_core_ack_dev_kept_after_4000_and_ended_by_the_next_hello()
    {
        // Two local Cores: "pi" stands for the Pi, "dev" for the development Core (both on loopback, test only).
        await using var pi = await CoreHarness.StartAsync();
        await using var dev = await CoreHarness.StartAsync();
        var (link, log, audit, stop, run) = StartLink(pi.Port, Token);
        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Connected, "connected to the pi core", 10_000);
        await pi.WaitForAsync("PC no_session");

        Assert.True(await link.EnterDevAsync(new Uri($"ws://127.0.0.1:{dev.Port}/agent"), CancellationToken.None));
        await pi.WaitForAsync("PC dev");
        await pi.WaitForAsync("agent disconnected (closed 4000)");
        await dev.WaitForAsync("PC no_session");
        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Connected, "connected to the dev core", 10_000);
        Assert.Equal(LinkTarget.Dev, link.Status.Target);
        // The Pi keeps dev after the close (docs/13 §2.3, Q7): no "PC off".
        Assert.DoesNotContain(pi.Lines, l => l == "PC off");

        link.ReturnToPi("test");
        await Wait.UntilAsync(() => pi.Lines.Count(l => l == "PC no_session") == 2, "the new hello ends dev on the pi core", 10_000);
        await Wait.UntilAsync(() => link.Status.Pi == LinkPi.Connected, "connected to the pi core again", 10_000);
        Assert.False(link.DevMode);

        stop.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        AssertNoToken(log, audit, pi);
        AssertNoToken(log, audit, dev);
    }

    private static (AgentLink, ListLogger, ListAudit, CancellationTokenSource, Task) StartLink(int port, string token, int protocol = AgentFrames.Protocol,
        Func<HttpForwardRequest, CancellationToken, Task<HttpForwardReply>>? http = null)
    {
        Assert.True(AgentToken.TryCreate(token, out var t, out _));
        var log = new ListLogger();
        var audit = new ListAudit();
        var link = new AgentLink(
            new AgentLinkOptions { Endpoint = new Uri($"ws://127.0.0.1:{port}/agent"), Token = t!, Version = "0.2.57", AgentProtocol = protocol, Http = http, Capabilities = () => http is null ? [] : ["voice"] },
            new ClientAgentSocketFactory(), TimeProvider.System, Random.Shared.NextDouble, log, audit);
        var stop = new CancellationTokenSource();
        return (link, log, audit, stop, Task.Run(() => link.RunAsync(stop.Token)));
    }

    private static void AssertNoToken(ListLogger log, ListAudit audit, CoreHarness core)
    {
        Assert.DoesNotContain(log.Lines, l => l.Contains(Token));
        Assert.DoesNotContain(audit.Entries, e => e.Message.Contains(Token));
        Assert.DoesNotContain(core.Lines, l => l.Contains(Token));
    }
}

/// <summary>Starts and stops tests/core-harness/agent-core.mts.</summary>
internal sealed class CoreHarness : IAsyncDisposable
{
    private readonly Process _process;
    private readonly ConcurrentQueue<string> _lines = new();

    private CoreHarness(Process process) => _process = process;

    public int Port { get; private set; }
    public IReadOnlyList<string> Lines => _lines.ToArray();

    private static string? RepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            if (File.Exists(Path.Combine(dir.FullName, "VERSION")) && Directory.Exists(Path.Combine(dir.FullName, "core")))
                return dir.FullName;
        return null;
    }

    private static string? FindNode()
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            var candidate = Path.Combine(dir.Trim(), "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    /// <summary>SHADOW_REQUIRE_CORE_IT=1: the tests fail rather than skip when the harness cannot run.</summary>
    public static bool Required => Environment.GetEnvironmentVariable("SHADOW_REQUIRE_CORE_IT") == "1";

    /// <summary>Null when the harness can run, else why not (the skip reason).</summary>
    public static string? Unavailable()
    {
        if (Environment.GetEnvironmentVariable("SHADOW_AGENT_SKIP_CORE") == "1") return "SHADOW_AGENT_SKIP_CORE=1";
        var root = RepoRoot();
        if (root is null) return "repository root not found";
        if (!Directory.Exists(Path.Combine(root, "core", "node_modules", "tsx"))) return "core/node_modules is missing (run npm ci in core/)";
        if (FindNode() is null) return "node.exe not on PATH";
        return null;
    }

    public static async Task<CoreHarness> StartAsync(int pingMs = 5_000, int pongTimeoutMs = 15_000, int speechBytes = 0)
    {
        // Reached only when not skipped: unavailable here means SHADOW_REQUIRE_CORE_IT=1.
        if (Unavailable() is { } why)
            throw new InvalidOperationException($"SHADOW_REQUIRE_CORE_IT=1, but the Core integration test cannot run: {why}");
        var root = RepoRoot()!;
        var psi = new ProcessStartInfo(FindNode()!)
        {
            WorkingDirectory = Path.Combine(root, "core"),
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("--import");
        psi.ArgumentList.Add("tsx");
        psi.ArgumentList.Add(Path.Combine(root, "deploy", "windows", "agent", "tests", "core-harness", "agent-core.mts"));
        psi.Environment["CORE_AGENT_TOKEN"] = AgentLinkTests.TokenValue;
        psi.Environment["HARNESS_PING_MS"] = pingMs.ToString();
        psi.Environment["HARNESS_PONG_TIMEOUT_MS"] = pongTimeoutMs.ToString();
        psi.Environment["HARNESS_SPEECH_BYTES"] = speechBytes.ToString();
        var process = Process.Start(psi) ?? throw new InvalidOperationException("node did not start");
        var harness = new CoreHarness(process);
        process.OutputDataReceived += (_, e) => { if (e.Data is not null) harness._lines.Enqueue(e.Data); };
        process.ErrorDataReceived += (_, e) => { if (e.Data is not null) harness._lines.Enqueue("ERR " + e.Data); };
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        try
        {
            await Wait.UntilAsync(() => harness.Lines.Any(l => l.StartsWith("LISTENING ")) || process.HasExited, "core harness start", 30_000);
            var line = harness.Lines.FirstOrDefault(l => l.StartsWith("LISTENING "))
                       ?? throw new InvalidOperationException("core harness exited: " + string.Join(" | ", harness.Lines));
            harness.Port = int.Parse(line["LISTENING ".Length..]);
            return harness;
        }
        catch
        {
            await harness.DisposeAsync();
            throw;
        }
    }

    public Task WaitForAsync(string fragment) =>
        Wait.UntilAsync(() => Lines.Any(l => l.Contains(fragment)), $"core output '{fragment}'; got: {string.Join(" | ", Lines)}", 10_000);

    public async ValueTask DisposeAsync()
    {
        try
        {
            if (!_process.HasExited)
            {
                _process.StandardInput.Close();
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                try { await _process.WaitForExitAsync(cts.Token); }
                catch (OperationCanceledException) { _process.Kill(entireProcessTree: true); }
            }
        }
        finally
        {
            _process.Dispose();
        }
    }
}
