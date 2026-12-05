using Shadow.Pipe;

namespace ShadowTray;

/// <summary>Where the development switch is (T16.4).</summary>
public enum DevSwitchPhase
{
    /// <summary>Off: no development Core or development UI run by the tray.</summary>
    Off,
    /// <summary>The tray is starting the development Core and its UI; nothing sent yet.</summary>
    Starting,
    /// <summary><c>dev_switch {on:true}</c> sent; waiting for its <c>dev_switch_result</c>.</summary>
    Requested,
    /// <summary>The service acknowledged: its channel talks to the development Core.</summary>
    On,
}

/// <summary>What the tray must do after a step of <see cref="DevSwitch"/>; several may be set, done in the order listed.</summary>
[Flags]
public enum DevSwitchEffect
{
    None = 0,
    /// <summary>Start the development Core (<see cref="CoreSupervisor"/>) and the development UI (<see cref="UiServer"/>), then call <see cref="DevSwitch.Started"/>.</summary>
    StartProcesses = 1,
    /// <summary>Send <c>dev_switch {on:true}</c>; on a failed write call <see cref="DevSwitch.SendFailed"/>.</summary>
    SendOn = 2,
    /// <summary>Send <c>dev_switch {on:false}</c> (before stopping, so the service leaves the development Core first).</summary>
    SendOff = 4,
    /// <summary>Stop the development Core and the development UI.</summary>
    StopProcesses = 8,
}

/// <summary>The result of one step: effects to carry out, and whether the notice changed.</summary>
public sealed record DevSwitchStep(DevSwitchEffect Effects)
{
    public static DevSwitchStep None { get; } = new(DevSwitchEffect.None);
    public bool Has(DevSwitchEffect effect) => (Effects & effect) == effect && effect != DevSwitchEffect.None;
}

/// <summary>
/// The tray's development switch (docs/13 §2.3, §3.3; T16.4) as a state machine without I/O: the
/// tray calls a method per event and carries out the returned <see cref="DevSwitchEffect"/>s. Not
/// thread-safe: the tray calls it on its UI thread only.
/// </summary>
/// <remarks>
/// <para>
/// Order (team-lead decision 1): on = start the development Core and UI, then send
/// <c>dev_switch {on:true}</c>; a refused or failed result stops them again, so a failed switch
/// leaves nothing running. Off = send <c>dev_switch {on:false}</c>, then stop them. Nothing was sent
/// while still <see cref="DevSwitchPhase.Starting"/>, so turning off then only stops.
/// </para>
/// <para>
/// Answers: the service handles <c>dev_switch</c> one at a time, in order, and answers each with
/// one <c>dev_switch_result</c> on the same pipe; the switch keeps the sent values in order and
/// acts only on the answer to the latest request (an older answer is superseded). An unasked
/// <c>dev_switch_result {on:false, ok:false, code:"dev_unreachable"}</c> (the service returned to
/// the Pi after 60 s without the development Core) turns an <see cref="DevSwitchPhase.On"/> switch
/// off; while a newer on is pending it is ignored (its own answer decides). A lost pipe ends the
/// switch: the service returns to the Pi when its tray leaves (§2.3 step 5), and every pending
/// answer is gone with the connection. No answer within <see cref="ResultTimeout"/> turns it off
/// (and sends off, in case the service switched after all).
/// </para>
/// </remarks>
public sealed class DevSwitch
{
    /// <summary>
    /// How long an on waits for its answer. The service waits 5 s for the Pi's ack (§2.3 step 4)
    /// and answers right after; the rest is slack for a busy service.
    /// </summary>
    public static readonly TimeSpan ResultTimeout = TimeSpan.FromSeconds(20);

    public const string NoAck = "no_ack";
    public const string NotConfigured = "not_configured";
    public const string NoSession = "no_session";
    public const string Failed = "failed";
    public const string DevUnreachable = "dev_unreachable";

    private readonly List<bool> _pending = [];
    private DateTimeOffset? _requestedAt;

    public DevSwitchPhase Phase { get; private set; } = DevSwitchPhase.Off;

    /// <summary>Bumped by every switch-on; <see cref="Started"/> of an older one is ignored.</summary>
    public long Generation { get; private set; }

    /// <summary>The last failure or ending, for the menu; null after a successful step.</summary>
    public string? Notice { get; private set; }

    /// <summary>Requests sent and not answered yet, oldest first (for tests).</summary>
    public IReadOnlyList<bool> Pending => _pending;

    /// <summary>The user turns the switch on.</summary>
    /// <param name="pipeReady">O5: the pipe is up, its channel connected and its target the Pi.</param>
    /// <param name="startProblem">Why the development Core cannot start now (<see cref="TraySettings.StartProblems"/>); null when it can.</param>
    public DevSwitchStep TurnOn(bool pipeReady, string? startProblem)
    {
        if (Phase != DevSwitchPhase.Off) return DevSwitchStep.None;
        if (!pipeReady)
        {
            Notice = "Geliştirme anahtarı açılamadı: servis veya Pi bağlantısı yok";
            return DevSwitchStep.None;
        }
        if (startProblem is not null)
        {
            Notice = "Geliştirme anahtarı açılamadı: geliştirme Core'u başlatılamıyor (" + startProblem + ")";
            return DevSwitchStep.None;
        }
        Phase = DevSwitchPhase.Starting;
        Generation++;
        Notice = null;
        return new DevSwitchStep(DevSwitchEffect.StartProcesses);
    }

