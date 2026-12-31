using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ShadowTray;

/// <summary>
/// The mini window (T41.2): the Pi's UI at <c>?mini</c> in a WebView2, always on top and never the active window, so the
/// program in front keeps the keyboard. Only the connection form (<see cref="MiniView.Setup"/>) can be activated, by a
/// click. The page is locked to the configured address (<see cref="MiniOrigin"/>). Not covered by unit tests.
/// </summary>
public sealed class MiniForm : Form, IMiniWindow
{
    public const string RuntimeMissingText = "Mini pencere açılamadı: Microsoft Edge WebView2 Runtime kurulu değil. Microsoft'un sitesinden kurup yeniden deneyin.";
    public const string UnreachableText = "Mini pencere açılamadı: Pi'deki arayüze ulaşılamıyor.";
    public const string BrokenText = "Mini pencere beklenmedik biçimde kapandı. Kısayola yeniden basın.";
    private const string OpeningText = "Açılıyor…";
    private const int OpeningHeight = 54;

    /// <summary>The page has no user gesture when the hotkey starts it; without this its answers would stay silent.</summary>
    private const string BrowserArguments = "--autoplay-policy=no-user-gesture-required";

    private const int WS_EX_TOPMOST = 0x8, WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x08000000;
    private const int WM_MOUSEACTIVATE = 0x21, MA_NOACTIVATE = 3;
    private const int GWL_EXSTYLE = -20;
    private const uint SWP_NOACTIVATE = 0x10;
    private static readonly IntPtr HWND_TOPMOST = -1;
    private static readonly Color Back = Color.FromArgb(0x01, 0x06, 0x0C); // theme.css --bg

    private readonly Uri _uiBase;
    private readonly string _userData;
    private readonly Action<string> _openInBrowser;
    private readonly Action<string> _log;
    private readonly Action<uint> _browser;
    private readonly Label _opening;
    private readonly WebView2 _web;
    private bool _failed;
    private bool _takesKeyboard;

    public event Action<string>? Message;
    public event Action<string>? Failed;

