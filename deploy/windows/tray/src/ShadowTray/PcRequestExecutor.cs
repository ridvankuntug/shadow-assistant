using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>Locks the workstation. An interface so tests never lock the real one.</summary>
public interface IWorkstationLock
{
    /// <summary>Starts the lock; false when Windows refused it.</summary>
    bool Lock();
}

/// <summary><c>LockWorkStation</c> (user32). Only works in the interactive session, which is where the tray runs.</summary>
public sealed class Win32WorkstationLock : IWorkstationLock
{
    public bool Lock() => LockWorkStation();

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool LockWorkStation();
}

/// <summary>The <c>pc_response</c> codes the tray produces (docs/11 D1, docs/13 §1.7).</summary>
public static class PcResponseCodes
{
    public const string Done = "done";
    public const string Failed = "failed";
    public const string Unsupported = "unsupported";
    public const string Rejected = "rejected";
    public const string AlreadyLocked = "already_locked";
    public const string Locked = "locked";
    public const string NotFound = "not_found";

    /// <summary><c>pc_media</c>: no media session fits (docs/11 T77 decision 6). Not <c>no_session</c>, which means "nobody signed in".</summary>
    public const string NoMedia = "no_media";
}

/// <summary>
/// docs/11 D8 (vault plan T31.1, user decision 2026-12-11; games too since 2026-12-12, T33): whether an
/// app, site, search or game is opened while the session is locked. True: it is tried on the signed-in user's desktop as usual; nothing
/// unlocks the session or touches the secure desktop (the user sees it after unlocking). False brings
/// back the earlier refusal (<c>locked</c>, nothing queued). The Core has the same switch
/// (<c>PC_OPEN_WHILE_LOCKED</c>, core/src/pc/tools.ts), which alone restores the refusal the user hears;
/// this one restores the tray's own check behind it.
/// </summary>
public static class PcLockPolicy
{
    public const bool OpenWhileLocked = true;
}

/// <summary>What the tray does with an action that passed the checks.</summary>
public enum PcRequestKind
{
    /// <summary><c>pc_lock</c>: run here.</summary>
    Lock,

    /// <summary><c>pc_open_site</c>: <c>https://&lt;host&gt;/</c> in the default browser (T32, <see cref="PcSites"/>).</summary>
    OpenSite,

    /// <summary><c>pc_web_search</c>, <c>pc_youtube</c>: a fixed search template (T32, <see cref="PcSites"/>).</summary>
    Search,

    /// <summary><c>op:"apps"</c>: the AppsFolder inventory (T31, <see cref="PcAppRules"/>).</summary>
    AppsList,

    /// <summary><c>pc_open_app</c>: <c>shell:AppsFolder\&lt;id&gt;</c> through the shell (T31).</summary>
    OpenApp,

    /// <summary><c>pc_focus_app</c>: the running app's window to the front (T92, <see cref="WindowFront"/>).</summary>
    FocusApp,

    /// <summary><c>pc_close_app</c>: <c>WM_CLOSE</c> to the app's windows (T31).</summary>
    CloseApp,

    /// <summary><c>pc_force_close_app</c>: ends the app's processes (T31).</summary>
    ForceCloseApp,

    /// <summary><c>op:"games"</c>: the installed games (T33, <see cref="PcGameRules"/>).</summary>
    GamesList,

    /// <summary><c>pc_play_game</c>: the game's launch command through the shell (T33).</summary>
    PlayGame,

    /// <summary><c>pc_media</c>: SMTC (docs/11 T77, <see cref="PcMediaControl"/>).</summary>
    Media,

    /// <summary><c>pc_volume</c>: Core Audio (docs/11 T77, <see cref="PcVolumeControl"/>).</summary>
    Volume,

    /// <summary><c>pc_game_mode_on</c>, <c>pc_game_mode_off</c>: docker (T91, <see cref="PcGameModeControl"/>).</summary>
    GameMode,

    /// <summary>Not executed by the tray (no such action reaches <see cref="PcRequestExecutor"/> today): answered <c>unsupported</c>.</summary>
    NotYetImplemented,
}

/// <summary>
/// The tray's own re-validation of a <c>pc_request</c> (docs/11 D1 "pc-svc re-validates every
/// run", docs/13 §8.5). Independent of the service's copy (defence in depth): a bug or a change
/// there must not turn into a command here.
/// </summary>
/// <remarks>
/// <para>
/// <c>requestId</c> 1-128 characters <c>[A-Za-z0-9_-]</c>; <c>op</c> <c>run</c> / <c>apps</c> /
/// <c>games</c>; <c>apps</c> / <c>games</c> take no action, target or params; <c>run</c> needs an
/// action of the docs/11 D2 catalogue that the tray executes. Power actions (<c>pc_sleep</c>,
/// <c>pc_shutdown</c>, <c>pc_restart</c>) run in the service (docs/13 §1.7) and <c>pc_find</c> /
/// <c>pc_status</c> are answered by the Core: here all of them are refused like an unknown
/// action. <c>target</c> at most 256 characters, required by the actions that name something,
/// absent or empty for the others. <c>params</c> only the keys of the action's schema, typed and
/// bounded (the same schema as the service: <c>pc_volume</c> <c>{op, percent with set only and
/// then required}</c>, <c>pc_media</c> <c>{op: pause|play|next|previous}</c> (docs/11 T77; the old
/// <c>play_pause</c> / <c>stop</c> are refused), <c>pc_youtube</c> <c>{service, titleId?}</c>,
/// <c>pc_watch</c> <c>{service, season?, episode?, titleId?, resume?}</c>); an empty object counts as none; a key
/// given twice is refused.
/// </para>
/// <para>
/// Reasons name the field and the rule, never the value, so they are safe to log.
/// </para>
/// </remarks>
public static partial class PcRequestRules
{
    public const int MaxTargetChars = 256;

    private enum TargetRule
    {
        None,
        Required,
    }

