using System.Text.RegularExpressions;

namespace ShadowTray;

/// <summary>Finds the Shadow page among the windows of the default browser, by title (T41).</summary>
public static partial class TalkPage
{
    /// <summary>
    /// "Shadow" (an app window; ui/index.html's title) or "Shadow - &lt;browser&gt;". Edge adds the number of other tabs
    /// and its profile's name. Exact, so a page whose title only contains the word is not taken.
    /// </summary>
    [GeneratedRegex(@"^Shadow(?:(?: and \d+ more pages?| ve (?:diğer )?\d+ sayfa(?: daha)?)?(?: - [^-]+)? - Microsoft Edge| [-\u2013\u2014] (?:Google Chrome|Brave|Mozilla Firefox|Opera|Vivaldi))?$", RegexOptions.CultureInvariant)]
    private static partial Regex Title();

    /// <summary>Edge writes a zero-width space into its own name.</summary>
    public static bool IsTitle(string title) => Title().IsMatch(title.Replace("\u200B", "", StringComparison.Ordinal));

    /// <summary>The topmost window that shows the page, a drawn one before one on another virtual desktop; null when none.</summary>
    public static IntPtr? Find(IDesktopWindows windows, string browserExe)
    {
        ArgumentNullException.ThrowIfNull(windows);
        return windows.List()
            .Where(w => string.Equals(w.ExePath, browserExe, StringComparison.OrdinalIgnoreCase) && IsTitle(windows.Title(w.Handle)))
            .OrderBy(w => w.Cloaked)
            .Select(w => (IntPtr?)w.Handle).FirstOrDefault();
    }

    /// <summary>
    /// The arguments that open <paramref name="url"/> in an app window (no tabs, no address bar) of this browser; null
    /// when it has none, or for an address that cannot be quoted safely.
    /// </summary>
    public static string? AppArguments(string browserExe, string url)
    {
        ArgumentNullException.ThrowIfNull(url);
        var name = Path.GetFileName(browserExe).ToLowerInvariant();
        if (name is not ("chrome.exe" or "msedge.exe" or "brave.exe")) return null;
        return url.Any(c => c == '"' || char.IsWhiteSpace(c) || char.IsControl(c)) ? null : $"\"--app={url}\"";
    }
}

/// <summary>
/// One press of "Shadow'a konuş" (T41, docs/13 §3.3): the first starts a recording in the UI, the next one sends it.
/// The tray records nothing and holds no token; the page does the work.
/// </summary>
/// <remarks>
/// The page is open: its window comes to the front and gets the signal key (<see cref="TalkSignal"/>), but only while
/// it is checked to be in front; otherwise the key would go to another program. Not open: the UI is opened at
/// <c>#ptt</c>, which starts the recording. A press while one is still being worked on is dropped, so a double press
/// cannot open two windows.
/// </remarks>
public sealed class TalkPress
{
    public const string GameModeText = "Oyun modu açık, konuşma servisleri kapalı. Shadow'a konuşmak için önce oyun modunu kapatın.";
    public const string OpenFailedText = "Shadow arayüzü açılamadı.";

    /// <summary>How long an open waits for its window, and then for the page's title in it.</summary>
    public static readonly TimeSpan OpenWait = TimeSpan.FromSeconds(5);
    public static readonly TimeSpan PageWait = TimeSpan.FromSeconds(8);
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(200);

    private readonly IDesktopWindows _windows;
    private readonly WindowFront _front;
    private readonly Func<string?> _browserExe;
    private readonly Func<bool> _gameMode;
    private readonly IUrlOpener _pages;
    private readonly IGameLauncher _programs;
    private readonly Func<bool> _signal;
    private readonly Action<string> _balloon;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly Action<TimeSpan> _sleep;
    private readonly Action<Action> _background;
    private int _busy;

