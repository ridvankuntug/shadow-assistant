using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ShadowTray;

/// <summary>One application window of the desktop (docs/11 T92).</summary>
/// <param name="ExePath">Full path of its process; null when Windows does not tell.</param>
/// <param name="AppId">The app id (AUMID) the window or its package carries; null when none.</param>
/// <param name="Cloaked">Not drawn now: on another virtual desktop, or a suspended Store app.</param>
public sealed record DesktopWindow(IntPtr Handle, string? ExePath, string? AppId, bool Cloaked = false);

/// <summary>The ways to bring a window forward, in the order they are tried (docs/11 T92 "Experiment").</summary>
public enum FrontStep
{
    /// <summary><c>SetForegroundWindow</c>: enough while Windows' foreground lock is not in force.</summary>
    Set,

    /// <summary>The same with this thread's input attached to the front window's thread: passes the lock.</summary>
    Attach,

    /// <summary>Minimize and restore: Windows gives a restored window the front. Last, since the user sees it move.</summary>
    Restore,
}

/// <summary>The desktop's windows. An interface so tests never touch real ones.</summary>
public interface IDesktopWindows
{
    /// <summary>The application windows (visible, not a tool window or a dialog of another one), topmost first.</summary>
    IReadOnlyList<DesktopWindow> List();

    IntPtr Foreground();

    /// <summary>The window's title; "" when it has none. Never waits for the window. Not for logs: it can be private.</summary>
    string Title(IntPtr window);

    /// <summary>Whether <paramref name="window"/>, or a dialog it owns, is the foreground window now.</summary>
    bool IsFront(IntPtr window);

    /// <summary>One attempt; the result is only known from <see cref="IsFront"/>. Never throws.</summary>
    void Activate(IntPtr window, FrontStep step);

    /// <summary>Flashes the window's taskbar button until it comes to the front.</summary>
    void Flash(IntPtr window);

    /// <summary>The processes of this session, as far as Windows tells: their exe and, for a packaged app, its id.</summary>
    IReadOnlyList<(string? ExePath, string? AppId)> Processes();
}

/// <summary>Where the window of a command is, as checked (never assumed).</summary>
public enum WindowPlace
{
    /// <summary>In front, checked.</summary>
    Front,

    /// <summary>There, but it could not be brought forward; its taskbar button flashes.</summary>
    Behind,

    /// <summary>Not seen in front in the time there was; <see cref="WindowFront"/> goes on looking after an open.</summary>
    Unknown,

    /// <summary><see cref="WindowFront.BringForward"/> only: the app runs, but has no window.</summary>
    NoWindow,

    /// <summary><see cref="WindowFront.BringForward"/> only: the app does not run.</summary>
    NotRunning,
}

/// <summary>Which windows belong to the target of a command (docs/11 T92 "Which window").</summary>
/// <remarks>
/// Best first: the window carries the app's id; its process is the app's exe; its process is the app's helper. A helper
/// is an exe named like the app in the app's folder or below it (Battle.net's shortcut starts a launcher beside
/// <c>Battle.net.exe</c>), or any exe in a <b>subfolder</b> of a folder that is named after the app (Steam's windows
/// belong to <c>steamwebhelper.exe</c>); for an app without a known exe (<see cref="PcAppRules.IsLauncherStub"/>) an exe
/// with its name anywhere ("Discord"). A window that carries another listed app's id, or whose exe is another listed
/// app's, is never a helper; so an app that is not open is not mistaken for its neighbour.
/// </remarks>
public sealed class WindowTarget
{
    private static readonly StringComparer Ci = StringComparer.OrdinalIgnoreCase;

    private readonly string? _appId;
    private readonly string? _exe;
    private readonly string? _name;
    private readonly string? _folder;
    private readonly bool _ownFolder;
    private readonly HashSet<string> _otherIds = new(Ci);
    private readonly HashSet<string> _otherExes = new(Ci);
    private readonly bool _page;

