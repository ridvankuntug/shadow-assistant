using System.Text.RegularExpressions;

namespace ShadowTray;

/// <summary>Opens a URL in the user's default browser. An interface so tests never open one.</summary>
public interface IUrlOpener
{
    /// <summary>Opens <paramref name="url"/>; false when it could not be started.</summary>
    bool Open(string url);
}

/// <summary>One search service: its fixed URL prefix (the query goes at the end) and whether it is enabled.</summary>
/// <param name="Prefix">
/// An <c>https://</c> URL ending in the query parameter's <c>=</c>; null while the service's search
/// address is not known (docs/11 D6 "Verify"). A service without a usable prefix is never opened,
/// whatever <paramref name="Enabled"/> says.
/// </param>
/// <param name="Enabled">docs/11 D6: only templates verified on the PC are enabled.</param>
public sealed record SearchTemplate(string? Prefix, bool Enabled);

/// <summary>
/// The tray's URL rules for sites and searches (docs/11 D5 "Sites", D6; vault plan T32). The
/// Core sends a host or a service id + query text, never a URL; the URL is built here.
/// </summary>
/// <remarks>
/// <para>
/// <b>Sites:</b> the host is checked again (defence in depth, the Core checked it first): a plain
/// lower-case ASCII host name (IDN already in its <c>xn--</c> form), at least two labels, each
/// 1-63 characters <c>[a-z0-9-]</c> without a leading or trailing hyphen, a non-numeric top
/// label (so no IPv4 literal), no <c>localhost</c> and no private-use suffix. No port, user info,
/// path or scheme can pass, as none of <c>:</c> <c>@</c> <c>/</c> is a host character. The URL
/// is <c>https://&lt;host&gt;/</c>. Whether the host resolves to a public address is the Core's
/// check (its DNS lookup).
/// </para>
/// <para>
/// <b>Searches:</b> <see cref="SearchTemplates"/>, keyed by the service id the Core sends
/// (<c>web</c> for <c>pc_web_search</c>, <c>params.service</c> for <c>pc_youtube</c> /
/// <c>pc_watch</c>). The query is URL-encoded (<see cref="Uri.EscapeDataString(string)"/>) and
/// appended to the fixed prefix. The <c>Enabled</c> flags must match the Core's
/// <c>SEARCH_SERVICES</c> (core/src/pc/sites.ts; a null prefix there is <c>hasTemplate: false</c>);
/// a disabled template, or one without a usable <c>https://</c> prefix, answers
/// <c>unsupported</c>.
/// </para>
/// </remarks>
public static partial class PcSites
{
    public const int MaxHostChars = 253;