    private abstract record ParamRule(bool Required);
    private sealed record EnumParam(bool Required, params string[] Values) : ParamRule(Required);
    private sealed record IntParam(bool Required, int Min, int Max) : ParamRule(Required);
    private sealed record BoolParam(bool Required) : ParamRule(Required);
    /// <summary>A service's title id (T35.2): never a URL or a part of one.</summary>
    private sealed record TitleIdParam(bool Required) : ParamRule(Required);

    private sealed record ActionRule(PcRequestKind Kind, TargetRule Target, IReadOnlyDictionary<string, ParamRule> Params);

    private static readonly IReadOnlyDictionary<string, ParamRule> NoParams = new Dictionary<string, ParamRule>();

    /// <summary>The desktop actions of docs/11 D2 (no power, no Core-only reads).</summary>
    private static readonly IReadOnlyDictionary<string, ActionRule> Actions = new Dictionary<string, ActionRule>(StringComparer.Ordinal)
    {
        ["pc_lock"] = new(PcRequestKind.Lock, TargetRule.None, NoParams),
        ["pc_open_app"] = new(PcRequestKind.OpenApp, TargetRule.Required, NoParams),
        ["pc_focus_app"] = new(PcRequestKind.FocusApp, TargetRule.Required, NoParams),
        ["pc_close_app"] = new(PcRequestKind.CloseApp, TargetRule.Required, NoParams),
        ["pc_force_close_app"] = new(PcRequestKind.ForceCloseApp, TargetRule.Required, NoParams),
        ["pc_open_site"] = new(PcRequestKind.OpenSite, TargetRule.Required, NoParams),
        ["pc_web_search"] = new(PcRequestKind.Search, TargetRule.Required, NoParams),
        ["pc_play_game"] = new(PcRequestKind.PlayGame, TargetRule.Required, NoParams),
        ["pc_youtube"] = new(PcRequestKind.Search, TargetRule.Required, new Dictionary<string, ParamRule>
        {
            ["service"] = new EnumParam(true, "youtube", "youtube_music"),
            ["titleId"] = new TitleIdParam(false),
        }),
        // T35: the service's search page; with a titleId (T35.2) that title's page (PcSites.TitleUrl), where
        // season / episode / resume apply. Without one they are not used: the Core puts them in the query text.
        ["pc_watch"] = new(PcRequestKind.Search, TargetRule.Required, new Dictionary<string, ParamRule>
        {
            ["service"] = new EnumParam(true, "prime_video", "hbo_max", "anizium"),
            ["season"] = new IntParam(false, 1, 999),
            ["episode"] = new IntParam(false, 1, 9999),
            ["titleId"] = new TitleIdParam(false),
            ["resume"] = new BoolParam(false),
        }),
        ["pc_volume"] = new(PcRequestKind.Volume, TargetRule.None, new Dictionary<string, ParamRule>
        {
            ["op"] = new EnumParam(true, "set", "up", "down", "mute", "unmute"),
            ["percent"] = new IntParam(false, 0, 100),
        }),
        // docs/11 T77: SMTC, pause and play separate; no toggle, no stop.
        ["pc_media"] = new(PcRequestKind.Media, TargetRule.None, new Dictionary<string, ParamRule>
        {
            ["op"] = new EnumParam(true, "pause", "play", "next", "previous"),
        }),
        ["pc_game_mode_on"] = new(PcRequestKind.GameMode, TargetRule.None, NoParams),
        ["pc_game_mode_off"] = new(PcRequestKind.GameMode, TargetRule.None, NoParams),
    };

    // \z, not $: $ also matches before a final newline.
    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,128}\z")]
    private static partial Regex RequestIdRe();

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}\z")]
    private static partial Regex TitleIdRe();

    public static bool ValidRequestId(string? requestId) => requestId is not null && RequestIdRe().IsMatch(requestId);

    /// <summary>Null with <paramref name="kind"/> set when <paramref name="r"/> passes; else why not.</summary>
    public static string? Check(PipePcRequest r, out PcRequestKind kind)
    {
        ArgumentNullException.ThrowIfNull(r);
        kind = PcRequestKind.NotYetImplemented;
        if (!ValidRequestId(r.RequestId)) return "requestId must be 1-128 characters [A-Za-z0-9_-]";
        if (!PipePcRequest.Ops.Contains(r.Op)) return "op must be run, apps or games";
        if (r.Target is { Length: > MaxTargetChars }) return $"target is longer than {MaxTargetChars} characters";
        JsonElement? parameters = null;
        if (r.Params is { } p)
        {
            if (p.ValueKind != JsonValueKind.Object) return "params must be an object";
            if (HasDuplicateKeys(p)) return "a params field is given twice";
            if (p.EnumerateObject().Any()) parameters = p;
        }

        if (r.Op != "run")
        {
            if (r.Action is not null) return $"{r.Op} takes no action";
            if (!string.IsNullOrEmpty(r.Target)) return $"{r.Op} takes no target";
            if (parameters is not null) return $"{r.Op} takes no params";
            kind = r.Op == "apps" ? PcRequestKind.AppsList : PcRequestKind.GamesList;
            return null;
        }

        if (r.Action is null || !Actions.TryGetValue(r.Action, out var rule)) return "action is not one the tray executes";
        switch (rule.Target)
        {
            case TargetRule.None when !string.IsNullOrEmpty(r.Target):
                return $"{r.Action} takes no target";
            case TargetRule.Required when string.IsNullOrWhiteSpace(r.Target):
                return $"{r.Action} needs a target";
        }
        if (parameters is { } given)
        {
            var why = CheckParams(r.Action, rule, given);
            if (why is not null) return why;
        }
        else if (rule.Params.Values.Any(x => x.Required))
        {
            return $"{r.Action} needs params";
        }
        kind = rule.Kind;
        return null;
    }

    private static string? CheckParams(string action, ActionRule rule, JsonElement p)
    {
        foreach (var prop in p.EnumerateObject())
        {
            if (!rule.Params.TryGetValue(prop.Name, out var pr)) return $"params has a field {action} does not take";
            switch (pr)
            {
                case EnumParam e:
                    if (prop.Value.ValueKind != JsonValueKind.String || !e.Values.Contains(prop.Value.GetString(), StringComparer.Ordinal))
                        return $"params.{prop.Name} must be one of {string.Join("|", e.Values)}";
                    break;
                case IntParam i:
                    if (prop.Value.ValueKind != JsonValueKind.Number || !prop.Value.TryGetInt32(out var n) || n < i.Min || n > i.Max)
                        return $"params.{prop.Name} must be an integer {i.Min}-{i.Max}";
                    break;
                case BoolParam:
                    if (prop.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return $"params.{prop.Name} must be true or false";
                    break;
                case TitleIdParam:
                    if (prop.Value.ValueKind != JsonValueKind.String || !TitleIdRe().IsMatch(prop.Value.GetString()!))
                        return $"params.{prop.Name} must be 1-64 characters [A-Za-z0-9_-]";
                    break;
            }
        }
        foreach (var (name, pr) in rule.Params)
            if (pr.Required && !p.TryGetProperty(name, out _)) return $"{action} needs params.{name}";
        if (action == "pc_volume")
        {
            var isSet = p.GetProperty("op").GetString() == "set";
            var hasPercent = p.TryGetProperty("percent", out _);
            if (isSet != hasPercent) return isSet ? "pc_volume set needs params.percent" : "params.percent is for pc_volume set only";
        }
        return null;
    }

    private static bool HasDuplicateKeys(JsonElement o)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in o.EnumerateObject())
            if (!seen.Add(prop.Name)) return true;
        return false;
    }
}

