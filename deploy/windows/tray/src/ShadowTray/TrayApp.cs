using System.Diagnostics;
using Microsoft.Win32;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>
/// The notification-area icon and its menu (docs/13 §3.3; T16.1, T16.1a, T16.4, T16.5, T16.6).
/// All tray traffic goes through the service pipe (<see cref="AgentPipe"/>): the tray has no
/// connection of its own to a production Core and carries no chat. "Arayüzü aç" opens the Pi's
/// UI in the browser (<see cref="TraySettings.PiUiUrl"/>), "Shadow'a konuş" in a small window
/// (<see cref="MiniTalk"/>). The development Core
/// (<see cref="CoreSupervisor"/>) and its UI (<see cref="UiServer"/>) run only while the
/// development switch is on (<see cref="DevSwitch"/>).
///
/// Threads: pipe events arrive on the pipe's read loop and are posted to the UI thread; the
/// development switch, the menu and the icon are only touched there. A one-second UI timer
/// redraws from the current state.
/// </summary>
public sealed class TrayApp : ApplicationContext
{
    /// <summary>How long the development Core gets to shut down after Ctrl+C before it is killed.</summary>
    private static readonly TimeSpan StopGrace = TimeSpan.FromSeconds(10);
    /// <summary>Shorter grace at sign-out / shutdown, where Windows itself is waiting.</summary>
    private static readonly TimeSpan SessionEndGrace = TimeSpan.FromSeconds(5);
    /// <summary>
    /// Whole stop at sign-out / shutdown (wait for /health, Ctrl+C helper,
    /// <see cref="SessionEndGrace"/>, kill): the supervisor kills the Core by then.
    /// </summary>
    private static readonly TimeSpan SessionEndBudget = TimeSpan.FromSeconds(6);
    /// <summary>How long the UI thread blocks for that stop: the budget plus slack for thread scheduling.</summary>
    private static readonly TimeSpan SessionEndWait = SessionEndBudget + TimeSpan.FromSeconds(1);
    /// <summary>At exit, how long the <c>dev_switch {on:false}</c> write may take.</summary>
    private static readonly TimeSpan ExitSendWait = TimeSpan.FromSeconds(3);
    /// <summary>At dispose, how long each pipe-side component gets to stop.</summary>
    private static readonly TimeSpan DisposeWait = TimeSpan.FromSeconds(3);

    private readonly TraySettings _settings;
    private readonly RotatingLog _log;
    private readonly NodeLauncher? _launcher;
    /// <summary>The development Core; started only by the development switch.</summary>
    private readonly CoreSupervisor _supervisor;
    private readonly HttpCoreHealthProbe _probe;
    private readonly DockerCompose _docker;
    private readonly GameModeController _gameMode;
    /// <summary>The service runs the speech services itself: docker is not used for them.</summary>
    private readonly SpeechHostSetting _speechHost = new(SpeechHostSetting.FileFor(AppContext.BaseDirectory));
    private readonly AgentPipe _pipe;
    private readonly WindowsDesktopProbe _desktop;
    private readonly PcStateMonitor _pcState;
    private readonly PcRequestDispatcher _dispatcher;
    private readonly TrayStateReporter _reporter;
    private readonly MirrorCoordinator _mirror;
    private readonly CancellationTokenSource _vaultPullStop = new();
    private readonly Task _vaultPull;
    private readonly DevSwitch _dev = new();
    private readonly SemaphoreSlim _devUiGate = new(1, 1);
    private readonly SynchronizationContext _sync;
    private readonly TrayIcons _icons;
    private readonly NotifyIcon _notify;
    private readonly ContextMenuStrip _menu;
    private readonly MiniTalk _talk;
    /// <summary>Null: off, not usable, or refused by Windows.</summary>
    private readonly HotkeyWindow? _talkHotkey;
    /// <summary>"Hey Shadow" (T42).</summary>
    private readonly WakeService _wake;
    private readonly MicrophoneNotice _microphoneNotice = new();
    /// <summary>On the thread of <see cref="_wake"/>.</summary>
    private readonly SpeakerSound _speakerSound = new();
    private readonly OtherSounds _otherSounds;
    private readonly WakeStore _wakeStore;
    /// <summary>Another program uses the microphone (T105).</summary>
    private readonly MicrophoneUse _microphoneUse;
    private readonly CallPause _call;
    /// <summary>The browser process of the mini window, or 0; written by the UI thread, read by <see cref="_microphoneUse"/>'s.</summary>
    private volatile uint _miniBrowser;
    private readonly WakeModelStore _wakeModels;
    private readonly ToolStripMenuItem _uiItem, _talkItem, _wakeItem, _callItem, _devUiItem, _devItem, _notificationsItem, _permissionsItem, _devSwitchItem,
        _dockerItem, _dockerUpItem, _dockerDownItem, _gameModeItem;
    private readonly ToolStripSeparator _statusEnd;
    private readonly System.Windows.Forms.Timer _timer;
    private readonly NotificationBalloon _notificationBalloon = new();
    private UiServer? _devUi;
    private string? _devUiProblem;
    private Task _devStopping = Task.CompletedTask;
    /// <summary>The pipe connection the development switch's requests and answers belong to.</summary>
    private long? _devConnection;
    /// <summary>The last frame's development mark, and the core_status seen when it changed (see <see cref="Refresh"/>).</summary>
    private volatile bool _lastDevelopment;
    private PipeCoreStatus? _coreAtModeChange;
    private bool _piConnected;
    private TrayStatus? _shown;
    private CoreRunState _lastDevCoreState = CoreRunState.Stopped;
    private bool _dockerBusy;
    /// <summary><see cref="_speechHost"/> as last read for the menu.</summary>
    private bool _serviceRunsSpeech;
    private bool _exiting;
    private volatile bool _disposed;

