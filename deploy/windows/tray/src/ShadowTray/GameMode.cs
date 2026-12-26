using System.Text;
using System.Text.Json;

namespace ShadowTray;

/// <summary>Runs one <c>docker compose ...</c> command in deploy\ (see <see cref="DockerCompose"/>).</summary>
public interface IComposeRunner
{
    /// <summary>docker.exe and deploy\docker-compose.yml were found.</summary>
    bool Available { get; }

    /// <summary>Docker's engine is up; without it no container runs.</summary>
    bool EngineRunning { get; }

    /// <param name="command">What follows <c>docker compose [--env-file ...]</c>, e.g. <c>["stop", "whisper-svc"]</c>.</param>
    /// <param name="limit">How long docker may take; null = <see cref="DockerCompose.CommandLimit"/>.</param>
    /// <param name="cancel">Ends docker early, like the limit.</param>
    /// <returns>docker's exit code (-1 when it could not be started).</returns>
    /// <exception cref="TimeoutException">docker did not finish in time and was ended; whether it did its work is unknown.</exception>
    /// <exception cref="OperationCanceledException"><paramref name="cancel"/> ended docker; whether it did its work is unknown.</exception>
    Task<int> RunAsync(IReadOnlyList<string> command, TimeSpan? limit = null, CancellationToken cancel = default);
}

/// <summary>What the tray remembers between runs.</summary>
/// <param name="ServicesUnsure">A docker command of game mode started and is not known to have succeeded.</param>
public sealed record TrayState(bool GameMode, bool ServicesUnsure = false)
{
    public static TrayState Default { get; } = new(false);
}

/// <summary>
/// <c>%LOCALAPPDATA%\ShadowAssistant\tray-state.json</c>: <c>{"gameMode":true}</c>,
/// plus <c>"servicesUnsure":true</c> while that is so (absent: false).
/// A missing file is the default state; an unreadable or malformed one is
/// the default state plus a warning (never a crash: the tray must start).
/// </summary>
public sealed class TrayStateStore(string path)
{
    public string Path => path;

    public static string DefaultPath() => System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ShadowAssistant", "tray-state.json");

    public TrayState Load(Action<string> log)
    {
        string json;
        try
        {
            if (!File.Exists(path)) return TrayState.Default;
            json = File.ReadAllText(path, Encoding.UTF8);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log($"warning: could not read {path}: {ex.Message}; game mode off");
            return TrayState.Default;
        }
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("gameMode", out var g)
                && g.ValueKind is JsonValueKind.True or JsonValueKind.False)
                return new TrayState(g.GetBoolean(),
                    doc.RootElement.TryGetProperty("servicesUnsure", out var u) && u.ValueKind == JsonValueKind.True);
            log($"warning: {path} has no gameMode true/false; game mode off");
        }
        catch (JsonException ex)
        {
            log($"warning: {path} is not valid JSON ({ex.Message}); game mode off");
        }
        return TrayState.Default;
    }

    /// <returns>false (and a logged warning) when it could not be written.</returns>
    public bool TrySave(TrayState state, Action<string> log) =>
        TryWrite(path, $"{{\"gameMode\": {(state.GameMode ? "true" : "false")}{(state.ServicesUnsure ? ", \"servicesUnsure\": true" : "")}}}\n", log);

    /// <summary>Writes a temp file and moves it over the old one, so a crash never leaves half a file.</summary>
    /// <returns>false (and a logged warning) when it could not be written.</returns>
    public static bool TryWrite(string path, string text, Action<string> log) => TryWrite(path, new UTF8Encoding(false).GetBytes(text), log);

    /// <inheritdoc cref="TryWrite(string, string, Action{string})"/>
    public static bool TryWrite(string path, byte[] content, Action<string> log)
    {
        var tmp = path + ".tmp";
        try
        {
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
            File.WriteAllBytes(tmp, content);
            File.Move(tmp, path, overwrite: true);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log($"warning: could not write {path}: {ex.Message}");
            try { File.Delete(tmp); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            return false;
        }
    }
}

