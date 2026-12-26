using System.Text.Json;

namespace Shadow.Pipe;

// The messages of docs/13 §3.2, one record per `type`. Field names on the wire are the
// camelCase names given in the design; PipeSerializer maps them by hand (fixed schema, no
// reflection). Unknown fields are ignored on read; unknown types are a PipeParseResult of
// kind Unknown, never an exception.

/// <summary>A pipe message. <see cref="Type"/> is the wire <c>type</c>.</summary>
public abstract record PipeMessage
{
    public abstract string Type { get; }

    /// <summary>The end that is allowed to send this message.</summary>
    public abstract PipeSender Sender { get; }
}

/// <summary>Tray state flags (docs/11 D1 <c>pc_state</c>), passed through to <c>agent_state.pc</c>.</summary>
/// <param name="GameModeControl">
/// This tray runs <c>pc_game_mode_on</c> / <c>pc_game_mode_off</c> (T91). Written only when true, so an
/// older service drops it and the Core sees it only when the tray and the service both know the actions.
/// </param>
/// <param name="SpeechContainersLeft">
/// T97.3, only while game mode is on: true = the speech containers could not be stopped, false = they do not run.
/// Null (not written) = not known (yet), or an older tray; an older service drops it.
/// </param>
public sealed record PcDesktopState(bool Locked, bool Fullscreen, bool GameMode, bool GameModeControl = false, bool? SpeechContainersLeft = null);

/// <summary>tray -&gt; service, first message (docs/13 §3.1).</summary>
public sealed record PipeHello(int PipeProtocol, string Version) : PipeMessage
{
    public const string TypeName = "pipe_hello";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;
}

/// <summary>service -&gt; tray, answer to <see cref="PipeHello"/>.</summary>
public sealed record PipeWelcome(int PipeProtocol, string Version) : PipeMessage
{
    public const string TypeName = "pipe_welcome";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;
}

/// <summary>Agent channel state for the tray: <c>pi</c> field.</summary>
public enum LinkPi
{
    Connected,
    Connecting,
    Rejected,
}

/// <summary>Which Core the agent channel talks to: <c>target</c> field.</summary>
public enum LinkTarget
{
    Pi,
    Dev,
}

/// <summary>service -&gt; tray: agent channel state, at attach and on change.</summary>
public sealed record PipeLink(LinkPi Pi, LinkTarget Target, IReadOnlyList<string>? Warnings = null) : PipeMessage
{
    public const string TypeName = "link";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;

    public bool Equals(PipeLink? other) =>
        other is not null && Pi == other.Pi && Target == other.Target &&
        (Warnings ?? []).SequenceEqual(other.Warnings ?? []);

    public override int GetHashCode() => HashCode.Combine(Pi, Target, Warnings?.Count ?? 0);
}

/// <summary>One service line of <c>core_status</c> (docs/02 <c>services</c> item).</summary>
public sealed record CoreServiceStatus(string Name, string Status, long CheckedAt, string? Detail = null);

/// <summary>The counts of <c>core_status.inbox</c> (docs/13 §1.8).</summary>
public sealed record CoreInbox(int Dev, int Notifications, bool NotificationsUnavailable, int Pc);

/// <summary>service -&gt; tray: the Core's last §1.8 frame; <c>stale</c> while the channel is down.</summary>
public sealed record PipeCoreStatus(string Version, IReadOnlyList<CoreServiceStatus> Services, CoreInbox Inbox, bool Stale = false) : PipeMessage
{
    public const string TypeName = "core_status";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;

    public bool Equals(PipeCoreStatus? other) =>
        other is not null && Version == other.Version && Inbox == other.Inbox && Stale == other.Stale &&
        Services.SequenceEqual(other.Services);

    public override int GetHashCode() => HashCode.Combine(Version, Inbox, Stale, Services.Count);
}

/// <summary>tray -&gt; service: the tray's desktop flags (source of <c>agent_state.pc</c>).</summary>
public sealed record PipeTrayState(PcDesktopState Pc) : PipeMessage
{
    public const string TypeName = "tray_state";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;
}

/// <summary>service -&gt; tray: a desktop command (docs/13 §1.7, docs/11), unchanged.</summary>
/// <param name="Op"><c>run</c>, <c>apps</c> or <c>games</c>.</param>
/// <param name="Action">Required for <c>run</c>.</param>
/// <param name="Params">A JSON object when present (its content is the action's, docs/11).</param>
public sealed record PipePcRequest(string RequestId, string Op, string? Action = null, string? Target = null, JsonElement? Params = null) : PipeMessage
{
    public const string TypeName = "pc_request";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;

    public static readonly IReadOnlySet<string> Ops = new HashSet<string>(StringComparer.Ordinal) { "run", "apps", "games" };