    public TrayApp(TraySettings settings)
    {
        _settings = settings;
        _log = new RotatingLog(settings.LogDir);
        _log.Info($"tray started (version {TrayVersion.Current})");
        foreach (var w in settings.Warnings) _log.Info("warning: " + w);
        foreach (var p in settings.Problems) _log.Info("error: " + p);
        if (settings.PiUiUrl is null)
            _log.Info($"warning: {TraySettings.PiUiUrlKey} is not set or not an https:// address; 'Arayüzü aç' is disabled");

        if (settings.NodePath is not null && settings.CoreEntry is not null && settings.RepoRoot is not null)
            _launcher = new NodeLauncher(settings.NodePath, settings.CoreEntry, settings.RepoRoot, _log.Info, settings.DevCoreEnvironment);
        _probe = new HttpCoreHealthProbe(settings.CoreBaseUrl);
        _supervisor = new CoreSupervisor(_launcher ?? (ICoreLauncher)new MissingLauncher(), RestartPolicy.Default, _log,
            settings.StartProblems, _probe);
        _docker = new DockerCompose(DockerCompose.Find(Environment.GetEnvironmentVariable), settings.DeployDir, settings.EnvFile, _log);
        _gameMode = new GameModeController(_docker, new TrayStateStore(TrayStateStore.DefaultPath()), _log.Info, () => _speechHost.On);
        _gameMode.RetriesEnded += stopped => Post(() => OnLeftoverRetriesEnded(stopped));
        _icons = new TrayIcons(SystemInformation.SmallIconSize.Width);

        _menu = new ContextMenuStrip { ShowImageMargin = false };
        // Created with the first control on this thread; pipe events are posted through it.
        _sync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        _statusEnd = new ToolStripSeparator();
        _uiItem = new ToolStripMenuItem("Arayüzü aç", null, (_, _) => OpenPiUi()) { Font = new Font(_menu.Font, FontStyle.Bold) };
        _talkItem = new ToolStripMenuItem("Shadow'a konuş", null, (_, _) => Talk(TalkSource.Menu));
        _wakeItem = new ToolStripMenuItem("", null, (_, _) => ToggleWake());
        _callItem = new ToolStripMenuItem("Mikrofonu başka program kullanırken"); // filled when the menu opens
        _devUiItem = new ToolStripMenuItem("Geliştirme arayüzü", null, (_, _) => OpenDevUi()) { Visible = false };
        // Counts from the service's core_status (docs/13 §3.3); the actions happen in the Pi's
        // UI, which has a device token. The tray has none.
        _devItem = new ToolStripMenuItem(TrayInbox.DevMenuText(null), null, (_, _) => OpenPiUi(TrayInbox.DevHash));
        _notificationsItem = new ToolStripMenuItem(TrayInbox.NotificationsMenuText(null), null, (_, _) => OpenPiUi(TrayInbox.NotificationsHash));
        _permissionsItem = new ToolStripMenuItem(TrayInbox.PermissionsMenuText(null), null, (_, _) => OpenPiUi(TrayInbox.PermissionsHash));
        _devSwitchItem = new ToolStripMenuItem(TrayStatusEvaluator.DevSwitchOnText, null, async (_, _) => await ToggleDevSwitchAsync());
        _dockerUpItem = new ToolStripMenuItem("Başlat (docker compose up -d)", null, async (_, _) => await RunDocker("up"));
        _dockerDownItem = new ToolStripMenuItem("Durdur (docker compose down)", null, async (_, _) => await RunDocker("down"));
        _dockerItem = new ToolStripMenuItem(SpeechMenuText(false)); // text and state: Refresh
        _dockerItem.DropDownItems.AddRange([_dockerUpItem, _dockerDownItem]);
        // Checked state comes from the controller (Refresh), never from the click:
        // a failed docker command must leave it where it was.
        _gameModeItem = new ToolStripMenuItem(GameModeMenuText(_gameMode.On), null, async (_, _) => await ToggleGameMode());
        _menu.Items.AddRange([
            _statusEnd,
            _uiItem,
            _talkItem,
            _wakeItem,
            _callItem,
            _devItem,
            _notificationsItem,
            _permissionsItem,
            new ToolStripSeparator(),
            _devSwitchItem,
            _devUiItem,
            new ToolStripSeparator(),
            _dockerItem,
            _gameModeItem,
            new ToolStripSeparator(),
            new ToolStripMenuItem("Logları aç", null, (_, _) => OpenLogs()),
            new ToolStripSeparator(),
            new ToolStripMenuItem("Çıkış", null, async (_, _) => await ExitAsync()),
        ]);
        _menu.Opening += (_, _) =>
        {
            Refresh(force: true);
            FillCallMenu();
        };

        _notify = new NotifyIcon
        {
            Icon = _icons[TrayColour.Grey],
            Text = "Shadow Assistant",
            ContextMenuStrip = _menu,
            Visible = true,
        };
        _notify.DoubleClick += (_, _) => OpenPiUi();

        // The service pipe and what hangs on it (T16.2, T16.3). The pipe checks that its server is
        // the installed service before it writes anything (AgentPipeOptions default).
        var mirrorTarget = settings.Mirror;
        _log.Info(mirrorTarget.Describe());
        _pipe = new AgentPipe(new AgentPipeOptions(), _log.Info);
        _desktop = new WindowsDesktopProbe();
        _pcState = new PcStateMonitor(_desktop, () => _gameMode.On, _log.Info, gameModeControl: true, speechContainersLeft: () => _gameMode.SpeechContainersLeft);
        // Sites and searches (T32), apps (T31) and games (T33) open on the UI thread through the shell (ShellLauncher
        // needs STA); an app or game is never started from the tray itself (it would die with the tray's job). All of
        // them are tried on a locked session too (docs/11 D8, T31.1; games since T33 2026-12-12; PcLockPolicy).
        // Media and volume run off the UI thread (SMTC and Core Audio need no STA).
        var executor = new PcRequestExecutor(new Win32WorkstationLock(), () => _pcState.Current.Locked, _log.Info,
            urls: new DesktopUrlOpener(_sync, () => _pcState.Current.Locked, _log.Info),
            apps: new ShellAppsFolder(),
            appLauncher: new DesktopUrlOpener(_sync, () => _pcState.Current.Locked, _log.Info, fallbackToTray: false),
            processes: new Win32AppProcesses(),
            games: LocalGameCatalog.FromSystem(_log.Info),
            // A closed Battle.net is started first and the game follows once it is up (T78.4: region).
            gameLauncher: new BattleNetAwareLauncher(
                new DesktopUrlOpener(_sync, () => _pcState.Current.Locked, _log.Info, fallbackToTray: false),
                new Win32BattleNetProcess(), _log.Info),
            // Media (SMTC) and volume (Core Audio), docs/11 T77: no keys, so they work while locked and in a fullscreen game.
            media: new PcMediaControl(new SmtcMediaTransport(), () => _pcState.Current.Locked),
            volume: new PcVolumeControl(new CoreAudioEndpoints(), () => _pcState.Current.Locked),
            // Game mode from the Core (T91): the same docker lock and balloon as the menu item.
            gameMode: new PcGameModeControl(SetGameModeFromCoreAsync),
            // Opened windows and "öne getir" (T92): checked, never assumed.
            front: new WindowFront(new Win32DesktopWindows(), Win32DesktopWindows.DefaultBrowserExe, () => _pcState.Current.Locked,
                () => _pcState.Current.Fullscreen, _log.Info));
        _wakeModels = new WakeModelStore(settings.WakeModelDir, OnWakeModelChanged, _log.Info);
        // "Shadow'a konuş" (T41.2).
        _talk = new MiniTalk(ui => new MiniForm(ui, settings.MiniProfileDir, OpenUrl, _log.Info, id => _miniBrowser = id), () => _gameMode.On,
            esc => HotkeyWindow.Register(Hotkey.Escape, esc, _log.Info), () => OpenPiUi(),
            text => _notify.ShowBalloonTip(5000, "Shadow Assistant", text, ToolTipIcon.Warning), _log.Info, () => _wake?.Cancel())
        {
            Models = _wakeModels,
            KeepFalseWake = new FalseWakeStore(Path.Combine(settings.WakeModelDir, "false-wakes"), _log.Info).Save,
        };
        // "Hey Shadow" (T42): the service's thread reports, the UI thread acts.
        _wakeStore = new WakeStore(settings.WakeFile, _log.Info);
        _wake = new WakeService(() => new WakeModel(Path.Combine(AppContext.BaseDirectory, "wakeword"), WakeModelFiles.Read(settings.WakeModelDir), () => _wakeStore.Head),
            () => new SwitchingMicrophone(EchoFreeMicrophone.Open, WasapiMicrophone.Open, _speakerSound.Now, () => _speakerSound.Id, () => _wake is { Recording: true }, _log.Info),
            sound => Post(() => OnWoke(sound)), wav => Post(() => _talk.WakeEnded(wav)), _log.Info);
        _otherSounds = new OtherSounds(new WindowsSoundSessions(), settings.LoweredSoundsFile, _log.Info);
        _microphoneUse = new MicrophoneUse(
            () => MicrophoneUse.Others(WindowsSoundSessions.Capturing(), (uint)Environment.ProcessId, _miniBrowser, ProcessTable.Read), _log.Info);
        _call = new CallPause(_log.Info);
        _talk.WakeProfile += _wakeStore.SetHead;
        _talk.BusyChanged += () =>
        {
            _wake.Speaking = _talk.Speaking;
            _wake.Paused = _talk.Busy;
        };
        _talk.ListeningChanged += () => _otherSounds.Low = _talk.Listening;
        _dispatcher = new PcRequestDispatcher(_pipe, executor, _log.Info);
        _reporter = new TrayStateReporter(_pipe, _pcState, _log.Info);
        _mirror = MirrorCoordinator.Connect(_pipe, new MirrorWriter(mirrorTarget, _log.Info), _log.Info);
        _pipe.StatusChanged += status => Post(() => OnPipeStatus(status));
        _pipe.CoreStatusChanged += _ => Post(() => Refresh(force: false));
        _pipe.Received += inbound =>
        {
            if (inbound.Message is PipeDevSwitchResult result) Post(() => OnDevSwitchResult(result, inbound.Connection));
        };
        // Locking or a game takes the microphone at once, not at the next tick.
        _pcState.Changed += _ => Post(() => Refresh(force: false));
        _pipe.Attached += connection => Post(() => OnAttached(connection));
        _pcState.Start();
        _pipe.Start();

        _timer = new System.Windows.Forms.Timer { Interval = 1000 };
        _timer.Tick += (_, _) => OnTick();
        _timer.Start();
        Refresh(force: true);
        _ = IconPlace.KeepAsync(TrayVersion.Current, () =>
        {
            if (_disposed) return;
            _notify.Visible = false;
            _notify.Visible = true;
        }, _log.Info);

        if (_gameMode.On)
        {
            // Saved on: say so instead of silently keeping the speech services down, and
            // stop them again in case one was started meanwhile (see ReapplyAsync).
            _notify.ShowBalloonTip(5000, "Shadow Assistant", "Oyun modu açık: konuşma servisleri kapalı tutuluyor. Kapatmak için menü → Oyun modunu kapat.", ToolTipIcon.Info);
            _ = RunDockerExclusive(() => Task.Run(_gameMode.ReapplyAsync));
        }

        if (settings.TalkHotkey is { } key)
        {
            _talkHotkey = HotkeyWindow.Register(key, () => Talk(TalkSource.Hotkey), _log.Info);
            if (_talkHotkey is not null) _talkItem.ShortcutKeyDisplayString = key.Text;
            else
                _notify.ShowBalloonTip(5000, "Shadow Assistant",
                    $"{key.Text} kısayolu alınamadı; başka bir program kullanıyor olabilir. Shadow'a konuşmak için menüyü kullanın ya da {TraySettings.TalkHotkeyKey} ile başka bir tuş seçin.",
                    ToolTipIcon.Warning);
        }

        _vaultPull = StartVaultPull();
        SystemEvents.SessionEnded += OnSessionEnded;
    }

