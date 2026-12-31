using System.Text.Json;

namespace ShadowTray;

/// <summary>What started a talk; for the log.</summary>
public enum TalkSource
{
    Hotkey,
    Menu,
    WakeWord,
}

/// <summary>How the recording ends.</summary>
public enum TalkEnd
{
    /// <summary>The next press sends it. The page records.</summary>
    Press,

    /// <summary>
    /// A silence ends it (T42). The tray records (<see cref="WakeListener"/>), because the command follows the wake word in
    /// the same breath, and hands it over with <see cref="MiniTalk.WakeEnded"/>.
    /// </summary>
    Silence,
}

/// <summary>How the page wants its window (ui/src/mini/trayHost.ts <c>MiniView</c>).</summary>
public enum MiniView
{
    Hidden,
    /// <summary>One line: listening, thinking.</summary>
    Bubble,
    /// <summary>An answer, a confirmation card or a message.</summary>
    Panel,
    /// <summary>The connection form; the only view whose window takes the keyboard.</summary>
    Setup,
}

/// <summary>The window with the page in it. All members and events on the UI thread.</summary>
public interface IMiniWindow : IDisposable
{
    /// <summary>A web message (JSON) of the Pi's page.</summary>
    event Action<string>? Message;

    /// <summary>The window cannot go on: the text for the user. Raised at most once.</summary>
    event Action<string>? Failed;

    /// <param name="height">In CSS pixels.</param>
    void ShowView(MiniView view, int height);

    /// <summary>One line of the tray's own while the page loads.</summary>
    void ShowOpening();

    void HideView();

    /// <summary>The window is on screen and the pointer is over it.</summary>
    bool PointerOver { get; }

    void Post(string json);
}

/// <summary>
/// "Shadow'a konuş" (T41.2, docs/13 §3.3): the Pi's UI in a small window of the tray. <see cref="Talk"/> is the one way
/// in for every source. The page records, sends and decides what is shown; the tray opens, places and closes the
/// window, and holds no token. Only the recording of a wake word turn comes from the tray. UI thread only.
/// </summary>
public sealed class MiniTalk : IDisposable
{
    public const string GameModeText = "Oyun modu açık, konuşma servisleri kapalı. Shadow'a konuşmak için önce oyun modunu kapatın.";
    public const string WakeUnknownText = "Pi'deki arayüz \"Hey Shadow\"u tanımıyor (Pi'yi güncelleyin). Bu düzelene kadar dinlenmiyor.";
    public const string NoKeyText = "\"Hey Shadow\" duyuldu ama mini pencere bağlı değil. Kısayola ya da menüden \"Shadow'a konuş\"a bir kez basıp cihaz anahtarını girin.";
    public const string FalseWakeFailedText = "Yanlış uyanma kaydedilemedi, loga bakın.";
    public const string NoAnswerText = "Mini pencere açılamadı: Pi'deki arayüz yanıt vermedi ya da mini pencereyi tanımıyor (Pi'yi güncelleyin).";

    /// <summary>A window not used this long is closed, to give its memory back.</summary>
    public static readonly TimeSpan UnusedFor = TimeSpan.FromMinutes(10);
    /// <summary>How long the page may take to load and report.</summary>
    public static readonly TimeSpan OpenWait = TimeSpan.FromSeconds(20);
    /// <summary>How long the page, once up, may take to answer the talk that waited for it.</summary>
    public static readonly TimeSpan AnswerWait = TimeSpan.FromSeconds(5);

    /// <summary>
    /// The waits of <see cref="LoadProfile"/>: the first when signing in no longer keeps the PC busy, the last one again
    /// and again.
    /// </summary>
    public static readonly IReadOnlyList<TimeSpan> ProfileWaits =
        [TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(5), TimeSpan.FromMinutes(30), TimeSpan.FromHours(4)];

    private readonly Func<Uri, IMiniWindow> _create;
    private readonly Func<bool> _gameMode;
    private readonly Func<Action, IDisposable?> _holdEsc;
    private readonly Action _openUi;
    private readonly Action<string> _balloon;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly Action _dropWake;

