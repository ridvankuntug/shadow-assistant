using System.Drawing;
using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>"Shadow'a konuş" in the mini window (T41.2); the window itself (MiniForm) is a fake.</summary>
public sealed class MiniTalkTests
{
    private static readonly Uri Ui = new("https://pi.example:8443/");
    private const string Cancel = """{"type":"cancel"}""";
    private readonly ManualTime _clock = new();
    private readonly List<FakeWindow> _windows = [];
    private readonly List<string> _balloons = [];
    private readonly MiniTalk _talk;
    private bool _gameMode;
    private bool _escRefused;
    private int _opened;
    private Action? _esc;

    public MiniTalkTests()
    {
        _talk = new MiniTalk(ui =>
        {
            Assert.Equal(Ui, ui);
            _windows.Add(new FakeWindow());
            return _windows[^1];
        }, () => _gameMode, pressed =>
        {
            if (_escRefused) return null;
            Assert.Null(_esc);
            _esc = pressed;
            return new Undo(() => _esc = null);
        }, () => _opened++, _balloons.Add, _ => { }, _clock);
    }

    private FakeWindow Window => _windows[^1];

    private void Press() => _talk.Talk(Ui, TalkSource.Hotkey, TalkEnd.Press);

    private void Page(string view, bool listening = false, int height = 100) =>
        Window.Send(JsonSerializer.Serialize(new { type = "view", view, height, listening }));

    /// <summary>A window whose page is up and shows nothing.</summary>
    private void Open()
    {
        Press();
        Page("hidden");
        Page("bubble", listening: true);
        Page("hidden");
        Window.Posted.Clear();
    }

    [Fact]
    public void First_press_opens_the_window_and_talks_once_the_page_is_up()
    {
        Press();
        Assert.Equal("opening", Window.Shown);
        Assert.NotNull(_esc);
        Assert.Empty(Window.Posted);
        Page("hidden");
        Assert.Equal(["""{"type":"talk","end":"press"}"""], Window.Posted);
        Assert.Equal("opening", Window.Shown); // no gap before the page answers
        Page("bubble", listening: true, height: 54);
        Assert.Equal("Bubble 54", Window.Shown);
    }

    [Fact]
    public void Every_press_goes_to_the_open_page_from_the_menu_too()
    {
        Open();
        Press();
        _talk.Talk(Ui, TalkSource.Menu, TalkEnd.Press);
        Assert.Equal(2, Window.Posted.Count);
        Assert.Single(_windows);
    }

    [Fact]
    public void A_second_press_or_Esc_before_the_page_is_up_takes_the_talk_back()
    {
        Press();
        Press();
        Assert.Null(Window.Shown);
        Assert.Null(_esc);
        Page("hidden");
        Assert.Empty(Window.Posted);

        _talk.Dispose();
        Press();
        _esc!();
        Assert.Null(_esc);
        Assert.Null(Window.Shown);
        Press(); // the same window, a new talk
        Page("hidden");
        Assert.Single(Window.Posted);
        Assert.Equal(2, _windows.Count);
    }

    [Fact]
    public void Esc_is_held_only_while_the_page_listens_and_cancels_there()
    {
        Open();
        Assert.Null(_esc);
        Page("bubble", listening: true);
        _esc!();
        Assert.Equal(["""{"type":"cancel"}"""], Window.Posted);
        Page("bubble"); // sent: thinking
        Assert.Null(_esc);
        Page("panel", listening: true); // a card answered by voice
        Assert.NotNull(_esc);
        Page("panel");
        Assert.Null(_esc);
    }

    [Fact]
    public void Without_the_Esc_key_it_still_works()
    {
        _escRefused = true;
        Open();
        Page("bubble", listening: true);
        Assert.Equal("Bubble 100", Window.Shown);
    }

    [Fact]
    public void Closes_after_ten_minutes_without_use_not_while_something_is_shown()
    {
        Open();
        _clock.Advance(MiniTalk.UnusedFor - TimeSpan.FromSeconds(1));
        _talk.Tick();
        Assert.False(Window.Disposed);
        Page("panel"); // e.g. a card that waits
        _clock.Advance(MiniTalk.UnusedFor * 2);
        _talk.Tick();
        Assert.False(Window.Disposed);
        Page("hidden");
        _talk.Tick();
        Assert.False(Window.Disposed);
        _clock.Advance(MiniTalk.UnusedFor);
        _talk.Tick();
        Assert.True(Window.Disposed);
        Press();
        Assert.Equal(2, _windows.Count);
        Assert.Empty(_balloons);
    }