/// <summary>
/// Result of turning game mode on or off: <see cref="Ok"/> false = game mode did not change (but docker may
/// have stopped or started one of the services before it failed, or both with <see cref="GameModeReasons.Timeout"/>).
/// </summary>
/// <param name="Already">It was already in the wanted state; docker was not run.</param>
/// <param name="Reason">Why it failed: one of <see cref="GameModeReasons"/>; null when <see cref="Ok"/>.</param>
/// <param name="ExitCode">docker's exit code when it ran and failed.</param>
/// <param name="ServicesNotStarted">Turned off without docker: only the setting was cleared.</param>
/// <param name="NotSaved">The state could not be saved; it is lost with the tray.</param>
public sealed record GameModeResult(bool Ok, string Message, bool Already = false, string? Reason = null, int? ExitCode = null,
    bool ServicesNotStarted = false, bool NotSaved = false);

/// <summary>Why a game-mode change failed, as sent to the Core in <c>pc_response.data.reason</c> (T91).</summary>
public static class GameModeReasons
{
    public const string DockerMissing = "docker_missing";
    public const string DockerFailed = "docker_failed";

    /// <summary>Another docker command of the tray is still running; nothing was started.</summary>
    public const string Busy = "busy";

    /// <summary>docker did not finish in time and was ended: whether the services stopped or started is unknown.</summary>
    public const string Timeout = "timeout";
}

/// <summary>
/// "Oyun modu": frees the GPU, CPU and memory for games by stopping the speech
/// containers (whisper-svc, tts-svc), and starts them again when turned off. No WinForms; the tray reads
/// <see cref="On"/> and shows the message of each change.
///
/// The flag only changes after docker succeeded, so a failed command leaves
/// the menu check where it was. It is saved in <see cref="TrayStateStore"/>
/// so that game mode survives a tray restart / sign-in, visibly.
///
/// Off runs <c>up -d</c>, not <c>start</c>: <c>start</c> fails when
/// a container no longer exists (e.g. "Konuşma servisleri → Durdur" ran
/// <c>compose down</c> meanwhile); <c>up -d</c> creates it if needed and is a
/// no-op for running ones.
///
/// When the ShadowAgent service runs the speech services itself (<see cref="SpeechHostSetting"/>), game mode does not
/// depend on docker: the setting changes, the tray reports it (<c>tray_state</c>) and the service closes or starts them.
/// Turning it on then also stops containers left from before, if Docker is running; none is ever started. When they do
/// not stop, that is tried again in the background (<see cref="RetryWaits"/>) until game mode changes or the tray ends,
/// and <see cref="SpeechContainersLeft"/> tells the Core how it ended (T97.3).
/// </summary>
public sealed class GameModeController : IAsyncDisposable
{
    public static readonly IReadOnlyList<string> Services = ["whisper-svc", "tts-svc"];
    public static readonly IReadOnlyList<string> StopCommand = ["stop", .. Services];
    public static readonly IReadOnlyList<string> StartCommand = ["up", "-d", .. Services];

    /// <summary>For containers that are only leftovers: docker gives one 10 s to stop, and game mode is on already.</summary>
    public static readonly TimeSpan LeftoverLimit = TimeSpan.FromSeconds(30);

    /// <summary>The waits before the second and later tries to stop leftover containers; then it counts as failed.</summary>
    public static readonly IReadOnlyList<TimeSpan> RetryWaits = [TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(60)];

    /// <summary>After the last try: how often to look whether Docker's engine ended, and the containers with it. Runs no docker.</summary>
    public static readonly TimeSpan EngineLook = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How many <see cref="EngineLook"/>s a tray that goes on trying at its start waits for Docker: at sign-in Docker
    /// Desktop starts later, and may bring the containers back.
    /// </summary>
    public const int EngineStartLooks = 10;

    private readonly IComposeRunner _runner;
    private readonly TrayStateStore _store;
    private readonly Action<string> _log;
    private readonly Func<bool> _serviceRunsThem;
    private volatile bool _on;
    /// <summary>
    /// The last docker command failed, was ended at its time limit, or the tray ended while it ran (saved before the
    /// command starts): the services may not be as game mode says (T91).
    /// </summary>
    private volatile bool _servicesUnsure;
    /// <summary>Every try to stop the leftover containers failed.</summary>
    private volatile bool _leftoversStay;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;
    private readonly object _gate = new();
    /// <summary>Ends the docker command for leftovers and the retries of the current "on".</summary>
    private CancellationTokenSource _leftoverStop = new();
    private Task _retries = Task.CompletedTask;
    private bool _closed;