    private IMiniWindow? _window;
    private IDisposable? _esc;
    /// <summary>The page has reported (<see cref="OnMessage"/>), so it hears what is posted.</summary>
    private bool _ready;
    /// <summary>The end mode of a talk that waits for the page.</summary>
    private TalkEnd? _wanted;
    /// <summary>That talk was posted and the page has not shown it yet; "opening" is still on screen.</summary>
    private bool _answerDue;
    private MiniView _view;
    /// <summary>From the press until the page has sent it: its microphone may be open.</summary>
    private bool _listening;
    /// <summary>Game mode has already asked the page to end the recording.</summary>
    private bool _cancelled;
    /// <summary>What the page was last told about the pointer.</summary>
    private bool _pointerOver;
    /// <summary>When the wait for the page began, or since when nothing is shown.</summary>
    private long _since;
    /// <summary>The tray records a wake word turn.</summary>
    private bool _waking;
    /// <summary>The last talk was started by the wake word.</summary>
    private bool _wakeTurn;
    /// <summary>The page was told of that turn and has not shown it yet.</summary>
    private bool _wakeDue;
    /// <summary>That turn's recording, ready before the page was.</summary>
    private byte[]? _wakeAudio;
    /// <summary>The page says that it records, or speaks and is not to be listened over (<see cref="MiniMessage.WakeBusy"/>).</summary>
    private bool _busy;
    /// <summary>The page says that Shadow speaks and is to be listened over.</summary>
    private bool _speaking;
    /// <summary>The window was only opened for the personal head and shows nothing (<see cref="Preload"/>).</summary>
    private bool _preload, _preloadDone;
    /// <summary>What the page wanted to show meanwhile.</summary>
    private MiniMessage.View? _held;
    /// <summary>The page in the window has said something about the wake word.</summary>
    private bool _knowsWake;
    /// <summary>The user was told that a wake word led nowhere: no balloon for every one, until one is shown.</summary>
    private bool _wakeFailed;
    /// <summary>The last wake word turn held more than the phrase.</summary>
    private bool _wakeSaid;
    /// <summary>What to tell the user if the running recording turns out to hold something.</summary>
    private string? _wakeProblem;
    /// <summary>The page has sent the personal head (or that there is none).</summary>
    private bool _profileSeen;
    /// <summary>The page was asked for the file of the Core's model.</summary>
    private bool _modelDue;
    /// <summary>Since when, and after how many tries, <see cref="LoadProfile"/> waits.</summary>
    private long _profileSince;
    private int _profileTries;
    /// <summary>The Core may have another model than the page last said (<see cref="LookAgain"/>).</summary>
    private bool _lookDue;
    /// <summary>The page says that its recording gets neither audio nor an error.</summary>
    private bool _microphoneWaiting;
    private bool _quiet;
    private (bool Busy, bool Speaking) _was;
    private bool _wasListening;
    /// <summary>What woke it last, until the window hides, the user talks by other means or it is reported (<see cref="KeepFalseWake"/>).</summary>
    private WakeSound? _sound;

    /// <summary><see cref="Busy"/> or <see cref="Speaking"/> changed.</summary>
    public event Action? BusyChanged;

    /// <summary><see cref="Listening"/> changed.</summary>
    public event Action? ListeningChanged;

    /// <summary>The personal head of the page; null: none.</summary>
    public event Action<WakeHead?>? WakeProfile;

    /// <summary>Takes the Core's "Hey Shadow" model; null: nobody wants it.</summary>
    public IWakeModels? Models { get; init; }

    /// <summary>
    /// Keeps the sound of a wake the user calls wrong ("Yanlış uyandı" in the page); false: it could not. Null: the page is
    /// not told that it may offer that.
    /// </summary>
    public Func<WakeSound, bool>? KeepFalseWake { get; init; }

    /// <summary>
    /// The user is talking or being talked to: nobody listens for the wake word. While Shadow speaks the page may ask for it
    /// all the same, then this is false.
    /// </summary>
    public bool Busy => _busy || _listening || _waking || _wanted is not null || _answerDue;

    /// <summary>Shadow speaks and the wake word is listened for all the same (<see cref="WakeListener.Speaking"/>).</summary>
    public bool Speaking => _speaking;

    /// <summary>
    /// Another program has the microphone (T105): the page shows its answers and does not speak them. An older page ignores
    /// it.
    /// </summary>
    public bool Quiet
    {
        get => _quiet;
        set
        {
            if (_quiet == value) return;
            _quiet = value;
            PostQuiet();
        }
    }

    /// <summary>The user is being recorded, by the tray or by the page.</summary>
    public bool Listening => _waking || _listening;