/// <summary>
/// Executes the desktop commands the service forwards (docs/13 §1.7, docs/11 D1): re-validates
/// each one (<see cref="PcRequestRules"/>; failure <c>rejected</c>, nothing runs), answers a
/// repeated <c>requestId</c> with the first answer for 10 minutes without running anything, and
/// runs <c>pc_lock</c>, the site and search actions, the app actions and <c>pc_play_game</c>.
/// </summary>
/// <remarks>
/// <para>
/// Sites and searches (T32): opened while the session is locked too (docs/11 D8, T31.1,
/// <see cref="PcLockPolicy"/>; with that off: refused with <c>locked</c>, nothing queued); a page
/// that could not be opened while locked is answered <c>locked</c>; the URL is built by <see cref="PcSites"/> from the host or the service's fixed
/// template (an invalid host or an empty query: <c>rejected</c>; a disabled template:
/// <c>unsupported</c>) and opened through <see cref="IUrlOpener"/> (<c>done</c>, or <c>failed</c>
/// when it could not be started). Without an opener they are <c>unsupported</c>. Neither the host
/// nor the query is logged. A song (T35.3) starts by itself, so what plays is paused right before it is
/// opened (T95.7); it is opened whatever comes of that.
/// </para>
/// <para>
/// Games (T33): <c>games</c> answers the installed games (<see cref="IGameCatalog"/>, without one
/// <c>unsupported</c>); <c>pc_play_game</c> takes <c>steam:&lt;appid&gt;</c> / <c>battlenet:&lt;code&gt;</c>
/// (anything else <c>rejected</c>), which must be in the current list (else <c>not_found</c>), is
/// started while the session is locked too (docs/11 D8, T33 2026-12-12, like apps under T31.1; with
/// <see cref="PcLockPolicy"/> off: refused with <c>locked</c>, nothing queued; a launch that failed while
/// locked is answered <c>locked</c>) and starts the command <see cref="PcGameRules.LaunchCommand"/> builds
/// through <see cref="IGameLauncher"/>.
/// </para>
/// <para>
/// Media and volume (docs/11 T77): <c>pc_media</c> through SMTC (<see cref="PcMediaControl"/>: <c>done</c> with
/// <c>{already}</c> when nothing had to change, <c>no_media</c> when no session fits), <c>pc_volume</c> through Core
/// Audio (<see cref="PcVolumeControl"/>: <c>done</c> with <c>{percent, muted, already?}</c>). Both run while the
/// session is locked and while a game is fullscreen (nothing opens, the focus stays); a failure while locked is
/// <c>locked</c>. Without the control (a tray built without it): <c>unsupported</c>.
/// </para>
/// <para>
/// Game mode (T91): <c>pc_game_mode_on</c> / <c>pc_game_mode_off</c> through <see cref="PcGameModeControl"/>, the only
/// actions answered after a wait (docker): <c>done</c> with <c>{already?, servicesNotStarted?, notSaved?}</c>, or
/// <c>failed</c> with <c>{reason, exitCode?}</c>. Without the control: <c>unsupported</c>. They run while locked.
/// </para>
/// <para>
/// Windows to the front (T92, <see cref="WindowFront"/>): the <c>done</c> of an app, site or search carries
/// <c>{window: "front"|"behind"|"unknown"}</c>, as checked; no data while locked or when it could not be checked (an
/// older Core ignores it). <c>pc_focus_app</c> is <c>done</c> only with the window in front; else <c>not_found</c> (not
/// running), <c>failed</c> with <c>{window: "behind"|"none"}</c> (none: runs without a window), <c>failed</c> alone or <c>locked</c>.
/// </para>
/// <para>
/// <c>pc_lock</c> when the session is already locked: <c>ok:true</c>, <c>already_locked</c>,
/// nothing run (docs/11 D2 "Already locked: zaten kilitli, nothing run").
/// </para>
/// <para>
/// The memory of answers is bounded (<see cref="MaxRemembered"/>): past that, the oldest entries
/// are forgotten early. With no queue the Core never resends (docs/13 §1.7), so the window only
/// matters for defence in depth.
/// </para>
/// </remarks>
public sealed class PcRequestExecutor
{
    public static readonly TimeSpan RememberFor = TimeSpan.FromMinutes(10);
    public const int MaxRemembered = 4096;

    private sealed record Entry(Task<PipePcResponse> Answer, DateTimeOffset At);

