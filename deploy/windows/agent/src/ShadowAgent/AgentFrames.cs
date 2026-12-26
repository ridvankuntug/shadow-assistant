using System.Buffers;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Shadow.Pipe;

namespace ShadowAgent;

// Frames of the agent channel (docs/13 §1, core/src/agent-channel.ts). They live in the
// service, not in Shadow.Pipe: the tray never talks to the Pi, so the Pi protocol stays out
// of the shared pipe contract and the two can change version independently (M3).

/// <summary>docs/13 §1.6 report. <c>pc</c> is null while <c>tray</c> is false.</summary>
public sealed record AgentStateReport(string Session, bool Tray, PcDesktopState? Pc)
{
    /// <summary>The narrowest report: no console session, no tray (the link's default without a state source).</summary>
    public static readonly AgentStateReport NoSession = new("none", false, null);
}

/// <summary>Reasons of <c>agent_bye</c> (the Core's AGENT_BYE_REASONS).</summary>
public static class ByeReason
{
    public const string Sleep = "sleep";
    public const string Shutdown = "shutdown";
    public const string Restart = "restart";
    public const string Stopping = "stopping";
    public const string Update = "update";
}

/// <summary>Close codes the Core uses on /agent.</summary>
public static class AgentCloseCodes
{
    public const int Unauthorized = 4401;
    public const int Protocol = 4400;
    public const int Replaced = 4409;
    /// <summary>The service's own close before switching to the development Core (docs/13 §2.3, T14.7).</summary>
    public const int DevMode = 4000;
}

/// <summary>A frame from the Core, as the service understands it.</summary>
public abstract record AgentInbound
{
    public sealed record Welcome(int AgentProtocol, string Version, string Role, IReadOnlyList<string> Warnings) : AgentInbound;

    public sealed record Ping(long N) : AgentInbound;

    /// <summary><c>error</c>: the Core's code and message (the Core never echoes the token, so both are safe to log, truncated).</summary>
    public sealed record Error(string Code, string Message, string? RequestId) : AgentInbound;

    /// <summary>A <c>pc_request</c> that passed the docs/13 §8.5 checks (<see cref="PcCommandRules"/>).</summary>
    public sealed record PcRequest(PcCommand Command) : AgentInbound;

    /// <summary>A <c>pc_request</c> with a usable <c>requestId</c> that failed §8.5: answered <c>rejected</c>, nothing runs.</summary>
    public sealed record PcRejected(string RequestId, string Reason) : AgentInbound;

    /// <summary><c>agent_mode_ack</c>: the Core recorded the development switch (docs/13 §2.3).</summary>
    public sealed record ModeAck(string RequestId) : AgentInbound;

    /// <summary>
    /// <c>mirror_list</c> (docs/13 §7.4). <see cref="Files"/> holds the entries that passed the
    /// checks; entries with a readable but unusable path are left out (they name nothing the PC
    /// may hold), and the paths of entries with a usable path but a bad field are in
    /// <see cref="Unusable"/> (never fetched, never deleted). An entry that is not an object or
    /// has no string <c>path</c> makes the whole list <see cref="MirrorInvalid"/>.
    /// </summary>
    public sealed record MirrorList(string RequestId, string Root, IReadOnlyList<MirrorFile> Files, IReadOnlyList<string> Unusable) : AgentInbound;

    /// <summary><c>mirror_chunk</c>: <see cref="Data"/> is the base64 as received, <see cref="DataLength"/> its decoded length.</summary>
    public sealed record MirrorChunk(string RequestId, string Root, string Path, string Sha256, long Size, long Offset, string Data, int DataLength, bool Final) : AgentInbound;

    /// <summary>A <c>mirror_list</c> / <c>mirror_chunk</c> with a usable <c>requestId</c> that failed its schema: the request fails.</summary>
    public sealed record MirrorInvalid(string RequestId, string Reason) : AgentInbound;

