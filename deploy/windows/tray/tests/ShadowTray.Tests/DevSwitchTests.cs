using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>The development switch state machine (docs/13 §2.3, §3.3; T16.4).</summary>
public class DevSwitchTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero);

    private static DevSwitch Requested()
    {
        var d = new DevSwitch();
        Assert.Equal(DevSwitchEffect.StartProcesses, d.TurnOn(pipeReady: true, startProblem: null).Effects);
        Assert.Equal(DevSwitchEffect.SendOn, d.Started(d.Generation, T0).Effects);
        return d;
    }

    private static DevSwitch On()
    {
        var d = Requested();
        Assert.Equal(DevSwitchEffect.None, d.Result(new PipeDevSwitchResult(true, true)).Effects);
        Assert.Equal(DevSwitchPhase.On, d.Phase);
        return d;
    }

    [Fact]
    public void On_starts_the_processes_first_then_sends_on_and_an_ok_answer_turns_it_on()
    {
        var d = new DevSwitch();
        var start = d.TurnOn(true, null);
        Assert.Equal(DevSwitchEffect.StartProcesses, start.Effects);
        Assert.Equal(DevSwitchPhase.Starting, d.Phase);
        Assert.Empty(d.Pending);

        Assert.Equal(DevSwitchEffect.SendOn, d.Started(d.Generation, T0).Effects);
        Assert.Equal(DevSwitchPhase.Requested, d.Phase);
        Assert.Equal([true], d.Pending);

        d.Result(new PipeDevSwitchResult(true, true));
        Assert.Equal(DevSwitchPhase.On, d.Phase);
        Assert.Null(d.Notice);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void O5_on_is_refused_without_the_pipe_or_pi_and_nothing_starts()
    {
        var d = new DevSwitch();
        Assert.Equal(DevSwitchEffect.None, d.TurnOn(pipeReady: false, startProblem: null).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("servis veya Pi bağlantısı yok", d.Notice);
    }

    [Fact]
    public void On_is_refused_when_the_development_core_cannot_start()
    {
        var d = new DevSwitch();
        Assert.Equal(DevSwitchEffect.None, d.TurnOn(true, "node.exe yok").Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("node.exe yok", d.Notice);
    }

    [Theory]
    [InlineData("no_ack", "Pi onay vermedi")]
    [InlineData("not_configured", "agent.json dev.port")]
    [InlineData("no_session", "oturum")]
    [InlineData("failed", "serviste hata")]
    [InlineData(null, "bilinmeyen hata")]
    [InlineData("weird", "kod weird")]
    public void A_refused_on_stops_the_processes_and_says_why(string? code, string text)
    {
        var d = Requested();
        var step = d.Result(new PipeDevSwitchResult(true, false, code));
        Assert.Equal(DevSwitchEffect.StopProcesses, step.Effects); // nothing was switched: no off
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.StartsWith("Geliştirme anahtarı açılamadı: ", d.Notice);
        Assert.Contains(text, d.Notice);
    }

    [Fact]
    public void A_failed_on_write_stops_the_processes()
    {
        var d = Requested();
        Assert.Equal(DevSwitchEffect.StopProcesses, d.SendFailed(true).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Empty(d.Pending);
        Assert.Contains("gönderilemedi", d.Notice);
    }

    [Fact]
    public void Off_sends_off_before_stopping()
    {
        var d = On();
        var step = d.TurnOff();
        Assert.Equal(DevSwitchEffect.SendOff | DevSwitchEffect.StopProcesses, step.Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Equal([false], d.Pending);
        Assert.Equal(DevSwitchEffect.None, d.Result(new PipeDevSwitchResult(false, true)).Effects);
        Assert.Empty(d.Pending);
        Assert.Null(d.Notice);
    }

    [Fact]
    public void Off_while_starting_only_stops_and_a_late_started_is_ignored()
    {
        var d = new DevSwitch();
        d.TurnOn(true, null);
        var generation = d.Generation;
        Assert.Equal(DevSwitchEffect.StopProcesses, d.TurnOff().Effects);
        Assert.Empty(d.Pending);
        Assert.Equal(DevSwitchEffect.None, d.Started(generation, T0).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
    }

    [Fact]
    public void Started_of_an_older_generation_is_ignored()
    {
        var d = new DevSwitch();
        d.TurnOn(true, null);
        var old = d.Generation;
        d.TurnOff();
        d.TurnOn(true, null);
        Assert.Equal(DevSwitchEffect.None, d.Started(old, T0).Effects);
        Assert.Equal(DevSwitchPhase.Starting, d.Phase);
        Assert.Equal(DevSwitchEffect.SendOn, d.Started(d.Generation, T0).Effects);
    }

    [Fact]
    public void Off_while_requested_sends_off_and_the_late_on_answer_is_superseded()
    {
        var d = Requested();
        Assert.Equal(DevSwitchEffect.SendOff | DevSwitchEffect.StopProcesses, d.TurnOff().Effects);
        Assert.Equal([true, false], d.Pending);
        // The service answers in order: the on (ok) first, then the off.
        Assert.Equal(DevSwitchEffect.None, d.Result(new PipeDevSwitchResult(true, true)).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Equal(DevSwitchEffect.None, d.Result(new PipeDevSwitchResult(false, true)).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void Quick_on_off_on_acts_only_on_the_latest_answer()
    {
        var d = Requested();
        d.TurnOff();
        d.TurnOn(true, null);
        d.Started(d.Generation, T0);
        Assert.Equal([true, false, true], d.Pending);
        d.Result(new PipeDevSwitchResult(true, true));   // first on: superseded
        Assert.Equal(DevSwitchPhase.Requested, d.Phase);
        d.Result(new PipeDevSwitchResult(false, true));  // off: superseded
        Assert.Equal(DevSwitchPhase.Requested, d.Phase);
        d.Result(new PipeDevSwitchResult(true, true));   // the latest
        Assert.Equal(DevSwitchPhase.On, d.Phase);
    }

    [Fact]
    public void Dev_unreachable_turns_an_on_switch_off_without_sending()
    {
        var d = On();
        var step = d.Result(new PipeDevSwitchResult(false, false, DevSwitch.DevUnreachable));
        Assert.Equal(DevSwitchEffect.StopProcesses, step.Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("60 sn", d.Notice);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void Dev_unreachable_is_ignored_while_a_newer_request_is_pending_or_when_off()
    {
        var requested = Requested();
        Assert.Equal(DevSwitchEffect.None, requested.Result(new PipeDevSwitchResult(false, false, DevSwitch.DevUnreachable)).Effects);
        Assert.Equal(DevSwitchPhase.Requested, requested.Phase);
        Assert.Equal([true], requested.Pending); // not taken as the answer to the on

        var off = new DevSwitch();
        Assert.Equal(DevSwitchEffect.None, off.Result(new PipeDevSwitchResult(false, false, DevSwitch.DevUnreachable)).Effects);
        Assert.Null(off.Notice);
    }

    [Fact]
    public void An_unasked_answer_is_dropped()
    {
        var d = new DevSwitch();
        Assert.Equal(DevSwitchEffect.None, d.Result(new PipeDevSwitchResult(true, true)).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
    }

    [Fact]
    public void A_failed_off_is_noted()
    {
        var d = On();
        d.TurnOff();
        d.Result(new PipeDevSwitchResult(false, false, "failed"));
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("kapatılamadı", d.Notice);
    }

    [Theory]
    [InlineData(DevSwitchPhase.Starting)]
    [InlineData(DevSwitchPhase.Requested)]
    [InlineData(DevSwitchPhase.On)]
    public void A_lost_pipe_ends_the_switch_and_forgets_pending_answers(DevSwitchPhase phase)
    {
        var d = new DevSwitch();
        d.TurnOn(true, null);
        if (phase != DevSwitchPhase.Starting) d.Started(d.Generation, T0);
        if (phase == DevSwitchPhase.On) d.Result(new PipeDevSwitchResult(true, true));
        Assert.Equal(phase, d.Phase);

        Assert.Equal(DevSwitchEffect.StopProcesses, d.PipeDown().Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Empty(d.Pending);
        Assert.Contains("servis bağlantısı koptu", d.Notice);
        Assert.Equal(DevSwitchEffect.None, d.PipeDown().Effects);
    }

    [Fact]
    public void No_answer_in_time_turns_it_off_and_sends_off()
    {
        var d = Requested();
        Assert.Equal(DevSwitchEffect.None, d.Tick(T0 + DevSwitch.ResultTimeout - TimeSpan.FromSeconds(1)).Effects);
        var step = d.Tick(T0 + DevSwitch.ResultTimeout);
        Assert.Equal(DevSwitchEffect.SendOff | DevSwitchEffect.StopProcesses, step.Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("yanıt vermedi", d.Notice);
        // The late answers change nothing.
        d.Result(new PipeDevSwitchResult(true, true));
        d.Result(new PipeDevSwitchResult(false, true));
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void Tick_does_nothing_once_on()
    {
        var d = On();
        Assert.Equal(DevSwitchEffect.None, d.Tick(T0 + TimeSpan.FromHours(1)).Effects);
        Assert.Equal(DevSwitchPhase.On, d.Phase);
    }

    [Fact]
    public void Exit_sends_off_and_stops_but_does_nothing_when_off()
    {
        Assert.Equal(DevSwitchEffect.None, new DevSwitch().Exit().Effects);
        Assert.Equal(DevSwitchEffect.SendOff | DevSwitchEffect.StopProcesses, On().Exit().Effects);
        var starting = new DevSwitch();
        starting.TurnOn(true, null);
        Assert.Equal(DevSwitchEffect.StopProcesses, starting.Exit().Effects);
    }

    [Fact]
    public void Off_without_this_trays_switch_only_sends_off()
    {
        // The service is on the development Core without this tray having asked (§3.3 menu offers off).
        var d = new DevSwitch();
        Assert.Equal(DevSwitchEffect.SendOff, d.TurnOff().Effects);
        Assert.Equal([false], d.Pending);
        Assert.Equal(DevSwitchEffect.None, d.SendFailed(false).Effects);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void Turn_on_again_while_on_does_nothing()
    {
        var d = On();
        Assert.Equal(DevSwitchEffect.None, d.TurnOn(true, null).Effects);
        Assert.Equal(DevSwitchPhase.On, d.Phase);
    }

    [Fact]
    public void A_stale_failed_on_write_changes_nothing_when_no_longer_requested()
    {
        var d = Requested();
        d.TurnOff(); // pending [true,false], phase Off
        Assert.Equal(DevSwitchEffect.None, d.SendFailed(true).Effects);
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Equal([false], d.Pending);
    }

    [Fact]
    public void A_failed_off_write_drops_only_the_off_from_pending()
    {
        var d = On();
        d.TurnOff();
        Assert.Equal(DevSwitchEffect.None, d.SendFailed(false).Effects);
        Assert.Empty(d.Pending);
    }

    [Fact]
    public void Tick_does_nothing_while_off_or_starting()
    {
        Assert.Equal(DevSwitchEffect.None, new DevSwitch().Tick(T0 + TimeSpan.FromHours(1)).Effects);
        var d = new DevSwitch();
        d.TurnOn(true, null);
        Assert.Equal(DevSwitchEffect.None, d.Tick(T0 + TimeSpan.FromHours(1)).Effects);
        Assert.Equal(DevSwitchPhase.Starting, d.Phase);
    }

    [Fact]
    public void A_successful_on_after_a_refusal_clears_the_notice()
    {
        var d = new DevSwitch();
        d.TurnOn(false, null);
        Assert.NotNull(d.Notice);
        d.TurnOn(true, null);
        Assert.Null(d.Notice);
    }

    [Fact]
    public void Result_requires_a_result_and_step_has_matches_flags()
    {
        Assert.Throws<ArgumentNullException>(() => new DevSwitch().Result(null!));
        var both = new DevSwitchStep(DevSwitchEffect.SendOff | DevSwitchEffect.StopProcesses);
        Assert.True(both.Has(DevSwitchEffect.SendOff));
        Assert.True(both.Has(DevSwitchEffect.StopProcesses));
        Assert.False(both.Has(DevSwitchEffect.SendOn));
        Assert.False(DevSwitchStep.None.Has(DevSwitchEffect.None));
    }

    [Fact]
    public void Dev_unreachable_with_on_true_is_an_ordinary_answer_not_the_unasked_one()
    {
        var d = Requested();
        d.Result(new PipeDevSwitchResult(true, false, DevSwitch.DevUnreachable));
        Assert.Equal(DevSwitchPhase.Off, d.Phase);
        Assert.Contains("60 sn", d.Notice);
    }

    [Fact]
    public void Code_text_covers_dev_unreachable_and_empty()
    {
        Assert.Contains("60 sn", DevSwitch.CodeText(DevSwitch.DevUnreachable));
        Assert.Equal("bilinmeyen hata", DevSwitch.CodeText(""));
    }
}
