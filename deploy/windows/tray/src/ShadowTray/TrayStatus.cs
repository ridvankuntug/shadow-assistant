using System.Globalization;
using Shadow.Pipe;

namespace ShadowTray;

public enum CoreRunState
{
    /// <summary>Not running: never started, stopped by the user or exited with code 0.</summary>
    Stopped,
    /// <summary>node is running.</summary>
    Running,
    /// <summary>Crashed; waiting for the backoff delay before the next start.</summary>
    WaitingRestart,
    /// <summary>Stop requested; waiting for the Core to shut down.</summary>
    Stopping,
    /// <summary>Too many short runs in a row; not restarting by itself.</summary>
    GaveUp,
    /// <summary>Cannot start (node or core\dist missing, bad arguments).</summary>
    Failed,
    /// <summary>
    /// A Core the tray did not start already answers /health; the tray starts
    /// none and watches it (<see cref="SupervisorSnapshot.RunningSince"/> = when it was seen).
    /// </summary>
    External,
}

/// <summary>Thread-safe copy of the supervisor's state.</summary>
public sealed record SupervisorSnapshot(
    CoreRunState State,
    DateTimeOffset? RunningSince = null,
    DateTimeOffset? NextRestartAt = null,
    int Failures = 0,
    int MaxFailures = 0,
    int? LastExitCode = null,
    string? Problem = null)
{
    public static SupervisorSnapshot Initial { get; } = new(CoreRunState.Stopped);
}

public enum TrayColour
{
    /// <summary>Pi link up (target Pi) and every service the Core reports is ok.</summary>
    Green,
    /// <summary>Pi link up, but a service the Core reports is not ok (or its status has not arrived yet).</summary>
    Yellow,
    /// <summary>Service up, Pi not reachable (or it refused the agent).</summary>
    Red,
    /// <summary>Development: the switch is on (or turning on) or the service talks to the development Core (T16.4).</summary>
    Blue,
    /// <summary>"Shadow servisi çalışmıyor": no pipe to the service (docs/13 §3.3).</summary>
    Grey,
}

/// <summary>The menu's enabled / text state, decided with the status (docs/13 §3.3, O5).</summary>
/// <param name="OpenUiEnabled">"Arayüzü aç" and the count items: the Pi UI address is set and valid.</param>
/// <param name="PcAvailable">PC functions (desktop commands, mirror, PC speech): pipe up and its channel connected.</param>
/// <param name="DevSwitchEnabled">The development switch item can be clicked now.</param>
/// <param name="DevSwitchChecked">The switch is on or turning on.</param>
/// <param name="DevSwitchText">The action a click performs.</param>
/// <param name="DevUiVisible">"Geliştirme arayüzü": the tray's UiServer runs (only while the switch is on).</param>
public sealed record TrayMenuState(
    bool OpenUiEnabled,
    bool PcAvailable,
    bool DevSwitchEnabled,
    bool DevSwitchChecked,
    string DevSwitchText,
    bool DevUiVisible);

/// <summary>What the tray shows: icon colour, tooltip, the status lines of the menu and the menu state.</summary>
/// <param name="GameMode">Game mode is on: the icon gets a pause mark (<see cref="TrayIcons"/>).</param>
/// <param name="Counts">The counts of the last <c>core_status</c>; null before the first one (<see cref="TrayInbox"/>).</param>
/// <param name="Development">The development mark is shown (blue icon, tooltip prefix).</param>
public sealed record TrayStatus(TrayColour Colour, string Tooltip, IReadOnlyList<string> Lines, TrayMenuState Menu,
    bool GameMode = false, TrayCounts? Counts = null, bool Development = false)
{
    /// <summary>The icon gets a dot while there are unread notifications (never for development counts).</summary>
    public bool NotificationDot => Counts is { NotificationsUnavailable: true } || Counts?.Notifications > 0;
}