    /// <param name="serviceRunsThem">The ShadowAgent service runs the speech services now (<see cref="SpeechHostSetting.On"/>); null = never.</param>
    /// <param name="delay">The waits between retries; tests replace it.</param>
    public GameModeController(IComposeRunner runner, TrayStateStore store, Action<string> log, Func<bool>? serviceRunsThem = null,
        Func<TimeSpan, CancellationToken, Task>? delay = null)
    {
        _delay = delay ?? Task.Delay;
        _serviceRunsThem = serviceRunsThem ?? (() => false);
        _runner = runner;
        _store = store;
        _log = log;
        var saved = store.Load(log);
        _on = saved.GameMode;
        _servicesUnsure = saved.ServicesUnsure;
        if (_on) _log("game mode is on (saved in " + store.Path + ")");
    }

    public bool On => _on;

    /// <summary>
    /// While game mode is on: true = the speech containers could not be stopped and may still hold the GPU, false =
    /// they do not run. Null = game mode is off, or not known yet (still trying).
    /// </summary>
    public bool? SpeechContainersLeft => !_on ? null : _leftoversStay ? true : _servicesUnsure ? null : false;

    /// <summary>The background retries ended by themselves; true = the containers stopped. Raised on any thread.</summary>
    public event Action<bool>? RetriesEnded;

    /// <summary>
    /// Turns game mode on (stop the services) or off (start them). Callers
    /// serialise calls (the tray runs one docker command at a time).
    /// </summary>
    public async Task<GameModeResult> SetAsync(bool on)
    {
        // After a failure or a timeout either command runs again: docker may have stopped or started one of the services.
        if (on == _on && !_servicesUnsure)
            return new GameModeResult(true, on ? "Oyun modu zaten açık." : "Oyun modu zaten kapalı.", Already: true);

        // Before anything else: no second docker command beside a retry's.
        await StopRetriesAsync().ConfigureAwait(false);
        _leftoversStay = false;

        if (_serviceRunsThem())
        {
            // Off: the containers are not used any more. On: not known until StopLeftoverContainersAsync looked; saved
            // with the setting, so SpeechContainersLeft never says "stopped" in between.
            _servicesUnsure = on;
            _log("game mode " + (on ? "on" : "off") + ": the service " + (on ? "closes" : "starts") + " the speech services");
            if (!on) return Commit(false, "Oyun modu kapalı: konuşma servisleri başlatılıyor.");
            // First the setting: the service need not wait for docker.
            var result = Commit(true, "Oyun modu açık: konuşma servisleri kapatılıyor, GPU boşalıyor.");
            var cancel = NewLeftoverStop();
            try
            {
                if (await StopLeftoverContainersAsync(cancel).ConfigureAwait(false)) return result;
            }
            catch (OperationCanceledException)
            {
                return result; // the tray is ending
            }
            StartRetries(resumed: false, cancel);
            return Commit(true, "Oyun modu açık: konuşma servisleri kapatılıyor. Docker'daki eski konuşma servisleri henüz durdurulamadı; birkaç kez daha denenecek.");
        }

        if (!_runner.Available)
        {
            if (on) return new GameModeResult(false, "Oyun modu açılamadı: docker bulunamadı.", Reason: GameModeReasons.DockerMissing);
            // Nothing to start without docker; do not keep the user stuck in game mode.
            _log("game mode off; docker not found, speech services not started");
            return Commit(false, "Oyun modu kapatıldı; docker bulunamadığı için konuşma servisleri başlatılmadı.") with { ServicesNotStarted = true };
        }

        var command = on ? StopCommand : StartCommand;
        MarkUnsure();
        int code;
        try
        {
            code = await _runner.RunAsync(command).ConfigureAwait(false);
        }
        catch (TimeoutException ex)
        {
            _log($"game mode {(on ? "on" : "off")}: outcome unknown ({ex.Message}); setting unchanged");
            return new GameModeResult(false,
                $"Docker işlemi zamanında bitmedi ve durduruldu; oyun modunun {(on ? "açılıp açılmadığı" : "kapanıp kapanmadığı")} bilinmiyor. Docker Desktop'ı kontrol edip tekrar deneyin."
                + (on ? "" : " Sürerse Konuşma servisleri menüsünden Başlat'ı deneyin."),
                Reason: GameModeReasons.Timeout);
        }
        catch (Exception ex)
        {
            _log($"error: docker compose {string.Join(' ', command)}: {ex.Message}");
            code = -1;
        }
        if (code != 0)
        {
            _log($"game mode {(on ? "on" : "off")} failed (docker exit code {code}); unchanged");
            return new GameModeResult(false, on
                ? $"Oyun modu açılamadı: konuşma servisleri durdurulamadı (kod {code}); core.log'a bakın."
                : $"Oyun modu kapatılamadı: konuşma servisleri başlatılamadı (kod {code}); core.log'a bakın.",
                Reason: GameModeReasons.DockerFailed, ExitCode: code);
        }
        _servicesUnsure = false;
        _log("game mode " + (on ? "on: speech services stopped" : "off: speech services started"));
        return Commit(on, on ? "Oyun modu açık: konuşma servisleri durduruldu, GPU boş." : "Oyun modu kapalı: konuşma servisleri başlatıldı.");
    }