    /// <summary>The development Core and UI of <paramref name="generation"/> were started.</summary>
    /// <returns><see cref="DevSwitchEffect.SendOn"/>, or none when the switch was turned off (or on again) meanwhile: the caller then stops what it started.</returns>
    public DevSwitchStep Started(long generation, DateTimeOffset now)
    {
        if (Phase != DevSwitchPhase.Starting || generation != Generation) return DevSwitchStep.None;
        Phase = DevSwitchPhase.Requested;
        _pending.Add(true);
        _requestedAt = now;
        return new DevSwitchStep(DevSwitchEffect.SendOn);
    }

    /// <summary>A <c>dev_switch</c> the switch asked for was not written (no pipe, no Pi link, write failed).</summary>
    public DevSwitchStep SendFailed(bool on)
    {
        var last = _pending.LastIndexOf(on);
        if (last >= 0) _pending.RemoveAt(last);
        if (!on || Phase != DevSwitchPhase.Requested) return DevSwitchStep.None;
        Phase = DevSwitchPhase.Off;
        _requestedAt = null;
        Notice = "Geliştirme anahtarı açılamadı: istek servise gönderilemedi (servis veya Pi bağlantısı yok)";
        return new DevSwitchStep(DevSwitchEffect.StopProcesses);
    }

    /// <summary>
    /// The user turns the switch off. Also offered while <see cref="DevSwitchPhase.Off"/> when the
    /// service talks to the development Core without this tray's switch: then only off is sent.
    /// </summary>
    public DevSwitchStep TurnOff()
    {
        Notice = null;
        return Leave(stop: Phase != DevSwitchPhase.Off);
    }

    /// <summary>The tray exits: off goes out if anything was sent, and the processes stop.</summary>
    public DevSwitchStep Exit() => Phase == DevSwitchPhase.Off ? DevSwitchStep.None : Leave(stop: true);

    /// <summary>Back to off; sends off unless nothing was sent yet.</summary>
    private DevSwitchStep Leave(bool stop)
    {
        var sent = Phase != DevSwitchPhase.Starting;
        Phase = DevSwitchPhase.Off;
        _requestedAt = null;
        var effects = DevSwitchEffect.None;
        if (sent)
        {
            _pending.Add(false);
            effects |= DevSwitchEffect.SendOff;
        }
        if (stop) effects |= DevSwitchEffect.StopProcesses;
        return new DevSwitchStep(effects);
    }

    /// <summary>A <c>dev_switch_result</c> from the service.</summary>
    public DevSwitchStep Result(PipeDevSwitchResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        if (!result.On && !result.Ok && result.Code == DevUnreachable)
        {
            // Unasked (§2.3): the service went back to the Pi on its own. Only an on switch with
            // nothing newer pending is ended by it; a pending on gets its own answer.
            if (Phase != DevSwitchPhase.On || _pending.Count > 0) return DevSwitchStep.None;
            Phase = DevSwitchPhase.Off;
            Notice = "Geliştirme anahtarı kapandı: " + CodeText(DevUnreachable);
            return new DevSwitchStep(DevSwitchEffect.StopProcesses);
        }
        if (_pending.Count == 0) return DevSwitchStep.None; // nothing asked on this pipe: dropped
        var asked = _pending[0];
        _pending.RemoveAt(0);
        if (_pending.Count > 0) return DevSwitchStep.None; // superseded by a newer request
        if (asked && Phase == DevSwitchPhase.Requested)
        {
            _requestedAt = null;
            if (result.On && result.Ok)
            {
                Phase = DevSwitchPhase.On;
                Notice = null;
                return DevSwitchStep.None;
            }
            Phase = DevSwitchPhase.Off;
            Notice = "Geliştirme anahtarı açılamadı: " + CodeText(result.Code);
            return new DevSwitchStep(DevSwitchEffect.StopProcesses);
        }
        if (!asked && !result.Ok) Notice = "Geliştirme anahtarı kapatılamadı: " + CodeText(result.Code);
        return DevSwitchStep.None;
    }

    /// <summary>The pipe to the service ended: every pending answer is gone, and the service leaves the development Core.</summary>
    public DevSwitchStep PipeDown()
    {
        _pending.Clear();
        _requestedAt = null;
        if (Phase == DevSwitchPhase.Off) return DevSwitchStep.None;
        Phase = DevSwitchPhase.Off;
        Notice = "Geliştirme anahtarı kapandı: servis bağlantısı koptu";
        return new DevSwitchStep(DevSwitchEffect.StopProcesses);
    }

    /// <summary>Called on the tray's timer: an on unanswered for <see cref="ResultTimeout"/> is given up.</summary>
    public DevSwitchStep Tick(DateTimeOffset now)
    {
        if (Phase != DevSwitchPhase.Requested || _requestedAt is not { } at || now - at < ResultTimeout) return DevSwitchStep.None;
        var step = Leave(stop: true);
        Notice = "Geliştirme anahtarı açılamadı: servis yanıt vermedi";
        return step;
    }

    /// <summary>Turkish text of a <c>dev_switch_result.code</c> (docs/13 §2.3, §3.2).</summary>
    public static string CodeText(string? code) => code switch
    {
        NoAck => "Pi onay vermedi",
        NotConfigured => "serviste geliştirme Core'u tanımlı değil (agent.json dev.port)",
        NoSession => "servis bu oturumu kabul etmedi (konsol oturumu veya bağlı tepsi yok)",
        Failed => "serviste hata (servis logu)",
        DevUnreachable => "geliştirme Core'una 60 sn içinde ulaşılamadı, Pi'ye dönüldü",
        null or "" => "bilinmeyen hata",
        _ => "kod " + (CoreHealth.CleanDetail(code) ?? "?"),
    };
}