    /// <summary>Runs <paramref name="action"/> on the UI thread (from a pipe or timer thread); dropped after dispose.</summary>
    private void Post(Action action)
    {
        if (_disposed) return;
        try
        {
            _sync.Post(_ =>
            {
                if (_disposed) return;
                try
                {
                    action();
                }
                catch (Exception ex)
                {
                    _log.Info("error: tray update failed: " + ex.Message);
                }
            }, null);
        }
        catch (Exception ex) when (ex is InvalidOperationException or ObjectDisposedException)
        {
            // The UI thread is gone (exit in progress): nothing left to update.
        }
    }

    /// <summary>Keeps the vault clone up to date with its remote (T102); like the mirror not while the development switch is on.</summary>
    private Task StartVaultPull()
    {
        var git = GitRunner.Find(Environment.GetEnvironmentVariable);
        if (_settings.VaultPullDir is not { } vault || git is null)
        {
            _log.Info("vault pull: off, " + (git is null ? "git.exe not found" : "no live vault folder or switched off"));
            return Task.CompletedTask;
        }
        void Say(string text, ToolTipIcon icon) => Post(() => _notify.ShowBalloonTip(5000, "Shadow Assistant", text, icon));
        var claude = _settings.VaultClaudeDir is { } data
            ? new VaultClaude(new ClaudeCli(Environment.GetEnvironmentVariable, Path.Combine(data, "empty")).AskAsync, data, text => Say(text, ToolTipIcon.Info)) : null;
        var pull = new VaultPull(new GitRunner(git, vault), vault, text => Say(text, ToolTipIcon.Warning), _log.Info, () => _lastDevelopment, claude: claude);
        return Task.Run(() => pull.RunAsync(_vaultPullStop.Token));
    }

