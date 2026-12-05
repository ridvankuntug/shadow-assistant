using System.Collections.Concurrent;
using System.Text.Json;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>Never locks anything: counts calls and answers <see cref="Result"/>.</summary>
internal sealed class FakeLock : IWorkstationLock
{
    private int _calls;
    public int Calls => Volatile.Read(ref _calls);
    public bool Result { get; set; } = true;
    public Exception? Throw { get; set; }

    public bool Lock()
    {
        Interlocked.Increment(ref _calls);
        if (Throw is not null) throw Throw;
        return Result;
    }
}

/// <summary>A clock that only moves when told.</summary>
internal sealed class ManualTime : TimeProvider
{
    private DateTimeOffset _now = new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero);
    public override DateTimeOffset GetUtcNow() => _now;
    public void Advance(TimeSpan by) => _now += by;
}

public sealed class PcRequestExecutorTests
{
    private readonly FakeLock _lock = new();
    private readonly ManualTime _time = new();
    private readonly ConcurrentQueue<string> _log = new();
    private bool _locked;

    private PcRequestExecutor Executor() => new(_lock, () => _locked, _log.Enqueue, _time);

    private static JsonElement Json(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static PipePcRequest Run(string action, string? target = null, string? p = null, string id = "r-1") =>
        new(id, "run", action, target, p is null ? null : Json(p));

    [Fact]
    public async Task Lock_runs_LockWorkStation_through_the_seam()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Lock_when_already_locked_runs_nothing()
    {
        _locked = true;
        var answer = await Executor().ExecuteAsync(Run("pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "already_locked"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task Lock_failure_is_failed()
    {
        _lock.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Run("pc_lock")));
        _lock.Throw = new InvalidOperationException("x");
        Assert.Equal(new PipePcResponse("r-2", false, "failed"), await Executor().ExecuteAsync(Run("pc_lock", id: "r-2")));
    }

    [Theory]
    [InlineData("pc_open_app", "app-id", null)]
    [InlineData("pc_close_app", "app-id", null)]
    [InlineData("pc_force_close_app", "app-id", null)]
    [InlineData("pc_open_site", "example.org", null)]
    [InlineData("pc_web_search", "weather", null)]
    [InlineData("pc_play_game", "steam:1", null)]
    [InlineData("pc_youtube", "song", """{"service":"youtube_music"}""")]
    [InlineData("pc_watch", "show", """{"service":"hbo_max","season":2,"episode":3}""")]
    [InlineData("pc_volume", null, """{"op":"set","percent":40}""")]
    [InlineData("pc_volume", null, """{"op":"mute"}""")]
    [InlineData("pc_media", null, """{"op":"next"}""")]
    [InlineData("pc_media", "", """{"op":"stop"}""")]
    public async Task Catalogue_actions_without_an_executor_yet_are_unsupported(string action, string? target, string? p)
    {
        var answer = await Executor().ExecuteAsync(Run(action, target, p));
        Assert.Equal(new PipePcResponse("r-1", false, "unsupported"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Theory]
    [InlineData("apps")]
    [InlineData("games")]
    public async Task Inventories_are_unsupported_for_now(string op)
    {
        var answer = await Executor().ExecuteAsync(new PipePcRequest("r-1", op));
        Assert.Equal("unsupported", answer.Code);
    }

    public static TheoryData<PipePcRequest> Bad => new()
    {
        // Not the tray's: power runs in the service, find/status in the Core, the rest unknown.
        Run("pc_sleep"), Run("pc_shutdown"), Run("pc_restart"), Run("pc_find", "x"), Run("pc_status"),
        Run("pc_run_command", "cmd"), Run("PC_LOCK"), new PipePcRequest("r-1", "run"),
        // Op not in the enum (the parser refuses it too; the executor does not rely on that).
        new PipePcRequest("r-1", "shell"),
        // Targets.
        Run("pc_lock", "x"), Run("pc_open_app"), Run("pc_open_app", "   "), Run("pc_open_app", new string('a', 257)),
        Run("pc_volume", "x", """{"op":"up"}"""),
        // Params.
        Run("pc_lock", null, """{"delay":5}"""), Run("pc_open_app", "a", """{"force":true}"""),
        Run("pc_volume"), Run("pc_volume", null, """{"op":"set"}"""), Run("pc_volume", null, """{"op":"up","percent":5}"""),
        Run("pc_volume", null, """{"op":"set","percent":101}"""), Run("pc_volume", null, """{"op":"set","percent":"5"}"""),
        Run("pc_volume", null, """{"op":"set","percent":5.5}"""), Run("pc_volume", null, """{"op":"louder"}"""),
        Run("pc_media", null, """{"op":"next","op":"stop"}"""), Run("pc_youtube", "x"),
        Run("pc_youtube", "x", """{"service":"vimeo"}"""), Run("pc_watch", "x", """{"service":"hbo_max","season":0}"""),
        Run("pc_watch", "x", """{"service":"hbo_max","episode":10000}"""),
        new PipePcRequest("r-1", "run", "pc_lock", null, Json("[1]")),
        // Inventory ops take nothing.
        new PipePcRequest("r-1", "apps", "pc_lock"), new PipePcRequest("r-1", "apps", null, "x"),
        new PipePcRequest("r-1", "games", null, null, Json("""{"a":1}""")),
    };

    [Theory]
    [MemberData(nameof(Bad))]
    public async Task Requests_that_fail_the_checks_are_rejected_and_nothing_runs(PipePcRequest request)
    {
        var answer = await Executor().ExecuteAsync(request);
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Theory]
    [InlineData("r 1")]
    [InlineData("r-1\n")]
    [InlineData("r/1")]
    [InlineData("ı")]
    public async Task A_bad_requestId_is_rejected_and_not_remembered(string id)
    {
        var executor = Executor();
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock", id: id))).Code);
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock", id: id))).Code);
        Assert.Equal(0, _lock.Calls);
        Assert.DoesNotContain(_log, l => l.Contains(id.Trim()));
    }

    [Fact]
    public async Task A_requestId_of_129_characters_is_rejected()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_lock", id: new string('a', 129)));
        Assert.Equal("rejected", answer.Code);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task A_repeat_within_10_minutes_returns_the_first_answer_and_runs_nothing()
    {
        var executor = Executor();
        var first = await executor.ExecuteAsync(Run("pc_lock"));
        _locked = true; // would answer already_locked if it ran again
        _time.Advance(TimeSpan.FromMinutes(9));
        var again = await executor.ExecuteAsync(Run("pc_open_app", "other"));
        Assert.Equal(first, again);
        Assert.Equal(1, _lock.Calls);
        Assert.Contains(_log, l => l.Contains("repeated"));

        // After 10 minutes the id is forgotten: it runs (here: already locked).
        _time.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal("already_locked", (await executor.ExecuteAsync(Run("pc_lock"))).Code);
    }

    [Fact]
    public async Task A_rejected_answer_is_remembered_too()
    {
        var executor = Executor();
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_sleep"))).Code);
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock"))).Code);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task The_memory_is_bounded()
    {
        var executor = Executor();
        for (var i = 0; i <= PcRequestExecutor.MaxRemembered; i++)
            await executor.ExecuteAsync(new PipePcRequest("a" + i, "apps"));
        // "a0" was pushed out by the bound: it runs again (a lock now, to see it).
        await executor.ExecuteAsync(Run("pc_lock", id: "a0"));
        Assert.Equal(1, _lock.Calls);
        // That insert pushed out "a1"; "a2" is still remembered.
        Assert.Equal("unsupported", (await executor.ExecuteAsync(Run("pc_lock", id: "a2"))).Code);
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Concurrent_repeats_run_once()
    {
        var executor = Executor();
        var answers = await Task.WhenAll(Enumerable.Range(0, 32).Select(_ => Task.Run(() => executor.ExecuteAsync(Run("pc_lock")))));
        Assert.All(answers, a => Assert.Equal("done", a.Code));
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Logs_never_carry_the_target()
    {
        var executor = Executor();
        await executor.ExecuteAsync(Run("pc_open_app", "secret-app-name"));
        await executor.ExecuteAsync(Run("pc_lock", "secret-target", id: "r-2"));
        Assert.DoesNotContain(_log, l => l.Contains("secret"));
    }
}

// xUnit 2 calls DisposeAsync of IAsyncLifetime only (not of IAsyncDisposable).
public sealed class PcRequestDispatcherTests : IAsyncLifetime
{
    private readonly string _name = "ShadowAssistant.TrayTest." + Guid.NewGuid().ToString("N");
    private readonly ConcurrentQueue<string> _log = new();
    private readonly ServiceStandIn _server;
    private readonly AgentPipe _pipe;

    public PcRequestDispatcherTests()
    {
        _server = new ServiceStandIn(_name);
        _pipe = new AgentPipe(new AgentPipeOptions
        {
            PipeName = _name, ServerCheck = new FakeServerCheck(), Version = "0.2.1",
            ConnectTimeout = TimeSpan.FromMilliseconds(200), MinBackoff = TimeSpan.FromMilliseconds(50), MaxBackoff = TimeSpan.FromMilliseconds(200),
        }, _log.Enqueue);
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        await _pipe.DisposeAsync();
        await _server.DisposeAsync();
    }

    [Fact]
    public async Task A_pc_request_is_executed_and_answered_on_the_pipe()
    {
        var fake = new FakeLock();
        using var dispatcher = new PcRequestDispatcher(_pipe, new PcRequestExecutor(fake, () => false, _log.Enqueue), _log.Enqueue);
        _pipe.Start();
        await _server.AcceptAsync(new PipeWelcome(PipeProtocol.Version, "0.2.1"));
        await _server.SendAsync(new PipePcRequest("r-1", "run", "pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await _server.ReadAsync());
        await _server.SendAsync(new PipePcRequest("r-2", "run", "pc_sleep"));
        Assert.Equal(new PipePcResponse("r-2", false, "rejected"), await _server.ReadAsync());
        await _server.SendAsync(new PipePcRequest("r-1", "run", "pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await _server.ReadAsync());
        Assert.Equal(1, fake.Calls);
    }

    [Fact]
    public async Task A_pc_request_the_schema_refuses_is_answered_rejected_when_its_id_is_usable()
    {
        var fake = new FakeLock();
        using var dispatcher = new PcRequestDispatcher(_pipe, new PcRequestExecutor(fake, () => false, _log.Enqueue), _log.Enqueue);
        _pipe.Start();
        await _server.AcceptAsync(new PipeWelcome(PipeProtocol.Version, "0.2.1"));
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"r-9","op":"shell"}""");
        Assert.Equal(new PipePcResponse("r-9", false, "rejected"), await _server.ReadAsync());
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"r-8","op":"run","action":"pc_lock","params":[]}""");
        Assert.Equal(new PipePcResponse("r-8", false, "rejected"), await _server.ReadAsync());
        // An unusable id gets no answer (nothing to address it to); the next request is answered normally.
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"bad id","op":"shell"}""");
        await _server.SendRawAsync("""{"type":"pc_request","op":"run","action":"pc_lock"}""");
        await _server.SendAsync(new PipePcRequest("r-9", "run", "pc_lock")); // repeat of a rejected id: first answer
        Assert.Equal(new PipePcResponse("r-9", false, "rejected"), await _server.ReadAsync());
        Assert.Equal(0, fake.Calls);
    }
}