/// <summary>Everything <see cref="TrayStatusEvaluator.Evaluate"/> looks at; read by the tray on its UI timer.</summary>
public sealed record TrayInput
{
    public required AgentPipeStatus Pipe { get; init; }
    /// <summary>The last <c>core_status</c> (<see cref="AgentPipe.CoreStatus"/>); null before the first.</summary>
    public PipeCoreStatus? Core { get; init; }
    public DevSwitchPhase DevPhase { get; init; } = DevSwitchPhase.Off;
    /// <summary>The last development switch notice (<see cref="DevSwitch.Notice"/>).</summary>
    public string? DevNotice { get; init; }
    /// <summary>The development Core the tray runs while the switch is on (<see cref="CoreSupervisor"/>).</summary>
    public SupervisorSnapshot DevCore { get; init; } = SupervisorSnapshot.Initial;
    /// <summary>The development Core is still being stopped (switch-on waits for it).</summary>
    public bool DevStopping { get; init; }
    public bool GameMode { get; init; }
    /// <summary>Why "Arayüzü aç" is unavailable (<see cref="TraySettings.PiUiProblem"/>); null when the address is usable.</summary>
    public string? PiUiProblem { get; init; }
    /// <summary>The tray's UiServer serves the development UI now.</summary>
    public bool DevUiRunning { get; init; }
    /// <summary>Why the development UI is not served while the switch is on; null otherwise.</summary>
    public string? DevUiProblem { get; init; }
    public bool Exiting { get; init; }
    public string TrayVersion { get; init; } = ShadowTray.TrayVersion.Current;
    public DateTimeOffset Now { get; init; }
}

/// <summary>
/// Maps the pipe state, the last <c>core_status</c> and the development switch to what the tray
/// shows (docs/13 §3.3; T16.1a, T16.4, T16.6). Pure: no WinForms, no clock of its own.
///
/// Colour rules, first match wins:
///   grey   - no pipe to the service ("Shadow servisi çalışmıyor"; also a pipe protocol mismatch);
///   blue   - development: the switch is on / turning on, or <c>link.target</c> is <c>dev</c>;
///   red    - pipe up, the Pi link is not connected ("Pi'ye ulaşılamıyor"; also refused);
///   yellow - Pi link up, a service the Core reports is not ok, or no <c>core_status</c> yet;
///   green  - Pi link up and every service the Core reports is ok.
///
/// Game mode (<see cref="GameModeController"/>): whisper-svc and tts-svc are stopped on purpose, so they are never a
/// problem; their lines read "oyun modu", the tooltip starts with "Shadow Assistant (oyun modu): " and
/// the icon has a pause mark. The colour is decided by everything else as usual.
///
/// O5 (docs/13 §3.3): without the service or the Pi link the PC functions are unavailable and the
/// development switch cannot be turned on; turning it off stays possible while it is on.
/// </summary>
public static class TrayStatusEvaluator
{
    /// <summary>NotifyIcon.Text limit.</summary>
    public const int MaxTooltipLength = 127;

    /// <summary>Lines shown while no <c>core_status</c> has arrived.</summary>
    public static readonly IReadOnlyList<string> DefaultServices = ["home-assistant", "whisper-svc", "tts-svc"];

    private const string Prefix = "Shadow Assistant: ";
    private const string GameModePrefix = "Shadow Assistant (oyun modu): ";
    private const string DevPrefix = "Shadow Assistant (GELİŞTİRME): ";

    /// <summary>Menu line of the game-mode service while it is (meant to be) stopped.</summary>
    public const string GameModeText = "oyun modu";

    public const string ServiceDownText = "Shadow servisi çalışmıyor";
    public const string PiUnreachableText = "Pi'ye ulaşılamıyor";
    public const string ProtocolMismatchText = "servis başka bir pipe protokolü konuşuyor; eski tarafı güncelleyin";
    public const string PiRejectedText = "Pi bağlantıyı reddetti (sürüm veya anahtar); 5 dk'da bir yeniden denenir";
    public const string PcUnavailableLine = "PC işlevleri kapalı (masaüstü komutları, ayna, PC sesi)";
    public const string StaleLine = "Sayılar ve servis durumları güncel değil";

    /// <summary><c>link.warnings</c> entry for another <c>X.Y</c> between the service and its Core (docs/13 §1.3).</summary>
    public const string VersionBaseWarning = "version_base";

