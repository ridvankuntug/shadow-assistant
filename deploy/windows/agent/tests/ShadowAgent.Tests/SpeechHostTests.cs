using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Security.Principal;
using System.Text;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>The speech host (docs/13 §5.4): when it starts, restarts and leaves whisper-svc and tts-svc alone, under a manual clock.</summary>
public sealed class SpeechHostTests : IDisposable
{
    private static readonly IReadOnlyDictionary<string, Uri> WhisperOnly =
        new Dictionary<string, Uri> { [SpeechServices.Whisper] = new("http://127.0.0.1:18701") };

    private readonly string _root = Path.Combine(Path.GetTempPath(), "shadow-agent-tests-" + Guid.NewGuid().ToString("N"));
    private readonly SpeechHostPaths _paths;
    private readonly ManualTime _time = new();
    private readonly FakeLauncher _launcher = new();
    private readonly FakeMachine _machine = new();
    private readonly ListLogger _log = new();
    private readonly CancellationTokenSource _stop = new();
    private volatile TrayInfo? _tray;
    private SpeechPause? _pause;

    public SpeechHostTests()
    {
        _paths = new SpeechHostPaths(_root);
        Directory.CreateDirectory(_paths.SpeechDir);
        File.WriteAllText(_paths.SettingsFile, """{"enabled":true,"env":{"TTS_VOICE":"tr_TR-test"}}""");
    }

    public void Dispose()
    {
        _stop.Dispose();
        _pause?.Dispose();
        Directory.Delete(_root, recursive: true);
    }

    private string LogDir => Path.Combine(_root, "logs");

    private Task Run(IReadOnlyDictionary<string, Uri>? bases = null, bool signedIn = false)
    {
        _pause = new SpeechPause(() => _tray, signedIn, _time, _log.CreateLogger("p"));
        return new SpeechHost(_paths, _launcher, _machine, LogDir, _time, _log.CreateLogger("t")).RunAsync(bases ?? WhisperOnly, _pause, _stop.Token);
    }

    /// <summary>What the tray reports from now on: game mode on or off, or (null) that it is gone.</summary>
    private void Report(bool? gameMode)
    {
        _tray = gameMode is { } on ? new TrayInfo(new ConsoleSession(1, new SecurityIdentifier("S-1-5-21-1-2-3-1001")), new PcDesktopState(false, false, on)) : null;
        _pause!.Update();
    }

    private void WriteSetting(string json) => File.WriteAllText(_paths.SettingsFile, json);

    /// <summary>Waits until the host waits for the end of game mode for the <paramref name="n"/>th time.</summary>
    private Task ClosedAsync(int n = 1) => Wait.UntilAsync(() => _log.Lines.Count(l => l.Contains("waits (game mode")) >= n, "waiting");

