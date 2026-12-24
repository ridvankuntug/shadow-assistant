using System.Collections.Concurrent;
using ShadowTray;

namespace ShadowTray.Tests;

public sealed class TalkPressTests
{
    private const string ChromeExe = @"C:\Program Files\Google\Chrome\Application\chrome.exe";
    private const string FirefoxExe = @"C:\Program Files\Mozilla Firefox\firefox.exe";
    private const string PttUrl = "https://pi.example:8443/#ptt";
    private static readonly Uri Ui = new("https://pi.example:8443/");
    private static readonly IntPtr User = 1, Page = 10;

    private readonly FakeDesktop _desk = new() { Front = User };
    private readonly ManualTime _time = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly List<string> _balloons = [];
    private readonly List<Action> _work = [];
    private readonly FakeOpener _pages = new();
    private readonly FakePrograms _programs = new();
    private readonly List<IntPtr> _signals = [];
    private string? _browser = ChromeExe;
    private bool _gameMode;
    private Action? _onSleep;

    private sealed class FakePrograms : IGameLauncher
    {
        public List<(string Target, string? Arguments)> Launched { get; } = [];
        public bool Result { get; set; } = true;
        public Action? OnLaunch { get; set; }

        public bool Launch(string target, string? arguments)
        {
            Launched.Add((target, arguments));
            OnLaunch?.Invoke();
            return Result;
        }
    }

    public TalkPressTests() => Add(User, @"C:\Apps\editor.exe", "Shadow");

    private void Add(IntPtr handle, string exe, string title, string? appId = null)
    {
        _desk.Windows.Add(new DesktopWindow(handle, exe, appId));
        _desk.Titles[handle] = title;
    }

    private TalkPress Talk()
    {
        void Sleep(TimeSpan t)
        {
            _time.Advance(t);
            _onSleep?.Invoke();
        }
        var front = new WindowFront(_desk, () => _browser, () => false, () => false, _log.Enqueue, _time, Sleep, background: _ => { });
        return new TalkPress(_desk, front, () => _browser, () => _gameMode, _pages, _programs, () =>
        {
            _signals.Add(_desk.Front);
            return true;
        }, _balloons.Add, _log.Enqueue, _time, Sleep, _work.Add);
    }

    private void PressAndRun()
    {
        Talk().Press(Ui);
        Assert.Single(_work)();
    }

    [Fact]
    public void The_open_page_comes_forward_and_gets_the_signal()
    {
        Add(Page, ChromeExe, "Shadow");
        PressAndRun();
        Assert.Equal([Page], _signals);
        Assert.Empty(_programs.Launched);
        Assert.Empty(_pages.Opened);
    }

    [Fact]
    public void Already_in_front_it_gets_the_signal_at_once()
    {
        Add(Page, ChromeExe, "Shadow - Google Chrome");
        _desk.Front = Page;
        var before = _time.GetTimestamp();
        PressAndRun();
        Assert.Equal([Page], _signals);
        Assert.Empty(_desk.Steps);
        Assert.Equal(before, _time.GetTimestamp());
    }

    [Fact]
    public void A_page_that_stays_behind_gets_no_key_and_flashes()
    {
        _desk.Works = null;
        Add(Page, ChromeExe, "Shadow");
        PressAndRun();
        Assert.Empty(_signals);
        Assert.Equal([Page], _desk.Flashed);
        Assert.Empty(_programs.Launched);
    }

    [Fact]
    public void A_tab_changed_while_the_window_came_forward_gets_no_key()
    {
        Add(Page, ChromeExe, "Shadow - Google Chrome");
        _onSleep = () => _desk.Titles[Page] = "Mail - Google Chrome";
        PressAndRun();
        Assert.Equal(Page, _desk.Front);
        Assert.Empty(_signals);
    }

    [Fact]
    public void A_dialog_of_the_browser_in_front_gets_no_key()
    {
        Add(Page, ChromeExe, "Shadow");
        _desk.Front = 11;
        _desk.Owner[11] = Page;
        PressAndRun();
        Assert.Empty(_signals);
    }

    [Fact]
    public void Without_the_page_the_browsers_app_window_opens_at_ptt()
    {
        Add(20, ChromeExe, "Shadow of the Colossus - Google Chrome");
        _programs.OnLaunch = () => Add(Page, ChromeExe, "Shadow", "Chrome._crx_x");
        PressAndRun();
        Assert.Equal([(ChromeExe, $"\"--app={PttUrl}\"")], _programs.Launched);
        Assert.Empty(_pages.Opened);
        Assert.Empty(_signals); // the hash starts it
        Assert.Equal(Page, _desk.Front);
    }