    public static TrayStatus Evaluate(TrayInput i)
    {
        ArgumentNullException.ThrowIfNull(i);
        var pipe = i.Pipe;
        var pipeUp = pipe.State != AgentPipeState.ServiceDown;
        var devTarget = pipeUp && pipe.Target == LinkTarget.Dev;
        var development = pipeUp && (devTarget || i.DevPhase != DevSwitchPhase.Off);
        var connected = pipe.State == AgentPipeState.Connected;
        var counts = TrayCounts.From(i.Core, current: connected);
        var services = i.Core?.Services.Select(ToServiceHealth).ToList();

        var lines = new List<string> { "Servis: " + ServiceLine(pipe) };
        if (pipeUp) lines.Add((devTarget ? "Geliştirme Core'u: " : "Pi: ") + ChannelLine(pipe));
        if (i.DevPhase != DevSwitchPhase.Off || i.DevStopping || i.DevCore.State != CoreRunState.Stopped)
            lines.Add("Geliştirme Core'u (yerel): " + (i.DevStopping && i.DevCore.State == CoreRunState.Stopped
                ? "durduruluyor"
                : DevCoreLine(i.DevCore, i.Now)));
        if (services is { Count: > 0 })
        {
            foreach (var svc in services) lines.Add($"{svc.Name}: {ServiceText(svc, i.GameMode)}");
        }
        else
        {
            foreach (var name in DefaultServices)
                lines.Add($"{name}: {(i.GameMode && GameModeController.Services.Contains(name) ? GameModeText : "bilinmiyor")}");
        }
        if (counts is { Stale: true }) lines.Add(StaleLine);
        if (!connected) lines.Add(PcUnavailableLine);
        var versionNotices = VersionNotices(pipe, i.TrayVersion);
        lines.AddRange(versionNotices);
        if (i.DevNotice is { } notice) lines.Add(notice);
        if (i.PiUiProblem is { } uiProblem) lines.Add("Arayüz: " + uiProblem);
        if (i.DevUiProblem is { } devUiProblem) lines.Add("Geliştirme arayüzü: " + devUiProblem);

        TrayColour colour;
        string summary;
        if (!pipeUp)
        {
            colour = TrayColour.Grey;
            summary = pipe.ProtocolMismatch ? ProtocolMismatchText : ServiceDownText;
        }
        else if (development)
        {
            colour = TrayColour.Blue;
            summary = i.DevPhase is DevSwitchPhase.Starting or DevSwitchPhase.Requested
                ? "geliştirme anahtarı açılıyor"
                : connected ? "geliştirme anahtarı açık" : "geliştirme anahtarı açık; geliştirme Core'una bağlanılıyor";
        }
        else if (!connected)
        {
            colour = TrayColour.Red;
            summary = pipe.Pi == LinkPi.Rejected ? "Pi bağlantıyı reddetti" : PiUnreachableText;
        }
        else if (services is null)
        {
            colour = TrayColour.Yellow;
            summary = "Pi'ye bağlı; durum bekleniyor";
        }
        else
        {
            var problems = ProblemSummary(services, i.GameMode);
            colour = problems is null ? TrayColour.Green : TrayColour.Yellow;
            summary = problems
                      ?? (i.GameMode && services.Where(IsHeldByGameMode).Select(s => s.Name).ToList() is { Count: > 0 } held
                          ? string.Join(", ", held) + " kapalı, gerisi çalışıyor"
                          : "her şey çalışıyor");
        }

        if (pipeUp && versionNotices.Count > 0) summary += "; sürüm uyarısı";
        if (TrayInbox.NotificationsProblemText(counts) is { } unreadable) summary += "; " + unreadable.ToLowerInvariant();
        var prefix = development ? DevPrefix : i.GameMode ? GameModePrefix : Prefix;

        return new TrayStatus(colour, Truncate(prefix + summary, MaxTooltipLength), lines, Menu(i, connected, devTarget),
            i.GameMode, counts, development);
    }