    /// <summary>The page's own recording wants audio, and no error says why it gets none. Never with an older page.</summary>
    public bool WaitingForAudio => _microphoneWaiting && _listening;

    /// <summary>How often the page has said that its recording gets audio; only that it changes matters.</summary>
    public long Heard { get; private set; }

    /// <summary>The page did not answer the wake word: the Pi's UI is older than it. Until a page shows that it knows it.</summary>
    public bool WakeUnknown { get; private set; }

    /// <summary>
    /// The page knows the wake word and there is a model. A recording that already runs ends first: it decides whether the
    /// user is told, and a model that was replaced meanwhile must not cut it.
    /// </summary>
    public bool MayListen => _waking || (!WakeUnknown && Models?.Has != false);

    /// <param name="create">Makes the window for the Pi's UI address; it starts loading at once.</param>
    /// <param name="holdEsc">Registers the global Esc key; null when Windows refuses it.</param>
    /// <param name="openUi">Opens the full UI ("Büyüt").</param>
    /// <param name="dropWake">Ends the tray's recording of a wake word turn; <see cref="WakeEnded"/> is not expected any more.</param>
    public MiniTalk(Func<Uri, IMiniWindow> create, Func<bool> gameMode, Func<Action, IDisposable?> holdEsc, Action openUi, Action<string> balloon,
        Action<string> log, Action dropWake, TimeProvider? time = null)
    {
        _create = create ?? throw new ArgumentNullException(nameof(create));
        _gameMode = gameMode ?? throw new ArgumentNullException(nameof(gameMode));
        _holdEsc = holdEsc ?? throw new ArgumentNullException(nameof(holdEsc));
        _openUi = openUi ?? throw new ArgumentNullException(nameof(openUi));
        _balloon = balloon ?? throw new ArgumentNullException(nameof(balloon));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _dropWake = dropWake ?? throw new ArgumentNullException(nameof(dropWake));
        _time = time ?? TimeProvider.System;
        _profileSince = _time.GetTimestamp();
    }

