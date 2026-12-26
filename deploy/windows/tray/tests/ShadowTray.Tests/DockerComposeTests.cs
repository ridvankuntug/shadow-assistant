using ShadowTray;

namespace ShadowTray.Tests;

public class DockerComposeTests
{
    [Fact]
    public void Up_and_down_arguments_match_the_deploy_docs()
    {
        var env = Path.GetTempFileName();
        try
        {
            Assert.Equal(["compose", "--env-file", env, "up", "-d"], DockerCompose.Arguments("up", env));
            Assert.Equal(["compose", "--env-file", env, "down"], DockerCompose.Arguments("down", env));
        }
        finally
        {
            File.Delete(env);
        }
    }

    [Fact]
    public void Game_mode_commands_use_the_same_env_file_handling()
    {
        var env = Path.GetTempFileName();
        try
        {
            Assert.Equal(["compose", "--env-file", env, "stop", "whisper-svc", "tts-svc"], DockerCompose.Arguments(GameModeController.StopCommand, env));
            Assert.Equal(["compose", "--env-file", env, "up", "-d", "whisper-svc", "tts-svc"], DockerCompose.Arguments(GameModeController.StartCommand, env));
        }
        finally
        {
            File.Delete(env);
        }
        Assert.Equal(["compose", "stop", "whisper-svc", "tts-svc"], DockerCompose.Arguments(GameModeController.StopCommand, null));
    }