    private static TrayMenuState Menu(TrayInput i, bool connected, bool devTarget)
    {
        bool enabled, isChecked;
        string text;
        switch (i.DevPhase)
        {
            case DevSwitchPhase.Off when devTarget:
                // The service talks to the development Core without this tray having asked (an
                // earlier tray, a lost answer): offer the way back. Off goes out whenever the pipe is up.
                enabled = !i.Exiting;
                isChecked = true;
                text = DevSwitchOffText;
                break;
            case DevSwitchPhase.Off:
                // O5: on needs the service and the Pi link (and the last development Core stopped).
                enabled = !i.Exiting && connected && i.Pipe.Target == LinkTarget.Pi && !i.DevStopping;
                isChecked = false;
                text = DevSwitchOnText;
                break;
            case DevSwitchPhase.On:
                enabled = !i.Exiting;
                isChecked = true;
                text = DevSwitchOffText;
                break;
            default:
                enabled = !i.Exiting;
                isChecked = true;
                text = DevSwitchTurningOnText;
                break;
        }
        return new TrayMenuState(i.PiUiProblem is null, connected, enabled, isChecked, text, i.DevUiRunning);
    }

    public const string DevSwitchOnText = "Geliştirme anahtarını aç";
    public const string DevSwitchOffText = "Geliştirme anahtarını kapat";
    public const string DevSwitchTurningOnText = "Geliştirme anahtarı açılıyor (kapatmak için tıklayın)";

    private static string ServiceLine(AgentPipeStatus pipe) => pipe.State == AgentPipeState.ServiceDown
        ? pipe.ProtocolMismatch ? "bağlanmadı: " + ProtocolMismatchText : "çalışmıyor"
        : "bağlı" + (pipe.ServiceVersion is { } v ? $" (sürüm {v})" : "");

    private static string ChannelLine(AgentPipeStatus pipe) => pipe.Pi switch
    {
        LinkPi.Connected => "bağlı",
        LinkPi.Rejected => PiRejectedText,
        LinkPi.Connecting => "ulaşılamıyor (bağlanıyor)",
        _ => "ulaşılamıyor (durum bekleniyor)",
    };

    /// <summary>
    /// The version notices of T16.6 (docs/13 §6.1, M3), one line each: a pipe protocol mismatch
    /// (the pipe was closed: the refusal), another <c>X.Y</c> between tray and service, and the
    /// service's <c>link.warnings</c> (<c>version_base</c>: the service and its Core differ). Never
    /// a refusal by themselves: the pipe keeps working on a base difference.
    /// </summary>
    public static IReadOnlyList<string> VersionNotices(AgentPipeStatus pipe, string trayVersion)
    {
        ArgumentNullException.ThrowIfNull(pipe);
        var list = new List<string>();
        if (pipe.State == AgentPipeState.ServiceDown)
        {
            // Only the refusal is still current without a pipe; the warnings belong to the last one.
            if (pipe.ProtocolMismatch) list.Add("Sürüm: " + ProtocolMismatchText);
            return list;
        }
        if (pipe.VersionBaseDiffers)
            list.Add($"Sürüm uyarısı: tepsi {trayVersion}, servis {pipe.ServiceVersion ?? "?"} (X.Y farklı); eski tarafı güncelleyin");
        foreach (var w in pipe.Warnings.Distinct(StringComparer.Ordinal))
        {
            if (w == VersionBaseWarning)
                list.Add("Sürüm uyarısı: servis ile bağlı Core'un X.Y sürümü farklı; eski tarafı güncelleyin");
            else if (CoreHealth.CleanDetail(w) is { } clean)
                list.Add("Servis uyarısı: " + clean);
        }
        return list;
    }

    /// <summary>A <c>core_status</c> service line as the shared health shape; <c>disabled</c> means not enabled.</summary>
    public static ServiceHealth ToServiceHealth(CoreServiceStatus s) =>
        new(CoreHealth.CleanDetail(s.Name) ?? "?", s.Status != "disabled", s.Status, CoreHealth.CleanDetail(s.Detail));

    /// <summary>"sorun: whisper-svc kapalı (timeout), …" or null when no enabled service has a problem.</summary>
    private static string? ProblemSummary(IReadOnlyList<ServiceHealth> services, bool gameMode)
    {
        var bad = services.Where(x => IsProblem(x, gameMode)).ToList();
        return bad.Count == 0 ? null : "sorun: " + string.Join(", ", bad.Select(b => $"{b.Name} {ServiceText(b, gameMode)}"));
    }