    /// <summary>The speech containers from before the service ran the services: they would keep the GPU.</summary>
    /// <returns>false when they may still run.</returns>
    /// <exception cref="OperationCanceledException"/>
    private async Task<bool> StopLeftoverContainersAsync(CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        if (!_runner.Available || !_runner.EngineRunning)
        {
            ContainersStopped();
            return true;
        }
        MarkUnsure(); // saved: a tray that ends now goes on at its next start (ReapplyAsync)
        try
        {
            var code = await _runner.RunAsync(StopCommand, LeftoverLimit, cancel).ConfigureAwait(false);
            if (code == 0)
            {
                ContainersStopped();
                return true;
            }
            _log($"warning: game mode is on, but the speech containers could not be stopped (docker exit code {code})");
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancel.IsCancellationRequested)
        {
            _log("warning: game mode is on, but the speech containers could not be stopped: " + ex.Message);
        }
        return false;
    }

    private CancellationToken NewLeftoverStop()
    {
        lock (_gate)
        {
            // Once closed the cancelled one stays, so nothing runs any more.
            if (!_closed) _leftoverStop = new CancellationTokenSource();
            return _leftoverStop.Token;
        }
    }

    private void StartRetries(bool resumed, CancellationToken cancel)
    {
        lock (_gate) _retries = Task.Run(() => RetryAsync(resumed, cancel), CancellationToken.None);
    }

    /// <summary>
    /// Ends the retries, and a docker command one of them runs, and waits until they are gone. For callers about to run
    /// docker themselves; <see cref="SetAsync"/> does it on its own.
    /// </summary>
    public async Task StopRetriesAsync()
    {
        CancellationTokenSource stop;
        Task retries;
        lock (_gate) (stop, retries) = (_leftoverStop, _retries);
        await stop.CancelAsync().ConfigureAwait(false);
        await retries.ConfigureAwait(false);
    }

    /// <summary>The tray ends: no docker command for leftovers runs on or starts any more.</summary>
    public async ValueTask DisposeAsync()
    {
        lock (_gate) _closed = true;
        await StopRetriesAsync().ConfigureAwait(false);
    }