    private async Task StopAsync(Task run)
    {
        await _stop.CancelAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(10));
    }

    private Task<FakeProcess> StartedAsync(int n) => _launcher.StartedAsync(n);

    [Theory]
    [InlineData(null)]
    [InlineData("""{"enabled":false}""")]
    [InlineData("""{"enabled":"true"}""")]
    [InlineData("not json")]
    public async Task Nothing_is_started_without_a_setting_that_says_so(string? json)
    {
        File.Delete(_paths.SettingsFile);
        if (json is not null) File.WriteAllText(_paths.SettingsFile, json);
        var run = Run();
        await _time.FireAsync(SpeechHost.BlockedRetry);
        await _time.WaitArmedAsync(SpeechHost.BlockedRetry);
        Assert.Empty(_launcher.All);
        Assert.Equal(0, _machine.PortChecks);
        Assert.DoesNotContain(_log.Lines, l => l.Contains("speech host is on"));

        WriteSetting("""{"enabled":true}"""); // installed while the service runs
        _time.Advance(SpeechHost.BlockedRetry);
        await StartedAsync(1);
        await StopAsync(run);
    }

    [Fact]
    public async Task Both_services_are_started_and_ended_with_the_service()
    {
        var run = Run(SpeechForwarder.DefaultBases);
        await StartedAsync(2);
        Assert.Equal(["tts-svc", "whisper-svc"], _launcher.All.Select(p => p.Launch.Service).Order());
        await Wait.UntilAsync(() => _log.Lines.Count(l => l.Contains("ready after")) == 2, "both ready");
        await StopAsync(run);
        Assert.All(_launcher.All, p => Assert.True(p.Disposed));
        Assert.Equal(2, _launcher.All.Count);
    }

    [Fact]
    public async Task Stopping_does_not_wait_on_the_callers_thread_and_closes_both_children_at_once()
    {
        var run = Run(SpeechForwarder.DefaultBases);
        await StartedAsync(2);
        await Wait.UntilAsync(() => _log.Lines.Count(l => l.Contains("ready after")) == 2, "both ready");
        using var gone = new ManualResetEventSlim();
        foreach (var p in _launcher.All) p.Gone = gone;
        // Cancel() runs what waits for the token on its own thread: it has to return while both are still closing.
        var cancel = Task.Run(_stop.Cancel);
        try
        {
            await cancel.WaitAsync(TimeSpan.FromSeconds(10));
            await Wait.UntilAsync(() => _launcher.All.All(p => p.Disposing), "both closing");
            Assert.False(run.IsCompleted); // the service does wait for them, elsewhere
        }
        finally
        {
            gone.Set();
        }
        await run.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.All(_launcher.All, p => Assert.True(p.Disposed));
    }

    [Fact]
    public async Task The_setting_is_read_again_before_every_start()
    {
        var run = Run();
        var first = await StartedAsync(1);
        Assert.Equal("tr_TR-test", first.Launch.Environment["TTS_VOICE"]);
        WriteSetting("""{"enabled":true,"env":{"TTS_VOICE":"tr_TR-other"}}""");
        first.Exit(1);
        await _time.FireAsync(SpeechHost.RestartSteps[0]);
        Assert.Equal("tr_TR-other", (await StartedAsync(2)).Launch.Environment["TTS_VOICE"]);
        await StopAsync(run);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Turned_off_or_removed_while_the_service_runs_it_starts_nothing_more(bool removed)
    {
        var run = Run();
        var child = await StartedAsync(1);
        if (removed) File.Delete(_paths.SettingsFile);
        else WriteSetting("""{"enabled":false}""");
        child.Exit(1);
        await _time.FireAsync(SpeechHost.RestartSteps[0]);
        var checks = _machine.PortChecks;
        for (var i = 0; i < 3; i++) await _time.FireAsync(SpeechHost.BlockedRetry);
        await _time.WaitArmedAsync(SpeechHost.BlockedRetry);
        Assert.Single(_launcher.All);
        Assert.Equal(checks, _machine.PortChecks);
        Assert.Single(_log.Lines, l => l.Contains("speech host is off"));
        await StopAsync(run);
    }

    [Fact]
    public async Task Turned_off_while_the_folder_is_checked_nothing_is_started()
    {
        _machine.OnFolderCheck = () => WriteSetting("""{"enabled":false}""");
        var run = Run();
        await _time.WaitArmedAsync(SpeechHost.BlockedRetry);
        Assert.Equal(1, _machine.FolderChecks);
        Assert.Empty(_launcher.All);
        await StopAsync(run);
    }

    [Fact]
    public async Task Game_mode_closes_both_children_and_starts_them_at_once_when_it_is_over()
    {
        var run = Run(SpeechForwarder.DefaultBases);
        await StartedAsync(2);
        Report(gameMode: true);
        await ClosedAsync(2);
        Assert.All(_launcher.All, p => Assert.True(p.Disposed));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("starting it again"));
        _time.Advance(TimeSpan.FromHours(3));
        Assert.Equal(2, _launcher.All.Count);

        Report(gameMode: false);
        await StartedAsync(4);
        await StopAsync(run);
    }

    [Fact]
    public async Task Game_mode_closes_a_child_that_is_still_loading()
    {
        _machine.Health = SpeechHealth.Waiting;
        var run = Run();
        var child = await StartedAsync(1);
        await _time.WaitArmedAsync(SpeechHost.HealthPoll);
        Report(gameMode: true);
        await ClosedAsync();
        Assert.True(child.Disposed);
        await StopAsync(run);
    }

    [Fact]
    public async Task Game_mode_is_no_failure_and_ends_the_wait_for_a_restart()
    {
        var run = Run();
        (await StartedAsync(1)).Exit(1);
        await _time.FireAsync(SpeechHost.RestartSteps[0]);
        for (var i = 1; i <= 3; i++)
        {
            await StartedAsync(i + 1);
            Report(gameMode: true);
            await ClosedAsync(i);
            Report(gameMode: false);
        }
        // One failure so far: the second step, not a later one.
        (await StartedAsync(5)).Exit(1);
        await _time.WaitArmedAsync(SpeechHost.RestartSteps[1]);
        Report(gameMode: true);
        await ClosedAsync(4);
        Report(gameMode: false);
        await StartedAsync(6); // without the rest of the wait
        await StopAsync(run);
    }

    [Fact]
    public async Task A_tray_that_is_gone_for_a_moment_does_not_end_game_mode()
    {
        var run = Run();
        await StartedAsync(1);
        Report(gameMode: true);
        await ClosedAsync();
        Report(null);
        _time.Advance(SpeechPause.DropWait - TimeSpan.FromSeconds(1));
        // Attached again, not reported yet: the gap goes on.
        _tray = new TrayInfo(new ConsoleSession(1, new SecurityIdentifier("S-1-5-21-1-2-3-1001")), null);
        _pause!.Update();
        Assert.True(_pause.Paused);
        Report(gameMode: true);
        _time.Advance(SpeechPause.DropWait * 2);
        Assert.True(_pause.Paused);
        Assert.Single(_launcher.All);

        // Gone for good (signed out): the services run.
        Report(null);
        await _time.FireAsync(SpeechPause.DropWait);
        await StartedAsync(2);
        Report(null);
        Assert.False(_pause.Paused);
        await StopAsync(run);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    [InlineData(null)]
    public async Task After_a_service_restart_the_trays_first_report_decides(bool? gameMode)
    {
        var run = Run(signedIn: true);
        await ClosedAsync();
        await _time.WaitArmedAsync(SpeechPause.StartWait);
        Assert.Empty(_launcher.All);
        if (gameMode is { } on) Report(on);
        _time.Advance(SpeechPause.StartWait);
        if (gameMode == true) Assert.True(_pause!.Paused);
        else await StartedAsync(1);
        await StopAsync(run);
        Assert.Equal(gameMode == true ? 0 : 1, _launcher.All.Count);
    }

    [Fact]
    public async Task A_crashing_child_is_started_again_after_growing_waits_and_a_long_run_resets_them()
    {
        var run = Run();
        for (var i = 0; i < SpeechHost.RestartSteps.Count + 1; i++)
        {
            (await StartedAsync(i + 1)).Exit(3);
            await _time.FireAsync(SpeechHost.RestartSteps[Math.Min(i, SpeechHost.RestartSteps.Count - 1)]);
        }
        Assert.Contains(_log.Lines, l => l.Contains("exit code 3"));

        var child = await StartedAsync(SpeechHost.RestartSteps.Count + 2);
        Assert.All(_launcher.All.Where(p => p != child), p => Assert.True(p.Disposed));
        _time.Advance(SpeechHost.StableAfter);
        child.Exit(1);
        await _time.FireAsync(SpeechHost.RestartSteps[0]);
        await StartedAsync(SpeechHost.RestartSteps.Count + 3);
        await StopAsync(run);
    }

    [Fact]
    public async Task A_taken_port_is_left_alone_logged_once_and_looked_at_again()
    {
        _machine.PortTaken = true;
        var run = Run();
        for (var i = 0; i < 3; i++) await _time.FireAsync(SpeechHost.BlockedRetry);
        await _time.WaitArmedAsync(SpeechHost.BlockedRetry);
        Assert.Empty(_launcher.All);
        Assert.Equal(0, _machine.FolderChecks);
        Assert.Single(_log.Lines, l => l.Contains("port 18701 is in use"));

        _machine.PortTaken = false;
        _time.Advance(SpeechHost.BlockedRetry);
        await StartedAsync(1);
        await StopAsync(run);
    }

    [Fact]
    public async Task An_unsafe_folder_is_not_run_from()
    {
        _machine.Problem = "x can be changed by S-1-1-0";
        var run = Run();
        await _time.FireAsync(SpeechHost.BlockedRetry);
        await _time.WaitArmedAsync(SpeechHost.BlockedRetry);
        Assert.Empty(_launcher.All);
        Assert.Single(_log.Lines, l => l.Contains("not safe to run from: x can be changed by S-1-1-0"));
        await StopAsync(run);
    }

    [Fact]
    public async Task A_child_whose_first_load_failed_is_ended_and_started_again()
    {
        _machine.Health = SpeechHealth.Waiting;
        var run = Run();
        var child = await StartedAsync(1);
        await _time.WaitArmedAsync(SpeechHost.HealthPoll);
        Assert.False(child.Disposed);
        _machine.Health = SpeechHealth.Failed;
        _time.Advance(SpeechHost.HealthPoll);
        await _time.FireAsync(SpeechHost.RestartSteps[0]);
        Assert.True(child.Disposed);
        Assert.Contains(_log.Lines, l => l.Contains("could not load its model"));
        await StartedAsync(2);
        await StopAsync(run);
    }

    [Fact]
    public async Task A_program_that_cannot_be_started_is_tried_again()
    {
        _launcher.Error = new System.ComponentModel.Win32Exception(2);
        var run = Run();
        await _time.WaitArmedAsync(SpeechHost.RestartSteps[0]);
        Assert.Contains(_log.Lines, l => l.Contains("could not be started"));
        _launcher.Error = null;
        _time.Advance(SpeechHost.RestartSteps[0]);
        await StartedAsync(1);
        await StopAsync(run);
    }

    [Fact]
    public async Task The_childs_output_goes_to_its_own_log_file()
    {
        var run = Run();
        (await StartedAsync(1)).Output("model ready");
        await StopAsync(run);
        Assert.Contains("model ready", File.ReadAllText(Path.Combine(LogDir, "whisper-svc.log")));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("model ready"));
    }

    [Fact]
    public void Launch_has_a_built_environment_and_only_our_paths()
    {
        var settings = SpeechHostSettings.Parse(Encoding.UTF8.GetBytes(
            """{"enabled":true,"env":{"TTS_VOICE":"tr_TR-test","PYTHONPATH":"C:\\evil","WHISPER_MODEL":"C:\\evil"}}"""), "f");
        Assert.NotNull(settings.Problem);
        Assert.Equal(["TTS_VOICE"], settings.Env.Keys);
        string? Env(string name) => name switch
        {
            "SystemRoot" => @"C:\Windows",
            "PATH" or "PYTHONPATH" or "PYTHONHOME" or "PYTHONSTARTUP" => @"C:\evil",
            _ => null,
        };

        var whisper = settings.Launch(SpeechServices.Whisper, _paths, new Uri("http://127.0.0.1:8701"), Env);
        Assert.Equal(Path.Combine(_paths.SpeechDir, "python", "python.exe"), whisper.FileName);
        Assert.Equal(["-m", "whisper_svc"], whisper.Arguments);
        Assert.DoesNotContain(whisper.Environment.Values, v => v.Contains("evil"));
        Assert.Equal(@"C:\Windows\System32;C:\Windows", whisper.Environment["PATH"]);
        Assert.Equal(_paths.WhisperModelDir, whisper.Environment["WHISPER_MODEL"]);
        foreach (var (name, value) in new Dictionary<string, string>
                 {
                     ["HOST"] = "127.0.0.1", ["PORT"] = "8701", ["WHISPER_DEVICE"] = "cuda", ["HF_HUB_OFFLINE"] = "1",
                     ["PYTHONUTF8"] = "1", ["PYTHONDONTWRITEBYTECODE"] = "1", ["PYTHONNOUSERSITE"] = "1",
                 })
            Assert.Equal(value, whisper.Environment[name]);

        var tts = settings.Launch(SpeechServices.Tts, _paths, new Uri("http://[::1]:9000"), Env);
        Assert.Equal(["-m", "tts_svc"], tts.Arguments);
        Assert.Equal("::1", tts.Environment["HOST"]);
        Assert.Equal("0", tts.Environment["TTS_AUTO_DOWNLOAD"]);
        Assert.Equal(_paths.VoiceDir, tts.Environment["TTS_VOICE_DIR"]);
        Assert.Equal("tr_TR-test", tts.Environment["TTS_VOICE"]);
    }

    [Fact]
    public void Only_a_service_running_from_current_has_a_speech_folder()
    {
        Assert.Equal(@"C:\Program Files\ShadowAssistant\speech", SpeechHostPaths.ForServiceDirectory(@"C:\Program Files\ShadowAssistant\current\")!.SpeechDir);
        Assert.Null(SpeechHostPaths.ForServiceDirectory(@"C:\repo\bin\Debug\net10.0-windows\"));
    }

    [Fact]
    public void A_settings_file_with_a_byte_order_mark_is_read()
    {
        File.WriteAllText(_paths.SettingsFile, """{"enabled":true}""", new UTF8Encoding(true));
        Assert.True(SpeechHostSettings.Load(_paths.SettingsFile).Enabled);
    }

    [Fact]
    public async Task Port_and_health_are_read_from_the_machine_over_one_kept_connection()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var machine = new SpeechMachine();
        Assert.True(machine.PortInUse(port));

        var requests = new ConcurrentQueue<string>();
        var server = Task.Run(async () =>
        {
            using var client = await listener.AcceptTcpClientAsync(); // one connection for every request
            var stream = client.GetStream();
            foreach (var (status, body) in new[] { ("503 x", """{"status":"loading"}"""), ("503 x", """{"status":"error"}"""), ("200 OK", """{"status":"ok"}""") })
            {
                var buffer = new byte[4096];
                var n = await stream.ReadAsync(buffer);
                requests.Enqueue(Encoding.ASCII.GetString(buffer, 0, n));
                await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {status}\r\nContent-Length: {body.Length}\r\n\r\n{body}"));
            }
        });
        var address = new Uri($"http://127.0.0.1:{port}");
        Assert.Equal(SpeechHealth.Waiting, await machine.HealthAsync(address, default));
        Assert.Equal(SpeechHealth.Failed, await machine.HealthAsync(address, default));
        Assert.Equal(SpeechHealth.Ready, await machine.HealthAsync(address, default));
        await server.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.All(requests, r => Assert.DoesNotContain("Connection: close", r, StringComparison.OrdinalIgnoreCase));
        listener.Stop();
        Assert.False(machine.PortInUse(port));
        Assert.Equal(SpeechHealth.Waiting, await machine.HealthAsync(address, default));
    }

    [Fact]
    public async Task The_service_runs_it_on_the_addresses_of_agent_json()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data"));
        Directory.CreateDirectory(paths.AgentDir);
        File.WriteAllText(paths.SettingsFile, """{"pi":{"host":"192.0.2.10","port":8700},"speech":{"tts-svc":"http://127.0.0.1:18702"}}""");
        File.WriteAllBytes(paths.TokenFile, AgentConfigLoader.ProtectToken(AgentLinkTests.TokenValue));
        var host = new SpeechHost(_paths, _launcher, _machine, LogDir, _time, _log.CreateLogger("t"));
        using var worker = new AgentWorker(paths, _time, new FakeSocketFactory(_time), new ListAudit(), _log, speechHost: host);

        await worker.StartAsync(CancellationToken.None);
        await StartedAsync(2);
        await worker.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(30));

        Assert.Equal(["18702", "8701"], _launcher.All.Select(p => p.Launch.Environment["PORT"]).Order());
        Assert.All(_launcher.All, p => Assert.True(p.Disposed));
    }

    internal sealed class FakeMachine : ISpeechMachine
    {
        public volatile bool PortTaken;
        public volatile string? Problem;
        public volatile SpeechHealth Health = SpeechHealth.Ready;
        public int PortChecks, FolderChecks;

        public bool PortInUse(int port) { Interlocked.Increment(ref PortChecks); return PortTaken; }
        public Action? OnFolderCheck;
        public string? FolderProblem(SpeechHostPaths paths, string service, CancellationToken cancel) { Interlocked.Increment(ref FolderChecks); OnFolderCheck?.Invoke(); return Problem; }
        public Task<SpeechHealth> HealthAsync(Uri address, CancellationToken cancel) => Task.FromResult(Health);
    }

    internal sealed class FakeProcess(SpeechLaunch launch, Action<string> output, int id) : ISpeechProcess
    {
        private readonly TaskCompletionSource<int> _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public SpeechLaunch Launch => launch;
        public Action<string> Output => output;
        public volatile bool Disposed;
        public int Id => id;
        public Task<int> Exited => _exited.Task;
        public void Exit(int code) => _exited.TrySetResult(code);
        public volatile bool Disposing;
        /// <summary>When set, the process takes until then to be gone.</summary>
        public volatile ManualResetEventSlim? Gone;
        public void Dispose()
        {
            Disposing = true;
            Gone?.Wait();
            Disposed = true;
            _exited.TrySetResult(-1);
        }
    }

    internal sealed class FakeLauncher : ISpeechLauncher
    {
        private readonly List<FakeProcess> _all = [];
        public volatile Exception? Error;
        public List<FakeProcess> All { get { lock (_all) return [.. _all]; } }

        public ISpeechProcess Start(SpeechLaunch launch, Action<string> output)
        {
            if (Error is { } e) throw e;
            lock (_all)
            {
                var p = new FakeProcess(launch, output, _all.Count + 1);
                _all.Add(p);
                return p;
            }
        }

        public async Task<FakeProcess> StartedAsync(int n)
        {
            await Wait.UntilAsync(() => All.Count >= n, $"start {n}");
            return All[n - 1];
        }
    }
}