    /// <summary>A game-mode service, enabled and not ok: stopped by game mode, not broken.</summary>
    private static bool IsHeldByGameMode(ServiceHealth s) =>
        GameModeController.Services.Contains(s.Name) && s.Enabled && s.Status != "ok" && s.Status != "disabled";

    /// <summary>
    /// An enabled service that is not ok makes the icon yellow; disabled ones
    /// never do, and neither do the services stopped by game mode.
    /// </summary>
    public static bool IsProblem(ServiceHealth s, bool gameMode = false) =>
        s.Enabled && s.Status != "ok" && s.Status != "disabled" && !(gameMode && IsHeldByGameMode(s));

    /// <summary>
    /// Turkish status, with the Core's detail code in brackets when it sent one: "kapalı (timeout)".
    /// Known codes get a Turkish label: ok + idle (whisper-svc unloaded its
    /// model from the GPU and loads it again on the next request) is
    /// "hazır (boşta, model kaldırıldı)". In game mode whisper-svc and tts-svc
    /// read "oyun modu" when not ok, and "…; oyun modu açık" if they run anyway.
    /// </summary>
    public static string ServiceText(ServiceHealth s, bool gameMode = false)
    {
        if (gameMode && IsHeldByGameMode(s)) return GameModeText;
        var text = BaseServiceText(s);
        return gameMode && GameModeController.Services.Contains(s.Name) && s.Enabled && s.Status == "ok" ? text + "; oyun modu açık" : text;
    }

    private static string BaseServiceText(ServiceHealth s)
    {
        if (s.Status == "ok" && s.Detail == "idle") return "hazır (boşta, model kaldırıldı)";
        var text = s.Status switch
        {
            "ok" => "çalışıyor",
            "loading" => "yükleniyor",
            "down" => "kapalı",
            "disabled" => "devre dışı",
            _ => s.Enabled ? "bilinmiyor" : "devre dışı",
        };
        return string.IsNullOrEmpty(s.Detail) ? text : $"{text} ({s.Detail})";
    }

    /// <summary>
    /// The development Core the tray runs (<see cref="CoreSupervisor"/>). Its health is not polled
    /// any more: what the service's channel sees of it is the <c>link</c> / <c>core_status</c>.
    /// </summary>
    public static string DevCoreLine(SupervisorSnapshot s, DateTimeOffset now) => s.State switch
    {
        CoreRunState.Running => "çalışıyor" + (s.RunningSince is { } since ? $" ({Duration(now - since)})" : ""),
        CoreRunState.WaitingRestart => "yeniden başlatılacak ("
                                       + (s.NextRestartAt is { } at ? $"{Duration(at - now)} sonra, " : "")
                                       + string.Create(CultureInfo.InvariantCulture, $"deneme {s.Failures}/{s.MaxFailures - 1})"),
        CoreRunState.Stopping => "durduruluyor",
        CoreRunState.GaveUp => string.Create(CultureInfo.InvariantCulture, $"vazgeçildi ({s.Failures} hata, son kod {s.LastExitCode})"),
        CoreRunState.Failed => "başlatılamıyor: " + (s.Problem ?? "bilinmeyen hata"),
        CoreRunState.External => "dışarıda çalışıyor (tepsi başlatmadı)",
        _ => s.LastExitCode is { } code
            ? string.Create(CultureInfo.InvariantCulture, $"durduruldu (çıkış kodu {code})")
            : "durduruldu",
    };

    /// <summary>Short Turkish duration: "45 sn", "12 dk", "3 sa 5 dk".</summary>
    public static string Duration(TimeSpan d)
    {
        if (d < TimeSpan.Zero) d = TimeSpan.Zero;
        if (d.TotalSeconds < 60) return string.Create(CultureInfo.InvariantCulture, $"{(int)Math.Ceiling(d.TotalSeconds)} sn");
        if (d.TotalMinutes < 60) return string.Create(CultureInfo.InvariantCulture, $"{(int)d.TotalMinutes} dk");
        return string.Create(CultureInfo.InvariantCulture, $"{(int)d.TotalHours} sa {d.Minutes} dk");
    }

    /// <summary>Cuts to <paramref name="max"/> characters, ending with "…" when cut.</summary>
    public static string Truncate(string text, int max)
    {
        if (text.Length <= max) return text;
        return text[..(max - 1)] + "…";
    }
}
