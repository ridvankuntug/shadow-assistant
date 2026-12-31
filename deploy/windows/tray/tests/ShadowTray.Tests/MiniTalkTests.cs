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
    private int _dropped;
    private readonly List<WakeHead?> _heads = [];
    private readonly List<bool> _busy = [];
    private readonly FakeModels _models = new();
    private readonly List<WakeSound> _kept = [];
    private bool _keepFails;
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
        }, () => _opened++, _balloons.Add, _ => { }, () => _dropped++, _clock)
        {
            Models = _models,
            KeepFalseWake = sound =>
            {
                _kept.Add(sound);
                return !_keepFails;
            },
        };
        _talk.WakeProfile += _heads.Add;
        _talk.BusyChanged += () => _busy.Add(_talk.Busy);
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
    public void Says_when_the_user_is_recorded_by_the_page_and_by_the_tray()
    {
        Open();
        List<bool> listening = [];
        _talk.ListeningChanged += () => listening.Add(_talk.Listening);
        void Now(bool on) => Assert.Equal((on, on), (_talk.Listening, listening[^1]));

        Press();
        Page("bubble", listening: true);
        Now(true);
        Page("bubble");
        Now(false);
        Page("hidden");

        _talk.Talk(Ui, TalkSource.WakeWord, TalkEnd.Silence);
        Now(true);
        Page("bubble");
        Now(true);
        // Sent; the page is still busy with it.
        Window.Send("""{"type":"wakeBusy","busy":true}""");
        _talk.WakeEnded([1]);
        Now(false);
        Assert.True(_talk.Busy);
    }

    [Fact]
    public void Tells_the_page_of_a_call_at_a_change_and_after_every_load()
    {
        const string on = """{"type":"quiet","on":true}""", off = """{"type":"quiet","on":false}""", loaded = """{"type":"wakeBusy","busy":false}""";
        _talk.Quiet = true; // no window yet
        Open();
        Window.Send(loaded);
        Assert.Equal([on], Window.Posted);
        _talk.Quiet = true;
        Window.Send(loaded); // loaded again
        Assert.Equal([on, on], Window.Posted);
        _talk.Quiet = false;
        Window.Send(loaded);
        Assert.Equal([on, on, off], Window.Posted);
        // The key works as always.
        _talk.Quiet = true;
        Press();
        Assert.Equal("""{"type":"talk","end":"press"}""", Window.Posted[^1]);
    }

    [Fact]
    public void Follows_the_microphone_of_the_pages_recording()
    {
        void Microphone(string state) => Window.Send(JsonSerializer.Serialize(new { type = "microphone", state }));
        Open();
        Press();
        Page("bubble", listening: true);
        Assert.False(_talk.WaitingForAudio); // an older page says no more than this
        Microphone("waiting");
        Assert.Equal((true, 0L), (_talk.WaitingForAudio, _talk.Heard));
        Microphone("audio");
        Assert.Equal((false, 1L), (_talk.WaitingForAudio, _talk.Heard));
        Microphone("waiting");
        Microphone("off");
        Assert.Equal((false, 1L), (_talk.WaitingForAudio, _talk.Heard));

        // Not after the end of the recording, nor with the next window.
        Microphone("waiting");
        Page("bubble");
        Assert.False(_talk.WaitingForAudio);
        Page("bubble", listening: true);
        Assert.True(_talk.WaitingForAudio);
        _talk.Dispose();
        Assert.False(_talk.WaitingForAudio);
        Press();
        Page("bubble", listening: true);
        Assert.False(_talk.WaitingForAudio);
        Assert.Null(MiniMessage.Parse("""{"type":"microphone","state":"later"}"""));
        Assert.Null(MiniMessage.Parse("""{"type":"microphone"}"""));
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

    // ------------------------------------------------------------------ the wake word (T42)

    private const string WakeListening = """{"type":"wake","state":"listening"}""", WakeCancel = """{"type":"wake","state":"cancel"}""";
    private const string WakeAudio = """{"type":"wake","state":"audio","mime":"audio/wav","data":"AQID"}""";
    private static readonly byte[] Recording = [1, 2, 3];

    private void Wake() => _talk.Talk(Ui, TalkSource.WakeWord, TalkEnd.Silence);

    [Fact]
    public void The_wake_word_shows_the_open_page_listening_and_hands_over_the_recording()
    {
        Open();
        Wake();
        Assert.True(_talk.Waking);
        Assert.NotNull(_esc);
        Assert.Equal([WakeListening], Window.Posted);
        Page("bubble", listening: true);
        _talk.WakeEnded(Recording);
        Assert.False(_talk.Waking);
        Assert.Equal([WakeListening, WakeAudio], Window.Posted);
        Page("bubble"); // thinking
        Assert.Null(_esc);
        Assert.False(_talk.Busy);
        Assert.Equal(0, _dropped);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void A_recording_waits_for_a_page_that_still_loads(bool endsBefore)
    {
        Wake();
        Assert.Equal("opening", Window.Shown);
        if (endsBefore) _talk.WakeEnded(Recording);
        Page("hidden");
        if (!endsBefore) _talk.WakeEnded(Recording);
        Assert.Equal([WakeListening, WakeAudio], Window.Posted);
        Assert.Equal("opening", Window.Shown);
        Page("bubble", listening: true);
        Assert.Equal("Bubble 100", Window.Shown);
        Assert.Equal(2, Window.Posted.Count);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Nothing_said_closes_it_silently(bool loaded)
    {
        if (loaded) Open();
        Wake();
        if (loaded) Page("bubble", listening: true);
        _talk.WakeEnded(null);
        if (loaded) Page("hidden");
        Assert.Equal(loaded ? [WakeListening, WakeCancel] : [], Window.Posted);
        Assert.Null(Window.Shown);
        Assert.Null(_esc);
        Assert.Empty(_balloons);
        Assert.False(_talk.Busy);
        if (!loaded) Page("hidden"); // the page that goes on loading starts nothing
        Assert.DoesNotContain(WakeListening, loaded ? [] : Window.Posted);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Esc_drops_the_recording(bool loaded)
    {
        if (loaded) Open();
        Wake();
        if (loaded) Page("bubble", listening: true);
        _esc!();
        Assert.Equal(1, _dropped);
        Assert.False(_talk.Waking);
        Assert.Equal(loaded ? [WakeListening, WakeCancel] : [], Window.Posted);
        _talk.WakeEnded(Recording); // raced: not sent
        Assert.DoesNotContain(WakeAudio, Window.Posted);
        Page("hidden");
        Assert.Null(_esc);
        Assert.Null(Window.Shown);
    }

    [Fact]
    public void Esc_after_the_recording_but_before_the_page_is_up_sends_nothing()
    {
        Wake();
        _talk.WakeEnded(Recording);
        _esc!();
        Page("hidden");
        Assert.Empty(Window.Posted);
        Assert.Null(_esc);
    }

    [Fact]
    public void Closing_it_in_the_page_ends_the_recording()
    {
        Open();
        Wake();
        Page("hidden"); // sent before it heard of the wake word
        Assert.Equal(0, _dropped);
        Page("bubble", listening: true);
        Page("hidden");
        Assert.Equal(1, _dropped);
        Assert.Null(_esc);
    }

    [Fact]
    public void Without_a_connection_the_form_shows_and_nothing_is_recorded()
    {
        Wake();
        Page("setup");
        Assert.Equal("Setup 100", Window.Shown);
        Assert.Equal(1, _dropped);
        Wake(); // still the form
        Assert.Equal(2, _dropped);
        Assert.False(_talk.Waking);
        Assert.Single(Window.Posted);
    }

    [Fact]
    public void A_wake_word_during_a_talk_is_dropped()
    {
        Open();
        Press();
        Page("bubble", listening: true);
        Window.Posted.Clear();
        Wake();
        Assert.Equal(1, _dropped);
        Assert.Empty(Window.Posted);
        Assert.False(_talk.Waking);
    }

    [Fact]
    public void Busy_from_the_press_or_the_wake_word_until_sent_and_while_the_page_says_so()
    {
        Press();
        Assert.True(_talk.Busy);
        Page("hidden");
        Page("bubble", listening: true);
        Assert.True(_talk.Busy);
        Page("bubble");
        Assert.False(_talk.Busy);
        Window.Send("""{"type":"wakeBusy","busy":true}""");
        Assert.True(_talk.Busy);
        Window.Send("""{"type":"wakeBusy","busy":true}""");
        Window.Send("""{"type":"wakeBusy","busy":false}""");
        Assert.Equal([true, false, true, false], _busy);
        Window.Send("""{"type":"wakeBusy","busy":true}""");
        _talk.Dispose(); // the page is gone, and with it what it said
        Assert.False(_talk.Busy);
        Assert.False(_busy[^1]);
    }

    /// <summary>"Konuşurken de dinle": the answer on screen gives way to the listening line in the same window.</summary>
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void The_wake_word_cuts_in_while_Shadow_speaks_without_closing_the_window(bool said)
    {
        Open();
        var window = Window;
        Page("panel");
        window.Send("""{"type":"wakeBusy","busy":true,"speaking":true}""");
        Assert.Equal((false, true), (_talk.Busy, _talk.Speaking));
        Assert.False(_busy[^1]); // told, so the listener knows whose voice may follow
        window.History.Clear();
        Wake();
        Assert.True(_talk.Waking);
        Assert.Equal(["""{"type":"wake","state":"listening"}"""], window.Posted);
        Page("bubble", listening: true);
        _talk.WakeEnded(said ? Recording : null);
        Page(said ? "bubble" : "panel"); // thinking, or the answer goes on
        if (!said) Assert.Equal("""{"type":"wake","state":"cancel"}""", window.Posted[^1]);
        Assert.Equal(["Bubble 100", said ? "Bubble 100" : "Panel 100"], window.History);
        Assert.Same(window, Assert.Single(_windows));
        Assert.Null(_esc);
        Assert.Equal(0, _dropped);
        // A card, or a page that does not say it: not listened over.
        window.Send("""{"type":"wakeBusy","busy":true}""");
        Assert.Equal((true, false), (_talk.Busy, _talk.Speaking));
    }

    [Fact]
    public void That_Shadow_speaks_is_told_once_and_forgotten_with_the_window()
    {
        Open();
        _busy.Clear();
        Window.Send("""{"type":"wakeBusy","busy":true,"speaking":true}""");
        Window.Send("""{"type":"wakeBusy","busy":true,"speaking":true}""");
        Assert.Equal([false], _busy);
        _talk.Dispose();
        Assert.Equal([false, false], _busy);
        Assert.False(_talk.Speaking);
    }

    private const string FalseWake = """{"type":"falseWake"}""";

    private WakeSound WakeWithSound()
    {
        var sound = new WakeSound([1], 0.9, "1");
        _talk.Talk(Ui, TalkSource.WakeWord, TalkEnd.Silence, sound);
        return sound;
    }

    [Theory]
    [InlineData("recording")]
    [InlineData("ended")] // the click and the end of the recording cross
    [InlineData("thinking")]
    [InlineData("answer")]
    public void A_wake_called_wrong_is_kept_once_and_its_recording_dropped(string when)
    {
        Open();
        var sound = WakeWithSound();
        Assert.Equal("""{"type":"wake","state":"listening","report":true}""", Assert.Single(Window.Posted));
        Page("bubble", listening: true);
        if (when != "recording") _talk.WakeEnded(when == "ended" ? null : Recording);
        if (when is "thinking" or "answer") Page("bubble");
        if (when == "answer") Page("panel");
        Window.Send(FalseWake);
        Window.Send(FalseWake);
        Assert.Same(sound, Assert.Single(_kept));
        Assert.Equal(when == "recording" ? 1 : 0, _dropped);
        Assert.False(_talk.Waking);
        Page("hidden");
        Assert.Null(Window.Shown);
        Assert.Null(_esc);
        _talk.WakeEnded(Recording); // raced: not sent
        Assert.Equal(when is "thinking" or "answer" ? 1 : 0, Window.Posted.Count(p => p == WakeAudio));
        Window.Send(FalseWake);
        Assert.Single(_kept);
        Assert.Empty(_balloons);
    }

    [Fact]
    public void The_sound_of_a_wake_is_gone_with_the_window_the_next_wake_and_a_press()
    {
        Open();
        WakeWithSound();
        Page("hidden"); // sent before it heard of the wake: the sound stays
        Page("bubble", listening: true);
        Page("hidden");
        Window.Send(FalseWake);
        Assert.Empty(_kept);

        WakeWithSound();
        Page("bubble", listening: true);
        _talk.WakeEnded(Recording);
        Page("panel");
        var second = WakeWithSound();
        Page("bubble", listening: true);
        _talk.WakeEnded(Recording);
        Page("bubble");
        Window.Send(FalseWake);
        Assert.Same(second, Assert.Single(_kept));

        WakeWithSound();
        Page("bubble", listening: true);
        _talk.WakeEnded(Recording);
        Page("panel");
        Press();
        Window.Send(FalseWake);
        Assert.Single(_kept);
    }

    [Fact]
    public void A_wake_that_opened_the_window_can_be_called_wrong_too()
    {
        var sound = WakeWithSound();
        Page("hidden");
        Assert.Contains("report", Assert.Single(Window.Posted));
        Page("bubble", listening: true);
        Window.Send(FalseWake);
        Assert.Same(sound, Assert.Single(_kept));
    }

    [Fact]
    public void A_wake_that_could_not_be_kept_says_so()
    {
        _keepFails = true;
        Open();
        WakeWithSound();
        Page("bubble", listening: true);
        Window.Send(FalseWake);
        Assert.Equal([MiniTalk.FalseWakeFailedText], _balloons);
        Assert.Equal(1, _dropped);
    }

    [Fact]
    public void Game_mode_ends_a_wake_word_turn()
    {
        Open();
        Wake();
        Page("bubble", listening: true);
        _gameMode = true;
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Equal(1, _dropped);
        Wake();
        Assert.Equal(2, _dropped);
        Assert.Empty(_balloons);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void An_old_page_is_noticed_and_gives_Esc_back(bool endsBefore)
    {
        Open();
        Wake();
        if (endsBefore) _talk.WakeEnded(Recording);
        _clock.Advance(MiniTalk.AnswerWait);
        _talk.Tick();
        Assert.True(_talk.WakeUnknown);
        Assert.Null(_esc);
        if (!endsBefore)
        {
            Assert.Empty(_balloons); // not known yet whether anything is said
            _talk.WakeEnded(Recording);
        }
        Assert.False(_talk.Waking);
        Assert.False(_talk.Busy);
        Assert.Equal([MiniTalk.WakeUnknownText], _balloons);
        Press();
        Page("hidden");
        Assert.True(_talk.WakeUnknown);
        Window.Send("""{"type":"wakeProfile","head":null}"""); // updated
        Assert.False(_talk.WakeUnknown);
    }

    [Fact]
    public void An_updated_page_is_found_without_the_user()
    {
        Open();
        Window.Send("""{"type":"wakeBusy","busy":false}""");
        _talk.Dispose();
        Wake();
        Page("hidden");
        _clock.Advance(MiniTalk.AnswerWait);
        _talk.Tick();
        _talk.WakeEnded(null);
        Assert.True(_talk.WakeUnknown);
        Assert.Empty(_balloons);
        var windows = _windows.Count;
        _talk.LoadProfile(Ui);
        Assert.Equal(windows, _windows.Count);
        _clock.Advance(MiniTalk.ProfileWaits[1]);
        _talk.LoadProfile(Ui);
        Assert.Equal(windows + 1, _windows.Count);
        Page("hidden");
        Window.Send("""{"type":"wakeProfile","head":null}""");
        _talk.Tick();
        Assert.False(_talk.WakeUnknown);
        Assert.True(Window.Disposed);
    }

    [Fact]
    public void A_page_without_a_device_key_is_not_taken_for_an_old_one()
    {
        for (var i = 0; i < 2; i++)
        {
            Wake();
            Page("hidden");
            Window.Send("""{"type":"wakeBusy","busy":false}""");
            _talk.WakeEnded(Recording);
            _clock.Advance(MiniTalk.AnswerWait);
            _talk.Tick();
            Assert.False(_talk.WakeUnknown);
            Assert.Null(_esc);
            Assert.False(_talk.Busy);
        }
        Assert.Equal([MiniTalk.NoKeyText], _balloons);
    }

    [Fact]
    public void A_window_that_does_not_open_says_so_once_and_only_when_something_was_said()
    {
        Wake();
        Window.Fail(MiniForm.UnreachableText);
        Assert.True(_talk.Waking); // the recording tells whether it was a false alarm
        Assert.Null(_esc);
        _talk.WakeEnded(null);
        Wake();
        _talk.WakeEnded(null);
        Window.Fail(MiniForm.UnreachableText); // the page went on loading
        Wake();
        _esc!();
        Window.Fail(MiniForm.UnreachableText);
        Wake();
        _talk.WakeEnded(Recording);
        _esc!();
        Window.Fail(MiniForm.UnreachableText);
        Assert.Empty(_balloons);
        Assert.False(_talk.Busy);
        for (var i = 0; i < 2; i++)
        {
            Wake();
            if (i == 0) _talk.WakeEnded(Recording);
            Window.Fail(MiniForm.UnreachableText);
            _talk.WakeEnded(Recording);
        }
        Assert.Equal([MiniForm.UnreachableText], _balloons);
        Press();
        Window.Fail(MiniForm.UnreachableText);
        Assert.Equal(2, _balloons.Count);
        Assert.False(_talk.Waking);
    }

    [Fact]
    public void The_personal_head_of_the_page_is_passed_on()
    {
        Open();
        Window.Send("""{"type":"wakeProfile","head":{"version":"1","sha256":"ab","weights":[1,-2.5],"bias":0.5,"threshold":0.7,"trainedAt":"x","recordings":3}}""");
        Window.Send("""{"type":"wakeProfile","head":{"version":"1","sha256":"ab","weights":[1,"2"],"bias":0.5,"threshold":0.7}}""");
        Window.Send("""{"type":"wakeProfile","head":null}""");
        Assert.Equal(2, _heads.Count);
        Assert.Equal([1f, -2.5f], _heads[0]!.Weights);
        Assert.Equal((0.5f, 0.7), (_heads[0]!.Bias, _heads[0]!.Threshold));
        Assert.Null(_heads[1]);
    }

    private void LoadProfile()
    {
        var before = _windows.Count;
        _clock.Advance(MiniTalk.ProfileWaits[^1]);
        _talk.LoadProfile(Ui);
        Assert.Equal(before + 1, _windows.Count);
    }

    [Fact]
    public void Loaded_for_the_head_the_page_is_never_shown_and_not_loaded_again()
    {
        LoadProfile();
        Page("setup");
        Assert.Null(Window.Shown);
        Window.Send("""{"type":"wakeProfile","head":null}""");
        Assert.False(Window.Disposed); // not inside the page's message
        _talk.Tick();
        Assert.True(Window.Disposed);
        _clock.Advance(TimeSpan.FromDays(1));
        _talk.LoadProfile(Ui);
        Assert.Single(_windows);
        Assert.False(_talk.WakeUnknown);
    }

    private const string Model = """{"type":"wakeModel","model":{"version":"1","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","weights":[1],"bias":0,"threshold":0.5,"frames":16}}""";

    private sealed class FakeModels : IWakeModels
    {
        public bool Has { get; set; } = true;
        public List<WakeModelInfo?> Offered { get; } = [];
        public List<byte[]> Stored { get; } = [];
        public bool Offer(WakeModelInfo? info)
        {
            Offered.Add(info);
            if (info is null) Has = false;
            return info is not null && !Has;
        }
        public void Store(byte[] onnx)
        {
            Stored.Add(onnx);
            Has = true;
        }
    }

    [Fact]
    public void The_model_is_asked_for_only_when_it_is_missing_and_the_page_stays_until_it_came()
    {
        LoadProfile();
        Window.Send(Model);
        Assert.Empty(Window.Posted); // the tray has it
        Window.Send("""{"type":"wakeProfile","head":null}""");
        _talk.Tick();
        Assert.True(Window.Disposed);

        _models.Has = false;
        LoadProfile();
        Window.Send(Model);
        Assert.Equal(["""{"type":"wakeModel","state":"send"}"""], Window.Posted);
        Window.Send("""{"type":"wakeProfile","head":null}""");
        _talk.Tick();
        Assert.False(Window.Disposed);
        Window.Send("""{"type":"wakeModelFile","onnx":"%"}""");
        Assert.Empty(_models.Stored);
        Window.Send("""{"type":"wakeModelFile","onnx":"AQID"}""");
        Assert.Equal([1, 2, 3], Assert.Single(_models.Stored));
        _talk.Tick();
        Assert.True(Window.Disposed);
        Assert.Equal(["1", "1"], _models.Offered.Select(m => m!.Head.Version));
        Assert.Empty(_balloons);
    }

    [Fact]
    public void Without_a_model_on_the_Core_it_is_looked_for_again_now_and_then_in_silence()
    {
        _models.Has = false;
        for (var i = 0; i < 2; i++)
        {
            LoadProfile();
            Window.Send("""{"type":"wakeModel","model":null}""");
            Window.Send("""{"type":"wakeProfile","head":null}""");
            _talk.Tick();
            Assert.True(Window.Disposed);
            _talk.LoadProfile(Ui); // not at once
        }
        Assert.Equal(2, _windows.Count);
        Assert.Empty(_balloons);
        Assert.False(_talk.WakeUnknown);
    }

    [Fact]
    public void After_a_restart_of_the_Core_the_page_is_loaded_once_more_but_not_often()
    {
        LoadProfile();
        Window.Send(Model);
        Window.Send("""{"type":"wakeProfile","head":null}""");
        _talk.Tick();
        for (var i = 0; i < 3; i++) _talk.LookAgain(); // a connection that comes and goes
        _talk.LoadProfile(Ui);
        Assert.Single(_windows);
        _clock.Advance(MiniTalk.ProfileWaits[1]);
        _talk.LoadProfile(Ui);
        Assert.Equal(2, _windows.Count);
        Window.Send("""{"type":"wakeModel","model":null}""");
        Assert.False(_models.Has);
        Window.Send("""{"type":"wakeProfile","head":null}""");
        _talk.Tick();
        _models.Has = true;
        _clock.Advance(TimeSpan.FromDays(1));
        _talk.LoadProfile(Ui);
        Assert.Equal(2, _windows.Count);
    }

    [Fact]
    public void A_model_that_goes_away_during_a_recording_does_not_end_it()
    {
        Assert.True(_talk.MayListen);
        Wake();
        Page("hidden");
        Window.Send("""{"type":"wakeModel","model":null}""");
        Assert.True(_talk.MayListen);
        _talk.WakeEnded(Recording);
        Assert.False(_talk.MayListen);
        Assert.Equal(0, _dropped);
    }

    [Fact]
    public void A_head_that_does_not_come_is_tried_again_less_and_less_often()
    {
        var tries = new List<double>();
        var start = _clock.GetUtcNow();
        for (var second = 0; second < 10 * 3600; second++)
        {
            var before = _windows.Count;
            _talk.LoadProfile(Ui);
            if (_windows.Count > before)
            {
                tries.Add((_clock.GetUtcNow() - start).TotalMinutes);
                if (tries.Count == 2) Window.Fail(MiniForm.UnreachableText); // the others just never report
            }
            _talk.Tick();
            _clock.Advance(TimeSpan.FromSeconds(1));
        }
        Assert.Equal([1, 6, 36, 276, 516], tries);
        Assert.All(_windows, w => Assert.True(w.Disposed));
        Assert.Empty(_balloons);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void A_press_while_it_loads_for_the_head_shows_it(bool up)
    {
        LoadProfile();
        if (up) Page("setup", height: 520);
        _clock.Advance(MiniTalk.OpenWait - TimeSpan.FromSeconds(1));
        Press();
        Assert.Equal(up ? "Setup 520" : "opening", Window.Shown);
        _clock.Advance(TimeSpan.FromSeconds(2));
        _talk.Tick();
        Assert.False(Window.Disposed);
        if (!up) Page("hidden");
        Assert.Single(Window.Posted);
        Assert.Single(_windows);
    }

    [Fact]
    public void Nothing_is_loaded_for_the_head_in_game_mode_or_beside_an_open_window()
    {
        _clock.Advance(MiniTalk.ProfileWaits[^1]);
        _gameMode = true;
        _talk.LoadProfile(Ui);
        Assert.Empty(_windows);
        _gameMode = false;
        Open();
        _talk.LoadProfile(Ui);
        _clock.Advance(MiniTalk.OpenWait);
        _talk.Tick();
        Assert.False(Window.Disposed);
        Assert.Single(_windows);
    }

    private sealed class FakeWindow : IMiniWindow
    {
        public event Action<string>? Message;
        public event Action<string>? Failed;
        /// <summary>Everything shown, "" for hidden.</summary>
        public List<string> History { get; } = [];
        public string? Shown
        {
            get;
            private set
            {
                field = value;
                History.Add(value ?? "");
            }
        }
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