    /// <summary>
    /// Starts to listen; with <see cref="TalkEnd.Press"/> the next call sends. Before the page is up, a second call
    /// takes the first one back. While the tray records (<see cref="Waking"/>) a press belongs to that recording.
    /// </summary>
    /// <param name="sound">With <see cref="TalkEnd.Silence"/>: what woke it.</param>
    public void Talk(Uri uiBase, TalkSource source, TalkEnd end, WakeSound? sound = null)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        _log($"talk: {source}");
        Start(uiBase, end, sound);
        Notify();
    }

    private void Start(Uri uiBase, TalkEnd end, WakeSound? sound)
    {
        var wake = end == TalkEnd.Silence;
        if (_gameMode())
        {
            if (wake) _dropWake();
            else _balloon(GameModeText);
            return;
        }
        // Raced with a press, or there is no connection to send it over.
        if (wake && (Busy || _view == MiniView.Setup))
        {
            _dropWake();
            return;
        }
        _wakeTurn = wake;
        _wakeSaid = false;
        _wakeProblem = null;
        if (_preload)
        {
            _preload = false;
            if (_held is { } held) Apply(held);
            if (wake && _view == MiniView.Setup)
            {
                _dropWake();
                return;
            }
        }
        _sound = wake ? sound : null;
        if (_window is not null && _ready)
        {
            if (_answerDue) TakeBack();
            else
            {
                _waking = wake;
                PostTalk(end);
                if (wake) HoldEsc(true);
            }
            return;
        }
        if (_window is null) OpenWindow(uiBase);
        else if (_wanted is not null)
        {
            TakeBack();
            return;
        }
        _waking = wake;
        _wanted = end;
        _since = _time.GetTimestamp();
        HoldEsc(true);
        _window!.ShowOpening();
    }

    /// <summary>The tray records a wake word turn now.</summary>
    public bool Waking => _waking;

    /// <summary>The recording of the wake word turn: a WAV file, or null when nothing was said.</summary>
    public void WakeEnded(byte[]? wav)
    {
        if (!_waking) return;
        _waking = false;
        _wakeSaid = wav is not null;
        if (_wakeProblem is { } problem)
        {
            _wakeProblem = null;
            TellWake(problem);
        }
        else if (wav is null) CancelTalk();
        else if (_ready) PostAudio(wav);
        else _wakeAudio = wav;
        Notify();
    }

    /// <summary>
    /// To be called about once a second while the wake word is wanted. Loads the page without showing it, so that the
    /// model and the personal head arrive before the user opens the window, and to see whether a page that was too old has
    /// been updated. Closed as soon as they came, or when they do not come; then, and while the Core has no model, tried
    /// again after <see cref="ProfileWaits"/>.
    /// </summary>
    public void LoadProfile(Uri uiBase)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        if ((_profileSeen && !_lookDue && !WakeUnknown && Models?.Has != false) || _window is not null || _waking || _gameMode()
            || _time.GetElapsedTime(_profileSince) < ProfileWaits[Math.Min(_profileTries, ProfileWaits.Count - 1)]) return;
        _profileTries++;
        _profileSince = _time.GetTimestamp();
        OpenWindow(uiBase);
        _preload = true;
        _preloadDone = false;
        _held = null;
        _since = _time.GetTimestamp();
    }

    /// <summary>
    /// The Core was away and is back, perhaps with another model or none: <see cref="LoadProfile"/> loads the page once more,
    /// at the earliest 5 minutes after the last time. An open page says it by itself.
    /// </summary>
    public void LookAgain()
    {
        _lookDue = true;
        _profileTries = Math.Min(_profileTries, 1);
    }

    private void OpenWindow(Uri uiBase)
    {
        _window = _create(uiBase);
        _window.Message += OnMessage;
        _window.Failed += Fail;
    }

    /// <summary>
    /// About once a second: closes a window that is not used, not allowed (game mode) or never came up, and tells the page
    /// where the pointer is.
    /// </summary>
    public void Tick()
    {
        if (_window is null) return;
        var waited = _time.GetElapsedTime(_since);
        if (_preload)
        {
            // Not from inside the page's message: the window goes with the call.
            var done = _preloadDone && !_modelDue;
            if (done || waited >= OpenWait || _gameMode()) Close(done ? "loaded for the wake word" : "no wake word profile");
            return;
        }
        if (_wakeDue && waited >= AnswerWait) FailWake();
        else if ((!_ready && waited >= OpenWait) || (_answerDue && waited >= AnswerWait)) Fail(NoAnswerText);
        else if (_gameMode()) EndForGameMode();
        else if (_ready && !_answerDue && _view == MiniView.Hidden && waited >= UnusedFor) Close("not used");
        if (_window is null || _view == MiniView.Hidden || _window.PointerOver == _pointerOver) return;
        _pointerOver = !_pointerOver;
        _window.Post(JsonSerializer.Serialize(new { type = "pointer", over = _pointerOver }));
    }

    /// <summary>
    /// An answer or a card on screen may end first ("oyun modunu aç" is answered here); the page then hides it. A recording
    /// may not: no press reaches the page any more to stop it. The page drops it and keeps the card, else the window goes.
    /// </summary>
    private void EndForGameMode()
    {
        if (_view != MiniView.Panel || (_listening && _cancelled)) Close("game mode");
        else if (_listening)
        {
            _cancelled = true;
            DropWake();
            PostCancel();
        }
    }

    private void OnMessage(string json)
    {
        switch (MiniMessage.Parse(json))
        {
            case MiniMessage.Open:
                _openUi();
                break;
            case MiniMessage.WakeModel m:
                WakeUnknown = false;
                _knowsWake = true;
                _modelDue = Models?.Offer(m.Info) == true;
                if (_modelDue) _window?.Post("""{"type":"wakeModel","state":"send"}""");
                break;
            case MiniMessage.WakeModelFile m:
                _modelDue = false;
                Models?.Store(m.Onnx);
                break;
            case MiniMessage.WakeProfile m:
                WakeUnknown = false;
                _knowsWake = true;
                _preloadDone = _profileSeen = true;
                _lookDue = false;
                WakeProfile?.Invoke(m.Head);
                break;
            case MiniMessage.WakeBusy m:
                WakeUnknown = false;
                _knowsWake = true;
                _busy = m.Busy && !m.Speaking;
                _speaking = m.Speaking;
                // Every page says this when it is loaded, also again, and then knows nothing of a call yet.
                if (_quiet) PostQuiet();
                break;
            case MiniMessage.FalseWake:
                OnFalseWake();
                break;
            case MiniMessage.Microphone m:
                _microphoneWaiting = m.State == PageMicrophone.Waiting;
                if (m.State == PageMicrophone.Audio) Heard++;
                break;
            case MiniMessage.View m when _preload:
                // Nothing the user asked for: a connection form or a card waits for the next talk.
                _ready = true;
                _held = m;
                break;
            case MiniMessage.View m:
                if (!_ready)
                {
                    _ready = true;
                    _view = MiniView.Hidden;
                    _since = _time.GetTimestamp();
                    if (_wanted is { } end)
                    {
                        _wanted = null;
                        // The page answers with the view of this talk: until then "opening" stays.
                        PostTalk(end);
                        if (_wakeAudio is { } wav)
                        {
                            _wakeAudio = null;
                            PostAudio(wav);
                        }
                        if (m.Kind == MiniView.Hidden)
                        {
                            _answerDue = true;
                            return;
                        }
                    }
                }
                Apply(m);
                break;
            default:
                _log("warning: talk: unknown message of the page ignored");
                break;
        }
        Notify();
    }

    /// <summary>The page stops what the wake started and hides itself; only the recording is the tray's.</summary>
    private void OnFalseWake()
    {
        // Clicked twice, or the window is hidden already.
        if (_sound is not { } sound) return;
        _sound = null;
        _wakeSaid = false;
        DropWake();
        if (KeepFalseWake?.Invoke(sound) == false) _balloon(FalseWakeFailedText);
    }

    private void Apply(MiniMessage.View m)
    {
        _answerDue = false;
        _listening = m.Listening;
        // Closed in the page, or it has no connection yet: nobody takes the recording.
        if (m.Kind == MiniView.Setup || (m.Kind == MiniView.Hidden && !_wakeDue)) DropWake();
        if (m.Kind != MiniView.Hidden) _wakeDue = _wakeFailed = false;
        if (!m.Listening) _cancelled = false;
        if (m.Kind == MiniView.Hidden)
        {
            _pointerOver = false; // so does the page
            if (!_wakeDue) _sound = null; // else it was sent before the page heard of the wake
            if (_view != MiniView.Hidden) _since = _time.GetTimestamp();
            _window?.HideView();
        }
        else _window?.ShowView(m.Kind, m.Height);
        _view = m.Kind;
        HoldEsc(m.Listening || _waking);
    }

    private void PostTalk(TalkEnd end)
    {
        _wakeDue = _wakeTurn = end == TalkEnd.Silence;
        if (_wakeDue) _since = _time.GetTimestamp();
        _window?.Post(!_wakeTurn ? """{"type":"talk","end":"press"}"""
            : _sound is not null && KeepFalseWake is not null ? """{"type":"wake","state":"listening","report":true}"""
            : """{"type":"wake","state":"listening"}""");
    }

    private void PostAudio(byte[] wav) =>
        _window?.Post(JsonSerializer.Serialize(new { type = "wake", state = "audio", mime = "audio/wav", data = Convert.ToBase64String(wav) }));

    private void PostQuiet() => _window?.Post(JsonSerializer.Serialize(new { type = "quiet", on = _quiet }));

    /// <summary>Stops the tray's recording of a wake word turn.</summary>
    private void DropWake()
    {
        if (!_waking) return;
        _waking = false;
        _wakeProblem = null;
        _dropWake();
    }

    private void PostCancel()
    {
        _wakeDue = _wakeSaid = false;
        _window?.Post(_wakeTurn ? """{"type":"wake","state":"cancel"}""" : """{"type":"cancel"}""");
    }

    /// <summary>Esc belongs to the other programs except while the user is talking.</summary>
    private void HoldEsc(bool hold)
    {
        if (hold) _esc ??= _holdEsc(OnEsc);
        else
        {
            _esc?.Dispose();
            _esc = null;
        }
    }

    private void OnEsc()
    {
        DropWake();
        CancelTalk();
        Notify();
    }

    private void CancelTalk()
    {
        if (!_ready || _answerDue) TakeBack();
        else
        {
            var shown = !_wakeDue;
            PostCancel();
            // The page's next view gives Esc back; without one it would stay taken.
            if (!shown) HoldEsc(false);
        }
    }

    /// <summary>The talk is taken back before the page shows it. The page goes on loading, for the next press.</summary>
    private void TakeBack()
    {
        if (_answerDue) PostCancel();
        _answerDue = false;
        _wanted = null;
        _wakeAudio = null;
        _sound = null;
        _wakeSaid = false;
        HoldEsc(false);
        _window?.HideView();
    }

    private void Fail(string text)
    {
        // Started by the wake word and not shown yet: the user may not even have meant it.
        var quiet = _preload;
        var wake = !quiet && _wakeTurn && _view == MiniView.Hidden;
        Close("failed", keepWake: wake);
        if (wake) TellWake(text);
        else if (!quiet) _balloon(text);
    }

    /// <summary>
    /// A wake word turn that led nowhere. Only when something was said after it, which may still be going on, and only
    /// once: a false alarm stays silent.
    /// </summary>
    private void TellWake(string text)
    {
        if (_waking) _wakeProblem = text;
        else if (_wakeSaid && !_wakeFailed)
        {
            _wakeFailed = true;
            _balloon(text);
        }
    }

    /// <summary>
    /// The page is up and does not show the wake word turn: it is older than the wake word, or it has no device key (it asks
    /// for one only after a press).
    /// </summary>
    private void FailWake()
    {
        WakeUnknown = !_knowsWake;
        _log(WakeUnknown ? "warning: talk: the page does not know the wake word (the Pi's UI is older)" : "talk: the page is not connected; wake word dropped");
        if (WakeUnknown)
        {
            // Looked at again soon, then less often.
            _profileSince = _time.GetTimestamp();
            _profileTries = 1;
        }
        // A card on screen stays.
        if (_view == MiniView.Hidden) Close("no answer", keepWake: true);
        else
        {
            _wakeDue = false;
            HoldEsc(_listening);
        }
        TellWake(WakeUnknown ? WakeUnknownText : NoKeyText);
        Notify();
    }

    private void Notify()
    {
        if (_wasListening != Listening)
        {
            _wasListening = Listening;
            ListeningChanged?.Invoke();
        }
        if (_was == (Busy, Speaking)) return;
        _was = (Busy, Speaking);
        BusyChanged?.Invoke();
    }

    private void Close(string why, bool keepWake = false)
    {
        if (_window is null) return;
        _log($"talk: window closed ({why})");
        CloseWindow(keepWake);
    }

    public void Dispose() => CloseWindow(keepWake: false);

    /// <param name="keepWake">The tray goes on recording, to know whether something was said (<see cref="TellWake"/>).</param>
    private void CloseWindow(bool keepWake)
    {
        HoldEsc(false);
        var window = _window;
        _window = null;
        _ready = false;
        _wanted = null;
        _wakeAudio = null;
        _sound = null;
        _held = null;
        _answerDue = _listening = _cancelled = _pointerOver = _busy = _speaking = _preload = _wakeDue = _knowsWake = _modelDue = _microphoneWaiting = false;
        _wakeTurn = keepWake && _waking;
        if (!keepWake) DropWake();
        _view = MiniView.Hidden;
        window?.Dispose();
        Notify();
    }
}