    // ------------------------------------------------------------------ development switch

    private void OnPipeStatus(AgentPipeStatus status)
    {
        if (status.State == AgentPipeState.ServiceDown) _ = ApplyAsync(_dev.PipeDown());
        // The Pi's Core is back, e.g. from a restart: its "Hey Shadow" model may be another one.
        var pi = status is { State: AgentPipeState.Connected, Target: LinkTarget.Pi };
        if (pi && !_piConnected) _talk.LookAgain();
        _piConnected = pi;
        Refresh(force: false);
    }

    /// <summary>
    /// A new pipe connection: answers pending on an older one are gone with it. Normally the
    /// ServiceDown before it has already ended the switch; this covers that event being handled
    /// after the reconnect.
    /// </summary>
    private void OnAttached(long connection)
    {
        if (_devConnection is { } mine && mine != connection) _ = ApplyAsync(_dev.PipeDown());
    }

    private void OnDevSwitchResult(PipeDevSwitchResult result, long connection)
    {
        _log.Info($"dev_switch_result on {result.On} ok {result.Ok} code {result.Code ?? "-"}");
        if (connection != _devConnection)
        {
            // Not an answer to a request of this switch (an older connection): dropped.
            _log.Info("dev_switch_result from another pipe connection ignored");
            return;
        }
        _ = ApplyAsync(_dev.Result(result));
    }

    private void OnTick()
    {
        var step = _dev.Tick(DateTimeOffset.UtcNow);
        if (step.Effects != DevSwitchEffect.None)
        {
            _log.Info("warning: no dev_switch_result within " + DevSwitch.ResultTimeout.TotalSeconds + " s; turning the switch off");
            _ = ApplyAsync(step);
        }
        if (_microphoneNotice.Tick((_wake.WaitingForAudio, _wake.Heard), (_talk.WaitingForAudio, _talk.Heard)))
        {
            _log.Info($"warning: no audio and no error from the microphone for {MicrophoneNotice.Ticks} s; an antivirus may be asking about it");
            _notify.ShowBalloonTip(10000, "Shadow Assistant", MicrophoneNotice.Text(MicrophoneNotice.NortonRuns()), ToolTipIcon.Warning);
        }
        if (_wakeStore.PauseInCall) _call.Tick(_microphoneUse.Last, _wakeStore.Ignored);
        _talk.Tick();
        if (WakeWanted && _settings.PiUiUrl is { } ui) _talk.LoadProfile(ui);
        Refresh(force: false);
    }

    private async Task ToggleDevSwitchAsync()
    {
        if (_exiting) return;
        if (!_devStopping.IsCompleted)
        {
            // The menu offers nothing then; a click that raced the redraw is dropped.
            _log.Info("development switch click ignored: the last development Core is still stopping");
            return;
        }
        var pipe = _pipe.Status;
        // Requests of a new round go to, and are answered on, the connection of now.
        if (_dev.Phase == DevSwitchPhase.Off) _devConnection = _pipe.CurrentConnection;
        DevSwitchStep step;
        if (_dev.Phase == DevSwitchPhase.Off && !(pipe.State != AgentPipeState.ServiceDown && pipe.Target == LinkTarget.Dev))
        {
            // O5: on only with the service and the Pi link up (AgentPipe refuses the write otherwise too).
            var ready = pipe.State == AgentPipeState.Connected && pipe.Target == LinkTarget.Pi;
            var problems = _settings.StartProblems();
            step = _dev.TurnOn(ready, problems.Count == 0 ? null : string.Join("; ", problems));
            _log.Info(step.Has(DevSwitchEffect.StartProcesses)
                ? "development switch on: starting the development Core and UI"
                : "development switch on refused: " + _dev.Notice);
        }
        else
        {
            _log.Info("development switch off");
            step = _dev.TurnOff();
        }
        await ApplyAsync(step);
    }

    /// <summary>Carries out the effects of one <see cref="DevSwitch"/> step, in their documented order. Never throws.</summary>
    private async Task ApplyAsync(DevSwitchStep step, CancellationToken ct = default)
    {
        // The stop is registered before anything is awaited (the off write may wait up to the
        // pipe's send timeout): until it has run, switch-on stays unavailable, so a new round can
        // never start on processes this step is about to stop.
        var stop = step.Has(DevSwitchEffect.StopProcesses) ? BeginStopDev() : null;
        try
        {
            if (step.Has(DevSwitchEffect.StartProcesses)) await StartDevAsync(_dev.Generation);
            if (step.Has(DevSwitchEffect.SendOn)) await SendDevSwitchAsync(true, ct);
            if (step.Has(DevSwitchEffect.SendOff)) await SendDevSwitchAsync(false, ct);
        }
        catch (Exception ex)
        {
            _log.Info("error: development switch step failed: " + ex.Message);
        }
        finally
        {
            stop?.TrySetResult();
        }
        Refresh(force: true);
    }

