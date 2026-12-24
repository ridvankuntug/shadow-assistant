using System.Collections.Concurrent;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>A desktop in memory; <see cref="Works"/> is the step that gets a window past the foreground lock (null = none).</summary>
internal sealed class FakeDesktop : IDesktopWindows
{
    public List<DesktopWindow> Windows { get; } = [];
    public IntPtr Front { get; set; }
    public FrontStep? Works { get; set; } = FrontStep.Attach;
    public List<(IntPtr Window, FrontStep Step)> Steps { get; } = [];
    public List<IntPtr> Flashed { get; } = [];
    public List<(string? ExePath, string? AppId)> Running { get; } = [];

    public Dictionary<IntPtr, string> Titles { get; } = [];

    public IReadOnlyList<DesktopWindow> List() => Windows.ToList();
    public IntPtr Foreground() => Front;
    public string Title(IntPtr window) => Titles.GetValueOrDefault(window, "");
    /// <summary>Dialogs: window, then the one that owns it.</summary>
    public Dictionary<IntPtr, IntPtr> Owner { get; } = [];
    public bool IsFront(IntPtr window) => Front == window || Owner.GetValueOrDefault(Front) == window;

    public void Activate(IntPtr window, FrontStep step)
    {
        Steps.Add((window, step));
        if (step == Works) Front = window;
    }

    public void Flash(IntPtr window) => Flashed.Add(window);
    public IReadOnlyList<(string? ExePath, string? AppId)> Processes() => Running;
}

public sealed class WindowFrontTests
{
    private static readonly PcAppEntry Steam = new(@"{7C5A40EF}\Steam\steam.exe", "Steam", false, @"C:\Program Files (x86)\Steam\steam.exe");
    private static readonly PcAppEntry Calc = new("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", "Hesap Makinesi", true, null);
    private static readonly PcAppEntry Discord = new("com.squirrel.Discord.Discord", "Discord", false, null);
    private static readonly PcAppEntry Word = new("Office.WINWORD", "Word", false, @"C:\Program Files\Office\WINWORD.EXE");
    private static readonly PcAppEntry Excel = new("Office.EXCEL", "Excel", false, @"C:\Program Files\Office\EXCEL.EXE");
    private static readonly PcAppEntry Chrome = new("Chrome", "Google Chrome", false, ChromeExe);
    private const string ChromeExe = @"C:\Program Files\Google\Chrome\Application\chrome.exe";
    private static readonly PcAppEntry BattleNet = new(@"{7C5A40EF}\Battle.net\Battle.net Launcher.exe", "Battle.net", false, @"C:\Program Files (x86)\Battle.net\Battle.net Launcher.exe");
    private const string SteamHelper = @"C:\Program Files (x86)\Steam\bin\cef\cef.win64\steamwebhelper.exe";
    private static readonly IntPtr User = 1;

    private readonly FakeDesktop _desk = new() { Front = User };
    private readonly ManualTime _time = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly List<Action> _background = [];
    private readonly FakeCatalog _catalog = new() { Entries = [Steam, Calc, Discord, Word, Excel, Chrome, BattleNet] };
    private readonly HookedOpener _opener = new();
    private Action? _onSleep;
    private bool _locked, _fullscreen;

    private sealed class HookedOpener : IUrlOpener
    {
        public Action? OnOpen { get; set; }
        public bool Result { get; set; } = true;

        public bool Open(string url)
        {
            OnOpen?.Invoke();
            return Result;
        }
    }

    public WindowFrontTests() => _desk.Windows.Add(new DesktopWindow(User, @"C:\Apps\editor.exe", null));

    private WindowFront Front() => new(_desk, () => ChromeExe, () => _locked, () => _fullscreen, _log.Enqueue, _time,
        sleep: t =>
        {
            _time.Advance(t);
            _onSleep?.Invoke();
        }, background: _background.Add);