    /// <summary>
    /// docs/11 D6. <c>prime_video</c>, <c>hbo_max</c>, <c>anizium</c> (T35, <c>pc_watch</c>; their ids
    /// are in the <c>pc_watch</c> enum of <see cref="PcRequestRules"/> and of the service's
    /// <c>PcCommandRules</c>) and <c>youtube_music</c> were verified in the browser on 2026-12-10
    /// (D6 verification checklist) and are enabled. A service is only enabled after that check;
    /// the flag (and the prefix) is set here and in the Core's <c>SEARCH_SERVICES</c> together.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, SearchTemplate> SearchTemplates = new Dictionary<string, SearchTemplate>(StringComparer.Ordinal)
    {
        ["web"] = new("https://www.google.com/search?q=", Enabled: true),
        ["youtube"] = new("https://www.youtube.com/results?search_query=", Enabled: true),
        // docs/11 D6 verification checklist: verified in the browser on 2026-12-10 (T35), incl.
        // %20 spaces and Turkish characters in the query.
        ["youtube_music"] = new("https://music.youtube.com/search?q=", Enabled: true),
        ["prime_video"] = new("https://www.primevideo.com/search?phrase=", Enabled: true),
        ["hbo_max"] = new("https://www.hbomax.com/search/result?q=", Enabled: true),
        ["anizium"] = new("https://anizium.co/search?value=", Enabled: true),
    };

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}\z")]
    private static partial Regex AniziumIdRe();

    [GeneratedRegex(@"^[A-Z0-9]{10,40}\z")]
    private static partial Regex PrimeIdRe();

    /// <summary>A YouTube video id (T35.3).</summary>
    [GeneratedRegex(@"^[A-Za-z0-9_-]{11}\z")]
    private static partial Regex VideoIdRe();

    /// <summary>
    /// The page of one title (T35.2, docs/11 D6; addresses verified 2026-12-10), or null when the service has no
    /// stable title page (HBO Max) or the id is not of its form (the Core checks the same, series.ts).
    /// Anizium: the episode only with both numbers (<c>/watch</c> without them is an error page), else the
    /// series page. Prime Video: <paramref name="resume"/> starts playing where the user left off.
    /// YouTube Music (T35.3, address verified 2026-12-10): the song with its automatic radio; it starts by itself.
    /// </summary>
    public static string? TitleUrl(string service, string? titleId, int? season, int? episode, bool resume)
    {
        if (titleId is null) return null;
        switch (service)
        {
            case "anizium" when AniziumIdRe().IsMatch(titleId):
                return season is > 0 && episode is > 0
                    ? FormattableString.Invariant($"https://anizium.co/watch/{titleId}?season={season}&episode={episode}")
                    : "https://anizium.co/anime/" + titleId;
            case "prime_video" when PrimeIdRe().IsMatch(titleId):
                return "https://www.primevideo.com/detail/" + titleId + (resume ? "?autoplay=1" : "");
            case "youtube_music" when VideoIdRe().IsMatch(titleId):
                return $"https://music.youtube.com/watch?v={titleId}&list=RDAMVM{titleId}";
            default:
                return null;
        }
    }

    /// <summary>Private-use or special names (docs/11 D5), the same list as the Core's.</summary>
    private static readonly string[] PrivateSuffixes = ["local", "lan", "internal", "home.arpa", "localhost", "localdomain", "arpa", "home", "corp"];

    // \z, not $: $ also matches before a final newline.
    [GeneratedRegex(@"^(?!-)[a-z0-9-]{1,63}(?<!-)\z")]
    private static partial Regex LabelRe();

    [GeneratedRegex(@"^(\d+|0x[0-9a-f]*)\z")]
    private static partial Regex NumericRe();

    /// <summary>Whether <paramref name="host"/> is a plain public host name (rules above).</summary>
    public static bool ValidHost(string? host)
    {
        if (string.IsNullOrEmpty(host) || host.Length > MaxHostChars) return false;
        var labels = host.Split('.');
        if (labels.Length < 2) return false;
        foreach (var label in labels)
            if (!LabelRe().IsMatch(label)) return false;
        if (NumericRe().IsMatch(labels[^1])) return false;
        if (host == "localhost") return false;
        foreach (var suffix in PrivateSuffixes)
            if (host == suffix || host.EndsWith("." + suffix, StringComparison.Ordinal)) return false;
        return true;
    }

    /// <summary><c>https://&lt;host&gt;/</c>, or null when the host is not valid.</summary>
    public static string? SiteUrl(string? host)
    {
        if (!ValidHost(host)) return null;
        var url = "https://" + host + "/";
        // Belt and braces: the URL must parse back to exactly this host, the default port and no path.
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps || uri.HostNameType != UriHostNameType.Dns ||
            !uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            !string.Equals(uri.IdnHost, host, StringComparison.Ordinal))
            return null;
        return url;
    }

    /// <summary>Why a search URL could not be built.</summary>
    public enum SearchProblem
    {
        None,
        /// <summary>No template for the service (not in the table): the request is rejected.</summary>
        Unknown,
        /// <summary>A template that is not enabled yet: <c>unsupported</c>.</summary>
        Disabled,
        /// <summary>An empty query: rejected.</summary>
        EmptyQuery,
    }

    /// <summary>The template's prefix + the URL-encoded query, or null with the problem.</summary>
    public static string? SearchUrl(string service, string? query, out SearchProblem problem) =>
        SearchUrl(SearchTemplates, service, query, out problem);

    /// <summary>
    /// The same against <paramref name="templates"/> (tests pass their own table). A template that is
    /// enabled but has no usable prefix (null, blank, not <c>https://</c>) counts as disabled.
    /// </summary>
    public static string? SearchUrl(IReadOnlyDictionary<string, SearchTemplate> templates, string service, string? query, out SearchProblem problem)
    {
        ArgumentNullException.ThrowIfNull(templates);
        if (!templates.TryGetValue(service, out var template))
        {
            problem = SearchProblem.Unknown;
            return null;
        }
        if (!template.Enabled || string.IsNullOrWhiteSpace(template.Prefix) || !template.Prefix.StartsWith("https://", StringComparison.Ordinal))
        {
            problem = SearchProblem.Disabled;
            return null;
        }
        if (string.IsNullOrWhiteSpace(query))
        {
            problem = SearchProblem.EmptyQuery;
            return null;
        }
        problem = SearchProblem.None;
        return template.Prefix + Uri.EscapeDataString(query.Trim());
    }
}