    /// <summary>Never faults. One docker command at a time: it runs them one after another, and all others stop it first.</summary>
    /// <param name="resumed">At the tray's start: waits for Docker first, then tries at once.</param>
    private async Task RetryAsync(bool resumed, CancellationToken cancel)
    {
        try
        {
            for (var look = 0; resumed && _runner.Available && !_runner.EngineRunning; look++)
            {
                if (look == EngineStartLooks)
                {
                    _log("game mode: Docker does not run, so no leftover speech containers do");
                    ContainersStopped();
                    return;
                }
                await _delay(EngineLook, cancel).ConfigureAwait(false);
            }
            var stopped = false;
            foreach (var wait in resumed ? [TimeSpan.Zero, .. RetryWaits] : RetryWaits)
            {
                if (wait > TimeSpan.Zero) await _delay(wait, cancel).ConfigureAwait(false);
                if (!_serviceRunsThem()) return; // the containers are in use again: not leftovers
                stopped = await StopLeftoverContainersAsync(cancel).ConfigureAwait(false);
                if (stopped) break;
            }
            _leftoversStay = !stopped;
            _log(stopped ? "game mode: the leftover speech containers are stopped" : "warning: game mode: the leftover speech containers did not stop; not tried again");
            RetriesEnded?.Invoke(stopped);
            while (_leftoversStay)
            {
                await _delay(EngineLook, cancel).ConfigureAwait(false);
                if (_runner.EngineRunning) continue;
                _log("game mode: Docker ended, and the leftover speech containers with it");
                ContainersStopped();
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            _log("error: stopping the leftover speech containers: " + ex.Message);
        }
    }

    private void ContainersStopped()
    {
        _leftoversStay = false;
        if (!_servicesUnsure) return;
        _servicesUnsure = false;
        _store.TrySave(new TrayState(_on), _log);
    }

    /// <summary>
    /// At tray start with game mode saved on: stop the services again, in case
    /// one was started meanwhile (by hand, or by Docker's restart policy).
    /// Stopped containers make this a no-op. A failure (typically Docker
    /// Desktop not running yet at sign-in) leaves game mode on and is only
    /// logged: the services cannot run without Docker either. When the service runs
    /// them it goes by the state the tray reports; only leftover containers that were not
    /// stopped when the tray ended are tried again, in the background.
    /// </summary>
    /// <returns>true when nothing had to be done or the stop succeeded.</returns>
    public async Task<bool> ReapplyAsync()
    {
        if (_on && _servicesUnsure && _serviceRunsThem())
        {
            StartRetries(resumed: true, NewLeftoverStop());
            return true;
        }
        if (!_on || _serviceRunsThem() || !_runner.Available) return true;
        int code;
        try
        {
            code = await _runner.RunAsync(StopCommand).ConfigureAwait(false);
        }
        catch (TimeoutException ex)
        {
            _log($"warning: game mode is on but whether the speech services stopped at start is unknown ({ex.Message})");
            MarkUnsure();
            return false;
        }
        catch (Exception ex)
        {
            _log($"error: docker compose {string.Join(' ', StopCommand)}: " + ex.Message);
            code = -1;
        }
        if (code == 0)
        {
            if (_servicesUnsure)
            {
                _servicesUnsure = false;
                _store.TrySave(new TrayState(_on), _log);
            }
            return true;
        }
        _log($"warning: game mode is on but stopping the speech services at start failed (docker exit code {code})");
        MarkUnsure();
        return false;
    }

    /// <summary>
    /// After the menu's "Konuşma servisleri → Başlat" (serialised with the other calls): with the services
    /// running again game mode is over. A failed start may have started one of them, so game mode stays on, unsure.
    /// </summary>
    /// <returns>Null unless this ended game mode; its message also says when that could not be saved.</returns>
    public GameModeResult? ServicesStartedFromMenu(bool ok)
    {
        var was = _on;
        if (!ok)
        {
            if (was) MarkUnsure();
            return null;
        }
        if (!was && !_servicesUnsure) return null;
        _servicesUnsure = _leftoversStay = false;
        if (was) _log("game mode off: speech services were started from the menu");
        var result = Commit(false, "Oyun modu kapandı.");
        return was ? result : null;
    }

    /// <summary>After a successful "Konuşma servisleri → Durdur" (serialised with the other calls): no speech container is left.</summary>
    public void ServicesStoppedFromMenu()
    {
        if (_on) ContainersStopped();
    }

    /// <summary>Saved too, so a tray that ends in the middle of a docker command still knows at its next start.</summary>
    private void MarkUnsure()
    {
        if (_servicesUnsure) return;
        _servicesUnsure = true;
        _store.TrySave(new TrayState(_on, true), _log);
    }

    private GameModeResult Commit(bool on, string message)
    {
        _on = on;
        return _store.TrySave(new TrayState(on, _servicesUnsure), _log)
            ? new GameModeResult(true, message)
            : new GameModeResult(true, message + " (Durum kaydedilemedi; core.log'a bakın.)", NotSaved: true);
    }
}