    private WindowTarget(string? appId, string? exe, string? name, bool page)
    {
        _appId = appId;
        _exe = exe;
        _name = string.IsNullOrEmpty(name) ? null : name;
        _folder = exe is null || page ? null : AppFolder(exe);
        if (_folder is not null)
        {
            var folder = Compact(Path.GetFileName(_folder.TrimEnd('\\')));
            _ownFolder = folder != "" && (folder == _name || folder == Compact(Path.GetFileNameWithoutExtension(exe!)));
        }
        _page = page;
    }

    public static WindowTarget ForApp(PcAppEntry app, IEnumerable<PcAppEntry> inventory)
    {
        ArgumentNullException.ThrowIfNull(app);
        var t = new WindowTarget(app.Id, app.ExePath, app.Store ? null : Compact(app.Name), page: false);
        foreach (var other in inventory)
        {
            if (Ci.Equals(other.Id, app.Id)) continue;
            t._otherIds.Add(other.Id);
            if (other.ExePath is not null && !Ci.Equals(other.ExePath, app.ExePath)) t._otherExes.Add(other.ExePath);
        }
        return t;
    }

    /// <summary>A page in the default browser: any of its windows except those of installed web apps.</summary>
    public static WindowTarget ForPage(string browserExe) => new(null, browserExe, null, page: true);

    /// <summary>
    /// A page the default browser opens as an app window of its own (<c>--app</c>, T41): always a new window, so an
    /// existing one of the browser is never taken for it.
    /// </summary>
    public static WindowTarget ForAppWindow(string browserExe) => new(null, browserExe, null, page: true) { NewOnly = true };

    /// <summary>Only a window that was not there before the open counts.</summary>
    public bool NewOnly { get; private init; }

    private static string Compact(string text) => PcAppRules.Fold(text).Replace(" ", "", StringComparison.Ordinal);

    /// <summary>0 = not the target's window; higher is a better fit.</summary>
    public int Rank(DesktopWindow w)
    {
        ArgumentNullException.ThrowIfNull(w);
        if (_page && !NewOnly && w.AppId is not null && w.AppId.Contains("_crx_", StringComparison.OrdinalIgnoreCase)) return 0;
        if (_appId is not null && Ci.Equals(w.AppId, _appId)) return 3;
        if (w.ExePath is null || (w.AppId is not null && _otherIds.Contains(w.AppId))) return 0;
        if (_exe is not null && Ci.Equals(w.ExePath, _exe)) return 2;
        if (_otherExes.Contains(w.ExePath)) return 0;
        var named = _name is not null && Compact(Path.GetFileNameWithoutExtension(w.ExePath)) == _name;
        if (_exe is null) return named ? 1 : 0;
        if (_folder is null || !w.ExePath.StartsWith(_folder, StringComparison.OrdinalIgnoreCase)) return 0;
        var below = w.ExePath[_folder.Length..];
        // A game a store installed below its own folder is not the store's window.
        if (below.StartsWith(@"steamapps\", StringComparison.OrdinalIgnoreCase)) return 0;
        return named || (_ownFolder && below.Contains('\\', StringComparison.Ordinal)) ? 1 : 0;
    }

    /// <summary>The exe's folder with a trailing <c>\</c>; null when it is a shared one (Windows, Program Files, a drive).</summary>
    private static string? AppFolder(string exe)
    {
        var dir = Path.GetDirectoryName(exe);
        if (string.IsNullOrEmpty(dir) || dir.EndsWith('\\')) return null;
        dir += "\\";
        var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows) + "\\";
        if (dir.StartsWith(windows, StringComparison.OrdinalIgnoreCase)) return null;
        foreach (var shared in new[]
                 {
                     Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.LocalApplicationData,
                     Environment.SpecialFolder.ApplicationData, Environment.SpecialFolder.UserProfile,
                 })
        {
            var path = Environment.GetFolderPath(shared);
            if (path != "" && (path + "\\").StartsWith(dir, StringComparison.OrdinalIgnoreCase)) return null;
        }
        return dir;
    }
}

/// <summary>
/// Brings the window of an opened or running app to the front and says where it really is (docs/11 T92).
/// </summary>
/// <remarks>
/// <para>
/// Windows' foreground lock keeps a window opened by a background process behind the one the user last used, and
/// <c>SetForegroundWindow</c> alone does nothing then. <see cref="Bring"/> goes through <see cref="FrontStep"/> and
/// checks after each step that the window is in front and stays there (<see cref="Hold"/>). No key or mouse input is
/// simulated here (<see cref="TalkSignal"/> is the one place that does) and no Windows setting is changed. When nothing helps, the taskbar button flashes.
/// </para>
/// <para>
/// After an open (<see cref="AfterOpen"/>) a window that was not there before is the opened one; when none appears
/// within <see cref="NewWindowGrace"/>, the app was already running and its topmost window is taken (a browser opens
/// the page there). The app is then watched until <see cref="LateWatch"/> after the open: a slow start, the main window
/// after a splash screen and a new window that came later than the grace still come forward, but only while the user has
/// not gone to another window, no full-screen app has started and no newer command came.
/// </para>
/// </remarks>
public sealed class WindowFront
{
    /// <summary>How long an open waits for a new window before an existing one of the app is taken.</summary>
    public static readonly TimeSpan NewWindowGrace = TimeSpan.FromSeconds(1);

