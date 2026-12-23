using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>
/// The tray state table of docs/13 §3.3 (T16.1a, T16.4, T16.6): pipe state + <c>core_status</c> +
/// development switch -> icon colour, tooltip, status lines and menu state (O5).
/// </summary>
public class TrayStatusTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero);

    private static AgentPipeStatus Connected(LinkTarget target = LinkTarget.Pi, IReadOnlyList<string>? warnings = null, bool baseDiffers = false) =>
        new(AgentPipeState.Connected, LinkPi.Connected, target, warnings, "0.2.5", baseDiffers);

    private static AgentPipeStatus PiDown(LinkPi? pi = LinkPi.Connecting, LinkTarget? target = LinkTarget.Pi) =>
        new(AgentPipeState.PiUnreachable, pi, target, ServiceVersion: "0.2.5");

    private static PipeCoreStatus Core(params (string Name, string Status)[] services) =>
        new("0.2.5", services.Select(s => new CoreServiceStatus(s.Name, s.Status, 1)).ToList(), new CoreInbox(0, 0, false, 0));

    private static PipeCoreStatus CoreWith(params CoreServiceStatus[] services) => new("0.2.5", services, new CoreInbox(0, 0, false, 0));

    private static readonly PipeCoreStatus AllOk = Core(
        ("home-assistant", "ok"), ("shadow-vault", "disabled"), ("whisper-svc", "ok"), ("tts-svc", "ok"));

    private static TrayStatus Eval(AgentPipeStatus pipe, PipeCoreStatus? core = null, DevSwitchPhase phase = DevSwitchPhase.Off,
        bool gameMode = false, string? piUiProblem = null, SupervisorSnapshot? devCore = null, bool exiting = false,
        bool devStopping = false, string? notice = null) =>
        TrayStatusEvaluator.Evaluate(new TrayInput
        {
            Pipe = pipe,
            Core = core,
            DevPhase = phase,
            DevNotice = notice,
            DevCore = devCore ?? SupervisorSnapshot.Initial,
            DevStopping = devStopping,
            GameMode = gameMode,
            PiUiProblem = piUiProblem,
            Exiting = exiting,
            TrayVersion = "0.2.5",
            Now = Now,
        });

    // --- the four states of §3.3 -------------------------------------------

    [Fact]
    public void No_pipe_is_grey_service_down_and_pc_functions_off()
    {
        var s = Eval(AgentPipeStatus.Down("service pipe not available"));
        Assert.Equal(TrayColour.Grey, s.Colour);
        Assert.Equal("Shadow Assistant: Shadow servisi çalışmıyor", s.Tooltip);
        Assert.Equal("Servis: çalışmıyor", s.Lines[0]);
        Assert.Contains(TrayStatusEvaluator.PcUnavailableLine, s.Lines);
        Assert.False(s.Menu.PcAvailable);
        Assert.False(s.Menu.DevSwitchEnabled);
        Assert.False(s.Development);
    }

    [Fact]
    public void Pipe_up_without_the_pi_is_red_pi_unreachable_with_pc_functions_off()
    {
        var s = Eval(PiDown(), AllOk with { Stale = true });
        Assert.Equal(TrayColour.Red, s.Colour);
        Assert.Equal("Shadow Assistant: Pi'ye ulaşılamıyor", s.Tooltip);
        Assert.Equal("Servis: bağlı (sürüm 0.2.5)", s.Lines[0]);
        Assert.Equal("Pi: ulaşılamıyor (bağlanıyor)", s.Lines[1]);
        Assert.Contains(TrayStatusEvaluator.StaleLine, s.Lines);
        Assert.Contains(TrayStatusEvaluator.PcUnavailableLine, s.Lines);
        Assert.False(s.Menu.PcAvailable);
        Assert.False(s.Menu.DevSwitchEnabled);
    }

    [Fact]
    public void Pipe_up_before_the_first_link_is_pi_unreachable()
    {
        var s = Eval(new AgentPipeStatus(AgentPipeState.PiUnreachable, ServiceVersion: "0.2.5"));
        Assert.Equal(TrayColour.Red, s.Colour);
        Assert.Equal("Pi: ulaşılamıyor (durum bekleniyor)", s.Lines[1]);
    }

    [Fact]
    public void A_refusing_pi_is_red_and_says_so()
    {
        var s = Eval(PiDown(LinkPi.Rejected));
        Assert.Equal(TrayColour.Red, s.Colour);
        Assert.Equal("Shadow Assistant: Pi bağlantıyı reddetti", s.Tooltip);
        Assert.Equal("Pi: " + TrayStatusEvaluator.PiRejectedText, s.Lines[1]);
    }

    [Fact]
    public void Connected_is_green_when_every_service_is_ok_and_pc_functions_are_on()
    {
        var s = Eval(Connected(), AllOk);
        Assert.Equal(TrayColour.Green, s.Colour);
        Assert.Equal("Shadow Assistant: her şey çalışıyor", s.Tooltip);
        Assert.Equal(["Servis: bağlı (sürüm 0.2.5)", "Pi: bağlı", "home-assistant: çalışıyor", "shadow-vault: devre dışı",
            "whisper-svc: çalışıyor", "tts-svc: çalışıyor"], s.Lines);
        Assert.True(s.Menu.PcAvailable);
        Assert.True(s.Menu.DevSwitchEnabled);
        Assert.False(s.Menu.DevSwitchChecked);
        Assert.Equal(TrayStatusEvaluator.DevSwitchOnText, s.Menu.DevSwitchText);
    }

    [Theory]
    [InlineData("down", "kapalı")]
    [InlineData("loading", "yükleniyor")]
    [InlineData("unknown", "bilinmiyor")]
    public void Connected_is_yellow_when_a_service_is_not_ok(string status, string text)
    {
        var s = Eval(Connected(), Core(("home-assistant", "ok"), ("whisper-svc", status)));
        Assert.Equal(TrayColour.Yellow, s.Colour);
        Assert.Equal($"Shadow Assistant: sorun: whisper-svc {text}", s.Tooltip);
    }

    [Fact]
    public void Connected_without_core_status_yet_is_yellow_with_unknown_services()
    {
        var s = Eval(Connected());
        Assert.Equal(TrayColour.Yellow, s.Colour);
        Assert.Equal("Shadow Assistant: Pi'ye bağlı; durum bekleniyor", s.Tooltip);
        Assert.Equal(["home-assistant: bilinmiyor", "whisper-svc: bilinmiyor", "tts-svc: bilinmiyor"], s.Lines.Skip(2));
    }

    [Fact]
    public void Detail_is_shown_after_the_status()
    {
        var s = Eval(Connected(), CoreWith(
            new CoreServiceStatus("home-assistant", "ok", 1),
            new CoreServiceStatus("whisper-svc", "down", 1, "timeout"),
            new CoreServiceStatus("tts-svc", "down", 1)));
        Assert.Equal(["home-assistant: çalışıyor", "whisper-svc: kapalı (timeout)", "tts-svc: kapalı"], s.Lines.Skip(2));
        Assert.Equal("Shadow Assistant: sorun: whisper-svc kapalı (timeout), tts-svc kapalı", s.Tooltip);
    }

    [Fact]
    public void Service_names_and_details_are_cleaned_for_the_menu()
    {
        var h = TrayStatusEvaluator.ToServiceHealth(new CoreServiceStatus("a\u0007b", "down", 1, "x\ny"));
        Assert.Equal("ab", h.Name);
        Assert.Equal("xy", h.Detail);
        Assert.True(h.Enabled);
        Assert.False(TrayStatusEvaluator.ToServiceHealth(new CoreServiceStatus("s", "disabled", 1)).Enabled);
    }

    // --- development (T16.4) -----------------------------------------------

    [Theory]
    [InlineData(DevSwitchPhase.Starting)]
    [InlineData(DevSwitchPhase.Requested)]
    public void Turning_on_is_marked_blue_and_can_be_cancelled(DevSwitchPhase phase)
    {
        var s = Eval(Connected(), AllOk, phase);
        Assert.Equal(TrayColour.Blue, s.Colour);
        Assert.True(s.Development);
        Assert.Equal("Shadow Assistant (GELİŞTİRME): geliştirme anahtarı açılıyor", s.Tooltip);
        Assert.True(s.Menu.DevSwitchEnabled);
        Assert.True(s.Menu.DevSwitchChecked);
        Assert.Equal(TrayStatusEvaluator.DevSwitchTurningOnText, s.Menu.DevSwitchText);
    }

    [Fact]
    public void Switch_on_with_target_dev_is_blue_and_offers_off()
    {
        var s = Eval(Connected(LinkTarget.Dev), AllOk, DevSwitchPhase.On,
            devCore: new SupervisorSnapshot(CoreRunState.Running, RunningSince: Now - TimeSpan.FromMinutes(3)));
        Assert.Equal(TrayColour.Blue, s.Colour);
        Assert.Equal("Shadow Assistant (GELİŞTİRME): geliştirme anahtarı açık", s.Tooltip);
        Assert.Equal("Geliştirme Core'u: bağlı", s.Lines[1]);
        Assert.Contains("Geliştirme Core'u (yerel): çalışıyor (3 dk)", s.Lines);
        Assert.Equal(TrayStatusEvaluator.DevSwitchOffText, s.Menu.DevSwitchText);
        Assert.True(s.Menu.DevSwitchEnabled);
        Assert.True(s.Menu.DevSwitchChecked);
    }

    [Fact]
    public void Switch_on_while_the_development_core_is_not_reached_stays_blue_and_off_stays_possible()
    {
        var s = Eval(PiDown(LinkPi.Connecting, LinkTarget.Dev), null, DevSwitchPhase.On);
        Assert.Equal(TrayColour.Blue, s.Colour);
        Assert.Contains("geliştirme Core'una bağlanılıyor", s.Tooltip);
        Assert.Equal("Geliştirme Core'u: ulaşılamıyor (bağlanıyor)", s.Lines[1]);
        Assert.True(s.Menu.DevSwitchEnabled);
        Assert.False(s.Menu.PcAvailable);
    }

    [Fact]
    public void Target_dev_without_this_trays_switch_is_marked_and_offers_off()
    {
        var s = Eval(Connected(LinkTarget.Dev), AllOk);
        Assert.Equal(TrayColour.Blue, s.Colour);
        Assert.True(s.Menu.DevSwitchEnabled);
        Assert.Equal(TrayStatusEvaluator.DevSwitchOffText, s.Menu.DevSwitchText);
    }

    [Fact]
    public void Switch_on_is_not_offered_while_the_last_development_core_is_still_stopping_or_on_exit()
    {
        Assert.False(Eval(Connected(), AllOk, devStopping: true).Menu.DevSwitchEnabled);
        Assert.False(Eval(Connected(), AllOk, exiting: true).Menu.DevSwitchEnabled);
        Assert.False(Eval(Connected(LinkTarget.Dev), AllOk, DevSwitchPhase.On, exiting: true).Menu.DevSwitchEnabled);
    }

    [Fact]
    public void A_development_switch_notice_is_a_status_line()
    {
        var s = Eval(Connected(), AllOk, notice: "Geliştirme anahtarı açılamadı: Pi onay vermedi");
        Assert.Contains("Geliştirme anahtarı açılamadı: Pi onay vermedi", s.Lines);
        Assert.Equal(TrayColour.Green, s.Colour);
    }

    [Fact]
    public void Service_down_wins_over_a_development_phase()
    {
        var s = Eval(AgentPipeStatus.Down("service pipe closed"), null, DevSwitchPhase.On);
        Assert.Equal(TrayColour.Grey, s.Colour);
        Assert.False(s.Development);
        // Turning off stays possible while it is on (the tray then only stops its own processes).
        Assert.True(s.Menu.DevSwitchEnabled);
    }

    [Fact]
    public void Development_core_lines()
    {
        Assert.Equal("durduruldu", TrayStatusEvaluator.DevCoreLine(SupervisorSnapshot.Initial, Now));
        Assert.Equal("başlatılamıyor: x", TrayStatusEvaluator.DevCoreLine(new SupervisorSnapshot(CoreRunState.Failed, Problem: "x"), Now));
        Assert.Equal("vazgeçildi (20 hata, son kod 1)",
            TrayStatusEvaluator.DevCoreLine(new SupervisorSnapshot(CoreRunState.GaveUp, Failures: 20, LastExitCode: 1), Now));
        Assert.Equal("yeniden başlatılacak (10 sn sonra, deneme 2/19)",
            TrayStatusEvaluator.DevCoreLine(new SupervisorSnapshot(CoreRunState.WaitingRestart, NextRestartAt: Now + TimeSpan.FromSeconds(10),
                Failures: 2, MaxFailures: 20), Now));
        Assert.Equal("dışarıda çalışıyor (tepsi başlatmadı)", TrayStatusEvaluator.DevCoreLine(new SupervisorSnapshot(CoreRunState.External), Now));
        Assert.Contains("Geliştirme Core'u (yerel): durduruluyor", Eval(Connected(), AllOk, devStopping: true).Lines);
        Assert.DoesNotContain(Eval(Connected(), AllOk).Lines, l => l.StartsWith("Geliştirme Core'u (yerel)", StringComparison.Ordinal));
    }

    // --- version (T16.6) ---------------------------------------------------

    [Fact]
    public void Protocol_mismatch_is_shown_as_the_refusal()
    {
        var s = Eval(AgentPipeStatus.Down("service speaks another pipe protocol", protocolMismatch: true));
        Assert.Equal(TrayColour.Grey, s.Colour);
        Assert.Equal("Shadow Assistant: " + TrayStatusEvaluator.ProtocolMismatchText, s.Tooltip);
        Assert.Contains("Sürüm: " + TrayStatusEvaluator.ProtocolMismatchText, s.Lines);
    }

    [Fact]
    public void Tray_and_service_base_difference_is_a_warning_not_a_refusal()
    {
        var s = Eval(Connected(baseDiffers: true) with { ServiceVersion = "0.3.1" }, AllOk);
        Assert.Equal(TrayColour.Green, s.Colour);
        Assert.Equal("Shadow Assistant: her şey çalışıyor; sürüm uyarısı", s.Tooltip);
        Assert.Contains("Sürüm uyarısı: tepsi 0.2.5, servis 0.3.1 (X.Y farklı); eski tarafı güncelleyin", s.Lines);
        Assert.True(s.Menu.PcAvailable);
    }

    [Fact]
    public void Link_version_base_warning_and_other_warnings_are_shown()
    {
        var s = Eval(Connected(warnings: ["version_base", "other\u0007code"]), AllOk);
        Assert.Contains("Sürüm uyarısı: servis ile bağlı Core'un X.Y sürümü farklı; eski tarafı güncelleyin", s.Lines);
        Assert.Contains("Servis uyarısı: othercode", s.Lines);
        Assert.EndsWith("; sürüm uyarısı", s.Tooltip);
    }

    [Fact]
    public void Without_a_pipe_only_the_refusal_is_a_version_notice()
    {
        var down = new AgentPipeStatus(AgentPipeState.ServiceDown, Warnings: ["version_base"], VersionBaseDiffers: true);
        Assert.Empty(TrayStatusEvaluator.VersionNotices(down, "0.2.5"));
        Assert.Empty(TrayStatusEvaluator.VersionNotices(Connected(), "0.2.5"));
    }

    // --- Pi UI address (T16.1) ---------------------------------------------

    [Fact]
    public void Open_ui_follows_the_pi_ui_setting_not_the_pipe()
    {
        Assert.True(Eval(AgentPipeStatus.Down("x")).Menu.OpenUiEnabled);
        var missing = Eval(Connected(), AllOk, piUiProblem: TraySettings.PiUiUnsetText);
        Assert.False(missing.Menu.OpenUiEnabled);
        Assert.Contains("Arayüz: " + TraySettings.PiUiUnsetText, missing.Lines);
    }

    // --- game mode (T8.6c) -------------------------------------------------

    [Theory]
    [InlineData("down")]
    [InlineData("loading")]
    [InlineData("unknown")]
    public void Game_mode_whisper_down_is_not_a_problem(string status)
    {
        var core = CoreWith(new CoreServiceStatus("home-assistant", "ok", 1), new CoreServiceStatus("whisper-svc", status, 1, "unreachable"),
            new CoreServiceStatus("tts-svc", "ok", 1));
        var s = Eval(Connected(), core, gameMode: true);
        Assert.Equal(TrayColour.Green, s.Colour);
        Assert.True(s.GameMode);
        Assert.Equal("Shadow Assistant (oyun modu): whisper-svc kapalı, gerisi çalışıyor", s.Tooltip);
        Assert.Equal(["home-assistant: çalışıyor", "whisper-svc: oyun modu", "tts-svc: çalışıyor; oyun modu açık"], s.Lines.Skip(2));
        Assert.Equal(TrayColour.Yellow, Eval(Connected(), core).Colour);
    }

    [Fact]
    public void Game_mode_holds_both_speech_services()
    {
        var s = Eval(Connected(), Core(("home-assistant", "ok"), ("whisper-svc", "down"), ("tts-svc", "down")), gameMode: true);
        Assert.Equal(TrayColour.Green, s.Colour);
        Assert.Equal("Shadow Assistant (oyun modu): whisper-svc, tts-svc kapalı, gerisi çalışıyor", s.Tooltip);
        Assert.Equal(["home-assistant: çalışıyor", "whisper-svc: oyun modu", "tts-svc: oyun modu"], s.Lines.Skip(2));
    }

    [Fact]
    public void Game_mode_still_reports_other_problems_and_running_services()
    {
        var bad = Eval(Connected(), Core(("home-assistant", "down"), ("whisper-svc", "down"), ("tts-svc", "down")), gameMode: true);
        Assert.Equal(TrayColour.Yellow, bad.Colour);
        Assert.Equal("Shadow Assistant (oyun modu): sorun: home-assistant kapalı", bad.Tooltip);

        var ok = Eval(Connected(), AllOk, gameMode: true);
        Assert.Contains("whisper-svc: çalışıyor; oyun modu açık", ok.Lines);
        Assert.Contains("tts-svc: oyun modu", Eval(AgentPipeStatus.Down("x"), gameMode: true).Lines);
        Assert.Contains("whisper-svc: oyun modu", Eval(AgentPipeStatus.Down("x"), gameMode: true).Lines);
    }

    [Fact]
    public void Idle_whisper_is_healthy_with_a_turkish_label()
    {
        var s = Eval(Connected(), CoreWith(new CoreServiceStatus("whisper-svc", "ok", 1, "idle")));
        Assert.Equal(TrayColour.Green, s.Colour);
        Assert.Contains("whisper-svc: hazır (boşta, model kaldırıldı)", s.Lines);
        Assert.Equal("kapalı (idle)", TrayStatusEvaluator.ServiceText(new ServiceHealth("x", true, "down", "idle")));
    }

    // --- helpers -----------------------------------------------------------

    [Fact]
    public void Tooltip_never_exceeds_127_characters()
    {
        var many = Enumerable.Range(0, 20).Select(i => ($"a-rather-long-service-name-{i}", "down")).ToArray();
        foreach (var gameMode in new[] { false, true })
        {
            var s = Eval(Connected(warnings: ["version_base"]), Core(many), gameMode: gameMode);
            Assert.Equal(TrayStatusEvaluator.MaxTooltipLength, s.Tooltip.Length);
            Assert.EndsWith("…", s.Tooltip);
        }
        foreach (var phase in Enum.GetValues<DevSwitchPhase>())
        foreach (var pipe in new[] { AgentPipeStatus.Down("x", true), PiDown(LinkPi.Rejected), Connected(LinkTarget.Dev, ["version_base"], true) })
            Assert.True(Eval(pipe, Core(many) with { Inbox = new CoreInbox(1, 1, true, 1) }, phase, true).Tooltip.Length <= 127);
    }

    [Fact]
    public void Truncate_keeps_short_text()
    {
        Assert.Equal("abc", TrayStatusEvaluator.Truncate("abc", 3));
        Assert.Equal("ab…", TrayStatusEvaluator.Truncate("abcd", 3));
    }

    [Theory]
    [InlineData(0, "0 sn")]
    [InlineData(4.2, "5 sn")]
    [InlineData(59, "59 sn")]
    [InlineData(60, "1 dk")]
    [InlineData(3599, "59 dk")]
    [InlineData(3600 * 3 + 5 * 60 + 10, "3 sa 5 dk")]
    [InlineData(-5, "0 sn")]
    public void Durations_are_short_turkish(double seconds, string expected)
    {
        Assert.Equal(expected, TrayStatusEvaluator.Duration(TimeSpan.FromSeconds(seconds)));
    }
}
