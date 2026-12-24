using Shadow.Pipe;

namespace ShadowTray;

/// <summary>
/// The counts of the last <c>core_status</c> (docs/13 §1.8, §3.3): numbers and a flag only, never
/// titles or contents.
/// </summary>
/// <param name="Dev">Open development items.</param>
/// <param name="Notifications">Unread notifications.</param>
/// <param name="NotificationsUnavailable">The Core could not read its notifications file: <paramref name="Notifications"/> is a stale count.</param>
/// <param name="Permissions">Open PC permission requests (<c>inbox.pc</c>).</param>
/// <param name="Stale">Not current: the service marked it stale, or the tray has no live channel now (shown, not reset to 0).</param>
public sealed record TrayCounts(int Dev, int Notifications, bool NotificationsUnavailable, int Permissions, bool Stale)
{
    /// <param name="current">The pipe and its channel are up now; otherwise the counts are shown as not current.</param>
    public static TrayCounts? From(PipeCoreStatus? status, bool current) => status is null
        ? null
        : new TrayCounts(status.Inbox.Dev, status.Inbox.Notifications, status.Inbox.NotificationsUnavailable, status.Inbox.Pc,
            status.Stale || !current);
}

/// <summary>
/// The tray's view of the Core's inbox counts (docs/13 §3.3, docs/08 "Tray"): menu items that open
/// the Pi's UI at <c>#dev</c> / <c>#notifications</c> / <c>#permissions</c>. Pure: no WinForms.
/// The counts come from the service's <c>core_status</c>; the tray holds no token, and every
/// action happens in the UI.
/// </summary>
public static class TrayInbox
{
    /// <summary>UI hash of the Development panel (ui/src/App.tsx).</summary>
    public const string DevHash = "dev";
    /// <summary>UI hash of the notification list.</summary>
    public const string NotificationsHash = "notifications";
    /// <summary>UI hash of the PC permissions page (docs/11 "İzinler", docs/13 §3.3; T16.5).</summary>
    public const string PermissionsHash = "permissions";

    /// <summary>UI hash that starts a recording (T41, ui/src/ui/trayTalk.ts).</summary>
    public const string TalkHash = "ptt";

    /// <summary>Marks a count that is not current (docs/13 §3.2: shown, not reset to 0).</summary>
    public const string StaleMark = "güncel değil";

    /// <summary>
    /// Added to the count items while the tray is in development mode (plan 8.5, user decision
    /// 2026-12-06): a click still opens the Pi's UI, but the numbers may be the development Core's.
    /// </summary>
    public const string DevelopmentMark = "(geliştirme)";

    /// <summary>Tooltip of the count items in development mode (<see cref="DevelopmentMark"/>).</summary>
    public const string DevelopmentToolTip = "Geliştirme kipi açık; tıklamak Pi arayüzünü açar";

    /// <summary>"Geliştirme (3)"; without a count while none has arrived; "… (geliştirme)" in development mode.</summary>
    public static string DevMenuText(TrayCounts? counts, bool development = false) =>
        Marked(WithCount("Geliştirme", counts?.Dev, counts), development);

    /// <summary>"Bildirimler (2)"; without a count while none has arrived; "… (geliştirme)" in development mode.</summary>
    public static string NotificationsMenuText(TrayCounts? counts, bool development = false) => Marked(
        counts is { NotificationsUnavailable: true } ? "Bildirimler (!)" : WithCount("Bildirimler", counts?.Notifications, counts),
        development);

    /// <summary>"İzinler (1)"; without a count while none has arrived; "… (geliştirme)" in development mode.</summary>
    public static string PermissionsMenuText(TrayCounts? counts, bool development = false) =>
        Marked(WithCount("İzinler", counts?.Permissions, counts), development);

    /// <summary>Tooltip text for the notifications item / icon while the Core cannot read them; null otherwise.</summary>
    public static string? NotificationsProblemText(TrayCounts? counts) =>
        counts is { NotificationsUnavailable: true } ? UnavailableText : null;

    /// <summary>
    /// Tooltip of a count item: <paramref name="problem"/> and, in development mode,
    /// <see cref="DevelopmentToolTip"/>, joined by "; "; empty when neither applies.
    /// </summary>
    public static string ItemToolTip(string? problem, bool development) =>
        string.Join("; ", new[] { problem, development ? DevelopmentToolTip : null }.Where(t => !string.IsNullOrEmpty(t)));

    /// <summary>Same wording as the UI's notification panel.</summary>
    public const string UnavailableText = "Bildirimler okunamadı";

    /// <summary>The UI address with <paramref name="hash"/> as its fragment: <c>https://pi.example:8443/#dev</c>.</summary>
    public static string UiUrl(Uri uiBase, string? hash) =>
        string.IsNullOrEmpty(hash) ? uiBase.ToString() : new UriBuilder(uiBase) { Fragment = hash }.Uri.ToString();

    private static string Marked(string text, bool development) => development ? text + " " + DevelopmentMark : text;

    private static string WithCount(string label, int? count, TrayCounts? counts) => count is { } n
        ? counts is { Stale: true } ? $"{label} ({n}, {StaleMark})" : $"{label} ({n})"
        : label;
}

/// <summary>
/// Decides the one balloon the inbox may show: "N yeni bildirim" when the
/// unread notification count rises (N = the rise; no titles or contents).
/// Development and permission counts never show a balloon, so they are not looked at.
///
/// The first count seen is only the baseline (no balloon for what was already
/// unread when the tray started). A missing or stale count (service or Pi down,
/// development Core) keeps the last baseline, so a reconnect with the same
/// unread items shows nothing. A fall (items read) just lowers the baseline.
/// </summary>
public sealed class NotificationBalloon
{
    private int? _baseline;

    /// <summary>Forgets the baseline: the next count is a baseline again (counts of another Core follow).</summary>
    public void Reset() => _baseline = null;

    /// <returns>The balloon text, or null for no balloon.</returns>
    public string? Observe(TrayCounts? counts)
    {
        // Unreadable file or not current: neither a baseline nor a rise.
        if (counts is null || counts.NotificationsUnavailable || counts.Stale) return null;
        var unread = counts.Notifications;
        var previous = _baseline;
        _baseline = unread;
        return previous is { } p && unread > p ? $"{unread - p} yeni bildirim" : null;
    }
}
