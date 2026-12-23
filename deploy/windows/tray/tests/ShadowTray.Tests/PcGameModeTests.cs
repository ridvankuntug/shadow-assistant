using System.Collections.Concurrent;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>T91: <c>pc_game_mode_on</c> / <c>pc_game_mode_off</c> in the executor. docker is never run: the change is a fake.</summary>
public sealed class PcGameModeTests
{
    private readonly ConcurrentQueue<string> _log = new();
    private readonly List<bool> _calls = [];

    private sealed class NoLock : IWorkstationLock
    {
        public bool Lock() => throw new InvalidOperationException("must not lock");
    }

    private PcRequestExecutor Executor(Func<bool, Task<GameModeResult?>> set, TimeSpan? wait = null) =>
        new(new NoLock(), () => true, _log.Enqueue, gameMode: new PcGameModeControl(on =>
        {
            _calls.Add(on);
            return set(on);
        }, dockerWait: wait));

    private static PipePcRequest Request(string id, bool on) => new(id, "run", on ? "pc_game_mode_on" : "pc_game_mode_off");

    [Fact]
    public async Task On_and_off_run_the_change_while_locked_and_answer_done()
    {
        var ex = Executor(on => Task.FromResult<GameModeResult?>(new GameModeResult(true, "ok")));
        var on = await ex.ExecuteAsync(Request("r-1", true));
        Assert.Equal((true, "done", "{}"), (on.Ok, on.Code, on.Data!.Value.GetRawText()));
        Assert.Equal("done", (await ex.ExecuteAsync(Request("r-2", false))).Code);
        Assert.Equal([true, false], _calls);
    }

    [Fact]
    public async Task The_answer_waits_for_docker_and_a_repeat_gets_the_same_answer()
    {
        var docker = new TaskCompletionSource<GameModeResult?>();
        var ex = Executor(_ => docker.Task);
        var first = ex.ExecuteAsync(Request("r-1", true));
        var repeat = ex.ExecuteAsync(Request("r-1", true));
        Assert.False(first.IsCompleted);
        docker.SetResult(new GameModeResult(true, "ok"));
        Assert.True((await first).Ok);
        Assert.Same(await first, await repeat);
        Assert.Single(_calls);
    }

    public static TheoryData<GameModeResult?, bool, string> Outcomes => new()
    {
        { new GameModeResult(true, "x", Already: true), true, """{"already":true}""" },
        { new GameModeResult(true, "x", ServicesNotStarted: true), true, """{"servicesNotStarted":true}""" },
        { new GameModeResult(true, "x", NotSaved: true), true, """{"notSaved":true}""" },
        { new GameModeResult(false, "x", Reason: GameModeReasons.DockerFailed, ExitCode: 17), false, """{"reason":"docker_failed","exitCode":17}""" },
        { new GameModeResult(false, "x", Reason: GameModeReasons.DockerMissing), false, """{"reason":"docker_missing"}""" },
        { new GameModeResult(false, "x", Reason: GameModeReasons.Timeout), false, """{"reason":"timeout"}""" },
        { null, false, """{"reason":"busy"}""" },
    };

    [Theory]
    [MemberData(nameof(Outcomes))]
    public async Task Every_outcome_is_answered_with_its_reason(GameModeResult? result, bool ok, string data)
    {
        var answer = await Executor(_ => Task.FromResult(result)).ExecuteAsync(Request("r-1", true));
        Assert.Equal((ok, ok ? "done" : "failed", data), (answer.Ok, answer.Code, answer.Data!.Value.GetRawText()));
    }

    [Fact]
    public async Task Docker_that_never_ends_is_answered_timeout()
    {
        var answer = await Executor(_ => new TaskCompletionSource<GameModeResult?>().Task, TimeSpan.FromMilliseconds(30)).ExecuteAsync(Request("r-1", false));
        Assert.Equal((false, "failed", """{"reason":"timeout"}"""), (answer.Ok, answer.Code, answer.Data!.Value.GetRawText()));
    }

    [Fact]
    public async Task A_failing_change_is_failed_and_a_tray_without_game_mode_is_unsupported()
    {
        Assert.Equal("failed", (await Executor(_ => throw new InvalidOperationException()).ExecuteAsync(Request("r-1", true))).Code);
        Assert.Equal("unsupported", (await new PcRequestExecutor(new NoLock(), () => false, _log.Enqueue).ExecuteAsync(Request("r-1", true))).Code);
    }

    [Fact]
    public async Task A_target_is_rejected()
    {
        var ex = Executor(_ => Task.FromResult<GameModeResult?>(new GameModeResult(true, "ok")));
        Assert.Equal("rejected", (await ex.ExecuteAsync(new PipePcRequest("r-1", "run", "pc_game_mode_on", "whisper-svc"))).Code);
        Assert.Empty(_calls);
    }
}