    /// <param name="userData">The WebView's own profile folder: it keeps the device key the user typed into the page.</param>
    /// <param name="openInBrowser">Opens a web address outside.</param>
    /// <param name="browser">Gets the id of the WebView's browser process, and 0 when the window is closed.</param>
    public MiniForm(Uri uiBase, string userData, Action<string> openInBrowser, Action<string> log, Action<uint> browser)
    {
        _uiBase = uiBase ?? throw new ArgumentNullException(nameof(uiBase));
        _userData = userData ?? throw new ArgumentNullException(nameof(userData));
        _openInBrowser = openInBrowser ?? throw new ArgumentNullException(nameof(openInBrowser));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _browser = browser ?? throw new ArgumentNullException(nameof(browser));

        Text = "Shadow";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        // On the main monitor from the start, so DeviceDpi is that monitor's.
        Location = Screen.PrimaryScreen?.WorkingArea.Location ?? Point.Empty;
        BackColor = Back;
        _opening = new Label { Text = OpeningText, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White };
        _web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Back, AllowExternalDrop = false, Visible = false };
        Controls.Add(_web);
        Controls.Add(_opening);
        _ = LoadAsync();
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var p = base.CreateParams;
            p.ExStyle |= WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
            if (!_takesKeyboard) p.ExStyle |= WS_EX_NOACTIVATE;
            return p;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_MOUSEACTIVATE && !_takesKeyboard)
        {
            m.Result = MA_NOACTIVATE;
            return;
        }
        base.WndProc(ref m);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        var round = 2;
        _ = DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int)); // Windows 10 has none: square
    }

    /// <summary>Alt+F4 in the connection form: the page closes it with its own button and stays in step.</summary>
    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        ArgumentNullException.ThrowIfNull(e);
        e.Cancel = e.CloseReason == CloseReason.UserClosing;
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        // The id may be another program's soon.
        if (disposing) _browser(0);
        base.Dispose(disposing);
    }

    // ------------------------------------------------------------------ IMiniWindow

    public void ShowOpening() => Place(MiniView.Bubble, OpeningHeight);

    public void ShowView(MiniView view, int height)
    {
        _web.Visible = true;
        _opening.Visible = false;
        SetTakesKeyboard(view == MiniView.Setup);
        SetMemoryTarget(CoreWebView2MemoryUsageTargetLevel.Normal);
        Place(view, height);
    }

    public void HideView()
    {
        Hide();
        SetTakesKeyboard(false);
        SetMemoryTarget(CoreWebView2MemoryUsageTargetLevel.Low);
    }

    public bool PointerOver => Visible && Bounds.Contains(Cursor.Position);

    public void Post(string json) => _web.CoreWebView2?.PostWebMessageAsJson(json);

    private void Place(MiniView view, int height)
    {
        if (Screen.PrimaryScreen is not { } screen) return;
        var b = MiniPlacement.Bounds(screen.WorkingArea, DeviceDpi, view, height);
        SetWindowPos(Handle, HWND_TOPMOST, b.X, b.Y, b.Width, b.Height, SWP_NOACTIVATE);
        // After the size, so nothing is drawn at the old one. Show() keeps the active window (ShowWithoutActivation).
        if (!Visible) Show();
    }

    private void SetTakesKeyboard(bool on)
    {
        if (_takesKeyboard == on) return;
        _takesKeyboard = on;
        var style = GetWindowLongPtr(Handle, GWL_EXSTYLE);
        SetWindowLongPtr(Handle, GWL_EXSTYLE, on ? style & ~(nint)WS_EX_NOACTIVATE : style | WS_EX_NOACTIVATE);
    }

    private void SetMemoryTarget(CoreWebView2MemoryUsageTargetLevel level)
    {
        if (_web.CoreWebView2 is { } core) core.MemoryUsageTargetLevel = level;
    }

    // ------------------------------------------------------------------ the page

    private async Task LoadAsync()
    {
        // The caller subscribes to Failed first.
        await Task.Yield();
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(null, _userData, new CoreWebView2EnvironmentOptions(BrowserArguments));
            await _web.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;
            _browser(_web.CoreWebView2.BrowserProcessId);
            Restrict(_web.CoreWebView2);
            _web.CoreWebView2.Navigate(MiniOrigin.PageUrl(_uiBase).AbsoluteUri);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            _log("warning: talk: the WebView2 runtime is not installed");
            Fail(RuntimeMissingText);
        }
        catch (Exception e)
        {
            // Closed while it was starting: nobody waits for it any more.
            if (IsDisposed) return;
            _log($"warning: talk: the WebView2 could not start: {e.GetType().Name} 0x{e.HResult:X8}");
            Fail(BrokenText);
        }
    }

    private void Restrict(CoreWebView2 core)
    {
        var s = core.Settings;
        s.AreDevToolsEnabled = false;
        s.AreDefaultContextMenusEnabled = false;
        s.AreBrowserAcceleratorKeysEnabled = false;
        s.AreHostObjectsAllowed = false;
        s.IsStatusBarEnabled = false;
        s.IsZoomControlEnabled = false;
        s.IsPinchZoomEnabled = false;
        s.IsSwipeNavigationEnabled = false;
        s.IsPasswordAutosaveEnabled = false;
        s.IsGeneralAutofillEnabled = false;

        core.NavigationStarting += (_, e) =>
        {
            if (MiniOrigin.IsOwn(_uiBase, e.Uri)) return;
            e.Cancel = true;
            OpenOutside(e.Uri, e.IsUserInitiated);
        };
        core.FrameNavigationStarting += (_, e) => e.Cancel = !MiniOrigin.IsOwn(_uiBase, e.Uri);
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            OpenOutside(e.Uri, e.IsUserInitiated);
        };
        core.DownloadStarting += (_, e) => e.Cancel = true;
        core.PermissionRequested += (_, e) =>
        {
            var allow = e.PermissionKind == CoreWebView2PermissionKind.Microphone && MiniOrigin.IsOwn(_uiBase, e.Uri);
            e.State = allow ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
        };
        core.WebMessageReceived += (_, e) =>
        {
            if (MiniOrigin.IsOwn(_uiBase, e.Source)) Message?.Invoke(e.WebMessageAsJson);
        };
        core.NavigationCompleted += (_, e) =>
        {
            // OperationCanceled: a navigation refused above; the page stays.
            if (e.IsSuccess || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            _log($"warning: talk: the page did not load ({e.WebErrorStatus}, HTTP {e.HttpStatusCode})");
            Later(() => Fail(UnreachableText));
        };
        core.ProcessFailed += (_, e) =>
        {
            _log($"warning: talk: WebView2 process failed ({e.ProcessFailedKind})");
            // The browser restarts its helper processes itself.
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited or CoreWebView2ProcessFailedKind.RenderProcessExited
                or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) Later(() => Fail(BrokenText));
        };
    }

    private void OpenOutside(string address, bool byUser)
    {
        if (MiniOrigin.OpensInBrowser(address, byUser)) Later(() => _openInBrowser(address));
        else _log("talk: another address refused in the mini window");
    }

    /// <summary>Not inside an event of the WebView: <see cref="Fail"/> disposes it, and the shell call may pump messages.</summary>
    private void Later(Action action)
    {
        if (!IsDisposed) BeginInvoke(() =>
        {
            if (!IsDisposed) action();
        });
    }

    private void Fail(string text)
    {
        if (_failed) return;
        _failed = true;
        Failed?.Invoke(text);
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern nint GetWindowLongPtr(IntPtr window, int index);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern nint SetWindowLongPtr(IntPtr window, int index, nint value);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
}