/// <summary>The page's own recording (ui/src/platform/web.ts <c>MicrophoneState</c>).</summary>
public enum PageMicrophone
{
    /// <summary>None, or it failed.</summary>
    Off,
    /// <summary>Neither audio nor an error.</summary>
    Waiting,
    Audio,
}

/// <summary>A message of the page (ui/src/mini/trayHost.ts <c>HostMessage</c>).</summary>
public abstract record MiniMessage
{
    public sealed record View(MiniView Kind, int Height, bool Listening) : MiniMessage;

    public sealed record Open : MiniMessage;

    /// <summary>The personal head of the wake word; null: there is none.</summary>
    public sealed record WakeProfile(WakeHead? Head) : MiniMessage;

    /// <summary>The model on the Core; null: none.</summary>
    public sealed record WakeModel(WakeModelInfo? Info) : MiniMessage;

    /// <summary>The network of that model, not checked yet.</summary>
    public sealed record WakeModelFile(byte[] Onnx) : MiniMessage;

    /// <summary>
    /// The page records or Shadow speaks. <paramref name="Speaking"/>: only that, and the user may cut in with the wake word.
    /// An older page never says it.
    /// </summary>
    public sealed record WakeBusy(bool Busy, bool Speaking) : MiniMessage;

    /// <summary>"Yanlış uyandı": the last wake was none.</summary>
    public sealed record FalseWake : MiniMessage;

