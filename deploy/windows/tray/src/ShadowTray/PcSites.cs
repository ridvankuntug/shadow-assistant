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
    /// <c>PcCommandRules</c>) stay disabled until the D6 verification checklist passed; then the
    /// flag (and a found prefix) is set here and in the Core's <c>SEARCH_SERVICES</c> together.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, SearchTemplate> SearchTemplates = new Dictionary<string, SearchTemplate>(StringComparer.Ordinal)
    {
        ["web"] = new("https://www.google.com/search?q=", Enabled: true),
        ["youtube"] = new("https://www.youtube.com/results?search_query=", Enabled: true),
        // docs/11 D6 "Verify" (signed in, Turkish catalogue): off until the verification evening.
        ["youtube_music"] = new("https://music.youtube.com/search?q=", Enabled: false),
        // T35. Prime Video: the D6 candidate ("form seen in the wild"), NOT verified: domain for a
        // Turkish account, parameter name, Turkish catalogue.
        ["prime_video"] = new("https://www.primevideo.com/search/?phrase=", Enabled: false),
        // HBO Max (Turkey): no search address known yet (domain and route not assumed). Not verified.
        ["hbo_max"] = new(null, Enabled: false),
        // Anizium: no search address known yet; found on the verification evening, never guessed. Not verified.
        ["anizium"] = new(null, Enabled: false),
    };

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
/// never runs later: the caller was already told it failed). The lock is checked again on the UI
/// thread right before opening (docs/11 D8): the session may have been locked while it waited.
/// </remarks>
public sealed class DesktopUrlOpener : IUrlOpener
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

    /// <param name="uiWait">Default <see cref="UiWait"/> (tests shorten it).</param>
    public DesktopUrlOpener(SynchronizationContext ui, Func<bool> isLocked, Action<string> log, TimeSpan? uiWait = null)
    {
        _uiWait = uiWait ?? UiWait;
        _ui = ui ?? throw new ArgumentNullException(nameof(ui));
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    public bool Open(string url)
    {
        var state = Waiting;
        var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ui.Post(_ =>
        {
            // Too late: the caller has given up and answered; nothing may open now.
            if (Interlocked.CompareExchange(ref state, Started, Waiting) != Waiting) return;
            if (_isLocked())
            {
                _log("pc page not opened: the session was locked meanwhile");
                done.TrySetResult(false);
                return;
            }
            done.TrySetResult(OpenHere(url));
        }, null);
        if (done.Task.Wait(_uiWait)) return done.Task.Result;
        if (Interlocked.CompareExchange(ref state, Cancelled, Waiting) == Waiting)
        {
            _log("warning: opening a page timed out waiting for the UI thread; cancelled");
            return false;
        }
        // Started just now: the shell call is running; its result is the answer.
        if (done.Task.Wait(RunWait)) return done.Task.Result;
        _log("warning: opening a page did not finish in time");
        return false;
    }

    private bool OpenHere(string url)
    {
        try
        {
            ShellLauncher.Open(url);
            return true;
        }
        catch (Exception e)
        {
            // The URL is not logged (it may carry a search text).
            _log("warning: could not open a page through the shell (" + e.GetType().Name + "); starting the browser from the tray instead");
        }
        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true })?.Dispose();
            return true;
        }
        catch (Exception e)
        {
            _log("warning: could not open a page: " + e.GetType().Name);
            return false;
        }
    }
}