    /// <param name="pages">Opens the address in the default browser.</param>
    /// <param name="programs">Starts the browser's exe with arguments (its app window).</param>
    /// <param name="signal">Sends the signal key to the window in front; false when Windows refused.</param>
    /// <param name="sleep">Tests only; null = <see cref="Thread.Sleep(TimeSpan)"/>.</param>
    /// <param name="background">Tests only; null = the thread pool.</param>
    public TalkPress(IDesktopWindows windows, WindowFront front, Func<string?> browserExe, Func<bool> gameMode, IUrlOpener pages, IGameLauncher programs,
        Func<bool> signal, Action<string> balloon, Action<string> log, TimeProvider? time = null, Action<TimeSpan>? sleep = null, Action<Action>? background = null)
    {
        _windows = windows ?? throw new ArgumentNullException(nameof(windows));
        _front = front ?? throw new ArgumentNullException(nameof(front));
        _browserExe = browserExe ?? throw new ArgumentNullException(nameof(browserExe));
        _gameMode = gameMode ?? throw new ArgumentNullException(nameof(gameMode));
        _pages = pages ?? throw new ArgumentNullException(nameof(pages));
        _programs = programs ?? throw new ArgumentNullException(nameof(programs));
        _signal = signal ?? throw new ArgumentNullException(nameof(signal));
        _balloon = balloon ?? throw new ArgumentNullException(nameof(balloon));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
        _sleep = sleep ?? Thread.Sleep;
        _background = background ?? (work => _ = Task.Run(work));
    }

    /// <summary>Returns at once; the work runs off the UI thread.</summary>
    public void Press(Uri uiBase)
    {
        ArgumentNullException.ThrowIfNull(uiBase);
        if (_gameMode())
        {
            _log("talk: game mode is on");
            _balloon(GameModeText);
            return;
        }
        if (Interlocked.Exchange(ref _busy, 1) != 0)
        {
            _log("talk: press dropped, the last one is still running");
            return;
        }
        _background(() =>
        {
            try
            {
                Run(uiBase);
            }
            catch (Exception e)
            {
                _log($"warning: talk failed: {e.GetType().Name}");
            }
            finally
            {
                Volatile.Write(ref _busy, 0);
            }
        });
    }

    private void Run(Uri uiBase)
    {
        var browser = _browserExe();
        if (browser is not null && TalkPage.Find(_windows, browser) is { } window) Signal(window);
        else Open(browser, uiBase);
    }

    private void Signal(IntPtr window)
    {
        var place = _front.BringWindow(window);
        // Asked again right before the key: it must not reach another program, a dialog of the browser (IsFront counts
        // that as the window) or another tab the user went to meanwhile.
        if (place != WindowPlace.Front || _windows.Foreground() != window || !TalkPage.IsTitle(_windows.Title(window)))
        {
            _log($"talk: no key sent, window {place}");
            return;
        }
        _log(_signal() ? "talk: signal sent" : "warning: talk: Windows refused the signal key");
    }

    private void Open(string? browser, Uri uiBase)
    {
        var started = _time.GetTimestamp();
        var before = _front.Look();
        // AbsoluteUri: quotes and spaces stay escaped.
        var url = new UriBuilder(uiBase) { Fragment = TrayInbox.TalkHash }.Uri.AbsoluteUri;
        WindowTarget? target;
        if (browser is not null && TalkPage.AppArguments(browser, url) is { } arguments && _programs.Launch(browser, arguments))
        {
            target = WindowTarget.ForAppWindow(browser);
        }
        else if (_pages.Open(url))
        {
            target = _front.Page();
        }
        else
        {
            _balloon(OpenFailedText);
            return;
        }
        var place = _front.AfterOpen(before, target, started, OpenWait);
        _log($"talk: UI opened, window {place?.ToString() ?? "not checked"}");
        // Until the page has its title the next press would not find it and open a second one.
        if (browser is null) return;
        while (TalkPage.Find(_windows, browser) is null && _time.GetElapsedTime(started) < PageWait) _sleep(Poll);
    }
}