    /// <summary><c>http_request</c> (docs/13 §5.2) that matches its schema; the allow-list is <see cref="SpeechForwarder"/>'s.</summary>
    public sealed record HttpRequest(HttpForwardRequest Request) : AgentInbound;

    /// <summary>An <c>http_request</c> with a usable <c>requestId</c> that is not usable: answered with <see cref="Code"/>, nothing is sent.</summary>
    public sealed record HttpRejected(string RequestId, string Code, string Reason) : AgentInbound;

    /// <summary><c>http_cancel</c>: ends the running request with this id, no answer.</summary>
    public sealed record HttpCancel(string RequestId) : AgentInbound;

    /// <summary>
    /// <c>core_status</c> (docs/13 §1.8): the tray's icon and counts, already in the pipe's shape
    /// (<see cref="PipeCoreStatus"/>, never <c>stale</c>) and within the pipe schema's limits, so
    /// the service passes it on unchanged.
    /// </summary>
    public sealed record CoreStatus(PipeCoreStatus Status) : AgentInbound;

    /// <summary>A type this release does not handle (unknown frames are ignored, docs/13 §1.9).</summary>
    public sealed record Ignored(string Type) : AgentInbound;

    /// <summary>Not JSON / no type / a known type that does not match its schema.</summary>
    public sealed record Invalid(string Reason) : AgentInbound;
}

public static class AgentFrames
{
    /// <summary>The Core's AGENT_PROTOCOL_VERSION.</summary>
    public const int Protocol = 1;
    /// <summary>docs/13 §1.1: largest frame either way.</summary>
    public const int MaxFrameBytes = 40 * 1024 * 1024;

    private const int MaxShortChars = 64;
    private const int MaxMessageChars = 256;
    /// <summary>The Core's MAX_REQUEST_ID_CHARS.</summary>
    private const int MaxRequestIdChars = 128;

    /// <summary>
    /// <c>agent_hello</c>. The only place the token is written; the result must go to the socket
    /// and nowhere else (never into a log or an exception).
    /// </summary>
    public static string Hello(AgentToken token, string version, IReadOnlyList<string> capabilities, AgentStateReport state, int protocol = Protocol) =>
        Write(w =>
        {
            w.WriteString("type", "agent_hello");
            w.WriteNumber("agentProtocol", protocol);
            w.WriteString("token", token.Reveal());
            w.WriteString("version", version);
            w.WriteStartArray("capabilities");
            foreach (var c in capabilities) w.WriteStringValue(c);
            w.WriteEndArray();
            w.WritePropertyName("state");
            WriteState(w, state);
        });

    public static string Pong(long n) => Write(w =>
    {
        w.WriteString("type", "pong");
        w.WriteNumber("n", n);
    });

    public static string State(AgentStateReport state) => Write(w =>
    {
        w.WriteString("type", "agent_state");
        WriteStateFields(w, state);
    });

    public static string Bye(string reason) => Write(w =>
    {
        w.WriteString("type", "agent_bye");
        w.WriteString("reason", reason);
    });

    /// <summary><c>agent_mode</c> (docs/13 §2.3): announces the development switch; the only mode is <c>dev</c>.</summary>
    public static string Mode(string requestId) => Write(w =>
    {
        w.WriteString("type", "agent_mode");
        w.WriteString("requestId", requestId);
        w.WriteString("mode", "dev");
    });

    /// <summary><c>pc_response</c> (docs/13 §1.7); <c>data</c> only when present.</summary>
    public static string PcResponse(PcReply reply) => Write(w =>
    {
        w.WriteString("type", "pc_response");
        w.WriteString("requestId", reply.RequestId);
        w.WriteBoolean("ok", reply.Ok);
        w.WriteString("code", reply.Code);
        if (reply.Data is { } data)
        {
            w.WritePropertyName("data");
            data.WriteTo(w);
        }
    });

