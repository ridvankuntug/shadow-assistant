using System.Text.Json;

namespace ShadowTray;

/// <summary>What started a talk; for the log. The wake word (T42) will be a third one.</summary>
public enum TalkSource
{
    Hotkey,
    Menu,
}

/// <summary>
/// How the recording ends. The wake word (T42) adds an end by silence here, in <see cref="MiniTalk"/>'s message and in
/// the page (ui/src/mini/trayHost.ts, which starts nothing for an end it does not know).
/// </summary>
public enum TalkEnd
{
    /// <summary>The next press sends it.</summary>
    Press,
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
/// window, and holds no token and no audio. UI thread only.
/// </summary>
public sealed class MiniTalk : IDisposable
{
    public const string GameModeText = "Oyun modu açık, konuşma servisleri kapalı. Shadow'a konuşmak için önce oyun modunu kapatın.";
    public const string NoAnswerText = "Mini pencere açılamadı: Pi'deki arayüz yanıt vermedi ya da mini pencereyi tanımıyor (Pi'yi güncelleyin).";

    /// <summary>A window not used this long is closed, to give its memory back.</summary>
    public static readonly TimeSpan UnusedFor = TimeSpan.FromMinutes(10);
    /// <summary>How long the page may take to load and report.</summary>
    public static readonly TimeSpan OpenWait = TimeSpan.FromSeconds(20);
    /// <summary>How long the page, once up, may take to answer the talk that waited for it.</summary>
    public static readonly TimeSpan AnswerWait = TimeSpan.FromSeconds(5);

    private readonly Func<Uri, IMiniWindow> _create;
    private readonly Func<bool> _gameMode;
    private readonly Func<Action, IDisposable?> _holdEsc;
    private readonly Action _openUi;
    private readonly Action<string> _balloon;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;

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

    /// <param name="create">Makes the window for the Pi's UI address; it starts loading at once.</param>
    /// <param name="holdEsc">Registers the global Esc key; null when Windows refuses it.</param>
    /// <param name="openUi">Opens the full UI ("Büyüt").</param>
    public MiniTalk(Func<Uri, IMiniWindow> create, Func<bool> gameMode, Func<Action, IDisposable?> holdEsc, Action openUi, Action<string> balloon,
        Action<string> log, TimeProvider? time = null)
    {
        _create = create ?? throw new ArgumentNullException(nameof(create));
        _gameMode = gameMode ?? throw new ArgumentNullException(nameof(gameMode));
        _holdEsc = holdEsc ?? throw new ArgumentNullException(nameof(holdEsc));
        _openUi = openUi ?? throw new ArgumentNullException(nameof(openUi));
        _balloon = balloon ?? throw new ArgumentNullException(nameof(balloon));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
    }

    /// <summary>
    /// Starts to listen; with <see cref="TalkEnd.Press"/> the next call sends. Before the page is up, a second call
    /// takes the first one back.
    /// </summary>
    public void Talk(Uri uiBase, TalkSource source, TalkEnd end)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        _log($"talk: {source}");
        if (_gameMode())
        {
            _balloon(GameModeText);
            return;
        }
        if (_window is not null && _ready)
        {
            if (_answerDue) TakeBack();
            else PostTalk(end);
            return;
        }
        if (_window is null)
        {
            _window = _create(uiBase);
            _window.Message += OnMessage;
            _window.Failed += Fail;
            _since = _time.GetTimestamp();
        }
        else if (_wanted is not null)
        {
            TakeBack();
            return;
        }
        _wanted = end;
        HoldEsc(true);
        _window.ShowOpening();
    }

    /// <summary>
    /// About once a second: closes a window that is not used, not allowed (game mode) or never came up, and tells the page
    /// where the pointer is.
    /// </summary>
    public void Tick()
    {
        if (_window is null) return;
        var waited = _time.GetElapsedTime(_since);
        if ((!_ready && waited >= OpenWait) || (_answerDue && waited >= AnswerWait)) Fail(NoAnswerText);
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
    }

    private void Apply(MiniMessage.View m)
    {
        _answerDue = false;
        _listening = m.Listening;
        if (!m.Listening) _cancelled = false;
        if (m.Kind == MiniView.Hidden)
        {
            _pointerOver = false; // so does the page
            if (_view != MiniView.Hidden) _since = _time.GetTimestamp();
            _window?.HideView();
        }
        else _window?.ShowView(m.Kind, m.Height);
        _view = m.Kind;
        HoldEsc(m.Listening);
    }

    private void PostTalk(TalkEnd end) => _window?.Post(JsonSerializer.Serialize(new { type = "talk", end = end == TalkEnd.Press ? "press" : "" }));

    private void PostCancel() => _window?.Post("""{"type":"cancel"}""");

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
        if (_ready && !_answerDue) PostCancel();
        else TakeBack();
    }

    /// <summary>The talk is taken back before the page shows it. The page goes on loading, for the next press.</summary>
    private void TakeBack()
    {
        if (_answerDue) PostCancel();
        _answerDue = false;
        _wanted = null;
        HoldEsc(false);
        _window?.HideView();
    }

    private void Fail(string text)
    {
        Close("failed");
        _balloon(text);
    }

    private void Close(string why)
    {
        if (_window is null) return;
        _log($"talk: window closed ({why})");
        Dispose();
    }

    public void Dispose()
    {
        HoldEsc(false);
        var window = _window;
        _window = null;
        _ready = false;
        _wanted = null;
        _answerDue = _listening = _cancelled = _pointerOver = false;
        _view = MiniView.Hidden;
        window?.Dispose();
    }
}

/// <summary>A message of the page (ui/src/mini/trayHost.ts <c>HostMessage</c>).</summary>
public abstract record MiniMessage
{
    public sealed record View(MiniView Kind, int Height, bool Listening) : MiniMessage;

    public sealed record Open : MiniMessage;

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
