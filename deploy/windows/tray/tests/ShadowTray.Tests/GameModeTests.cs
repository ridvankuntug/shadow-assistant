using ShadowTray;

namespace ShadowTray.Tests;

public sealed class GameModeTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "tray-state-" + Guid.NewGuid().ToString("N"));
    private readonly List<string> _log = [];

    private string StatePath => Path.Combine(_dir, "ShadowAssistant", "tray-state.json");
    private TrayStateStore Store() => new(StatePath);

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private sealed class FakeRunner(params int[] codes) : IComposeRunner
    {
        private readonly Queue<int> _codes = new(codes);
        public bool Available { get; init; } = true;
        public bool EngineRunning { get; init; } = true;
        public Exception? Throw { get; init; }
        public List<string> Commands { get; } = [];
        public TimeSpan? Limit { get; private set; }

        public Task<int> RunAsync(IReadOnlyList<string> command, TimeSpan? limit = null)
        {
            Limit = limit;
            Commands.Add(string.Join(' ', command));
            if (Throw is not null) throw Throw;
            return Task.FromResult(_codes.Count > 0 ? _codes.Dequeue() : 0);
        }
    }

    // --- store ---

    [Fact]
    public void Missing_state_file_means_game_mode_off_without_warning()
    {
        Assert.False(Store().Load(_log.Add).GameMode);
        Assert.Empty(_log);
    }

    [Fact]
    public void Save_then_load_round_trips_and_creates_the_folder()
    {
        Assert.True(Store().TrySave(new TrayState(true), _log.Add));
        Assert.True(Store().Load(_log.Add).GameMode);
        Assert.Equal("{\"gameMode\": true}\n", File.ReadAllText(StatePath));
        Assert.False(File.Exists(StatePath + ".tmp"));

        Assert.True(Store().TrySave(new TrayState(false), _log.Add));
        Assert.False(Store().Load(_log.Add).GameMode);
        Assert.Empty(_log);
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("{}")]
    [InlineData("{\"gameMode\": \"yes\"}")]
    [InlineData("")]
    public void Malformed_state_file_means_off_with_a_warning(string content)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(StatePath)!);
        File.WriteAllText(StatePath, content);
        Assert.False(Store().Load(_log.Add).GameMode);
        Assert.Single(_log);
        Assert.StartsWith("warning:", _log[0]);
    }

    [Fact]
    public void Save_failure_is_reported_not_thrown()
    {
        // The state path is an existing directory: the move over it fails.
        Directory.CreateDirectory(StatePath);
        Assert.False(Store().TrySave(new TrayState(true), _log.Add));
        Assert.Contains(_log, l => l.StartsWith("warning: could not write"));
    }

    // --- controller ---

    [Fact]
    public async Task Turning_on_stops_the_speech_services_and_saves()
    {
        var runner = new FakeRunner(0);
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.False(gm.On);

        var r = await gm.SetAsync(true);

        Assert.True(r.Ok);
        Assert.True(gm.On);
        Assert.Equal(["stop whisper-svc tts-svc"], runner.Commands);
        Assert.True(Store().Load(_log.Add).GameMode);
    }

    [Fact]
    public async Task Turning_off_uses_up_d_so_a_removed_container_is_recreated()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var runner = new FakeRunner(0);
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.True(gm.On);

        var r = await gm.SetAsync(false);

        Assert.True(r.Ok);
        Assert.False(gm.On);
        Assert.Equal(["up -d whisper-svc tts-svc"], runner.Commands);
        Assert.False(Store().Load(_log.Add).GameMode);
    }

    [Theory]
    [InlineData(true, 1)]
    [InlineData(true, -1)]
    [InlineData(false, 1)]
    public async Task Docker_failure_leaves_game_mode_and_the_saved_state_unchanged(bool turnOn, int code)
    {
        Store().TrySave(new TrayState(!turnOn), _log.Add);
        var gm = new GameModeController(new FakeRunner(code), Store(), _log.Add);

        var r = await gm.SetAsync(turnOn);

        Assert.False(r.Ok);
        Assert.Contains($"kod {code}", r.Message);
        Assert.Equal(!turnOn, gm.On);
        Assert.Equal(!turnOn, Store().Load(_log.Add).GameMode);
    }

    [Fact]
    public async Task After_a_failed_stop_off_starts_the_services_again_instead_of_saying_already_off()
    {
        // docker stopped one service and failed on the other: game mode is off, a service may be down (T91).
        var runner = new FakeRunner(1, 0);
        var gm = new GameModeController(runner, Store(), _log.Add);
        var failed = await gm.SetAsync(true);
        Assert.Equal((false, GameModeReasons.DockerFailed, 1), (failed.Ok, failed.Reason, failed.ExitCode));

        var off = await gm.SetAsync(false);

        Assert.True(off.Ok);
        Assert.False(off.Already);
        Assert.Equal(["stop whisper-svc tts-svc", "up -d whisper-svc tts-svc"], runner.Commands);
        Assert.True((await gm.SetAsync(false)).Already);
        Assert.Equal(2, runner.Commands.Count);
    }

    [Fact]
    public async Task After_a_failed_start_on_stops_the_services_again_instead_of_saying_already_on()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var runner = new FakeRunner(1, 0);
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.False((await gm.SetAsync(false)).Ok);
        Assert.True(gm.On);

        var on = await gm.SetAsync(true);
        Assert.True(on.Ok);
        Assert.False(on.Already);
        Assert.Equal(["up -d whisper-svc tts-svc", "stop whisper-svc tts-svc"], runner.Commands);
        Assert.True((await gm.SetAsync(true)).Already);
    }

    /// <summary>docker never answers: what a tray that ends in the middle of the command leaves behind.</summary>
    private sealed class HangingRunner : IComposeRunner
    {
        public bool Available => true;
        public bool EngineRunning => true;
        public Task<int> RunAsync(IReadOnlyList<string> command, TimeSpan? limit = null) => new TaskCompletionSource<int>().Task;
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_tray_that_ended_during_the_change_runs_docker_again_after_its_restart(bool turnOn)
    {
        Store().TrySave(new TrayState(!turnOn), _log.Add);
        _ = new GameModeController(new HangingRunner(), Store(), _log.Add).SetAsync(turnOn);

        var runner = new FakeRunner();
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.Equal(!turnOn, gm.On);
        var r = await gm.SetAsync(!turnOn);

        Assert.True(r.Ok);
        Assert.False(r.Already);
        Assert.Single(runner.Commands);
        Assert.Equal(new TrayState(!turnOn), Store().Load(_log.Add));
        Assert.True((await gm.SetAsync(!turnOn)).Already);
    }

    [Fact]
    public async Task Reapply_after_a_broken_off_makes_game_mode_sure_again()
    {
        Store().TrySave(new TrayState(true, ServicesUnsure: true), _log.Add);
        var gm = new GameModeController(new FakeRunner(0), Store(), _log.Add);

        Assert.True(await gm.ReapplyAsync());

        Assert.Equal(new TrayState(true), Store().Load(_log.Add));
        Assert.True((await gm.SetAsync(true)).Already);
    }

    [Fact]
    public async Task Starting_the_services_from_the_menu_ends_game_mode()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var runner = new FakeRunner();
        var gm = new GameModeController(runner, Store(), _log.Add);

        Assert.Equal((true, false, "Oyun modu kapandı."), gm.ServicesStartedFromMenu(ok: true) is { } r ? (r.Ok, r.NotSaved, r.Message) : default);

        Assert.False(gm.On);
        Assert.Equal(new TrayState(false), Store().Load(_log.Add));
        Assert.Null(gm.ServicesStartedFromMenu(ok: true));
        Assert.True((await gm.SetAsync(false)).Already);
        Assert.Empty(runner.Commands);
    }

    [Fact]
    public void Ending_game_mode_from_the_menu_says_when_it_could_not_be_saved()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var gm = new GameModeController(new FakeRunner(), Store(), _log.Add);
        // The state path is a directory now: the move over it fails.
        File.Delete(StatePath);
        Directory.CreateDirectory(StatePath);

        var r = gm.ServicesStartedFromMenu(ok: true);

        Assert.True(r!.NotSaved);
        Assert.Contains("kaydedilemedi", r.Message);
    }

    [Fact]
    public async Task A_failed_start_from_the_menu_keeps_game_mode_on_but_unsure()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var runner = new FakeRunner();
        var gm = new GameModeController(runner, Store(), _log.Add);

        Assert.Null(gm.ServicesStartedFromMenu(ok: false));

        Assert.True(gm.On);
        Assert.False((await gm.SetAsync(true)).Already);
        Assert.Equal(["stop whisper-svc tts-svc"], runner.Commands);
    }

    [Fact]
    public async Task Docker_exception_counts_as_failure()
    {
        var gm = new GameModeController(new FakeRunner { Throw = new InvalidOperationException("boom") }, Store(), _log.Add);
        var r = await gm.SetAsync(true);
        Assert.False(r.Ok);
        Assert.False(gm.On);
        Assert.Contains(_log, l => l.Contains("boom"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_docker_timeout_is_unknown_never_success_and_both_commands_run_again(bool turnOn)
    {
        Store().TrySave(new TrayState(!turnOn), _log.Add);
        var runner = new FakeRunner { Throw = new TimeoutException("too long") };
        var gm = new GameModeController(runner, Store(), _log.Add);

        foreach (var on in new[] { turnOn, !turnOn })
        {
            var r = await gm.SetAsync(on);
            Assert.Equal((false, GameModeReasons.Timeout, false, null), (r.Ok, r.Reason, r.Already, r.ExitCode));
            Assert.Contains("bilinmiyor", r.Message);
        }
        Assert.Equal(2, runner.Commands.Count);
        Assert.Equal(!turnOn, gm.On);
        Assert.Equal(!turnOn, Store().Load(_log.Add).GameMode);
    }

    // --- speech services run by the service ---

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task With_the_speech_host_and_no_docker_running_only_the_setting_changes(bool dockerInstalled, bool engineRunning)
    {
        var runner = new FakeRunner { Available = dockerInstalled, EngineRunning = engineRunning, Throw = new InvalidOperationException("docker was run") };
        var gm = new GameModeController(runner, Store(), _log.Add, () => true);

        var on = await gm.SetAsync(true);
        Assert.Equal(new GameModeResult(true, "Oyun modu açık: konuşma servisleri kapatılıyor, GPU boşalıyor."), on);
        Assert.True(gm.On);
        Assert.Equal(new TrayState(true), Store().Load(_log.Add));
        Assert.True(await new GameModeController(runner, Store(), _log.Add, () => true).ReapplyAsync());

        var off = await gm.SetAsync(false);
        Assert.Equal(new GameModeResult(true, "Oyun modu kapalı: konuşma servisleri başlatılıyor."), off);
        Assert.True((await gm.SetAsync(false)).Already);
        Assert.Equal(new TrayState(false), Store().Load(_log.Add));
        Assert.Empty(runner.Commands);
    }

    [Fact]
    public async Task With_the_speech_host_on_stops_leftover_containers_and_off_starts_none()
    {
        var runner = new FakeRunner(0);
        var gm = new GameModeController(runner, Store(), _log.Add, () => true);

        Assert.Equal(new GameModeResult(true, "Oyun modu açık: konuşma servisleri kapatılıyor, GPU boşalıyor."), await gm.SetAsync(true));
        Assert.Equal(GameModeController.LeftoverLimit, runner.Limit);
        Assert.True((await gm.SetAsync(false)).Ok);
        Assert.Equal(["stop whisper-svc tts-svc"], runner.Commands);
    }

    [Theory]
    [InlineData(null)]
    [InlineData(typeof(TimeoutException))]
    [InlineData(typeof(InvalidOperationException))]
    public async Task With_the_speech_host_containers_that_do_not_stop_leave_game_mode_on_and_are_told(Type? exception)
    {
        var runner = new FakeRunner(1) { Throw = exception is null ? null : (Exception)Activator.CreateInstance(exception, "boom")! };
        var gm = new GameModeController(runner, Store(), _log.Add, () => true);

        var r = await gm.SetAsync(true);

        Assert.True(r.Ok);
        Assert.True(gm.On);
        Assert.Equal(new TrayState(true), Store().Load(_log.Add));
        Assert.Contains("durdurulamadı", r.Message);
        Assert.DoesNotContain("boşalıyor", r.Message);
        Assert.Contains(_log, l => l.StartsWith("warning: game mode is on, but"));
    }

    [Fact]
    public void With_the_speech_host_game_mode_is_on_and_saved_before_docker_answers()
    {
        var gm = new GameModeController(new HangingRunner(), Store(), _log.Add, () => true);
        _ = gm.SetAsync(true);
        Assert.True(gm.On);
        Assert.True(Store().Load(_log.Add).GameMode);
    }

    [Fact]
    public async Task The_speech_host_counts_from_the_moment_it_is_on_and_docker_again_after_it()
    {
        var hosted = false;
        var runner = new FakeRunner(1, 0, 0);
        var gm = new GameModeController(runner, Store(), _log.Add, () => hosted);
        Assert.False((await gm.SetAsync(true)).Ok); // docker failed: unsure

        hosted = true;
        Assert.True((await gm.SetAsync(true)).Ok);
        Assert.True((await gm.SetAsync(true)).Already); // the doubt was about the containers
        hosted = false;
        Assert.True((await gm.SetAsync(false)).Ok);
        Assert.Equal(["stop whisper-svc tts-svc", "stop whisper-svc tts-svc", "up -d whisper-svc tts-svc"], runner.Commands);
    }

    [Theory]
    [InlineData(@"C:\Program Files\ShadowAssistant\current\", true)]
    [InlineData(@"C:\Program Files\ShadowAssistant\releases\0.2.61", true)]
    [InlineData(@"C:\repo\deploy\windows\tray\publish\", false)]
    [InlineData(@"C:\", false)]
    public void The_speech_setting_belongs_to_an_installed_tray(string trayDir, bool installed) =>
        Assert.Equal(installed ? @"C:\Program Files\ShadowAssistant\speech\speech-host.json" : null, SpeechHostSetting.FileFor(trayDir));

    [Theory]
    [InlineData(null, false)]
    [InlineData("{\"enabled\":true,\"env\":{}}", true)]
    [InlineData("\uFEFF{\"enabled\":true}", true)]
    [InlineData("{\"enabled\":false}", false)]
    [InlineData("{\"enabled\":\"true\"}", false)]
    [InlineData("[true]", false)]
    [InlineData("not json", false)]
    public void Only_a_literal_true_turns_the_speech_host_on(string? json, bool on)
    {
        Directory.CreateDirectory(_dir);
        var file = Path.Combine(_dir, "speech-host.json");
        if (json is not null) File.WriteAllText(file, json, new System.Text.UTF8Encoding(false));
        Assert.Equal(on, new SpeechHostSetting(file).On);
        Assert.False(new SpeechHostSetting(null).On);
    }

    [Fact]
    public async Task Same_state_runs_nothing()
    {
        var runner = new FakeRunner();
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.True((await gm.SetAsync(false)).Ok);
        Assert.Empty(runner.Commands);
    }

    [Fact]
    public async Task Without_docker_on_fails_but_off_still_clears_the_flag()
    {
        var runner = new FakeRunner { Available = false };
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.False((await gm.SetAsync(true)).Ok);
        Assert.False(gm.On);

        Store().TrySave(new TrayState(true), _log.Add);
        gm = new GameModeController(runner, Store(), _log.Add);
        var off = await gm.SetAsync(false);
        Assert.True(off.Ok);
        Assert.False(gm.On);
        Assert.False(Store().Load(_log.Add).GameMode);
        Assert.Empty(runner.Commands);
    }

    [Fact]
    public async Task Save_failure_still_changes_the_mode_and_says_so()
    {
        Directory.CreateDirectory(StatePath);
        var gm = new GameModeController(new FakeRunner(0), Store(), _log.Add);
        var r = await gm.SetAsync(true);
        Assert.True(r.Ok);
        Assert.True(gm.On);
        Assert.Contains("kaydedilemedi", r.Message);
    }

    [Fact]
    public async Task Reapply_at_start_stops_the_services_only_when_game_mode_is_saved_on()
    {
        var off = new FakeRunner();
        Assert.True(await new GameModeController(off, Store(), _log.Add).ReapplyAsync());
        Assert.Empty(off.Commands);

        Store().TrySave(new TrayState(true), _log.Add);
        var on = new FakeRunner(0);
        Assert.True(await new GameModeController(on, Store(), _log.Add).ReapplyAsync());
        Assert.Equal(["stop whisper-svc tts-svc"], on.Commands);
    }

    [Fact]
    public async Task Reapply_timeout_keeps_game_mode_on_and_the_next_on_stops_the_services_again()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var runner = new FakeRunner { Throw = new TimeoutException("too long") };
        var gm = new GameModeController(runner, Store(), _log.Add);
        Assert.False(await gm.ReapplyAsync());
        Assert.True(gm.On);
        Assert.False((await gm.SetAsync(true)).Already);
        Assert.Equal(2, runner.Commands.Count);
    }

    [Fact]
    public async Task Reapply_failure_keeps_game_mode_on()
    {
        Store().TrySave(new TrayState(true), _log.Add);
        var gm = new GameModeController(new FakeRunner(1), Store(), _log.Add);
        Assert.False(await gm.ReapplyAsync());
        Assert.True(gm.On);
        Assert.True(Store().Load(_log.Add).GameMode);
        Assert.False((await gm.SetAsync(true)).Already);
        Assert.Contains(_log, l => l.StartsWith("warning: game mode is on"));
    }
}