    public static readonly TimeSpan LateWatch = TimeSpan.FromSeconds(20);

    /// <summary>
    /// No further step starts this long after a command began: with the slowest step the answer still leaves before the
    /// service gives up on it (9 s).
    /// </summary>
    public static readonly TimeSpan StepsUntil = TimeSpan.FromSeconds(7);

    /// <summary>A window counts as in front only if it is still there after this (some windows take the front back at once).</summary>
    public static readonly TimeSpan Hold = TimeSpan.FromMilliseconds(150);

    /// <summary>How long one step may take to show.</summary>
    public static readonly TimeSpan StepWait = TimeSpan.FromMilliseconds(400);

    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan FastPoll = TimeSpan.FromMilliseconds(20);

    private readonly IDesktopWindows _windows;
    private readonly Func<string?> _browserExe;
    private readonly Func<bool> _isLocked;
    private readonly Func<bool> _isFullscreen;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly Action<TimeSpan> _sleep;
    private readonly Action<Action> _background;
    private int _command;

    /// <param name="browserExe">The default browser's exe (sites and searches); null when unknown.</param>
    /// <param name="sleep">Tests only; null = <see cref="Thread.Sleep(TimeSpan)"/>.</param>
    /// <param name="background">Tests only; null = the thread pool.</param>
    public WindowFront(IDesktopWindows windows, Func<string?> browserExe, Func<bool> isLocked, Func<bool> isFullscreen, Action<string> log,
        TimeProvider? time = null, Action<TimeSpan>? sleep = null, Action<Action>? background = null)
    {
        _windows = windows ?? throw new ArgumentNullException(nameof(windows));
        _browserExe = browserExe ?? throw new ArgumentNullException(nameof(browserExe));
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
        _isFullscreen = isFullscreen ?? throw new ArgumentNullException(nameof(isFullscreen));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
        _sleep = sleep ?? Thread.Sleep;
        _background = background ?? (work => _ = Task.Run(work));
    }

    /// <summary>The desktop right before an open: what was there, and what the user had in front.</summary>
    public sealed record Before(IReadOnlySet<IntPtr> Windows, IntPtr Front, bool Fullscreen, int Command);

    /// <summary>Null when the desktop cannot be read or is locked: the open then goes on without a look at its window.</summary>
    public Before? Look()
    {
        var command = Interlocked.Increment(ref _command);
        if (_isLocked()) return null;
        try
        {
            return new Before(_windows.List().Select(w => w.Handle).ToHashSet(), _windows.Foreground(), _isFullscreen(), command);
        }
        catch (Exception e)
        {
            _log($"warning: windows not readable: {e.GetType().Name}");
            return null;
        }
    }

    /// <summary>The target of a page in the default browser; null when the browser is unknown.</summary>
    public WindowTarget? Page()
    {
        var exe = _browserExe();
        return exe is null ? null : WindowTarget.ForPage(exe);
    }