    /// <summary>An older page never says it.</summary>
    public sealed record Microphone(PageMicrophone State) : MiniMessage;

    /// <summary>Null for anything else.</summary>
    public static MiniMessage? Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            return Text(root, "type") switch
            {
                "open" => new Open(),
                "falseWake" => new FalseWake(),
                "microphone" => Text(root, "state") switch
                {
                    "waiting" => new Microphone(PageMicrophone.Waiting),
                    "audio" => new Microphone(PageMicrophone.Audio),
                    "off" => new Microphone(PageMicrophone.Off),
                    _ => null,
                },
                "wakeBusy" when root.TryGetProperty("busy", out var b) && b.ValueKind is JsonValueKind.True or JsonValueKind.False 
                    => new WakeBusy(b.GetBoolean(), root.TryGetProperty("speaking", out var s) && s.ValueKind == JsonValueKind.True),
                "wakeModel" when root.TryGetProperty("model", out var model) =>
                    model.ValueKind == JsonValueKind.Null ? new WakeModel(null) : WakeModelInfo.Parse(model) is { } info ? new WakeModel(info) : null,
                "wakeModelFile" when root.TryGetProperty("onnx", out var o) && o.ValueKind == JsonValueKind.String
                                     && o.TryGetBytesFromBase64(out var onnx) && onnx.Length is > 0 and <= WakeModelFiles.MaxOnnxBytes
                    => new WakeModelFile(onnx),
                "wakeProfile" when root.TryGetProperty("head", out var head) =>
                    head.ValueKind == JsonValueKind.Null ? new WakeProfile(null) : WakeHead.Parse(head) is { } own ? new WakeProfile(own) : null,
                "view" when ViewOf(Text(root, "view")) is { } kind
                            && root.TryGetProperty("height", out var h) && h.ValueKind == JsonValueKind.Number && h.TryGetInt32(out var height)
                            && root.TryGetProperty("listening", out var l) && l.ValueKind is JsonValueKind.True or JsonValueKind.False
                    => new View(kind, height, l.GetBoolean()),
                _ => null,
            };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string? Text(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static MiniView? ViewOf(string? view) => view switch
    {
        "hidden" => MiniView.Hidden,
        "bubble" => MiniView.Bubble,
        "panel" => MiniView.Panel,
        "setup" => MiniView.Setup,
        _ => null,
    };
}

/// <summary>Which addresses the mini window may show, ask the microphone for and hand to the browser.</summary>
public static class MiniOrigin
{
    /// <summary>The page's address: the Pi's UI with <c>?mini</c>.</summary>
    public static Uri PageUrl(Uri uiBase)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        return new UriBuilder(uiBase) { Query = "mini" }.Uri;
    }