    /// <summary><c>http_response</c> (docs/13 §5.2): status, Content-Type and body, or the error alone.</summary>
    public static string HttpResponse(string requestId, HttpForwardReply reply) => Write(w =>
    {
        w.WriteString("type", "http_response");
        w.WriteString("requestId", requestId);
        if (reply.Error is { } error)
        {
            w.WriteString("error", error);
            return;
        }
        w.WriteNumber("status", reply.Status);
        if (reply.ContentType is { } contentType) w.WriteString("contentType", contentType);
        w.WriteBase64String("body", reply.Body);
    });

    /// <summary><c>mirror_list_request</c> (docs/13 §7.4).</summary>
    public static string MirrorListRequest(string requestId, MirrorRoot root) => Write(w =>
    {
        w.WriteString("type", "mirror_list_request");
        w.WriteString("requestId", requestId);
        w.WriteString("root", PipeSerializer.Wire(root));
    });

    /// <summary><c>mirror_get</c> (docs/13 §7.4): one chunk from <paramref name="offset"/>.</summary>
    public static string MirrorGet(string requestId, MirrorRoot root, string path, long offset) => Write(w =>
    {
        w.WriteString("type", "mirror_get");
        w.WriteString("requestId", requestId);
        w.WriteString("root", PipeSerializer.Wire(root));
        w.WriteString("path", path);
        w.WriteNumber("offset", offset);
    });

    private static void WriteState(Utf8JsonWriter w, AgentStateReport s)
    {
        w.WriteStartObject();
        WriteStateFields(w, s);
        w.WriteEndObject();
    }

    private static void WriteStateFields(Utf8JsonWriter w, AgentStateReport s)
    {
        w.WriteString("session", s.Session);
        w.WriteBoolean("tray", s.Tray);
        if (s.Tray && s.Pc is { } pc)
        {
            w.WriteStartObject("pc");
            w.WriteBoolean("locked", pc.Locked);
            w.WriteBoolean("fullscreen", pc.Fullscreen);
            w.WriteBoolean("gameMode", pc.GameMode);
            if (pc.GameModeControl) w.WriteBoolean("gameModeControl", true);
            if (pc.SpeechContainersLeft is { } left) w.WriteBoolean("speechContainersLeft", left);
            w.WriteEndObject();
        }
        else
        {
            w.WriteNull("pc");
        }
    }