    /// <summary>Starts the development Core and its UI, then (if the switch still wants it) sends on.</summary>
    private async Task StartDevAsync(long generation)
    {
        // CoreSupervisor keeps its behaviour: restart with backoff, a Core that already answers is
        // watched instead (External), a start during a stop waits for it.
        _supervisor.Start();
        try
        {
            await StartDevUiAsync(generation);
        }
        catch (Exception ex)
        {
            // Not fatal to the switch (the development UI is an extra); Started must still run,
            // or the switch would stay "turning on" with the Core running.
            _devUiProblem = "başlatılamadı";
            _log.Info("warning: the development UI could not be started: " + ex.Message);
        }
        await ApplyAsync(_dev.Started(generation, DateTimeOffset.UtcNow));
    }

    /// <summary>UiServer for the development Core's UI (docs/13 §3.3). A failure is shown, not fatal to the switch.</summary>
    private async Task StartDevUiAsync(long generation)
    {
        await _devUiGate.WaitAsync();
        try
        {
            bool Current() => _dev.Generation == generation && _dev.Phase == DevSwitchPhase.Starting;
            if (!Current() || _devUi is not null) return;
            if (_settings.UiDist is null || !File.Exists(Path.Combine(_settings.UiDist, "index.html")))
            {
                _devUiProblem = "ui/dist yok (ui içinde npm run build)";
                _log.Info("warning: ui/dist/index.html not found; the development UI cannot be opened until it is built");
                return;
            }
            var server = new UiServer(_settings.UiDist, _settings.UiPort);
            try
            {
                await server.StartAsync();
            }
            catch (Exception ex)
            {
                // Usually the port is taken (IOException); any failure leaves the server disposed.
                await server.DisposeAsync();
                _devUiProblem = $"port {_settings.UiPort} kullanılamıyor";
                _log.Info($"warning: could not serve the development UI on port {_settings.UiPort}: {ex.Message} (set SHADOW_UI_PORT)");
                return;
            }
            if (!Current())
            {
                // Turned off (or on again) while starting: its stop has already run.
                await server.DisposeAsync();
                return;
            }
            _devUi = server;
            _devUiProblem = null;
            _log.Info($"serving the development UI (ui/dist) at {server.Url}");
        }
        finally
        {
            _devUiGate.Release();
        }
    }

    private async Task SendDevSwitchAsync(bool on, CancellationToken ct)
    {
        bool written;
        try
        {
            // Only on the connection of this round: an answer must come back where it is awaited.
            written = _devConnection is { } connection && await _pipe.SendAsync(new PipeDevSwitch(on), connection, ct);
        }
        catch (Exception ex) when (ex is OperationCanceledException or ArgumentException)
        {
            written = false;
        }
        if (written)
        {
            _log.Info($"dev_switch on {on} sent");
            return;
        }
        _log.Info($"warning: dev_switch on {on} not sent (no service pipe or no Pi link)");
        await ApplyAsync(_dev.SendFailed(on));
    }

    /// <summary>
    /// Registers the stop of the development Core and its UI (<see cref="_devStopping"/>) at once;
    /// it runs once the returned gate is set (after the step's off write) and after any earlier stop.
    /// </summary>
    private TaskCompletionSource BeginStopDev()
    {
        _devUiProblem = null;
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var previous = _devStopping;
        _devStopping = Task.Run(async () =>
        {
            await gate.Task.ConfigureAwait(false);
            await previous.ConfigureAwait(false);
            try
            {
                await _supervisor.StopAsync(StopGrace).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _log.Info("error: stopping the development Core: " + ex.Message);
            }
            await _devUiGate.WaitAsync().ConfigureAwait(false);
            try
            {
                var ui = Interlocked.Exchange(ref _devUi, null);
                if (ui is not null)
                {
                    await ui.DisposeAsync().ConfigureAwait(false);
                    _log.Info("development UI stopped");
                }
            }
            catch (Exception ex)
            {
                _log.Info("warning: stopping the development UI: " + ex.Message);
            }
            finally
            {
                _devUiGate.Release();
            }
            if (!_disposed) Post(() => Refresh(force: true));
        });
        return gate;
    }

    // ------------------------------------------------------------------ display