    /// <summary>A command that opens nothing itself but must not be disturbed (a game, a close): ends a watch still going on.</summary>
    public void Supersede() => Interlocked.Increment(ref _command);

    /// <summary>
    /// The window of what was just opened, brought to the front. <paramref name="started"/>: when the command began
    /// (<see cref="TimeProvider.GetTimestamp"/>); <paramref name="find"/>: how long after that a window is waited for.
    /// Null when there is nothing to say (locked, or not readable).
    /// </summary>
    public WindowPlace? AfterOpen(Before? before, WindowTarget? target, long started, TimeSpan find)
    {
        if (before is null || target is null || _isLocked()) return null;
        try
        {
            var opened = _time.GetTimestamp();
            var watch = new Watch(before, target, opened);
            var place = WindowPlace.Unknown;
            if (Find(watch, () => _time.GetElapsedTime(started) >= find) is { } window)
            {
                place = Bring(window, watch, () => _time.GetElapsedTime(started) >= StepsUntil);
                // Not decided in time, or gone meanwhile (a splash screen): left to the watch.
                if (place != WindowPlace.Unknown) watch.Seen(window);
            }
            _background(() => WatchLate(watch));
            return place;
        }
        catch (Exception e)
        {
            _log($"warning: the opened window could not be checked: {e.GetType().Name}");
            return null;
        }
    }

    /// <summary>
    /// The running app's topmost window, brought to the front ("X'i öne getir"). <see cref="WindowPlace.Unknown"/>: the
    /// time was up first.
    /// </summary>
    public WindowPlace BringForward(WindowTarget target, long started)
    {
        ArgumentNullException.ThrowIfNull(target);
        Supersede();
        var best = Best(_windows.List(), target, cloakedToo: true);
        if (best is not null) return Bring(best.Handle, null, () => _time.GetElapsedTime(started) >= StepsUntil);
        return _windows.Processes().Any(p => target.Rank(new DesktopWindow(IntPtr.Zero, p.ExePath, p.AppId)) > 0) ? WindowPlace.NoWindow : WindowPlace.NotRunning;
    }

    /// <summary>One known window, brought to the front (T41). At once when it is already there.</summary>
    public WindowPlace BringWindow(IntPtr window)
    {
        Supersede();
        if (_windows.IsFront(window)) return WindowPlace.Front;
        var started = _time.GetTimestamp();
        return Bring(window, null, () => _time.GetElapsedTime(started) >= StepsUntil);
    }

    /// <summary>One open: what was there before it, and the windows already dealt with.</summary>
    private sealed class Watch(Before before, WindowTarget target, long opened)
    {
        private readonly HashSet<IntPtr> _seen = [];

        public Before Before => before;
        public WindowTarget Target => target;
        public long Opened => opened;

        /// <summary>The window brought forward last; zero before the first.</summary>
        public IntPtr Last { get; private set; }

        public void Seen(IntPtr window)
        {
            _seen.Add(window);
            Last = window;
        }

        public bool IsNew(IntPtr window) => !before.Windows.Contains(window) && !_seen.Contains(window);
    }

    private IntPtr? Find(Watch watch, Func<bool> stop)
    {
        while (true)
        {
            var windows = _windows.List();
            if (Best(windows.Where(w => watch.IsNew(w.Handle)), watch.Target) is { } fresh) return fresh.Handle;
            if (!watch.Target.NewOnly && watch.Last == IntPtr.Zero && _time.GetElapsedTime(watch.Opened) >= NewWindowGrace && Best(windows, watch.Target) is { } existing)
                return existing.Handle;
            if (stop()) return null;
            _sleep(Poll);
        }
    }