    [Theory]
    [InlineData("hidden")]
    [InlineData("bubble")]
    [InlineData("setup")]
    public void Game_mode_closes_it(string view)
    {
        Open();
        Page(view, listening: view == "bubble");
        _gameMode = true;
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Null(_esc);
        Press();
        Assert.Single(_windows);
        Assert.Equal([MiniTalk.GameModeText], _balloons);
    }

    [Fact]
    public void Game_mode_lets_an_answer_end_first()
    {
        Open();
        Page("panel");
        _gameMode = true;
        _talk.Tick();
        Assert.False(Window.Disposed);
        Page("hidden");
        _talk.Tick();
        Assert.True(Window.Disposed);
    }

    [Fact]
    public void Game_mode_ends_a_recording_over_a_card_and_keeps_the_card()
    {
        Open();
        Page("panel", listening: true); // the card is being answered by voice
        _gameMode = true;
        _talk.Tick();
        Assert.Equal([Cancel], Window.Posted);
        Page("panel"); // the page dropped the recording
        _talk.Tick();
        Assert.False(Window.Disposed);
        Assert.Null(_esc);
        Assert.Single(Window.Posted);
        Page("hidden");
        _talk.Tick();
        Assert.True(Window.Disposed);
    }

    [Fact]
    public void Game_mode_closes_a_page_that_does_not_end_its_recording()
    {
        Open();
        Page("panel", listening: true);
        _gameMode = true;
        _talk.Tick();
        Assert.False(Window.Disposed);
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Null(_esc);
    }