    [Fact]
    public void A_slow_app_window_never_brings_another_browser_window_forward()
    {
        Add(20, ChromeExe, "Mail - Google Chrome");
        PressAndRun();
        Assert.Empty(_desk.Steps);
        Assert.Equal(User, _desk.Front);
    }

    [Fact]
    public void Another_browser_or_a_failed_app_window_opens_the_address_normally()
    {
        _programs.Result = false;
        PressAndRun();
        Assert.Equal([PttUrl], _pages.Opened);

        _work.Clear();
        _browser = FirefoxExe;
        PressAndRun();
        Assert.Equal([PttUrl, PttUrl], _pages.Opened);
        Assert.Single(_programs.Launched);
        Assert.Empty(_balloons);
    }

    [Fact]
    public void Nothing_could_be_opened_says_so()
    {
        _browser = null;
        _pages.Result = false;
        PressAndRun();
        Assert.Equal([TalkPress.OpenFailedText], _balloons);
    }

    [Fact]
    public void Game_mode_opens_nothing_and_says_why()
    {
        _gameMode = true;
        Add(Page, ChromeExe, "Shadow");
        Talk().Press(Ui);
        Assert.Empty(_work);
        Assert.Equal([TalkPress.GameModeText], _balloons);
    }

    [Fact]
    public void Presses_are_dropped_until_the_page_shows_its_title()
    {
        var talk = Talk();
        _programs.OnLaunch = () => Add(Page, ChromeExe, "pi.example");
        var tried = 0;
        _onSleep = () =>
        {
            talk.Press(Ui);
            if (++tried == 5) _desk.Titles[Page] = "Shadow";
        };
        talk.Press(Ui);
        _work[0]();
        Assert.True(tried >= 5);
        Assert.Single(_work);
        Assert.Single(_programs.Launched);

        // Then the next one sends.
        _onSleep = null;
        talk.Press(Ui);
        _work[1]();
        Assert.Equal([Page], _signals);
    }

    [Fact]
    public void A_page_that_never_loads_blocks_the_key_only_for_a_while()
    {
        var talk = Talk();
        var started = _time.GetTimestamp();
        talk.Press(Ui);
        _work[0]();
        Assert.InRange(_time.GetElapsedTime(started), TalkPress.PageWait, TalkPress.PageWait + TimeSpan.FromSeconds(1));
        talk.Press(Ui);
        Assert.Equal(2, _work.Count);
    }

    [Fact]
    public void Titles_are_not_logged()
    {
        Add(20, ChromeExe, "Private page - Google Chrome");
        Add(Page, ChromeExe, "Shadow");
        PressAndRun();
        Assert.DoesNotContain(_log, l => l.Contains("Private", StringComparison.Ordinal) || l.Contains("pi.example", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("Shadow", true)]
    [InlineData("Shadow - Google Chrome", true)]
    [InlineData("Shadow - Brave", true)]
    [InlineData("Shadow — Mozilla Firefox", true)]
    [InlineData("Shadow - Microsoft\u200B Edge", true)]
    [InlineData("Shadow - Kişisel - Microsoft\u200B Edge", true)]
    [InlineData("Shadow and 2 more pages - Personal - Microsoft\u200B Edge", true)]
    [InlineData("Shadow ve 2 sayfa daha - Kişisel - Microsoft\u200B Edge", true)]
    [InlineData("", false)]
    [InlineData("shadow", false)]
    [InlineData("Shadow DOM - Google Chrome", false)]
    [InlineData("Shadow - Wikipedia - Google Chrome", false)]
    [InlineData("The Shadow - Google Chrome", false)]
    [InlineData("Shadow - Google Chrome (Incognito)", false)]
    [InlineData("Shadow - Notepad", false)]
    public void Only_the_exact_titles_are_the_page(string title, bool expected) => Assert.Equal(expected, TalkPage.IsTitle(title));

    [Fact]
    public void App_arguments_only_for_known_browsers_and_a_safe_address()
    {
        Assert.Equal($"\"--app={PttUrl}\"", TalkPage.AppArguments(@"C:\x\MSEDGE.EXE", PttUrl));
        Assert.Null(TalkPage.AppArguments(FirefoxExe, PttUrl));
        Assert.Null(TalkPage.AppArguments(ChromeExe, "https://pi.example/\" --other"));
    }
}
