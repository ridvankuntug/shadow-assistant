using System.Text.Json;
using System.Text.RegularExpressions;
using Shadow.Pipe;

namespace ShadowAgent;

/// <summary>Who executes a <c>run</c> action (docs/13 §1.7).</summary>
public enum PcActionKind
{
    /// <summary><c>pc_sleep</c>, <c>pc_shutdown</c>, <c>pc_restart</c>: the service itself.</summary>
    Power,

    /// <summary><c>pc_lock</c>: the tray; without one <c>already_locked</c> if nobody is signed in at the console (M5), else <c>no_session</c>.</summary>
    Lock,

    /// <summary>Every other <c>run</c>, and <c>apps</c> / <c>games</c>: the tray; without one <c>no_session</c>.</summary>
    Desktop,
}

/// <summary>A <c>pc_request</c> from the Core that passed the §8.5 checks.</summary>
/// <param name="Params">Only keys the action allows, already type- and range-checked; null when absent or empty.</param>
public sealed record PcCommand(string RequestId, string Op, string? Action, string? Target, JsonElement? Params, PcActionKind Kind)
{
    /// <summary>The same command as the pipe message for the tray (re-built from the checked fields, never the raw frame).</summary>
    public PipePcRequest ToPipe() => new(RequestId, Op, Action, Target, Params);

    public bool Equals(PcCommand? other) =>
        other is not null && RequestId == other.RequestId && Op == other.Op && Action == other.Action && Target == other.Target &&
        Kind == other.Kind && (Params is null ? other.Params is null : other.Params is not null && Params.Value.GetRawText() == other.Params.Value.GetRawText());

    public override int GetHashCode() => HashCode.Combine(RequestId, Op, Action, Target, Kind);
}

/// <summary>A <c>pc_response</c> for the Core.</summary>
public sealed record PcReply(string RequestId, bool Ok, string Code, JsonElement? Data = null)
{
    public static PcReply Done(string requestId) => new(requestId, true, PcCodes.Done);
    public static PcReply Fail(string requestId, string code) => new(requestId, false, code);

    public static PcReply FromPipe(PipePcResponse r) => new(r.RequestId, r.Ok, r.Code, r.Data);

    public bool Equals(PcReply? other) =>
        other is not null && RequestId == other.RequestId && Ok == other.Ok && Code == other.Code &&
        (Data is null ? other.Data is null : other.Data is not null && Data.Value.GetRawText() == other.Data.Value.GetRawText());

    public override int GetHashCode() => HashCode.Combine(RequestId, Ok, Code);
}

/// <summary>The PC-side <c>code</c> values (docs/11, docs/13 §1.7). <c>interrupted</c> / <c>timeout</c> are the Core's only.</summary>
public static class PcCodes
{
    public const string Done = "done";
    public const string Failed = "failed";
    public const string NoSession = "no_session";
    public const string AlreadyLocked = "already_locked";
    public const string Rejected = "rejected";
    public const string Unsupported = "unsupported";
}

/// <summary>
/// The allow-list and input checks of docs/13 §8.5 for a <c>pc_request</c> from the Core.
/// </summary>
/// <remarks>
/// <para>
/// <c>op</c> is <c>run</c> / <c>apps</c> / <c>games</c>; <c>run</c> needs an action of the docs/11
/// D2 catalogue that the PC executes (<c>pc_find</c> and <c>pc_status</c> are answered by the
/// Core from its inventory and the PC state, so they are not accepted here);
/// <c>requestId</c> is 1-128 characters <c>[A-Za-z0-9_-]</c>; <c>target</c> at most 256
/// characters; <c>params</c> only the keys of the action's schema below, typed and bounded.
/// </para>
/// <para>
/// Parameter schemas (docs/11 D2; the main argument - app id, host, query, title, game id - is
/// <c>target</c>): <c>pc_volume</c> <c>{op: set|up|down|mute|unmute, percent: 0-100 with set
/// only and then required}</c>; <c>pc_media</c> <c>{op: pause|play|next|previous}</c> (docs/11 T77: SMTC; the toggle and stop are gone);
/// <c>pc_youtube</c> <c>{service: youtube|youtube_music, titleId?}</c> (T35.3); <c>pc_watch</c> <c>{service:
/// prime_video|hbo_max|anizium, season?: 1-999, episode?: 1-9999, titleId?, resume?}</c> (T35.2: an id, never a URL); every other action and the
/// <c>apps</c> / <c>games</c> ops: no parameters (an empty object counts as none). Power and
/// lock take no <c>target</c> either: nothing (no delay, no message, no "force") passes through.
/// A key given twice is refused (JSON readers disagree on which one wins).
/// </para>
/// <para>
/// The tray re-validates desktop actions against its own catalogue and inventory (docs/11 D1);
/// this is the service's own gate, not the only one.
/// </para>
/// </remarks>
public static partial class PcCommandRules
{
    public const int MaxRequestIdChars = 128;
    public const int MaxTargetChars = 256;