    [Fact]
    public void A_page_that_does_not_answer_the_first_talk_is_closed_with_a_message()
    {
        Press();
        Page("hidden");
        _clock.Advance(MiniTalk.AnswerWait - TimeSpan.FromSeconds(1));
        _talk.Tick();
        Assert.False(Window.Disposed);
        _clock.Advance(TimeSpan.FromSeconds(1));
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Null(_esc);
        Assert.Equal([MiniTalk.NoAnswerText], _balloons);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Esc_or_a_second_press_before_the_page_answers_takes_the_talk_back(bool esc)
    {
        Press();
        Page("hidden");
        Window.Posted.Clear();
        if (esc) _esc!();
        else Press();
        Assert.Equal([Cancel], Window.Posted);
        Assert.Null(Window.Shown);
        Assert.Null(_esc);
        _clock.Advance(MiniTalk.AnswerWait);
        _talk.Tick();
        Assert.False(Window.Disposed);
        Assert.Empty(_balloons);
    }

    [Fact]
    public void The_page_hears_when_the_pointer_comes_or_goes_while_it_is_shown()
    {
        const string over = """{"type":"pointer","over":true}""", away = """{"type":"pointer","over":false}""";
        Open();
        Window.PointerOver = true;
        _talk.Tick();
        Assert.Empty(Window.Posted); // hidden
        Page("panel");
        _talk.Tick();
        _talk.Tick();
        Assert.Equal([over], Window.Posted);
        Page("hidden"); // the page forgets it, so it is told again
        Page("panel");
        _talk.Tick();
        Window.PointerOver = false;
        _talk.Tick();
        Assert.Equal([over, over, away], Window.Posted);
    }

    [Fact]
    public void A_page_that_never_reports_is_closed_with_a_message()
    {
        Press();
        _clock.Advance(MiniTalk.OpenWait - TimeSpan.FromSeconds(1));
        _talk.Tick();
        Window.Send("""{"type":"other"}""");
        Assert.False(Window.Disposed);
        _clock.Advance(TimeSpan.FromSeconds(1));
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Null(_esc);
        Assert.Equal([MiniTalk.NoAnswerText], _balloons);
    }

    [Fact]
    public void A_failed_window_is_closed_says_why_and_the_next_press_opens_a_new_one()
    {
        Press();
        Window.Fail(MiniForm.RuntimeMissingText);
        Assert.True(Window.Disposed);
        Assert.Null(_esc);
        Assert.Equal([MiniForm.RuntimeMissingText], _balloons);
        Press();
        Assert.Equal(2, _windows.Count);
    }

    [Fact]
    public void The_connection_form_shows_at_once_and_enlarge_opens_the_full_UI()
    {
        Press();
        Page("setup", height: 520);
        Assert.Equal("Setup 520", Window.Shown);
        Assert.Null(_esc);
        Window.Send("""{"type":"open"}""");
        Assert.Equal(1, _opened);
    }

    [Theory]
    [InlineData("")]
    [InlineData("null")]
    [InlineData("\"view\"")]
    [InlineData("""{"type":"view"}""")]
    [InlineData("""{"type":"view","view":"full","height":1,"listening":false}""")]
    [InlineData("""{"type":"view","view":"panel","height":"1","listening":false}""")]
    [InlineData("""{"type":"view","view":"panel","height":1.5,"listening":false}""")]
    [InlineData("""{"type":"view","view":"panel","height":1,"listening":1}""")]
    public void Unknown_messages_are_nothing(string json) => Assert.Null(MiniMessage.Parse(json));

    [Theory]
    [InlineData("https://pi.example:8443/?mini", true)]
    [InlineData("https://PI.example:8443/other", true)]
    [InlineData("https://pi.example/", false)]
    [InlineData("http://pi.example:8443/", false)]
    [InlineData("https://pi.example.evil.example:8443/", false)]
    [InlineData("https://pi.example:8443@evil.example/", false)]
    [InlineData("https://user@pi.example:8443/", false)]
    [InlineData("about:blank", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Only_the_configured_address_is_its_own(string? address, bool own) => Assert.Equal(own, MiniOrigin.IsOwn(Ui, address));

    [Theory]
    [InlineData("https://example.org/a", true, true)]
    [InlineData("http://example.org/", true, true)]
    [InlineData("https://example.org/a", false, false)]
    [InlineData("file:///C:/Windows/notepad.exe", true, false)]
    [InlineData("ms-settings:", true, false)]
    [InlineData("nonsense", true, false)]
    public void Only_clicked_web_links_go_to_the_browser(string address, bool byUser, bool opens) =>
        Assert.Equal(opens, MiniOrigin.OpensInBrowser(address, byUser));

    [Fact]
    public void The_page_is_the_mini_view_of_the_configured_UI() =>
        Assert.Equal("https://pi.example:8443/?mini", MiniOrigin.PageUrl(Ui).AbsoluteUri);

    [Fact]
    public void Placed_bottom_right_above_the_taskbar_and_scaled()
    {
        var area = new Rectangle(0, 0, 1920, 1040);
        Assert.Equal(new Rectangle(1920 - 12 - 220, 1040 - 12 - 54, 220, 54), MiniPlacement.Bounds(area, 96, MiniView.Bubble, 54));
        Assert.Equal(new Rectangle(1920 - 18 - 570, 1040 - 18 - 300, 570, 300), MiniPlacement.Bounds(area, 144, MiniView.Panel, 200));
        // Never larger than the screen, never a sliver.
        Assert.Equal(1040 - 24, MiniPlacement.Bounds(area, 96, MiniView.Panel, 5000).Height);
        Assert.Equal(40, MiniPlacement.Bounds(area, 96, MiniView.Panel, 0).Height);
    }

    private sealed class FakeWindow : IMiniWindow
    {
        public event Action<string>? Message;
        public event Action<string>? Failed;
        public string? Shown { get; private set; }
        public List<string> Posted { get; } = [];
        public bool Disposed { get; private set; }
        public bool PointerOver { get; set; }

        public void Send(string json) => Message?.Invoke(json);
        public void Fail(string text) => Failed?.Invoke(text);
        public void ShowView(MiniView view, int height) => Shown = $"{view} {height}";
        public void ShowOpening() => Shown = "opening";
        public void HideView() => Shown = null;
        public void Post(string json) => Posted.Add(json);
        public void Dispose() => Disposed = true;
    }

    private sealed class Undo(Action undo) : IDisposable
    {
        public void Dispose() => undo();
    }
}