/// <summary>
/// Opens a URL through the desktop shell on the UI thread (<see cref="ShellLauncher"/> needs an STA
/// thread and keeps the browser out of the tray's job), falling back to starting it from the tray.
/// </summary>
/// <remarks>
/// A request that has not started on the UI thread within <see cref="UiWait"/> is cancelled (it
/// never runs later: the caller was already told it failed). With <see cref="PcLockPolicy.OpenWhileLocked"/>
/// off, the lock is checked again on the UI thread right before opening (docs/11 D8): the session may
/// have been locked while it waited. With it on (T31.1) a locked session opens it too.
/// </remarks>
public sealed class DesktopUrlOpener : IUrlOpener, IGameLauncher
{
    /// <summary>How long a caller waits for the UI thread to start the request (the service gives up after 9 s).</summary>
    public static readonly TimeSpan UiWait = TimeSpan.FromSeconds(5);

    /// <summary>How long a started request may still take (the shell call itself).</summary>
    public static readonly TimeSpan RunWait = TimeSpan.FromSeconds(3);

    private const int Waiting = 0, Started = 1, Cancelled = 2;

    private readonly SynchronizationContext _ui;
    private readonly Func<bool> _isLocked;
    private readonly Action<string> _log;
    private readonly TimeSpan _uiWait;
    private readonly bool _fallbackToTray;
    private readonly bool _openWhileLocked;

    /// <param name="uiWait">Default <see cref="UiWait"/> (tests shorten it).</param>
    /// <param name="fallbackToTray">
    /// When the shell cannot open it, start it from the tray instead (sites, T32). False for apps (T31,
    /// docs/11 "Failure modes": a program the tray starts would die with the tray's job, so it fails instead).
    /// </param>
    /// <param name="openWhileLocked">Tests only; null = <see cref="PcLockPolicy.OpenWhileLocked"/>.</param>
    public DesktopUrlOpener(SynchronizationContext ui, Func<bool> isLocked, Action<string> log, TimeSpan? uiWait = null, bool fallbackToTray = true,
        bool? openWhileLocked = null)
    {
        _openWhileLocked = openWhileLocked ?? PcLockPolicy.OpenWhileLocked;
        _uiWait = uiWait ?? UiWait;
        _fallbackToTray = fallbackToTray;
        _ui = ui ?? throw new ArgumentNullException(nameof(ui));
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    public bool Open(string url) => Launch(url, null);

    /// <summary>
    /// Opens <paramref name="target"/> with <paramref name="arguments"/> (a game's launch command, T33: built by
    /// <see cref="PcGameRules.LaunchCommand"/>, never from a request) like <see cref="Open"/>.
    /// </summary>
    public bool Launch(string target, string? arguments)
    {
        var url = target;
        var state = Waiting;
        var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ui.Post(_ =>
        {
            // Too late: the caller has given up and answered; nothing may open now.
            if (Interlocked.CompareExchange(ref state, Started, Waiting) != Waiting) return;
            if (!_openWhileLocked && _isLocked())
            {
                _log("pc page / game not opened: the session was locked meanwhile");
                done.TrySetResult(false);
                return;
            }
            done.TrySetResult(OpenHere(url, arguments));
        }, null);
        if (done.Task.Wait(_uiWait)) return done.Task.Result;
        if (Interlocked.CompareExchange(ref state, Cancelled, Waiting) == Waiting)
        {
            _log("warning: opening a page / game timed out waiting for the UI thread; cancelled");
            return false;
        }
        // Started just now: the shell call is running; its result is the answer.
        if (done.Task.Wait(RunWait)) return done.Task.Result;
        _log("warning: opening a page / game did not finish in time");
        return false;
    }

    private bool OpenHere(string url, string? arguments)
    {
        try
        {
            ShellLauncher.Open(url, arguments);
            return true;
        }
        catch (Exception e)
        {
            // The URL is not logged (it may carry a search text).
            if (!_fallbackToTray)
            {
                _log("warning: could not open through the shell (" + e.GetType().Name + "); not started from the tray");
                return false;
            }
            _log("warning: could not open a page through the shell (" + e.GetType().Name + "); starting the browser from the tray instead");
        }
        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url, arguments ?? "") { UseShellExecute = true })?.Dispose();
            return true;
        }
        catch (Exception e)
        {
            _log("warning: could not open a page: " + e.GetType().Name);
            return false;
        }
    }
}