    private void WatchLate(Watch watch)
    {
        try
        {
            bool Disturbs()
            {
                if (Volatile.Read(ref _command) != watch.Before.Command || _isLocked() || (_isFullscreen() && !watch.Before.Fullscreen)) return true;
                var front = _windows.Foreground();
                if (front == IntPtr.Zero || front == watch.Last) return false;
                var windows = _windows.List();
                // Another window of the app, opened with it.
                if (windows.FirstOrDefault(w => w.Handle == front) is { } w && !watch.Before.Windows.Contains(front) && watch.Target.Rank(w) > 0) return false;
                // The window from before: Windows went back to it because the splash screen closed, unless ours is still there (then the user did).
                return front != watch.Before.Front || (watch.Last != IntPtr.Zero && windows.Any(w => w.Handle == watch.Last));
            }

            bool Stop() => _time.GetElapsedTime(watch.Opened) >= LateWatch || Disturbs();
            while (!Stop())
            {
                if (Find(watch, Stop) is not { } window || Stop()) return;
                var place = Bring(window, watch, Disturbs);
                watch.Seen(window);
                _log($"late window: {place}");
            }
        }
        catch (Exception e)
        {
            _log($"warning: late window not checked: {e.GetType().Name}");
        }
    }

    /// <summary>The best-fitting window, the topmost of equals; drawn ones before cloaked ones.</summary>
    private static DesktopWindow? Best(IEnumerable<DesktopWindow> windows, WindowTarget target, bool cloakedToo = false) =>
        windows.Select(w => (Window: w, Rank: target.Rank(w)))
            .Where(x => x.Rank > 0 && (cloakedToo || !x.Window.Cloaked))
            .OrderBy(x => x.Window.Cloaked).ThenByDescending(x => x.Rank)
            .Select(x => x.Window).FirstOrDefault();

    /// <summary>
    /// The steps, each checked. <paramref name="stop"/> is asked before each one: what is not decided by then, or a window
    /// that is gone, is <see cref="WindowPlace.Unknown"/>.
    /// </summary>
    private WindowPlace Bring(IntPtr window, Watch? watch, Func<bool> stop)
    {
        if (InFront(window, watch, TimeSpan.Zero)) return WindowPlace.Front;
        foreach (var step in Enum.GetValues<FrontStep>())
        {
            if (stop()) return WindowPlace.Unknown;
            _windows.Activate(window, step);
            if (InFront(window, watch, StepWait)) return WindowPlace.Front;
        }
        if (_windows.List().All(w => w.Handle != window)) return WindowPlace.Unknown;
        _windows.Flash(window);
        return WindowPlace.Behind;
    }

    /// <summary>
    /// In front within <paramref name="wait"/> and still after <see cref="Hold"/>. After an open, another new window of
    /// the app counts too (the one a splash screen made way for); one that was there before does not.
    /// </summary>
    private bool InFront(IntPtr window, Watch? watch, TimeSpan wait)
    {
        var started = _time.GetTimestamp();
        while (true)
        {
            if (Now())
            {
                _sleep(Hold);
                if (Now()) return true;
            }
            if (_time.GetElapsedTime(started) >= wait) return false;
            _sleep(FastPoll);
        }

        bool Now()
        {
            if (_windows.IsFront(window)) return true;
            var front = _windows.Foreground();
            return watch is not null && front != IntPtr.Zero && watch.IsNew(front) &&
                   _windows.List().FirstOrDefault(w => w.Handle == front) is { } w && watch.Target.Rank(w) > 0;
        }
    }
}

/// <summary>The real desktop windows (user32). Not covered by unit tests; checked live (docs/11 T92 "Experiment").</summary>
public sealed class Win32DesktopWindows : IDesktopWindows
{
    /// <summary>One call at a time, off the pipe's threads, and given up after a second: a hung window must not hang the tray.</summary>
    private readonly StaQueue _sta = new(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1), "window");

    /// <summary>The AppsFolder id of the file explorer, which has no exe there; a folder window does not carry it.</summary>
    private const string ExplorerId = "Microsoft.Windows.Explorer";

    /// <summary>The app id of an explorer window of the folder class: its own when it carries one (the Control Panel does), else the file explorer's.</summary>
    public static string FolderWindowId(string? windowAppId) => windowAppId ?? ExplorerId;