    private enum TargetRule
    {
        /// <summary>Absent or empty.</summary>
        None,
        /// <summary>A non-empty string of at most <see cref="MaxTargetChars"/>.</summary>
        Required,
    }

    private abstract record ParamRule(bool Required);
    private sealed record EnumParam(bool Required, params string[] Values) : ParamRule(Required);
    private sealed record IntParam(bool Required, int Min, int Max) : ParamRule(Required);
    private sealed record BoolParam(bool Required) : ParamRule(Required);
    /// <summary>A service's title id (T35.2): never a URL or a part of one.</summary>
    private sealed record TitleIdParam(bool Required) : ParamRule(Required);

    private sealed record ActionRule(PcActionKind Kind, TargetRule Target, IReadOnlyDictionary<string, ParamRule> Params);

    private static readonly IReadOnlyDictionary<string, ParamRule> NoParams = new Dictionary<string, ParamRule>();

    private static ActionRule Desktop(TargetRule target, IReadOnlyDictionary<string, ParamRule>? p = null) =>
        new(PcActionKind.Desktop, target, p ?? NoParams);

    private static readonly IReadOnlyDictionary<string, ActionRule> Actions = new Dictionary<string, ActionRule>(StringComparer.Ordinal)
    {
        ["pc_sleep"] = new(PcActionKind.Power, TargetRule.None, NoParams),
        ["pc_shutdown"] = new(PcActionKind.Power, TargetRule.None, NoParams),
        ["pc_restart"] = new(PcActionKind.Power, TargetRule.None, NoParams),
        ["pc_lock"] = new(PcActionKind.Lock, TargetRule.None, NoParams),
        ["pc_open_app"] = Desktop(TargetRule.Required),
        ["pc_focus_app"] = Desktop(TargetRule.Required),
        ["pc_close_app"] = Desktop(TargetRule.Required),
        ["pc_force_close_app"] = Desktop(TargetRule.Required),
        ["pc_open_site"] = Desktop(TargetRule.Required),
        ["pc_web_search"] = Desktop(TargetRule.Required),
        ["pc_play_game"] = Desktop(TargetRule.Required),
        ["pc_youtube"] = Desktop(TargetRule.Required, new Dictionary<string, ParamRule>
        {
            ["service"] = new EnumParam(true, "youtube", "youtube_music"),
            ["titleId"] = new TitleIdParam(false),
        }),
        ["pc_watch"] = Desktop(TargetRule.Required, new Dictionary<string, ParamRule>
        {
            ["service"] = new EnumParam(true, "prime_video", "hbo_max", "anizium"),
            ["season"] = new IntParam(false, 1, 999),
            ["episode"] = new IntParam(false, 1, 9999),
            ["titleId"] = new TitleIdParam(false),
            ["resume"] = new BoolParam(false),
        }),
        ["pc_volume"] = Desktop(TargetRule.None, new Dictionary<string, ParamRule>
        {
            ["op"] = new EnumParam(true, "set", "up", "down", "mute", "unmute"),
            ["percent"] = new IntParam(false, 0, 100),
        }),
        ["pc_media"] = Desktop(TargetRule.None, new Dictionary<string, ParamRule>
        {
            ["op"] = new EnumParam(true, "pause", "play", "next", "previous"),
        }),
        ["pc_game_mode_on"] = Desktop(TargetRule.None),
        ["pc_game_mode_off"] = Desktop(TargetRule.None),
    };

    /// <summary>
    /// Actions whose answer waits for docker (T91: starting or stopping the speech containers takes
    /// seconds to a minute): the service waits <see cref="TrayHubOptions.SlowTrayWait"/> for them.
    /// </summary>
    public static bool IsSlow(string? action) => action is "pc_game_mode_on" or "pc_game_mode_off";

    /// <summary>The power actions and the OS action each maps to.</summary>
    public static readonly IReadOnlyDictionary<string, PowerAction> PowerActions = new Dictionary<string, PowerAction>(StringComparer.Ordinal)
    {
        ["pc_sleep"] = PowerAction.Sleep,
        ["pc_shutdown"] = PowerAction.Shutdown,
        ["pc_restart"] = PowerAction.Restart,
    };