    private static string Write(Action<Utf8JsonWriter> body)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            body(w);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    /// <summary>Parses one text frame from the Core. Never throws; reasons never echo values.</summary>
    public static AgentInbound Parse(string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 32 });
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object || !o.TryGetProperty("type", out var t) || t.ValueKind != JsonValueKind.String)
                return new AgentInbound.Invalid("frame has no type");
            var type = t.GetString()!;
            switch (type)
            {
                case "agent_welcome":
                {
                    if (!o.TryGetProperty("agentProtocol", out var p) || !p.TryGetInt32Safe(out var proto))
                        return new AgentInbound.Invalid("agent_welcome: agentProtocol must be an integer");
                    var role = ShortString(o, "role");
                    if (role is not ("prod" or "dev")) return new AgentInbound.Invalid("agent_welcome: role must be prod or dev");
                    var version = ShortString(o, "version") ?? "";
                    var warnings = new List<string>();
                    if (o.TryGetProperty("warnings", out var ws) && ws.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var item in ws.EnumerateArray().Take(16))
                            if (item.ValueKind == JsonValueKind.String && item.GetString() is { Length: > 0 and <= MaxShortChars } s)
                                warnings.Add(s);
                    }
                    return new AgentInbound.Welcome(proto, version, role, warnings);
                }
                case "ping":
                    return o.TryGetProperty("n", out var n) && n.ValueKind == JsonValueKind.Number && n.TryGetInt64(out var nv)
                        ? new AgentInbound.Ping(nv)
                        : new AgentInbound.Invalid("ping: n must be an integer");
                case "error":
                {
                    var code = ShortString(o, "code") ?? "unknown";
                    var message = o.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString()! : "";
                    if (message.Length > MaxMessageChars) message = message[..MaxMessageChars] + "…";
                    var requestId = ShortString(o, "requestId", 128);
                    return new AgentInbound.Error(code, message, requestId);
                }
                case "pc_request":
                    return PcCommandRules.Check(o);
                case "agent_mode_ack":
                    return ShortString(o, "requestId", 128) is { Length: > 0 } ackId
                        ? new AgentInbound.ModeAck(ackId)
                        : new AgentInbound.Invalid("agent_mode_ack: invalid requestId");
                case "http_request":
                    return ParseHttpRequest(o);
                case "http_cancel":
                    return ShortString(o, "requestId", MaxRequestIdChars) is { Length: > 0 } cancelId
                        ? new AgentInbound.HttpCancel(cancelId)
                        : new AgentInbound.Invalid("http_cancel: invalid requestId");
                case "core_status":
                    try
                    {
                        return new AgentInbound.CoreStatus(ParseCoreStatus(o));
                    }
                    catch (CoreStatusFieldException e)
                    {
                        return new AgentInbound.Invalid($"core_status: {e.Message}");
                    }
                case "mirror_list":
                case "mirror_chunk":
                {
                    if (ShortString(o, "requestId", MaxRequestIdChars) is not { Length: > 0 } mirrorId)
                        return new AgentInbound.Invalid($"{type}: invalid requestId");
                    try
                    {
                        return type == "mirror_list" ? ParseMirrorList(o, mirrorId) : ParseMirrorChunk(o, mirrorId);
                    }
                    catch (MirrorFieldException e)
                    {
                        return new AgentInbound.MirrorInvalid(mirrorId, $"{type}: {e.Message}");
                    }
                }
                default:
                    return new AgentInbound.Ignored(type.Length <= MaxShortChars ? type : type[..MaxShortChars] + "…");
            }
        }
        catch (JsonException)
        {
            return new AgentInbound.Invalid("frame is not valid JSON");
        }
        catch (InvalidOperationException)
        {
            // JsonDocument accepts an escaped lone surrogate ("\uD800"); GetString() then throws.
            // The message is not logged: it can quote the frame.
            return new AgentInbound.Invalid("frame has a string that is not valid UTF-16");
        }
    }

    /// <summary>
    /// <c>http_request</c> (docs/13 §5.2, §8.5). Without a usable <c>requestId</c> there is nobody to
    /// answer (<see cref="AgentInbound.Invalid"/>); any other bad field is answered <c>not_allowed</c>,
    /// a body above the limit <c>too_large</c>.
    /// </summary>
    private static AgentInbound ParseHttpRequest(JsonElement o)
    {
        if (ShortString(o, "requestId", MaxRequestIdChars) is not { Length: > 0 } id || !id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
            return new AgentInbound.Invalid("http_request: invalid requestId");
        AgentInbound Bad(string reason) => new AgentInbound.HttpRejected(id, HttpForwardErrors.NotAllowed, $"http_request: {reason}");

        if (ShortString(o, "service") is not { } service) return Bad("service must be a short string");
        if (ShortString(o, "method") is not { } method) return Bad("method must be a short string");
        if (ShortString(o, "path", MaxMessageChars) is not { } path) return Bad("path must be a short string");
        if (!o.TryGetProperty("timeoutMs", out var t) || !t.TryGetInt32Safe(out var timeoutMs) || timeoutMs < 1) return Bad("timeoutMs must be a positive integer");
        MediaTypeHeaderValue? contentType = null;
        if (o.TryGetProperty("contentType", out _) &&
            !(ShortString(o, "contentType", SpeechForwarder.MaxContentTypeChars) is { } ct && MediaTypeHeaderValue.TryParse(ct, out contentType)))
            return Bad("contentType is not a media type");
        byte[]? body = null;
        if (o.TryGetProperty("body", out var b))
        {
            if (b.ValueKind != JsonValueKind.String || !b.TryGetBytesFromBase64(out body)) return Bad("body is not base64");
            if (body.Length > SpeechForwarder.MaxBodyBytes)
                return new AgentInbound.HttpRejected(id, HttpForwardErrors.TooLarge, $"http_request: body is more than {SpeechForwarder.MaxBodyBytes} bytes");
        }
        return new AgentInbound.HttpRequest(new HttpForwardRequest(id, service, method, path, contentType, body, TimeSpan.FromMilliseconds(timeoutMs)));
    }

    /// <summary>A mirror frame field that does not match the schema; the message never quotes a value.</summary>
    private sealed class MirrorFieldException(string message) : Exception(message);

    /// <summary>A <c>core_status</c> field that does not match the schema; the message never quotes a value.</summary>
    private sealed class CoreStatusFieldException(string message) : Exception(message);

    /// <summary>The pipe schema's limits for <c>core_status</c> (PipeSerializer): what passes here also passes there.</summary>
    private const int MaxCoreServices = 64;

    /// <summary>
    /// <c>core_status</c> with the pipe's rules (docs/13 §3.2: checked against a fixed schema on both
    /// sides): <c>version</c>, each service's <c>name</c> / <c>status</c> and an optional
    /// <c>detail</c> are non-empty strings of at most 64 characters, <c>checkedAt</c> and the counts
    /// non-negative integers, <c>notificationsUnavailable</c> a boolean; at most 64 services. Other
    /// fields (a <c>stale</c> the Core never sends) are not read.
    /// </summary>
    private static PipeCoreStatus ParseCoreStatus(JsonElement o)
    {
        var version = CoreString(o, "version") ?? throw new CoreStatusFieldException("version must be a non-empty string of at most 64 characters");
        if (!o.TryGetProperty("services", out var list) || list.ValueKind != JsonValueKind.Array)
            throw new CoreStatusFieldException("services must be an array");
        if (list.GetArrayLength() > MaxCoreServices) throw new CoreStatusFieldException($"services has more than {MaxCoreServices} items");
        var services = new List<CoreServiceStatus>();
        foreach (var s in list.EnumerateArray())
        {
            if (s.ValueKind != JsonValueKind.Object) throw new CoreStatusFieldException("a services item is not an object");
            var name = CoreString(s, "name") ?? throw new CoreStatusFieldException("a service name is not a short non-empty string");
            var status = CoreString(s, "status") ?? throw new CoreStatusFieldException("a service status is not a short non-empty string");
            var checkedAt = NonNegLong(s, "checkedAt") ?? throw new CoreStatusFieldException("a service checkedAt is not a non-negative integer");
            string? detail = null;
            if (s.TryGetProperty("detail", out var d) && d.ValueKind != JsonValueKind.Null)
                detail = CoreString(s, "detail") ?? throw new CoreStatusFieldException("a service detail is not a short non-empty string");
            services.Add(new CoreServiceStatus(name, status, checkedAt, detail));
        }
        if (!o.TryGetProperty("inbox", out var inbox) || inbox.ValueKind != JsonValueKind.Object)
            throw new CoreStatusFieldException("inbox must be an object");
        if (!inbox.TryGetProperty("notificationsUnavailable", out var u) || u.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new CoreStatusFieldException("inbox.notificationsUnavailable must be a boolean");
        return new PipeCoreStatus(version, services, new CoreInbox(Count(inbox, "dev"), Count(inbox, "notifications"), u.GetBoolean(), Count(inbox, "pc")));

        static int Count(JsonElement inbox, string name) =>
            inbox.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) && n >= 0
                ? n
                : throw new CoreStatusFieldException($"inbox.{name} must be a non-negative integer");

        static string? CoreString(JsonElement o, string name) => ShortString(o, name) is { Length: > 0 } s ? s : null;
    }

    private static AgentInbound ParseMirrorList(JsonElement o, string requestId)
    {
        var root = MirrorRootField(o);
        if (!o.TryGetProperty("files", out var files) || files.ValueKind != JsonValueKind.Array)
            throw new MirrorFieldException("files must be an array");
        var good = new List<MirrorFile>();
        var unusable = new List<string>();
        foreach (var f in files.EnumerateArray())
        {
            // An entry whose path cannot be read names a file we cannot protect: its tray copy
            // would look gone from the Pi and be deleted. So the whole list is unreadable (the
            // root is skipped), never shortened.
            if (f.ValueKind != JsonValueKind.Object)
                throw new MirrorFieldException("a files entry is not an object");
            if (!f.TryGetProperty("path", out var p) || p.ValueKind != JsonValueKind.String || p.GetString() is not { } path)
                throw new MirrorFieldException("a files entry has no string path");
            // A readable path the PC cannot hold (dev/, .., reserved names) names nothing the
            // tray may have mirrored: neither fetched nor deleted.
            if (!MirrorPath.IsValid(path)) continue;
            if (NonNegLong(f, "size") is { } size && NonNegLong(f, "mtime") is { } mtime && Sha(f, "sha256") is { } sha)
                good.Add(new MirrorFile(path, size, mtime, sha));
            else
                unusable.Add(path);
        }
        return new AgentInbound.MirrorList(requestId, root, good, unusable);
    }

    private static AgentInbound ParseMirrorChunk(JsonElement o, string requestId)
    {
        var root = MirrorRootField(o);
        if (!o.TryGetProperty("path", out var p) || p.ValueKind != JsonValueKind.String || p.GetString() is not { } path || !MirrorPath.IsValid(path))
            throw new MirrorFieldException("path is not a usable relative path");
        var sha = Sha(o, "sha256") ?? throw new MirrorFieldException("sha256 must be 64 lowercase hex characters");
        var size = NonNegLong(o, "size") ?? throw new MirrorFieldException("size must be a non-negative integer");
        var offset = NonNegLong(o, "offset") ?? throw new MirrorFieldException("offset must be a non-negative integer");
        if (!o.TryGetProperty("final", out var fin) || fin.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new MirrorFieldException("final must be a boolean");
        if (!o.TryGetProperty("data", out var d) || d.ValueKind != JsonValueKind.String)
            throw new MirrorFieldException("data must be a string");
        var data = d.GetString()!;
        // The decoded length is needed (offset bookkeeping) and checks the 1 MiB bound (docs/13 §7.4).
        if (data.Length > (PipeProtocol.MaxMirrorChunkBytes + 2) / 3 * 4)
            throw new MirrorFieldException($"data is more than {PipeProtocol.MaxMirrorChunkBytes} bytes");
        var buffer = ArrayPool<byte>.Shared.Rent(PipeProtocol.MaxMirrorChunkBytes);
        try
        {
            if (!Convert.TryFromBase64String(data, buffer.AsSpan(0, PipeProtocol.MaxMirrorChunkBytes), out var length))
                throw new MirrorFieldException("data is not base64");
            return new AgentInbound.MirrorChunk(requestId, root, path, sha, size, offset, data, length, fin.GetBoolean());
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private static string MirrorRootField(JsonElement o) =>
        ShortString(o, "root") ?? throw new MirrorFieldException("root must be a short string");

    private static long? NonNegLong(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) && n >= 0 ? n : null;

    private static string? Sha(JsonElement o, string name) =>
        ShortString(o, name) is { Length: 64 } s && s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f') ? s : null;

    private static string? ShortString(JsonElement o, string name, int max = MaxShortChars) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { } s && s.Length <= max ? s : null;

    private static bool TryGetInt32Safe(this JsonElement e, out int value)
    {
        value = 0;
        return e.ValueKind == JsonValueKind.Number && e.TryGetInt32(out value);
    }
}