    public IReadOnlyList<DesktopWindow> List()
    {
        var list = new List<DesktopWindow>();
        var exes = new Dictionary<uint, (string? Path, string? AppId)>();
        EnumWindows((h, _) =>
        {
            if (!IsWindowVisible(h)) return true;
            var ex = (long)GetWindowLongPtr(h, GWL_EXSTYLE);
            if ((ex & WS_EX_APPWINDOW) == 0 && ((ex & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) != 0 || GetWindow(h, GW_OWNER) != IntPtr.Zero)) return true;
            if (!IsIconic(h) && (!GetWindowRect(h, out var r) || r.Right <= r.Left || r.Bottom <= r.Top)) return true;
            GetWindowThreadProcessId(h, out var pid);
            if (pid == 0 || pid == (uint)Environment.ProcessId) return true;
            if (!exes.TryGetValue(pid, out var p)) exes[pid] = p = ProcessInfo(pid);
            // The desktop, the taskbar and the shell's own surfaces are explorer windows too; a folder window is this class.
            var explorer = string.Equals(Path.GetFileName(p.Path), "explorer.exe", StringComparison.OrdinalIgnoreCase);
            if (explorer && ClassOf(h) != "CabinetWClass") return true;
            var cloaked = DwmGetWindowAttribute(h, DWMWA_CLOAKED, out var c, sizeof(int)) == 0 && c != 0;
            list.Add(new DesktopWindow(h, p.Path, explorer ? FolderWindowId(WindowAppId(h)) : WindowAppId(h) ?? p.AppId, cloaked));
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public IntPtr Foreground() => GetForegroundWindow();

    /// <summary>GetWindowText reads another process's caption without a message to it, so a hung window does not matter.</summary>
    public string Title(IntPtr window)
    {
        var sb = new StringBuilder(512);
        return GetWindowText(window, sb, sb.Capacity) > 0 ? sb.ToString() : "";
    }

    public bool IsFront(IntPtr window)
    {
        var front = GetForegroundWindow();
        return front != IntPtr.Zero && (front == window || GetAncestor(front, GA_ROOTOWNER) == window) && !IsIconic(window);
    }

    public void Activate(IntPtr window, FrontStep step)
    {
        try
        {
            _sta.Run<object>(() =>
            {
                ActivateHere(window, step);
                return null;
            });
        }
        catch (Exception e) when (e is TimeoutException or InvalidOperationException)
        {
            // Not brought forward; the caller looks where the window is.
        }
    }

    private static void ActivateHere(IntPtr window, FrontStep step)
    {
        if (IsHungAppWindow(window)) return;
        if (step == FrontStep.Restore)
        {
            ShowWindowAsync(window, SW_MINIMIZE);
            Thread.Sleep(250);
            ShowWindowAsync(window, SW_RESTORE);
            return;
        }
        // Restoring also brings a maximized window back maximized.
        if (IsIconic(window)) ShowWindowAsync(window, SW_RESTORE);
        var front = GetForegroundWindow();
        if (step == FrontStep.Set || front == IntPtr.Zero || IsHungAppWindow(front))
        {
            SetForegroundWindow(window);
            return;
        }
        // AttachThreadInput needs a message queue on this thread; the first user32 message call makes one.
        PeekMessage(out _, IntPtr.Zero, 0, 0, 0);
        var me = GetCurrentThreadId();
        var frontThread = GetWindowThreadProcessId(front, out _);
        var started = Environment.TickCount64;
        var attached = frontThread != me && AttachThreadInput(me, frontThread, true);
        try
        {
            BringWindowToTop(window);
            // It waits for the window's thread: a call given up on meanwhile (StaQueue) must not take the front later.
            if (Environment.TickCount64 - started < 900) SetForegroundWindow(window);
        }
        finally
        {
            if (attached) AttachThreadInput(me, frontThread, false);
        }
    }

    public void Flash(IntPtr window)
    {
        var f = new FLASHWINFO { cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(), hwnd = window, dwFlags = FLASHW_TRAY | FLASHW_TIMERNOFG };
        FlashWindowEx(ref f);
    }

    public IReadOnlyList<(string? ExePath, string? AppId)> Processes()
    {
        using var me = Process.GetCurrentProcess();
        var list = new List<(string?, string?)>();
        foreach (var p in Process.GetProcesses())
        {
            using (p)
            {
                if (p.SessionId == me.SessionId && p.Id != me.Id) list.Add(ProcessInfo((uint)p.Id));
            }
        }
        return list;
    }

    /// <summary>The exe Windows opens <c>https</c> links with; null when it is not a plain exe.</summary>
    public static string? DefaultBrowserExe()
    {
        var size = 1024;
        var sb = new StringBuilder(size);
        return AssocQueryString(ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE, "https", null, sb, ref size) == 0 && Path.IsPathFullyQualified(sb.ToString())
            ? sb.ToString()
            : null;
    }

    private static (string? Path, string? AppId) ProcessInfo(uint pid)
    {
        using var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h.IsInvalid) return (null, null);
        var sb = new StringBuilder(1024);
        var size = sb.Capacity;
        var path = QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString(0, size) : null;
        var id = new StringBuilder(256);
        var idSize = id.Capacity;
        return (path, GetApplicationUserModelId(h, ref idSize, id) == 0 ? id.ToString() : null);
    }

    private static string? WindowAppId(IntPtr window)
    {
        var iid = typeof(IPropertyStore).GUID;
        if (SHGetPropertyStoreForWindow(window, ref iid, out var store) != 0 || store is null) return null;
        try
        {
            var key = new PropertyKey(new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), 5); // PKEY_AppUserModel_ID
            if (store.GetValue(ref key, out var value) != 0) return null;
            try
            {
                return value.Type == VT_LPWSTR ? Marshal.PtrToStringUni(value.Pointer) : null;
            }
            finally
            {
                PropVariantClear(ref value);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(store);
        }
    }

    private static string ClassOf(IntPtr window)
    {
        var sb = new StringBuilder(256);
        return GetClassName(window, sb, sb.Capacity) > 0 ? sb.ToString() : "";
    }

    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_TOOLWINDOW = 0x80;
    private const long WS_EX_APPWINDOW = 0x40000;
    private const long WS_EX_NOACTIVATE = 0x08000000;
    private const uint GW_OWNER = 4;
    private const uint GA_ROOTOWNER = 3;
    private const int SW_MINIMIZE = 6;
    private const int SW_RESTORE = 9;
    private const int DWMWA_CLOAKED = 14;
    private const uint FLASHW_TRAY = 2;
    private const uint FLASHW_TIMERNOFG = 12;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const ushort VT_LPWSTR = 31;
    private const uint ASSOCF_IS_PROTOCOL = 0x1000;
    private const int ASSOCSTR_EXECUTABLE = 2;

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr Hwnd;
        public uint Message;
        public IntPtr WParam, LParam;
        public uint Time;
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags, uCount, dwTimeout;
    }

    [StructLayout(LayoutKind.Sequential)]
    private readonly struct PropertyKey(Guid fmtid, uint pid)
    {
        public readonly Guid FmtId = fmtid;
        public readonly uint Pid = pid;
    }

    /// <summary>PROPVARIANT, as far as a string value needs it (24 bytes on x64).</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct PropVariant
    {
        public ushort Type, Reserved1, Reserved2, Reserved3;
        public IntPtr Pointer, Rest;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        void _GetCount();
        void _GetAt();

        [PreserveSig]
        int GetValue(ref PropertyKey key, out PropVariant value);
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsHungAppWindow(IntPtr hwnd);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetWindowTextW")]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BringWindowToTop(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AttachThreadInput(uint attach, uint to, [MarshalAs(UnmanagedType.Bool)] bool on);

    [DllImport("user32.dll", EntryPoint = "PeekMessageW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlashWindowEx(ref FLASHWINFO info);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    [DllImport("shell32.dll")]
    private static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore? store);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant value);

    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, EntryPoint = "AssocQueryStringW")]
    private static extern int AssocQueryString(uint flags, int what, string assoc, string? extra, StringBuilder result, ref int size);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint pid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "QueryFullProcessImageNameW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder name, ref int size);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetApplicationUserModelId(SafeProcessHandle process, ref int length, StringBuilder id);
}