    /// <summary>The inventory used to check a <c>run</c>'s app id is re-read when older than this (docs/11 D1: 10 min).</summary>
    public static readonly TimeSpan AppsFreshFor = TimeSpan.FromMinutes(10);

    /// <summary>
    /// The most an app <c>run</c> may spend reading the app list before it acts (T31 review): the service waits
    /// <c>TrayHubOptions.TrayWait</c> = 9 s for the answer, then reports the command as timed out. A run that has used
    /// more than this answers <c>failed</c> and opens / closes nothing, so an app never starts after the service gave
    /// up on it; the 2 s left are for the open / close itself and the answer's way back.
    /// </summary>
    public static readonly TimeSpan AppRunBudget = TimeSpan.FromSeconds(7);

    /// <summary>
    /// How long after the start of a run the opened window is waited for (T92); the steps that bring it forward end by
    /// <see cref="WindowFront.StepsUntil"/>. Later windows: <see cref="WindowFront.LateWatch"/>.
    /// </summary>
    public static readonly TimeSpan WindowBudget = TimeSpan.FromSeconds(5.5);

    /// <summary>
    /// How long a song waits for the pause of what plays (T95.7). Reading the sessions takes about 0.2 s (measured). Not longer:
    /// an open may take up to 8 s (<see cref="DesktopUrlOpener"/>), and the service waits 9 s.
    /// </summary>
    public static readonly TimeSpan PauseBeforeSong = TimeSpan.FromSeconds(1);

    private readonly IWorkstationLock _lock;
    private readonly IUrlOpener? _urls;
    private readonly IAppCatalog? _apps;
    private readonly IUrlOpener? _appLauncher;
    private readonly IAppProcessControl? _processes;
    private readonly object _appsGate = new();
    private IReadOnlyList<PcAppEntry>? _inventory;
    private DateTimeOffset _inventoryAt;
    private readonly IGameCatalog? _games;
    private readonly IGameLauncher? _gameLauncher;
    private readonly object _gamesGate = new();
    private IReadOnlyList<PcGameEntry>? _gameInventory;
    private DateTimeOffset _gameInventoryAt;
    private readonly IReadOnlyDictionary<string, SearchTemplate> _searchTemplates;
    private readonly PcMediaControl? _media;
    private readonly PcVolumeControl? _volume;
    private readonly PcGameModeControl? _gameMode;
    private readonly WindowFront? _front;
    private readonly Func<bool> _isLocked;
    private readonly bool _openWhileLocked;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _seen = new(StringComparer.Ordinal);
    private readonly Queue<(string Id, DateTimeOffset At)> _order = new();