    private void Refresh(bool force)
    {
        if (_disposed) return;
        var snap = _supervisor.Snapshot;
        var status = TrayStatusEvaluator.Evaluate(new TrayInput
        {
            Pipe = _pipe.Status,
            Core = _pipe.CoreStatus,
            DevPhase = _dev.Phase,
            DevNotice = _dev.Notice,
            DevCore = snap,
            DevStopping = !_devStopping.IsCompleted,
            GameMode = _gameMode.On,
            PiUiProblem = _settings.PiUiUrl is null ? _settings.PiUiProblem ?? TraySettings.PiUiUnsetText : null,
            DevUiRunning = _devUi is not null,
            DevUiProblem = _dev.Phase == DevSwitchPhase.Off ? null : _devUiProblem,
            Exiting = _exiting,
            Now = DateTimeOffset.UtcNow,
        });

        // Only a rise in unread notifications of the Pi shows a balloon (a count, never a text);
        // development counts never do. Across a switch between Pi and development Core the
        // baseline starts over, and the core_status present at the switch (possibly the other
        // Core's) is not looked at: only one that arrives afterwards.
        if (status.Development != _lastDevelopment)
        {
            _lastDevelopment = status.Development;
            _notificationBalloon.Reset();
            _coreAtModeChange = _pipe.CoreStatus;
        }
        var core = _pipe.CoreStatus;
        if (!status.Development && (_coreAtModeChange is null || !ReferenceEquals(core, _coreAtModeChange))
            && _notificationBalloon.Observe(status.Counts) is { } news && !_exiting)
            _notify.ShowBalloonTip(5000, "Shadow Assistant", news, ToolTipIcon.Info);

        if (snap.State != _lastDevCoreState)
        {
            if (_dev.Phase != DevSwitchPhase.Off && snap.State == CoreRunState.GaveUp)
                _notify.ShowBalloonTip(10000, "Shadow Assistant", "Geliştirme Core'u art arda çöktü; yeniden denemiyor. Logları kontrol edin.", ToolTipIcon.Error);
            else if (_dev.Phase != DevSwitchPhase.Off && snap.State == CoreRunState.Failed)
                _notify.ShowBalloonTip(10000, "Shadow Assistant", "Geliştirme Core'u başlatılamıyor: " + snap.Problem, ToolTipIcon.Error);
            _lastDevCoreState = snap.State;
        }

        var menu = status.Menu;
        _uiItem.Enabled = _talkItem.Enabled = _devItem.Enabled = _notificationsItem.Enabled = _permissionsItem.Enabled = menu.OpenUiEnabled;
        _uiItem.ToolTipText = _talkItem.ToolTipText = menu.OpenUiEnabled ? "" : _settings.PiUiProblem ?? "";
        // Development mode: the count items keep opening the Pi's UI, marked "(geliştirme)" (plan 8.5).
        _devItem.Text = TrayInbox.DevMenuText(status.Counts, status.Development);
        _devItem.ToolTipText = TrayInbox.ItemToolTip(null, status.Development);
        _notificationsItem.Text = TrayInbox.NotificationsMenuText(status.Counts, status.Development);
        _notificationsItem.ToolTipText = TrayInbox.ItemToolTip(TrayInbox.NotificationsProblemText(status.Counts), status.Development);
        _permissionsItem.Text = TrayInbox.PermissionsMenuText(status.Counts, status.Development);
        _permissionsItem.ToolTipText = TrayInbox.ItemToolTip(null, status.Development);
        RefreshWake();
        _devSwitchItem.Text = menu.DevSwitchText;
        _devSwitchItem.Checked = menu.DevSwitchChecked;
        _devSwitchItem.Enabled = menu.DevSwitchEnabled;
        _devUiItem.Visible = menu.DevUiVisible;
        _dockerUpItem.Enabled = _dockerDownItem.Enabled = !_dockerBusy && !_exiting;
        // force: at the start, when the menu opens and after a change; not a file read every second.
        if (force) _serviceRunsSpeech = _speechHost.On;
        _dockerItem.Text = SpeechMenuText(_serviceRunsSpeech);
        _dockerItem.Enabled = _docker.Available && !_serviceRunsSpeech;
        // The label names the action the click performs, not the current state.
        _gameModeItem.Text = GameModeMenuText(_gameMode.On);
        // Turning it off stays possible without docker (it then only clears the flag).
        _gameModeItem.Enabled = !_dockerBusy && !_exiting && (_docker.Available || _serviceRunsSpeech || _gameMode.On);

        if (_shown is null || _shown.Colour != status.Colour || _shown.GameMode != status.GameMode
            || _shown.NotificationDot != status.NotificationDot)
            _notify.Icon = _icons[status.Colour, status.GameMode, status.NotificationDot];
        if (_shown is null || _shown.Tooltip != status.Tooltip) _notify.Text = status.Tooltip;
        if (_shown is null || force || _menu.Visible) RebuildStatusLines(status.Lines);
        _shown = status;
    }

    private void RebuildStatusLines(IReadOnlyList<string> lines)
    {
        var end = _menu.Items.IndexOf(_statusEnd);
        // Update in place when the count matches (no flicker while the menu is open).
        if (end == lines.Count)
        {
            for (var i = 0; i < end; i++) _menu.Items[i].Text = lines[i];
            return;
        }
        for (var i = end - 1; i >= 0; i--)
        {
            var old = _menu.Items[i];
            _menu.Items.RemoveAt(i);
            old.Dispose();
        }
        for (var i = 0; i < lines.Count; i++)
            _menu.Items.Insert(i, new ToolStripMenuItem(lines[i]) { Enabled = false });
    }

    // ------------------------------------------------------------------ opening things

    /// <param name="hash">UI panel to open (<see cref="TrayInbox.DevHash"/>, …); null for the start page.</param>
    private void OpenPiUi(string? hash = null)
    {
        if (_settings.PiUiUrl is not { } baseUrl)
        {
            _notify.ShowBalloonTip(5000, "Shadow Assistant", "Arayüz açılamıyor: " + (_settings.PiUiProblem ?? TraySettings.PiUiUnsetText), ToolTipIcon.Warning);
            return;
        }
        OpenUrl(TrayInbox.UiUrl(baseUrl, hash));
    }

    /// <summary>"Shadow'a konuş", from the hotkey and the menu (T41): the first starts to listen, the next one sends.</summary>
    private void Talk(TalkSource source)
    {
        if (_exiting) return;
        // A press while the wake word turn is recorded sends it, like the second press of the key.
        if (_talk.Waking) _wake.Finish();
        else if (_settings.PiUiUrl is { } baseUrl) _talk.Talk(baseUrl, source, TalkEnd.Press);
        else OpenPiUi(); // says why it cannot
    }

    private void OnWoke(WakeSound sound)
    {
        if (_wake.On && _settings.PiUiUrl is { } baseUrl) _talk.Talk(baseUrl, TalkSource.WakeWord, TalkEnd.Silence, sound);
        else _wake.Cancel();
    }

    private void OnWakeModelChanged()
    {
        // Gone: only switched off, there is nothing to load. A running recording ends first (MayListen, Reload).
        if (_wakeModels.Has) _wake.Reload();
        RefreshWake();
    }

    private void ToggleWake()
    {
        _wakeStore.SetEnabled(!_wakeStore.Enabled);
        _log.Info($"wake word switched {(_wakeStore.Enabled ? "on" : "off")}");
        Refresh(force: true);
    }

    private void TogglePauseInCall()
    {
        _wakeStore.SetPauseInCall(!_wakeStore.PauseInCall);
        if (!_wakeStore.PauseInCall) _call.Clear();
        _log.Info($"pause while another program uses the microphone switched {(_wakeStore.PauseInCall ? "on" : "off")}");
        Refresh(force: true);
    }

    /// <summary>The switch, the program that has the microphone now, and the ignored ones.</summary>
    private void FillCallMenu()
    {
        foreach (var old in _callItem.DropDownItems.Cast<ToolStripItem>().ToArray()) old.Dispose(); // also takes it out
        _callItem.DropDownItems.Add(new ToolStripMenuItem("Dinlemeyi duraklat, yanıtları seslendirme", null, (_, _) => TogglePauseInCall()) { Checked = _wakeStore.PauseInCall });
        if (_call.By is { Length: > 0 } by && !_wakeStore.Ignored.Contains(by, StringComparer.OrdinalIgnoreCase)) AddProgram(by, ignored: false);
        foreach (var program in _wakeStore.Ignored) AddProgram(program, ignored: true);

        void AddProgram(string program, bool ignored) => _callItem.DropDownItems.Add(new ToolStripMenuItem(
            $"{program.Replace("&", "&&", StringComparison.Ordinal)} programını yok say", null, (_, _) => _wakeStore.SetIgnored(program, !ignored)) { Checked = ignored });
    }