    /// <summary>Same scheme, host and port as the configured UI.</summary>
    public static bool IsOwn(Uri uiBase, string? address)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        return Uri.TryCreate(address, UriKind.Absolute, out var uri)
               && uri.Scheme == uiBase.Scheme && uri.Port == uiBase.Port && string.IsNullOrEmpty(uri.UserInfo)
               && string.Equals(uri.IdnHost, uiBase.IdnHost, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>A link the user clicked that belongs in the browser: a web address, nothing else (no file or program).</summary>
    public static bool OpensInBrowser(string? address, bool byUser) =>
        byUser && Uri.TryCreate(address, UriKind.Absolute, out var uri) && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp);
}

/// <summary>Where the mini window goes: bottom right of the main monitor, above the taskbar.</summary>
public static class MiniPlacement
{
    private const int Margin = 12, MinHeight = 40;

    /// <summary>CSS pixels; as in ui/src/mini/mini.css.</summary>
    public static int Width(MiniView view) => view switch
    {
        MiniView.Panel => 380,
        MiniView.Setup => 440,
        _ => 220,
    };

    /// <param name="workArea">The main monitor without its taskbar, in screen pixels.</param>
    /// <param name="dpi">That monitor's DPI; 96 = 100 %.</param>
    public static Rectangle Bounds(Rectangle workArea, int dpi, MiniView view, int height)
    {
        int Px(int css) => (int)Math.Ceiling(css * dpi / 96.0);
        var margin = Px(Margin);
        var w = Math.Min(Px(Width(view)), workArea.Width - 2 * margin);
        var h = Math.Min(Px(Math.Clamp(height, MinHeight, 2000)), workArea.Height - 2 * margin);
        return new Rectangle(workArea.Right - margin - w, workArea.Bottom - margin - h, w, h);
    }
}