    [Fact]
    public void Missing_env_file_is_left_out()
    {
        Assert.Equal(["compose", "up", "-d"], DockerCompose.Arguments("up", Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"))));
        Assert.Equal(["compose", "down"], DockerCompose.Arguments("down", null));
    }

    /// <summary>Time limits run out only when told.</summary>
    private sealed class FiringTime : TimeProvider
    {
        private readonly List<Action> _timers = [];
        public List<TimeSpan> Limits { get; } = [];

        private sealed class NoTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            Limits.Add(dueTime);
            _timers.Add(() => callback(state));
            return new NoTimer();
        }

        public void Fire() => _timers.ForEach(t => t());
    }

    /// <summary>A deploy folder with a fake docker (a batch file; the real one is never run).</summary>
    private static (string Dir, string Docker) FakeDocker(string script)
    {
        var dir = Path.Combine(Path.GetTempPath(), "fake-docker-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "docker-compose.yml"), "");
        var docker = Path.Combine(dir, "docker.cmd");
        File.WriteAllText(docker, "@echo off\r\n" + script + "\r\n");
        return (dir, docker);
    }

    /// <summary>Whether a process still has <paramref name="path"/> open (as its redirected output).</summary>
    private static bool Held(string path)
    {
        try
        {
            using var f = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            return false;
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (IOException)
        {
            return true;
        }
    }

    private static async Task Until(Func<bool> condition, string what)
    {
        for (var i = 0; i < 1500; i++)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        Assert.Fail("timed out: " + what);
    }

    [Fact]
    public async Task A_hung_docker_is_ended_with_its_children_and_game_mode_says_unknown_then_works_again()
    {
        // The first call hangs in a child process (ping) that holds held.txt open; later ones end at once.
        var (dir, docker) = FakeDocker("if exist \"%~dp0held.txt\" exit /b 0\r\nping -n 300 127.0.0.1 > \"%~dp0held.txt\"");
        var held = Path.Combine(dir, "held.txt");
        var time = new FiringTime();
        using var log = new RotatingLog(Path.Combine(dir, "logs"));
        var gm = new GameModeController(new DockerCompose(docker, dir, null, log, time), new TrayStateStore(Path.Combine(dir, "state.json")), log.Info);
        try
        {
            var change = gm.SetAsync(true);
            await Until(() => Held(held), "the child runs");
            Assert.False(change.IsCompleted);
            Assert.Equal([DockerCompose.CommandLimit], time.Limits);

            time.Fire();
            var r = await change.WaitAsync(TimeSpan.FromSeconds(30));

            Assert.Equal((false, GameModeReasons.Timeout, null), (r.Ok, r.Reason, r.ExitCode));
            Assert.Contains("bilinmiyor", r.Message);
            Assert.False(gm.On);
            await Until(() => !Held(held), "the child is gone");

            // The services may have been stopped: "off" runs docker instead of saying it is off already.
            var off = await gm.SetAsync(false);
            Assert.Equal((true, false), (off.Ok, off.Already));
        }
        finally
        {
            time.Fire(); // never leaves the ping behind
            await Until(() => !Held(held), "cleanup");
            log.Dispose();
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task A_docker_that_is_no_longer_wanted_is_ended_with_its_children()
    {
        var (dir, docker) = FakeDocker("ping -n 300 127.0.0.1 > \"%~dp0held.txt\"");
        var held = Path.Combine(dir, "held.txt");
        using var log = new RotatingLog(Path.Combine(dir, "logs"));
        using var cancel = new CancellationTokenSource();
        try
        {
            var run = new DockerCompose(docker, dir, null, log).RunAsync(GameModeController.StopCommand, GameModeController.LeftoverLimit, cancel.Token);
            await Until(() => Held(held), "the child runs");
            cancel.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run.WaitAsync(TimeSpan.FromSeconds(30)));
            await Until(() => !Held(held), "the child is gone");
        }
        finally
        {
            cancel.Cancel();
            await Until(() => !Held(held), "cleanup");
            log.Dispose();
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task The_menu_commands_have_a_limit_too_and_an_exit_code_in_time_is_returned()
    {
        var (dir, docker) = FakeDocker("exit /b 17");
        var time = new FiringTime();
        try
        {
            using var log = new RotatingLog(Path.Combine(dir, "logs"));
            var compose = new DockerCompose(docker, dir, null, log, time);
            Assert.Equal(17, await compose.RunAsync("up"));
            Assert.Equal(17, await compose.RunAsync("down"));
            Assert.Equal([DockerCompose.UpLimit, DockerCompose.CommandLimit], time.Limits);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task A_shorter_limit_is_used_when_given()
    {
        var (dir, docker) = FakeDocker("exit /b 0");
        var time = new FiringTime();
        try
        {
            using var log = new RotatingLog(Path.Combine(dir, "logs"));
            Assert.Equal(0, await new DockerCompose(docker, dir, null, log, time).RunAsync(GameModeController.StopCommand, GameModeController.LeftoverLimit));
            Assert.Equal([GameModeController.LeftoverLimit], time.Limits);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Theory]
    [InlineData(true, "docker_engine")]
    [InlineData(true, "dockerDesktopLinuxEngine")]
    [InlineData(false, "docker_engine_other", "dockerBackendApiServer")]
    [InlineData(false)]
    public void The_engine_is_up_while_one_of_its_pipes_is_there(bool up, params string[] pipes) =>
        Assert.Equal(up, DockerCompose.IsEngineUp(pipes.Select(p => @"\\.\pipe\" + p)));

    [Fact]
    public void The_limit_leaves_time_to_answer_the_core()
    {
        Assert.True(DockerCompose.CommandLimit + DockerCompose.KillWait < PcGameModeControl.DockerWait);
    }

    [Fact]
    public void Finds_docker_in_the_docker_desktop_folder_when_not_on_path()
    {
        var pf = Path.Combine(Path.GetTempPath(), "pf-" + Guid.NewGuid().ToString("N"));
        var bin = Path.Combine(pf, "Docker", "Docker", "resources", "bin");
        Directory.CreateDirectory(bin);
        File.WriteAllText(Path.Combine(bin, "docker.exe"), "");
        try
        {
            Assert.Equal(Path.Combine(bin, "docker.exe"), DockerCompose.Find(k => k == "ProgramFiles" ? pf : k == "PATH" ? "" : null));
            Assert.Null(DockerCompose.Find(_ => null));
        }
        finally
        {
            Directory.Delete(pf, recursive: true);
        }
    }
}