    /// <param name="isLocked">Whether the session is locked now (<see cref="PcStateMonitor.Current"/>).</param>
    /// <param name="urls">Opens sites and search pages; null = those actions answer <c>unsupported</c>.</param>
    /// <param name="searchTemplates">The search template table; null = <see cref="PcSites.SearchTemplates"/>
    /// (tests pass one with a disabled service, since every real one is enabled).</param>
    /// <param name="apps">The AppsFolder list (T31); null = <c>apps</c> and the app actions answer <c>unsupported</c>.</param>
    /// <param name="appLauncher">Opens <c>shell:AppsFolder\&lt;id&gt;</c>; null = <c>pc_open_app</c> answers <c>unsupported</c>.</param>
    /// <param name="processes">Closes / ends an app's processes; null = closing answers <c>unsupported</c>.</param>
    /// <param name="openWhileLocked">Tests only; null = <see cref="PcLockPolicy.OpenWhileLocked"/>.</param>
    /// <param name="games">The installed games (T33); null = <c>games</c> and <c>pc_play_game</c> answer <c>unsupported</c>.</param>
    /// <param name="gameLauncher">Starts a game's launch command; null = <c>pc_play_game</c> answers <c>unsupported</c>.</param>
    /// <param name="media">SMTC (T77); null = <c>pc_media</c> answers <c>unsupported</c>.</param>
    /// <param name="volume">Core Audio (T77); null = <c>pc_volume</c> answers <c>unsupported</c>.</param>
    /// <param name="gameMode">Game mode (T91); null = its actions answer <c>unsupported</c>.</param>
    /// <param name="front">Brings windows forward (T92); null = opens carry no window data, <c>pc_focus_app</c> answers <c>unsupported</c>.</param>
    public PcRequestExecutor(IWorkstationLock workstationLock, Func<bool> isLocked, Action<string> log, TimeProvider? time = null, IUrlOpener? urls = null,
        IReadOnlyDictionary<string, SearchTemplate>? searchTemplates = null, IAppCatalog? apps = null, IUrlOpener? appLauncher = null,
        IAppProcessControl? processes = null, bool? openWhileLocked = null, IGameCatalog? games = null, IGameLauncher? gameLauncher = null,
        PcMediaControl? media = null, PcVolumeControl? volume = null, PcGameModeControl? gameMode = null, WindowFront? front = null)
    {
        _front = front;
        _gameMode = gameMode;
        _media = media;
        _volume = volume;
        _games = games;
        _gameLauncher = gameLauncher;
        _openWhileLocked = openWhileLocked ?? PcLockPolicy.OpenWhileLocked;
        _lock = workstationLock ?? throw new ArgumentNullException(nameof(workstationLock));
        _urls = urls;
        _apps = apps;
        _appLauncher = appLauncher;
        _processes = processes;
        _searchTemplates = searchTemplates ?? PcSites.SearchTemplates;
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The answer to <paramref name="request"/>. Never throws for a bad request.</summary>
    public Task<PipePcResponse> ExecuteAsync(PipePcRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        // An unusable requestId is answered rejected (so the service does not wait) and never remembered.
        return Remembered(request.RequestId, () =>
            PcRequestRules.Check(request, out var kind) is null && kind == PcRequestKind.GameMode
                ? RunGameModeAsync(request)
                : Task.FromResult(Run(request)));
    }

    /// <summary>The remembered answer for <paramref name="requestId"/>, or <paramref name="run"/>'s (then remembered).</summary>
    private Task<PipePcResponse> Remembered(string requestId, Func<Task<PipePcResponse>> run)
    {
        if (!PcRequestRules.ValidRequestId(requestId))
        {
            _log("warning: pc_request rejected: requestId must be 1-128 characters [A-Za-z0-9_-]");
            return Task.FromResult(Answer(requestId, false, PcResponseCodes.Rejected));
        }
        TaskCompletionSource<PipePcResponse> mine;
        lock (_gate)
        {
            var now = _time.GetUtcNow();
            Forget(now);
            if (_seen.TryGetValue(requestId, out var first))
            {
                _log($"warning: pc_request {requestId} repeated; first answer returned, nothing run");
                return first.Answer;
            }
            mine = new TaskCompletionSource<PipePcResponse>(TaskCreationOptions.RunContinuationsAsynchronously);
            _seen[requestId] = new Entry(mine.Task, now);
            _order.Enqueue((requestId, now));
            while (_seen.Count > MaxRemembered && _order.TryDequeue(out var old))
                if (_seen.TryGetValue(old.Id, out var e) && e.At == old.At) _seen.Remove(old.Id);
        }
        _ = CompleteAsync(requestId, run, mine);
        return mine.Task;
    }

    private async Task CompleteAsync(string requestId, Func<Task<PipePcResponse>> run, TaskCompletionSource<PipePcResponse> mine)
    {
        PipePcResponse answer;
        try
        {
            answer = await run().ConfigureAwait(false);
        }
        catch (Exception e)
        {
            _log($"error: pc_request {requestId} failed: {e.GetType().Name}");
            answer = Answer(requestId, false, PcResponseCodes.Failed);
        }
        mine.SetResult(answer);
    }

    /// <summary>
    /// The answer to a <c>pc_request</c> the pipe schema refused (<see cref="AgentPipe.PcRequestInvalid"/>):
    /// <c>rejected</c>, remembered like any other answer (a repeat gets the first answer).
    /// </summary>
    public Task<PipePcResponse> RejectInvalid(string requestId) =>
        Remembered(requestId, () =>
        {
            _log($"warning: pc_request {requestId} rejected: it does not match the pipe schema");
            return Task.FromResult(Answer(requestId, false, PcResponseCodes.Rejected));
        });

    private PipePcResponse Run(PipePcRequest r)
    {
        var what = r.Action ?? r.Op;
        var why = PcRequestRules.Check(r, out var kind);
        if (why is not null)
        {
            // The reason names the rule only; the action may be anything, so it is not logged.
            _log($"warning: pc_request {r.RequestId} rejected: {why}");
            return Answer(r.RequestId, false, PcResponseCodes.Rejected);
        }
        // Bringing a slow app's window forward must not get in the way of these (T92).
        if (kind is PcRequestKind.PlayGame or PcRequestKind.CloseApp or PcRequestKind.ForceCloseApp or PcRequestKind.Lock) _front?.Supersede();
        switch (kind)
        {
            case PcRequestKind.Lock:
                if (_isLocked())
                {
                    _log($"pc_request {r.RequestId} pc_lock: already locked, nothing run");
                    return Answer(r.RequestId, true, PcResponseCodes.AlreadyLocked);
                }
                if (_lock.Lock())
                {
                    _log($"pc_request {r.RequestId} pc_lock: done");
                    return Answer(r.RequestId, true, PcResponseCodes.Done);
                }
                _log($"warning: pc_request {r.RequestId} pc_lock: LockWorkStation failed");
                return Answer(r.RequestId, false, PcResponseCodes.Failed);
            case PcRequestKind.OpenSite:
            case PcRequestKind.Search:
                return OpenPage(r, kind);
            case PcRequestKind.AppsList:
                return ListApps(r);
            case PcRequestKind.OpenApp:
            case PcRequestKind.FocusApp:
            case PcRequestKind.CloseApp:
            case PcRequestKind.ForceCloseApp:
                return RunApp(r, kind);
            case PcRequestKind.GamesList:
                return ListGames(r);
            case PcRequestKind.PlayGame:
                return PlayGame(r);
            case PcRequestKind.Media:
                return RunMedia(r);
            case PcRequestKind.Volume:
                return RunVolume(r);
            default:
                _log($"pc_request {r.RequestId} {what}: not available in this tray release (unsupported)");
                return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
    }

    /// <summary>A site or a search page (T32). <paramref name="r"/> passed <see cref="PcRequestRules.Check"/>.</summary>
    private PipePcResponse OpenPage(PipePcRequest r, PcRequestKind kind)
    {
        var what = r.Action!;
        // docs/11 D8: tried on a locked session too (T31.1); with the policy off nothing opens and nothing is queued.
        if (!_openWhileLocked && _isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: refused, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        if (_urls is null)
        {
            _log($"pc_request {r.RequestId} {what}: no URL opener in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        string? url;
        var song = false;
        if (kind == PcRequestKind.OpenSite)
        {
            url = PcSites.SiteUrl(r.Target);
            if (url is null)
            {
                _log($"warning: pc_request {r.RequestId} {what} rejected: target is not a plain public host name");
                return Answer(r.RequestId, false, PcResponseCodes.Rejected);
            }
        }
        else
        {
            // pc_web_search has its one service; pc_youtube / pc_watch name it (checked against the enum above).
            var service = what == "pc_web_search" ? "web" : r.Params!.Value.GetProperty("service").GetString()!;
            url = PcSites.SearchUrl(_searchTemplates, service, r.Target, out var problem);
            switch (problem)
            {
                case PcSites.SearchProblem.Disabled:
                    _log($"pc_request {r.RequestId} {what}: the {service} template is not enabled (unsupported)");
                    return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
                case PcSites.SearchProblem.Unknown:
                case PcSites.SearchProblem.EmptyQuery:
                    _log($"warning: pc_request {r.RequestId} {what} rejected: {(problem == PcSites.SearchProblem.Unknown ? "no template for the service" : "empty query")}");
                    return Answer(r.RequestId, false, PcResponseCodes.Rejected);
            }
            if (what != "pc_web_search" && r.Params!.Value.TryGetProperty("titleId", out var id))
            {
                var p = r.Params.Value;
                int? Number(string name) => p.TryGetProperty(name, out var v) ? v.GetInt32() : null;
                url = PcSites.TitleUrl(service, id.GetString(), Number("season"), Number("episode"), p.TryGetProperty("resume", out var resume) && resume.GetBoolean());
                if (url is null)
                {
                    _log($"warning: pc_request {r.RequestId} {what} rejected: no title page for the service or a bad title id");
                    return Answer(r.RequestId, false, PcResponseCodes.Rejected);
                }
                song = service == "youtube_music";
            }
        }
        var started = _time.GetTimestamp();
        // The song starts by itself (docs/11 "Playing a song"); whatever comes of the pause, it is opened.
        if (song && _media is not null)
        {
            var paused = _media.PauseWithin(PauseBeforeSong);
            _log($"pc_request {r.RequestId} {what}: pause what plays: {paused.Code}{(paused.Already ? " (already)" : "")}");
        }
        var before = _front?.Look();
        if (_urls.Open(url!)) return Opened(r, before, _front?.Page(), started);
        // Not opened while the session is locked (with the policy off the opener refuses a session locked meanwhile).
        if (_isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: not opened, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        _log($"warning: pc_request {r.RequestId} {what}: the page could not be opened");
        return Answer(r.RequestId, false, PcResponseCodes.Failed);
    }

    /// <summary><c>op:"apps"</c> (T31): a fresh AppsFolder list, without the entries that are never targets.</summary>
    private PipePcResponse ListApps(PipePcRequest r)
    {
        if (_apps is null)
        {
            _log($"pc_request {r.RequestId} apps: no app list in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var list = Inventory(force: true);
        // Names are not logged; the count is enough to see the list arrived.
        _log($"pc_request {r.RequestId} apps: {list.Count} apps");
        return new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, PcAppRules.InventoryJson(list));
    }

    /// <summary>
    /// The offerable inventory (<see cref="PcAppRules.Offerable"/>), re-read when <paramref name="force"/>d or older
    /// than <see cref="AppsFreshFor"/>. Throws when the shell cannot list (the caller answers <c>failed</c>).
    /// </summary>
    private IReadOnlyList<PcAppEntry> Inventory(bool force)
    {
        lock (_appsGate)
        {
            var now = _time.GetUtcNow();
            if (!force && _inventory is not null && now - _inventoryAt < AppsFreshFor) return _inventory;
            _inventory = PcAppRules.Offerable(_apps!.Enumerate());
            _inventoryAt = now;
            return _inventory;
        }
    }

    /// <summary>The entry with this id (AppsFolder ids compare case-insensitively): the cached list, then once more a fresh one.</summary>
    private PcAppEntry? FindApp(string id)
    {
        static PcAppEntry? In(IReadOnlyList<PcAppEntry> list, string id) =>
            list.FirstOrDefault(e => string.Equals(e.Id, id, StringComparison.OrdinalIgnoreCase));
        return In(Inventory(force: false), id) ?? In(Inventory(force: true), id);
    }

    /// <summary>
    /// <c>pc_open_app</c> / <c>pc_focus_app</c> / <c>pc_close_app</c> / <c>pc_force_close_app</c> (T31, T92, docs/11 D1 "re-validates every run"):
    /// the id must be in the current inventory (so never a denied entry, a script or a web link); opening is tried
    /// while the session is locked too (D8, T31.1; refused with <see cref="PcLockPolicy"/> off); closing needs a Win32 entry with a known exe, never explorer.
    /// </summary>
    private PipePcResponse RunApp(PipePcRequest r, PcRequestKind kind)
    {
        var what = r.Action!;
        if (_apps is null || (kind switch
            {
                PcRequestKind.OpenApp => _appLauncher is null,
                PcRequestKind.FocusApp => _front is null,
                _ => _processes is null,
            }))
        {
            _log($"pc_request {r.RequestId} {what}: not available in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        if (kind == PcRequestKind.OpenApp && !_openWhileLocked && _isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: refused, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        // Nothing can be in front of a locked screen (docs/11 T92): refused, whatever the policy for opening.
        if (kind == PcRequestKind.FocusApp && _isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: refused, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        var started = _time.GetTimestamp();
        var listed = FindApp(r.Target!.Trim());
        if (OutOfTime(r, what, started)) return Answer(r.RequestId, false, PcResponseCodes.Failed);
        // The entry as the shell has it now (its shortcut may have changed since the list), checked like the list.
        var app = listed is null ? null : _apps.Lookup(listed.Id);
        if (app is null || PcAppRules.Offerable([app]).Count == 0)
        {
            _log($"pc_request {r.RequestId} {what}: the app is not in the list (not_found)");
            return Answer(r.RequestId, false, PcResponseCodes.NotFound);
        }
        // Last check right before anything happens on the PC.
        if (OutOfTime(r, what, started)) return Answer(r.RequestId, false, PcResponseCodes.Failed);
        if (kind == PcRequestKind.FocusApp) return Focus(r, WindowTarget.ForApp(app, Inventory(force: false)), started);
        if (kind == PcRequestKind.OpenApp)
        {
            var before = _front?.Look();
            if (_appLauncher!.Open(@"shell:AppsFolder\" + app.Id))
                return Opened(r, before, WindowTarget.ForApp(app, Inventory(force: false)), started);
            if (_isLocked())
            {
                _log($"pc_request {r.RequestId} {what}: not opened, the session is locked");
                return Answer(r.RequestId, false, PcResponseCodes.Locked);
            }
            _log($"warning: pc_request {r.RequestId} {what}: the app could not be opened");
            return Answer(r.RequestId, false, PcResponseCodes.Failed);
        }
        if (app.Store || app.ExePath is null || PcAppRules.IsDenied(app, close: true))
        {
            _log($"warning: pc_request {r.RequestId} {what}: this app cannot be closed from here (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var outcome = kind == PcRequestKind.CloseApp ? _processes!.Close(app.ExePath) : _processes!.Kill(app.ExePath);
        _log($"pc_request {r.RequestId} {what}: {outcome}");
        return outcome switch
        {
            AppCloseOutcome.Done => Answer(r.RequestId, true, PcResponseCodes.Done),
            AppCloseOutcome.NotRunning => Answer(r.RequestId, false, PcResponseCodes.NotFound),
            _ => Answer(r.RequestId, false, PcResponseCodes.Failed),
        };
    }

    /// <summary>The <c>done</c> of an open, with where its window is (T92).</summary>
    private PipePcResponse Opened(PipePcRequest r, WindowFront.Before? before, WindowTarget? target, long started)
    {
        var place = _front?.AfterOpen(before, target, started, WindowBudget);
        _log($"pc_request {r.RequestId} {r.Action}: done{(place is null ? "" : $" (window: {place})")}");
        return place is null ? Answer(r.RequestId, true, PcResponseCodes.Done) : new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, WindowData(place.Value));
    }

    /// <summary><c>pc_focus_app</c> (T92): <c>done</c> only when the window is in front.</summary>
    private PipePcResponse Focus(PipePcRequest r, WindowTarget target, long started)
    {
        var place = _front!.BringForward(target, started);
        _log($"pc_request {r.RequestId} {r.Action}: {place}");
        return place switch
        {
            WindowPlace.Front => new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, WindowData(place)),
            WindowPlace.Behind or WindowPlace.NoWindow => new PipePcResponse(r.RequestId, false, PcResponseCodes.Failed, WindowData(place)),
            WindowPlace.NotRunning => Answer(r.RequestId, false, PcResponseCodes.NotFound),
            _ => Answer(r.RequestId, false, PcResponseCodes.Failed),
        };
    }

    private static JsonElement WindowData(WindowPlace place) => JsonSerializer.SerializeToElement(new Dictionary<string, string>
    {
        ["window"] = place switch { WindowPlace.Front => "front", WindowPlace.Behind => "behind", WindowPlace.NoWindow => "none", _ => "unknown" },
    });

    /// <summary><c>op:"games"</c> (T33): a fresh list of the installed games.</summary>
    private PipePcResponse ListGames(PipePcRequest r)
    {
        if (_games is null)
        {
            _log($"pc_request {r.RequestId} games: no game list in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var list = GameInventory(force: true);
        // Names are not logged; the count is enough to see the list arrived.
        _log($"pc_request {r.RequestId} games: {list.Count} games");
        return new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, PcGameRules.InventoryJson(list));
    }

    /// <summary>The installed games, re-read when <paramref name="force"/>d or older than <see cref="AppsFreshFor"/>.</summary>
    private IReadOnlyList<PcGameEntry> GameInventory(bool force)
    {
        lock (_gamesGate)
        {
            var now = _time.GetUtcNow();
            if (!force && _gameInventory is not null && now - _gameInventoryAt < AppsFreshFor) return _gameInventory;
            _gameInventory = _games!.Enumerate().Take(PcGameRules.MaxGames).ToList();
            _gameInventoryAt = now;
            return _gameInventory;
        }
    }

    /// <summary>
    /// <c>pc_play_game</c> (T33, docs/11 D1 "a game id is in its manifest list"): the target must name a game of a
    /// list read now (a game removed since the cached list is not started); tried while the session is locked too (D8, T33
    /// 2026-12-12; refused with <see cref="PcLockPolicy"/> off); the launch
    /// command is built here from the list entry and the code table, never from the request.
    /// </summary>
    private PipePcResponse PlayGame(PipePcRequest r)
    {
        var what = r.Action!;
        if (_games is null || _gameLauncher is null)
        {
            _log($"pc_request {r.RequestId} {what}: not available in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        if (!PcGameRules.TryParseTarget(r.Target!.Trim(), out var launcher, out var id))
        {
            _log($"warning: pc_request {r.RequestId} {what} rejected: target is not steam:<appid> or battlenet:<known code>");
            return Answer(r.RequestId, false, PcResponseCodes.Rejected);
        }
        if (!_openWhileLocked && _isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: refused, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        var started = _time.GetTimestamp();
        static PcGameEntry? In(IReadOnlyList<PcGameEntry> list, string launcher, string id) =>
            list.FirstOrDefault(g => g.Launcher == launcher && g.Id == id);
        var game = In(GameInventory(force: true), launcher, id);
        if (OutOfTime(r, what, started)) return Answer(r.RequestId, false, PcResponseCodes.Failed);
        if (game is null)
        {
            _log($"pc_request {r.RequestId} {what}: the game is not installed (not_found)");
            return Answer(r.RequestId, false, PcResponseCodes.NotFound);
        }
        var command = PcGameRules.LaunchCommand(game, launcher == "battlenet" ? _games.BattleNetExe() : null);
        if (command is null)
        {
            _log($"warning: pc_request {r.RequestId} {what}: the launcher was not found (failed)");
            return Answer(r.RequestId, false, PcResponseCodes.Failed);
        }
        if (OutOfTime(r, what, started)) return Answer(r.RequestId, false, PcResponseCodes.Failed);
        if (_gameLauncher.Launch(command.Value.Target, command.Value.Arguments))
        {
            _log($"pc_request {r.RequestId} {what}: done ({launcher})");
            return Answer(r.RequestId, true, PcResponseCodes.Done);
        }
        if (_isLocked())
        {
            _log($"pc_request {r.RequestId} {what}: not started, the session is locked");
            return Answer(r.RequestId, false, PcResponseCodes.Locked);
        }
        _log($"warning: pc_request {r.RequestId} {what}: the game could not be started");
        return Answer(r.RequestId, false, PcResponseCodes.Failed);
    }

    /// <summary><c>pc_media</c> (T77). <paramref name="r"/> passed <see cref="PcRequestRules.Check"/>; the op is logged, it is an enum.</summary>
    private PipePcResponse RunMedia(PipePcRequest r)
    {
        var op = r.Params!.Value.GetProperty("op").GetString()!;
        if (_media is null)
        {
            _log($"pc_request {r.RequestId} pc_media {op}: no media control in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var outcome = _media.Run(op);
        _log($"pc_request {r.RequestId} pc_media {op}: {outcome.Code}{(outcome.Already ? " (already)" : "")}");
        if (outcome.Code != PcResponseCodes.Done) return Answer(r.RequestId, false, outcome.Code);
        var data = JsonSerializer.SerializeToElement(outcome.Already
            ? new Dictionary<string, object> { ["already"] = true }
            : new Dictionary<string, object>());
        return new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, data);
    }

    /// <summary><c>pc_volume</c> (T77). <paramref name="r"/> passed <see cref="PcRequestRules.Check"/> (percent with set only, then required).</summary>
    private PipePcResponse RunVolume(PipePcRequest r)
    {
        var p = r.Params!.Value;
        var op = p.GetProperty("op").GetString()!;
        int? percent = p.TryGetProperty("percent", out var pe) ? pe.GetInt32() : null;
        if (_volume is null)
        {
            _log($"pc_request {r.RequestId} pc_volume {op}: no volume control in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var outcome = _volume.Run(op, percent);
        _log($"pc_request {r.RequestId} pc_volume {op}: {outcome.Code}");
        return outcome.Code == PcResponseCodes.Done
            ? new PipePcResponse(r.RequestId, true, PcResponseCodes.Done, outcome.Data())
            : Answer(r.RequestId, false, outcome.Code);
    }

    /// <summary><c>pc_game_mode_on</c> / <c>pc_game_mode_off</c> (T91); answers once docker is done (or its limit passed).</summary>
    private async Task<PipePcResponse> RunGameModeAsync(PipePcRequest r)
    {
        var what = r.Action!;
        if (_gameMode is null)
        {
            _log($"pc_request {r.RequestId} {what}: no game mode in this tray (unsupported)");
            return Answer(r.RequestId, false, PcResponseCodes.Unsupported);
        }
        var (ok, data) = await _gameMode.SetAsync(what == "pc_game_mode_on").ConfigureAwait(false);
        _log($"{(ok ? "" : "warning: ")}pc_request {r.RequestId} {what}: {(ok ? "done" : "failed")} {data.GetRawText()}");
        return new PipePcResponse(r.RequestId, ok, ok ? PcResponseCodes.Done : PcResponseCodes.Failed, data);
    }

    /// <summary>
    /// Whether a <c>run</c> started at <paramref name="started"/> (<see cref="TimeProvider.GetTimestamp"/>) has used up
    /// <see cref="AppRunBudget"/>; then it is logged and the caller answers <c>failed</c> without acting.
    /// </summary>
    private bool OutOfTime(PipePcRequest r, string what, long started)
    {
        var used = _time.GetElapsedTime(started);
        if (used <= AppRunBudget) return false;
        _log($"warning: pc_request {r.RequestId} {what}: reading the list took {used.TotalSeconds:0.0} s; nothing run (failed)");
        return true;
    }

    /// <summary>Drops answers older than <see cref="RememberFor"/>. Called under the gate.</summary>
    private void Forget(DateTimeOffset now)
    {
        while (_order.TryPeek(out var oldest) && now - oldest.At >= RememberFor)
        {
            _order.Dequeue();
            if (_seen.TryGetValue(oldest.Id, out var e) && e.At == oldest.At) _seen.Remove(oldest.Id);
        }
    }

    private static PipePcResponse Answer(string requestId, bool ok, string code) => new(requestId, ok, code);
}

/// <summary>
/// Wires <see cref="PcRequestExecutor"/> to <see cref="AgentPipe"/>: every <c>pc_request</c> is
/// executed off the read loop and its <c>pc_response</c> goes back on the connection it came
/// on (none when that connection has ended: the service already failed the request).
/// </summary>
public sealed class PcRequestDispatcher : IDisposable
{
    private readonly AgentPipe _pipe;
    private readonly PcRequestExecutor _executor;
    private readonly Action<string> _log;

    public PcRequestDispatcher(AgentPipe pipe, PcRequestExecutor executor, Action<string> log)
    {
        _pipe = pipe ?? throw new ArgumentNullException(nameof(pipe));
        _executor = executor ?? throw new ArgumentNullException(nameof(executor));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _pipe.Received += OnReceived;
        _pipe.PcRequestInvalid += OnInvalid;
    }

    private void OnInvalid(AgentPipeInvalidRequest invalid) =>
        _ = AnswerAsync(() => _executor.RejectInvalid(invalid.RequestId), invalid.RequestId, invalid.Connection);

    private void OnReceived(AgentPipeInbound inbound)
    {
        if (inbound.Message is PipePcRequest request) _ = HandleAsync(request, inbound.Connection);
    }

    /// <summary>Runs one request and sends its answer; the task never faults.</summary>
    internal Task HandleAsync(PipePcRequest request, long connection) =>
        AnswerAsync(() => _executor.ExecuteAsync(request), request.RequestId, connection);

    private async Task AnswerAsync(Func<Task<PipePcResponse>> execute, string requestId, long connection)
    {
        try
        {
            // Off the read loop: the pipe must keep reading while a command runs.
            var answer = await Task.Run(execute).ConfigureAwait(false);
            if (!await _pipe.SendAsync(answer, connection).ConfigureAwait(false))
                _log($"warning: pc_response {answer.RequestId} not sent: the pipe it came on is gone");
        }
        catch (Exception e)
        {
            _log($"error: pc_request {requestId} could not be answered: {e.GetType().Name}");
        }
    }

    public void Dispose()
    {
        _pipe.Received -= OnReceived;
        _pipe.PcRequestInvalid -= OnInvalid;
    }
}