    // \z, not $: $ also matches before a final newline.
    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,128}\z")]
    private static partial Regex RequestIdRe();

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}\z")]
    private static partial Regex TitleIdRe();

    /// <summary>Whether <paramref name="requestId"/> is usable as a key and an answer address (§8.5).</summary>
    public static bool ValidRequestId(string? requestId) => requestId is not null && RequestIdRe().IsMatch(requestId);

    /// <summary>
    /// Checks one <c>pc_request</c> object. <see cref="AgentInbound.PcRequest"/> when it passes,
    /// <see cref="AgentInbound.PcRejected"/> (answered <c>rejected</c>) when only the
    /// <c>requestId</c> is usable, <see cref="AgentInbound.Invalid"/> when even that is not.
    /// Reasons name the field and the rule, never the value.
    /// </summary>
    public static AgentInbound Check(JsonElement o)
    {
        string? requestId = o.TryGetProperty("requestId", out var idEl) && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : null;
        if (!ValidRequestId(requestId)) return new AgentInbound.Invalid("pc_request: requestId must be 1-128 characters [A-Za-z0-9_-]");
        var id = requestId!;
        AgentInbound Reject(string why) => new AgentInbound.PcRejected(id, $"pc_request: {why}");

        if (HasDuplicateKeys(o)) return Reject("a field is given twice");
        var op = OptString(o, "op", out var opBad);
        if (opBad || op is null || !PipePcRequest.Ops.Contains(op)) return Reject("op must be run, apps or games");
        var action = OptString(o, "action", out var actionBad);
        if (actionBad) return Reject("action must be a string");
        var target = OptString(o, "target", out var targetBad);
        if (targetBad) return Reject("target must be a string");
        if (target is { Length: > MaxTargetChars }) return Reject($"target is longer than {MaxTargetChars} characters");
        if (!TryParams(o, out var parameters, out var paramsWhy)) return Reject(paramsWhy!);

        if (op != "run")
        {
            if (action is not null) return Reject($"{op} takes no action");
            if (!string.IsNullOrEmpty(target)) return Reject($"{op} takes no target");
            if (parameters is not null) return Reject($"{op} takes no params");
            return new AgentInbound.PcRequest(new PcCommand(id, op, null, null, null, PcActionKind.Desktop));
        }

        if (action is null || !Actions.TryGetValue(action, out var rule)) return Reject("action is not in the catalogue");
        switch (rule.Target)
        {
            case TargetRule.None when !string.IsNullOrEmpty(target):
                return Reject($"{action} takes no target");
            case TargetRule.Required when string.IsNullOrWhiteSpace(target):
                return Reject($"{action} needs a target");
        }
        if (parameters is { } p)
        {
            var why = CheckParams(action, rule, p);
            if (why is not null) return Reject(why);
        }
        else if (rule.Params.Values.Any(r => r.Required))
        {
            return Reject($"{action} needs params");
        }
        return new AgentInbound.PcRequest(new PcCommand(id, op, action, rule.Target == TargetRule.None ? null : target, parameters, rule.Kind));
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
        // pc_volume: percent belongs to set, and set needs it (docs/11 D2 "percent? (0-100, set only)").
        if (action == "pc_volume")
        {
            var isSet = p.GetProperty("op").GetString() == "set";
            var hasPercent = p.TryGetProperty("percent", out _);
            if (isSet != hasPercent) return isSet ? "pc_volume set needs params.percent" : "params.percent is for pc_volume set only";
        }
        return null;
    }

    /// <summary>params: absent, null or an empty object -&gt; null; a non-empty object without duplicate keys -&gt; a clone.</summary>
    private static bool TryParams(JsonElement o, out JsonElement? parameters, out string? why)
    {
        parameters = null;
        why = null;
        if (!o.TryGetProperty("params", out var p) || p.ValueKind == JsonValueKind.Null) return true;
        if (p.ValueKind != JsonValueKind.Object)
        {
            why = "params must be an object";
            return false;
        }
        if (HasDuplicateKeys(p))
        {
            why = "a params field is given twice";
            return false;
        }
        if (p.EnumerateObject().Any()) parameters = p.Clone();
        return true;
    }

    /// <summary>A string field, null when absent or JSON null; <paramref name="bad"/> when present with another type.</summary>
    private static string? OptString(JsonElement o, string name, out bool bad)
    {
        bad = false;
        if (!o.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind == JsonValueKind.String) return v.GetString();
        bad = true;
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