    private PcRequestExecutor Executor(WindowFront? front) =>
        new(new FakeLock(), () => _locked, _log.Enqueue, _time, urls: _opener, apps: _catalog, appLauncher: _opener, processes: new FakeProcesses(), front: front);

    private Task<PipePcResponse> Run(string action, string target, string id = "r-1") =>
        Executor(Front()).ExecuteAsync(new PipePcRequest(id, "run", action, target, null));

    private static string? Window(PipePcResponse r) => r.Data?.GetProperty("window").GetString();

    private void Opens(IntPtr handle, string? exe, string? appId = null) => _opener.OnOpen = () => _desk.Windows.Add(new DesktopWindow(handle, exe, appId));

    // ------------------------------------------------------------------ opening

    [Fact]
    public async Task A_new_window_opened_behind_is_brought_forward_and_reported_in_front()
    {
        Opens(10, Steam.ExePath);
        var r = await Run("pc_open_app", Steam.Id);
        Assert.Equal((true, "done", "front"), (r.Ok, r.Code, Window(r)));
        Assert.Equal([(10, FrontStep.Set), (10, FrontStep.Attach)], _desk.Steps);
        Assert.Empty(_desk.Flashed);
    }

    [Fact]
    public async Task A_window_Windows_already_put_in_front_is_left_alone()
    {
        _opener.OnOpen = () =>
        {
            _desk.Windows.Add(new DesktopWindow(10, Steam.ExePath, null));
            _desk.Front = 10;
        };
        Assert.Equal("front", Window(await Run("pc_open_app", Steam.Id)));
        Assert.Empty(_desk.Steps);
    }

    [Fact]
    public async Task When_no_step_works_it_is_done_but_behind_and_the_taskbar_button_flashes()
    {
        _desk.Works = null;
        Opens(10, Steam.ExePath);
        var r = await Run("pc_open_app", Steam.Id);
        Assert.Equal((true, "done", "behind"), (r.Ok, r.Code, Window(r)));
        Assert.Equal([FrontStep.Set, FrontStep.Attach, FrontStep.Restore], _desk.Steps.Select(s => s.Step));
        Assert.Equal([10], _desk.Flashed);
    }

    [Fact]
    public async Task A_window_that_loses_the_front_again_at_once_is_not_reported_in_front()
    {
        _onSleep = () => _desk.Front = User;
        Opens(10, Steam.ExePath);
        Assert.Equal("behind", Window(await Run("pc_open_app", Steam.Id)));
    }

    [Fact]
    public async Task An_app_already_running_gets_its_topmost_window_after_a_second()
    {
        _desk.Windows.Add(new DesktopWindow(20, Steam.ExePath, null));
        _desk.Windows.Add(new DesktopWindow(21, Steam.ExePath, null));
        var started = _time.GetTimestamp();
        Assert.Equal("front", Window(await Run("pc_open_app", Steam.Id)));
        Assert.Equal(20, _desk.Front);
        Assert.InRange(_time.GetElapsedTime(started), WindowFront.NewWindowGrace, TimeSpan.FromSeconds(3));
    }

    [Fact]
    public async Task A_page_comes_forward_in_the_default_browser_never_in_an_installed_web_app()
    {
        _desk.Windows.Add(new DesktopWindow(30, ChromeExe, "Chrome._crx_abc"));
        _desk.Windows.Add(new DesktopWindow(31, ChromeExe, "Chrome"));
        Assert.Equal("front", Window(await Run("pc_open_site", "example.org")));
        Assert.Equal(31, _desk.Front);
        Assert.Equal("front", Window(await Run("pc_web_search", "hava", "r-2")));
    }

    [Fact]
    public async Task A_new_browser_window_behind_an_old_one_in_front_still_comes_forward()
    {
        _desk.Windows.Add(new DesktopWindow(31, ChromeExe, "Chrome"));
        _desk.Front = 31;
        Opens(32, ChromeExe, "Chrome");
        Assert.Equal("front", Window(await Run("pc_open_site", "example.org")));
        Assert.Equal(32, _desk.Front);
    }