    /// <summary>
    /// Whether to listen for the wake word now, if the page knows it. Not on a locked session: the window could not be
    /// seen, and anyone in the room could talk to it. The microphone is closed whenever this is off.
    /// </summary>
    private bool WakeWanted => WakePossible && _wakeStore.Enabled && !_gameMode.On && !_pcState.Current.Locked && !_exiting;

    private bool WakePossible => _settings.WakeWord && _settings.PiUiUrl is not null;

    private void RefreshWake()
    {
        var wanted = WakePossible && _wakeStore.Enabled;
        _microphoneUse.On = _wakeStore.PauseInCall;
        _talk.Quiet = _call.By is not null;
        // A command that is being recorded ends first; the service knows of it before the window does.
        _wake.On = WakeWanted && _talk.MayListen && (_call.By is null || _wake.Recording || _talk.Waking);
        _wakeItem.Checked = wanted;
        _wakeItem.Enabled = WakePossible;
        _wakeItem.Text = WakeText.Menu(wanted, _gameMode.On, _talk.WakeUnknown, !_wakeModels.Has, _wake.State, _call.By?.Replace("&", "&&", StringComparison.Ordinal));
        _wakeItem.ToolTipText = _settings.WakeWord ? _settings.PiUiProblem ?? (wanted && !_wakeModels.Has ? WakeText.NoModelHint : "") : $"{TraySettings.WakeWordKey} ile kapatıldı";
    }

    private void OpenDevUi()
    {
        // The development Core's address goes along, so its UI needs no typing (plan 8.5).
        if (_devUi is { } ui) OpenUrl(UiServer.DevUiUrl(ui.Url, _settings.DevCorePort));
    }

    private void OpenUrl(string url)
    {
        try
        {
            // Through explorer.exe, so the browser is not in the tray's (Task
            // Scheduler) job and survives the task ending (see ShellLauncher).
            ShellLauncher.Open(url);
        }
        catch (Exception ex)
        {
            _log.Info("warning: could not open the UI through the shell (" + ex.Message + "); starting the browser from the tray instead");
            Launch(new ProcessStartInfo(url) { UseShellExecute = true });
        }
    }

    private void OpenLogs()
    {
        Directory.CreateDirectory(_settings.LogDir);
        var psi = new ProcessStartInfo("explorer.exe") { UseShellExecute = false };
        psi.ArgumentList.Add(_settings.LogDir);
        Launch(psi);
    }

    private void Launch(ProcessStartInfo psi)
    {
        try
        {
            Process.Start(psi)?.Dispose();
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            _log.Info("warning: could not open " + psi.FileName + ": " + ex.Message);
            _notify.ShowBalloonTip(5000, "Shadow Assistant", "Açılamadı: " + ex.Message, ToolTipIcon.Warning);
        }
    }

    // ------------------------------------------------------------------ docker, game mode

    private async Task RunDocker(string verb)
    {
        await RunDockerExclusive(async () =>
        {
            var what = verb == "up" ? "başlatma" : "durdurma";
            int code;
            try
            {
                code = await Task.Run(async () =>
                {
                    await _gameMode.StopRetriesAsync();
                    return await _docker.RunAsync(verb);
                });
            }
            catch (TimeoutException)
            {
                if (verb == "up") _gameMode.ServicesStartedFromMenu(ok: false);
                _notify.ShowBalloonTip(5000, "Shadow Assistant",
                    $"Konuşma servisleri: {what} zamanında bitmedi ve durduruldu; sonucu bilinmiyor. Docker Desktop'ı kontrol edin.", ToolTipIcon.Warning);
                return;
            }
            var gameModeEnded = verb == "up" ? _gameMode.ServicesStartedFromMenu(ok: code == 0) : null;
            if (verb == "down" && code == 0) _gameMode.ServicesStoppedFromMenu();
            _pcState.Refresh();
            _notify.ShowBalloonTip(5000, "Shadow Assistant",
                code == 0 ? $"Konuşma servisleri: {what} tamam." + (gameModeEnded is null ? "" : " " + gameModeEnded.Message) : $"Konuşma servisleri: {what} başarısız (kod {code}); core.log'a bakın.",
                code == 0 ? ToolTipIcon.Info : ToolTipIcon.Warning);
        });
    }

    private async Task ToggleGameMode()
    {
        await RunDockerExclusive(async () => await SetGameModeAsync(!_gameMode.On));
    }

    /// <summary>Sets game mode, reports it to the service and shows the balloon. On the UI thread, inside <see cref="RunDockerExclusive"/>.</summary>
    private async Task<GameModeResult> SetGameModeAsync(bool on)
    {
        var result = await Task.Run(() => _gameMode.SetAsync(on));
        // tray_state carries game mode (T16.2): report the change at once, not on the next poll.
        _pcState.Refresh();
        _notify.ShowBalloonTip(5000, "Shadow Assistant", result.Message, result.Ok ? ToolTipIcon.Info : ToolTipIcon.Warning);
        return result;
    }

    /// <summary>Game mode's background tries to stop the old containers ended (T97.3). The Core raises its own notice from <c>tray_state</c>.</summary>
    private void OnLeftoverRetriesEnded(bool stopped)
    {
        _pcState.Refresh();
        _notify.ShowBalloonTip(5000, "Shadow Assistant", stopped
            ? "Docker'daki eski konuşma servisleri durduruldu, GPU boşalıyor."
            : "Docker'daki eski konuşma servisleri durdurulamadı; çalışıyorlarsa GPU'yu tutarlar. Docker Desktop'ı kapatın ya da oyun modunu kapatıp yeniden açın (ayrıntı core.log'da).",
            stopped ? ToolTipIcon.Info : ToolTipIcon.Warning);
    }