    public bool Equals(PipePcRequest? other) =>
        other is not null && RequestId == other.RequestId && Op == other.Op && Action == other.Action &&
        Target == other.Target && PipeJson.RawEquals(Params, other.Params);

    public override int GetHashCode() => HashCode.Combine(RequestId, Op, Action, Target);
}

/// <summary>tray -&gt; service: reply to <see cref="PipePcRequest"/>, unchanged.</summary>
/// <param name="Data">Any JSON value when present.</param>
public sealed record PipePcResponse(string RequestId, bool Ok, string Code, JsonElement? Data = null) : PipeMessage
{
    public const string TypeName = "pc_response";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;

    /// <summary>
    /// docs/11 codes plus the docs/13 §1.7 additions the PC side may produce (not <c>interrupted</c> / <c>timeout</c>: Core only).
    /// <c>no_media</c> (docs/11 T77): <c>pc_media</c> found no media session that fits.
    /// </summary>
    public static readonly IReadOnlySet<string> Codes = new HashSet<string>(StringComparer.Ordinal)
    {
        "done", "not_found", "locked", "unsupported", "failed", "no_session", "already_locked", "rejected", "no_media",
    };

    public bool Equals(PipePcResponse? other) =>
        other is not null && RequestId == other.RequestId && Ok == other.Ok && Code == other.Code &&
        PipeJson.RawEquals(Data, other.Data);

    public override int GetHashCode() => HashCode.Combine(RequestId, Ok, Code);
}

/// <summary>tray -&gt; service: development switch (docs/13 §2.3).</summary>
public sealed record PipeDevSwitch(bool On) : PipeMessage
{
    public const string TypeName = "dev_switch";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;
}

/// <summary>service -&gt; tray: result of <see cref="PipeDevSwitch"/>; <c>code:"no_ack"</c> when the Pi did not acknowledge.</summary>
public sealed record PipeDevSwitchResult(bool On, bool Ok, string? Code = null) : PipeMessage
{
    public const string TypeName = "dev_switch_result";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;
}

/// <summary>Mirror roots (docs/13 §7.4).</summary>
public enum MirrorRoot
{
    Data,
    Daily,
}

/// <summary>One file of a mirror listing.</summary>
/// <param name="Mtime">Epoch milliseconds.</param>
/// <param name="Sha256">64 lowercase hex characters.</param>
public sealed record MirrorFile(string Path, long Size, long Mtime, string Sha256);

/// <summary>service -&gt; tray: list the target folder of <paramref name="Root"/>.</summary>
public sealed record PipeMirrorScanRequest(MirrorRoot Root) : PipeMessage
{
    public const string TypeName = "mirror_scan_request";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;
}

/// <summary>tray -&gt; service: the listing of the target folder.</summary>
public sealed record PipeMirrorScan(MirrorRoot Root, IReadOnlyList<MirrorFile> Files) : PipeMessage
{
    public const string TypeName = "mirror_scan";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;

    public bool Equals(PipeMirrorScan? other) => other is not null && Root == other.Root && Files.SequenceEqual(other.Files);

    public override int GetHashCode() => HashCode.Combine(Root, Files.Count);
}

/// <summary>service -&gt; tray: one chunk of a file (the Core's <c>mirror_chunk</c> plus <c>mtime</c>).</summary>
/// <param name="Data">Base64 of at most <see cref="PipeProtocol.MaxMirrorChunkBytes"/> raw bytes.</param>
public sealed record PipeMirrorPut(
    string RequestId, MirrorRoot Root, string Path, string Sha256, long Size, long Offset, string Data, bool Final, long Mtime) : PipeMessage
{
    public const string TypeName = "mirror_put";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;
}

/// <summary>service -&gt; tray: delete a file the mirror wrote before.</summary>
public sealed record PipeMirrorDelete(MirrorRoot Root, string Path) : PipeMessage
{
    public const string TypeName = "mirror_delete";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Service;
}

/// <summary>tray -&gt; service: result of a final <c>mirror_put</c> or a <c>mirror_delete</c>.</summary>
public sealed record PipeMirrorAck(MirrorRoot Root, string Path, bool Ok, string? Code = null) : PipeMessage
{
    public const string TypeName = "mirror_ack";
    public override string Type => TypeName;
    public override PipeSender Sender => PipeSender.Tray;
}

internal static class PipeJson
{
    /// <summary>Two optional JSON values are equal when their raw text is (enough for tests and dedup).</summary>
    public static bool RawEquals(JsonElement? a, JsonElement? b) =>
        a is null ? b is null : b is not null && a.Value.GetRawText() == b.Value.GetRawText();
}