    [Fact]
    public async Task Locked_or_without_the_window_part_the_answer_is_the_old_one()
    {
        _locked = true;
        Opens(10, Steam.ExePath);
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await Run("pc_open_app", Steam.Id));
        _locked = false;
        Assert.Equal(new PipePcResponse("r-2", true, "done"), await Executor(null).ExecuteAsync(new PipePcRequest("r-2", "run", "pc_open_app", Steam.Id, null)));
        Assert.Empty(_desk.Steps);
    }

    [Fact]
    public async Task A_failed_open_looks_for_no_window()
    {
        _opener.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Run("pc_open_app", Steam.Id));
        Assert.Empty(_background);
    }

    [Fact]
    public async Task A_slow_app_is_unknown_in_time_and_comes_forward_later()
    {
        var started = _time.GetTimestamp();
        Assert.Equal("unknown", Window(await Run("pc_open_app", Steam.Id)));
        Assert.InRange(_time.GetElapsedTime(started), TimeSpan.Zero, TimeSpan.FromSeconds(6));
        _onSleep = () =>
        {
            if (_desk.Windows.Count == 1 && _time.GetElapsedTime(started) > TimeSpan.FromSeconds(12)) _desk.Windows.Add(new DesktopWindow(10, Steam.ExePath, null));
        };
        Assert.Single(_background)();
        Assert.Equal(10, _desk.Front);
    }

    [Theory]
    [InlineData("user")]
    [InlineData("locked")]
    [InlineData("fullscreen")]
    [InlineData("newer")]
    public async Task A_late_window_does_not_disturb(string what)
    {
        var front = Front();
        var ex = Executor(front);
        await ex.ExecuteAsync(new PipePcRequest("r-1", "run", "pc_open_app", Steam.Id, null));
        if (what == "user") _desk.Front = 99;
        if (what == "locked") _locked = true;
        if (what == "fullscreen") _fullscreen = true;
        if (what == "newer") front.Look();
        _desk.Windows.Add(new DesktopWindow(10, Steam.ExePath, null));
        _background[0]();
        Assert.Empty(_desk.Steps);
    }

    [Fact]
    public async Task A_game_or_a_close_ends_the_watch_of_a_slow_app()
    {
        var ex = Executor(Front());
        await ex.ExecuteAsync(new PipePcRequest("r-1", "run", "pc_open_app", Steam.Id, null));
        await ex.ExecuteAsync(new PipePcRequest("r-2", "run", "pc_close_app", Excel.Id, null));
        _desk.Windows.Add(new DesktopWindow(10, Steam.ExePath, null));
        _background[0]();
        Assert.Empty(_desk.Steps);
    }

    [Fact]
    public async Task The_main_window_after_a_splash_screen_comes_forward_too()
    {
        Opens(10, Steam.ExePath);
        Assert.Equal("front", Window(await Run("pc_open_app", Steam.Id)));
        // The splash closes, Windows goes back to the user's window, the main window opens behind it.
        _desk.Windows.RemoveAll(w => w.Handle == 10);
        _desk.Front = User;
        _desk.Windows.Add(new DesktopWindow(11, SteamHelper, null));
        Assert.Single(_background)();
        Assert.Equal(11, _desk.Front);
    }

    [Fact]
    public async Task A_user_who_went_back_to_his_window_is_not_disturbed_by_the_apps_next_window()
    {
        Opens(10, Steam.ExePath);
        await Run("pc_open_app", Steam.Id);
        _desk.Front = User; // window 10 is still there: the user chose this
        _desk.Windows.Add(new DesktopWindow(11, SteamHelper, null));
        var steps = _desk.Steps.Count;
        _background[0]();
        Assert.Equal(steps, _desk.Steps.Count);
    }

    [Fact]
    public async Task A_splash_that_closes_meanwhile_is_neither_behind_nor_flashed()
    {
        _desk.Works = null;
        Opens(10, Steam.ExePath);
        _onSleep = () =>
        {
            if (_desk.Steps.Count > 0) _desk.Windows.RemoveAll(w => w.Handle == 10);
        };
        Assert.Equal("unknown", Window(await Run("pc_open_app", Steam.Id)));
        Assert.Empty(_desk.Flashed);
    }

    [Fact]
    public async Task A_new_window_later_than_the_grace_still_comes_forward()
    {
        _desk.Windows.Add(new DesktopWindow(20, Steam.ExePath, null));
        Assert.Equal("front", Window(await Run("pc_open_app", Steam.Id)));
        _desk.Windows.Add(new DesktopWindow(21, Steam.ExePath, null));
        _background[0]();
        Assert.Equal(21, _desk.Front);
    }

    [Fact]
    public async Task The_answer_stays_inside_the_services_wait_even_with_a_slow_app_list()
    {
        _desk.Works = null;
        _catalog.OnCall = () => _time.Advance(TimeSpan.FromSeconds(3.4));
        Opens(10, Steam.ExePath);
        var started = _time.GetTimestamp();
        Assert.Equal("unknown", Window(await Run("pc_open_app", Steam.Id)));
        Assert.InRange(_time.GetElapsedTime(started), TimeSpan.Zero, TimeSpan.FromSeconds(8));
        // Focus: the time is up as well, and nothing is claimed.
        started = _time.GetTimestamp();
        Assert.Equal(new PipePcResponse("r-2", false, "failed"), await Run("pc_focus_app", Steam.Id, "r-2"));
        Assert.InRange(_time.GetElapsedTime(started), TimeSpan.Zero, TimeSpan.FromSeconds(8));
    }

    // ------------------------------------------------------------------ "öne getir"

    [Theory]
    [InlineData(FrontStep.Attach, true, "done", "front")]
    [InlineData(null, false, "failed", "behind")]
    public async Task Focus_is_done_only_with_the_window_in_front(FrontStep? works, bool ok, string code, string window)
    {
        _desk.Works = works;
        _desk.Windows.Add(new DesktopWindow(20, Steam.ExePath, null));
        var r = await Run("pc_focus_app", Steam.Id);
        Assert.Equal((ok, code, window), (r.Ok, r.Code, Window(r)));
        Assert.Equal(works is null ? [20] : [], _desk.Flashed);
    }

    [Fact]
    public async Task Focus_of_an_app_that_does_not_run_or_has_no_window_opens_nothing()
    {
        _opener.OnOpen = () => Assert.Fail("opened");
        Assert.Equal(new PipePcResponse("r-1", false, "not_found"), await Run("pc_focus_app", Steam.Id));
        _desk.Running.Add((SteamHelper, null));
        _desk.Running.Add((@"C:\Windows\System32\x.exe", Calc.Id));
        foreach (var (app, id) in new[] { (Steam, "r-2"), (Calc, "r-2b") })
        {
            var r = await Run("pc_focus_app", app.Id, id);
            Assert.Equal((false, "failed", "none"), (r.Ok, r.Code, Window(r)));
        }
        Assert.Equal(new PipePcResponse("r-3", false, "not_found"), await Run("pc_focus_app", "nope", "r-3"));
        _locked = true;
        Assert.Equal(new PipePcResponse("r-4", false, "locked"), await Run("pc_focus_app", Steam.Id, "r-4"));
        _locked = false;
        Assert.Equal(new PipePcResponse("r-5", false, "unsupported"), await Executor(null).ExecuteAsync(new PipePcRequest("r-5", "run", "pc_focus_app", Steam.Id, null)));
    }

    [Fact]
    public async Task Focus_takes_a_window_on_another_virtual_desktop_only_without_a_drawn_one()
    {
        _desk.Windows.Add(new DesktopWindow(20, Steam.ExePath, null, Cloaked: true));
        _desk.Windows.Add(new DesktopWindow(21, Steam.ExePath, null));
        await Run("pc_focus_app", Steam.Id);
        Assert.Equal(21, _desk.Front);
        _desk.Windows.RemoveAt(2);
        await Run("pc_focus_app", Steam.Id, "r-2");
        Assert.Equal(20, _desk.Front);
    }

    // ------------------------------------------------------------------ which window

    [Fact]
    public void Rank_knows_the_app_its_helper_and_its_neighbours()
    {
        int Rank(PcAppEntry app, string? exe, string? id = null) => WindowTarget.ForApp(app, _catalog.Entries).Rank(new DesktopWindow(5, exe, id));
        Assert.Equal(3, Rank(Calc, @"C:\Windows\System32\ApplicationFrameHost.exe", Calc.Id));
        Assert.Equal(0, Rank(Calc, @"C:\Windows\System32\ApplicationFrameHost.exe", "Other!App"));
        Assert.Equal(2, Rank(Steam, @"c:\program files (x86)\steam\STEAM.EXE"));
        Assert.Equal(1, Rank(Steam, @"C:\Program Files (x86)\Steam\bin\cef\cef.win64\steamwebhelper.exe"));
        Assert.Equal(0, Rank(Steam, @"C:\Program Files (x86)\Steam\steamapps\common\Game\game.exe"));
        // Same folder: another program (Word is not open, Excel is).
        Assert.Equal(0, Rank(Word, Excel.ExePath));
        Assert.Equal(0, Rank(Word, @"C:\Program Files\Office\OTHER.EXE"));
        // The same exe with another listed app's id is that app's window.
        Assert.Equal(0, Rank(Chrome, ChromeExe, Calc.Id));
        // A launcher stub (no exe known): the exe named like the app.
        Assert.Equal(1, Rank(Discord, @"C:\Users\u\AppData\Local\Discord\app-1.0\Discord.exe"));
        Assert.Equal(0, Rank(Discord, @"C:\Apps\editor.exe"));
        Assert.Equal(0, Rank(Steam, null));
        // A launcher beside the real exe, which has the app's name.
        Assert.Equal(1, Rank(BattleNet, @"C:\Program Files (x86)\Battle.net\Battle.net.exe"));
        // A general folder: a program below it is no helper.
        var tool = new PcAppEntry("foo", "Foo", false, @"D:\Tools\foo.exe");
        Assert.Equal(0, Rank(tool, @"D:\Tools\Bar\bar.exe"));
        // An exe right below a shared folder says nothing about its neighbours.
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        Assert.Equal(0, Rank(new PcAppEntry("x", "X", false, pf + @"\x.exe"), pf + @"\Other\other.exe"));
    }

    [Fact]
    public void The_control_panel_is_not_a_window_of_the_file_explorer()
    {
        const string exe = @"C:\Windows\explorer.exe";
        var target = WindowTarget.ForApp(new PcAppEntry("Microsoft.Windows.Explorer", "Dosya Gezgini", false, null), []);
        // Ids as read from the windows: a folder carries none, the Control Panel and its pages carry their own.
        var folder = new DesktopWindow(10, exe, Win32DesktopWindows.FolderWindowId(null));
        var panel = new DesktopWindow(11, exe, Win32DesktopWindows.FolderWindowId("Microsoft.Windows.ControlPanel"));
        Assert.True(target.Rank(folder) > 0);
        Assert.Equal(0, target.Rank(panel));

        // The panel is topmost, the folder is taken; with the panel alone nothing is brought forward.
        _desk.Windows.InsertRange(0, [panel, folder]);
        Assert.Equal(WindowPlace.Front, Front().BringForward(target, _time.GetTimestamp()));
        Assert.Equal(10, _desk.Front);
        _desk.Windows.Remove(folder);
        _desk.Front = User;
        _desk.Running.Add((exe, null));
        Assert.Equal(WindowPlace.NotRunning, Front().BringForward(target, _time.GetTimestamp()));
        Assert.Equal(User, _desk.Front);
    }
}