    /// <summary>
    /// The Core's <c>pc_game_mode_on</c> / <c>_off</c> (T91), called off the UI thread and moved onto it. Null when
    /// another docker command is running or the tray is exiting: nothing is started, nothing is queued.
    /// </summary>
    private Task<GameModeResult?> SetGameModeFromCoreAsync(bool on)
    {
        var done = new TaskCompletionSource<GameModeResult?>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (_disposed) done.TrySetResult(null);
        else Post(async () =>
        {
            GameModeResult? result = null;
            try
            {
                if (_exiting || _dockerBusy) return;
                // Replaced by the real outcome; stays when something unexpected fails (logged by RunDockerExclusive).
                result = new GameModeResult(false, "", Reason: GameModeReasons.DockerFailed);
                await RunDockerExclusive(async () => result = await SetGameModeAsync(on));
            }
            catch (Exception ex)
            {
                _log.Info("error: game mode from the Core: " + ex.Message);
            }
            finally
            {
                done.TrySetResult(result);
            }
        });
        return done.Task;
    }

    /// <summary>
    /// One docker command at a time (compose up/down and game mode share it).
    /// <paramref name="action"/> runs docker through Task.Run (off the UI
    /// thread); its code after that await (balloons) is back on the UI thread.
    /// </summary>
    private async Task RunDockerExclusive(Func<Task> action)
    {
        if (_dockerBusy) return;
        _dockerBusy = true;
        Refresh(force: false);
        try
        {
            await action();
        }
        catch (Exception ex)
        {
            _log.Info("error: " + ex.Message);
        }
        finally
        {
            _dockerBusy = false;
            Refresh(force: true);
        }
    }

    // ------------------------------------------------------------------ exit

    private async Task ExitAsync()
    {
        if (_exiting) return;
        _exiting = true;
        Refresh(force: true);
        _log.Info("exit requested from the tray menu");
        _ = _gameMode.DisposeAsync().AsTask(); // Dispose waits for it
        // Development switch: off to the service (bounded), then the development Core and UI stop.
        using (var cts = new CancellationTokenSource(ExitSendWait))
            await ApplyAsync(_dev.Exit(), cts.Token);
        await Task.Run(() => _supervisor.StopAsync(StopGrace));
        try
        {
            await _devStopping;
        }
        catch (Exception ex)
        {
            _log.Info("error: " + ex.Message);
        }
        ExitThread();
    }

    /// <summary>
    /// SessionEnded, not SessionEnding: SessionEnding is only the query, and a
    /// sign-out cancelled after it (by the user or another app) must leave the
    /// development Core running and the menu usable. SessionEnded is raised only
    /// when the session really ends (WM_ENDSESSION with TRUE); Windows waits for it.
    /// The service ends the development switch on its own when the session ends (docs/13 §2.3).
    /// </summary>
    private void OnSessionEnded(object? sender, SessionEndedEventArgs e)
    {
        // Best effort: let the development Core flush its logs before Windows ends the session.
        _log.Info("session ending; stopping the development Core (if running)");
        _exiting = true;
        _ = _gameMode.DisposeAsync().AsTask();
        try
        {
            _supervisor.StopAsync(SessionEndGrace, SessionEndBudget).Wait(SessionEndWait);
        }
        catch (AggregateException) { }
    }

    protected override void ExitThreadCore()
    {
        if (!_exiting)
        {
            _exiting = true;
            try { _supervisor.StopAsync(SessionEndGrace, SessionEndBudget).Wait(SessionEndWait); }
            catch (AggregateException) { }
        }
        _log.Info("tray exiting");
        base.ExitThreadCore();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _disposed = true;
            SystemEvents.SessionEnded -= OnSessionEnded;
            _vaultPullStop.Cancel();
            _timer.Dispose();
            _talkHotkey?.Dispose();
            _talk.Dispose();
            _wake.Dispose();
            _microphoneUse.Dispose();
            _otherSounds.Dispose();
            _notify.Visible = false;
            _notify.Dispose();
            _menu.Dispose();
            _icons.Dispose();
            WaitQuietly(_gameMode.DisposeAsync().AsTask(), "game mode retry");
            // The pipe first (no more events or requests), then what hangs on it.
            WaitQuietly(_pipe.DisposeAsync().AsTask(), "agent pipe");
            WaitQuietly(_mirror.DisposeAsync().AsTask(), "mirror");
            WaitQuietly(_vaultPull, "vault pull");
            _dispatcher.Dispose();
            _reporter.Dispose();
            _pcState.Dispose();
            _desktop.Dispose();
            // A development stop still under way (exit through sign-out, not Çıkış): bounded; the
            // supervisor and launcher dispose below kill whatever is left.
            WaitQuietly(_devStopping, "development stop");
            var ui = Interlocked.Exchange(ref _devUi, null);
            if (ui is not null) WaitQuietly(Task.Run(() => ui.DisposeAsync().AsTask()), "development UI");
            // No start after this (e.g. from a restart still in progress); then
            // closing the job kills a Core that is somehow still running.
            _supervisor.Dispose();
            _launcher?.Dispose();
            _probe.Dispose();
            _log.Dispose();
        }
        base.Dispose(disposing);
    }

    private void WaitQuietly(Task task, string what)
    {
        try
        {
            if (!task.Wait(DisposeWait)) _log.Info($"warning: {what} did not stop within {DisposeWait.TotalSeconds:0} s");
        }
        catch (AggregateException ex)
        {
            _log.Info($"warning: {what} stop failed: {ex.InnerException?.Message}");
        }
    }

    /// <summary>
    /// Menu text of the speech services. Run by the service they have no start and stop here: it starts them itself,
    /// and game mode closes them.
    /// </summary>
    internal static string SpeechMenuText(bool serviceRunsThem) => serviceRunsThem
        ? "Konuşma servisleri (Shadow servisi çalıştırıyor)"
        : "Konuşma servisleri (Docker)";

    /// <summary>Menu text for the game mode item: the action a click performs.</summary>
    internal static string GameModeMenuText(bool on) => on
        ? "Oyun modunu kapat (konuşma servisleri yeniden başlar)"
        : "Oyun modunu aç (konuşma servisleri durur, GPU boşalır)";

    /// <summary>Used when settings are incomplete: StartProblems already reports why.</summary>
    private sealed class MissingLauncher : ICoreLauncher
    {
        public ICoreProcess Start(Action<string> output) => throw new InvalidOperationException("Core yapılandırması eksik");
        public string Describe() => "(not configured)";
    }
}
