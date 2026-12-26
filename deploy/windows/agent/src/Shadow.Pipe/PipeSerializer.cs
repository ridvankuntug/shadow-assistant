using System.Buffers;
using System.Text;
using System.Text.Json;

namespace Shadow.Pipe;

/// <summary>What <see cref="PipeSerializer.Parse(ReadOnlySpan{byte}, PipeSender)"/> found.</summary>
public enum PipeParseKind
{
    /// <summary>A known type that matched its schema: <see cref="PipeParseResult.Message"/> is set.</summary>
    Message,

    /// <summary>A well-formed object with a <c>type</c> this side does not know: log and drop (docs/13 §3.2).</summary>
    Unknown,

    /// <summary>Not UTF-8 / JSON / an object with a string <c>type</c>, a schema mismatch, or the wrong sender.</summary>
    Invalid,
}

/// <summary>
/// Result of parsing one pipe message. Never thrown: a bad message is data, not an error of
/// the reader. <see cref="Reason"/> names the problem (field, rule) and never echoes values,
/// so it is safe to log.
/// </summary>
public sealed record PipeParseResult(PipeParseKind Kind, PipeMessage? Message, string? Type, string? Reason)
{
    public static PipeParseResult Ok(PipeMessage message) => new(PipeParseKind.Message, message, message.Type, null);

    public static PipeParseResult UnknownType(string type) => new(PipeParseKind.Unknown, null, Truncate(type), "unknown type");

    public static PipeParseResult Bad(string? type, string reason) => new(PipeParseKind.Invalid, null, type is null ? null : Truncate(type), reason);

    // A type name from the wire is only ever used in logs: keep it short.
    private static string Truncate(string type) => type.Length <= 64 ? type : type[..64] + "…";
}

/// <summary>
/// Serialisation of the docs/13 §3.2 messages: a fixed schema per type, written and read by
/// hand (no reflection; unknown fields are ignored, missing or mistyped required fields make
/// the message Invalid).
/// </summary>
public static class PipeSerializer
{
    /// <summary>Longest <c>requestId</c> (the Core's MAX_REQUEST_ID_CHARS).</summary>
    public const int MaxRequestIdChars = 128;
    /// <summary>Longest <c>version</c> (the Core's MAX_VERSION_CHARS).</summary>
    public const int MaxVersionChars = 64;
    /// <summary>Longest short code / name (codes, status, warnings, service names, action, op).</summary>
    public const int MaxCodeChars = 64;
    /// <summary>Longest relative mirror path or <c>target</c>.</summary>
    public const int MaxPathChars = 1024;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private static readonly JsonDocumentOptions DocOptions = new() { MaxDepth = 32 };

    /// <summary>The UTF-8 JSON of <paramref name="message"/> (the payload of one frame).</summary>
    public static byte[] Serialize(PipeMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteString("type", message.Type);
            WriteBody(w, message);
            w.WriteEndObject();
        }
        return buffer.WrittenSpan.ToArray();
    }

    /// <summary>Same as <see cref="Serialize"/>, as a string (tests, logs of non-sensitive messages).</summary>
    public static string SerializeToString(PipeMessage message) => Encoding.UTF8.GetString(Serialize(message));

    private static void WriteBody(Utf8JsonWriter w, PipeMessage message)
    {
        switch (message)
        {
            case PipeHello m:
                w.WriteNumber("pipeProtocol", m.PipeProtocol);
                w.WriteString("version", m.Version);
                break;
            case PipeWelcome m:
                w.WriteNumber("pipeProtocol", m.PipeProtocol);
                w.WriteString("version", m.Version);
                break;
            case PipeLink m:
                w.WriteString("pi", Wire(m.Pi));
                w.WriteString("target", Wire(m.Target));
                if (m.Warnings is { Count: > 0 })
                {
                    w.WriteStartArray("warnings");
                    foreach (var s in m.Warnings) w.WriteStringValue(s);
                    w.WriteEndArray();
                }
                break;
            case PipeCoreStatus m:
                w.WriteString("version", m.Version);
                w.WriteStartArray("services");
                foreach (var s in m.Services)
                {
                    w.WriteStartObject();
                    w.WriteString("name", s.Name);
                    w.WriteString("status", s.Status);
                    w.WriteNumber("checkedAt", s.CheckedAt);
                    if (s.Detail is not null) w.WriteString("detail", s.Detail);
                    w.WriteEndObject();
                }
                w.WriteEndArray();
                w.WriteStartObject("inbox");
                w.WriteNumber("dev", m.Inbox.Dev);
                w.WriteNumber("notifications", m.Inbox.Notifications);
                w.WriteBoolean("notificationsUnavailable", m.Inbox.NotificationsUnavailable);
                w.WriteNumber("pc", m.Inbox.Pc);
                w.WriteEndObject();
                if (m.Stale) w.WriteBoolean("stale", true);
                break;
            case PipeTrayState m:
                w.WriteStartObject("pc");
                w.WriteBoolean("locked", m.Pc.Locked);
                w.WriteBoolean("fullscreen", m.Pc.Fullscreen);
                w.WriteBoolean("gameMode", m.Pc.GameMode);
                if (m.Pc.GameModeControl) w.WriteBoolean("gameModeControl", true);
                if (m.Pc.SpeechContainersLeft is { } left) w.WriteBoolean("speechContainersLeft", left);
                w.WriteEndObject();
                break;
            case PipePcRequest m:
                w.WriteString("requestId", m.RequestId);
                w.WriteString("op", m.Op);
                if (m.Action is not null) w.WriteString("action", m.Action);
                if (m.Target is not null) w.WriteString("target", m.Target);
                if (m.Params is { } p)
                {
                    w.WritePropertyName("params");
                    p.WriteTo(w);
                }
                break;
            case PipePcResponse m:
                w.WriteString("requestId", m.RequestId);
                w.WriteBoolean("ok", m.Ok);
                w.WriteString("code", m.Code);
                if (m.Data is { } d)
                {
                    w.WritePropertyName("data");
                    d.WriteTo(w);
                }
                break;
            case PipeDevSwitch m:
                w.WriteBoolean("on", m.On);
                break;
            case PipeDevSwitchResult m:
                w.WriteBoolean("on", m.On);
                w.WriteBoolean("ok", m.Ok);
                if (m.Code is not null) w.WriteString("code", m.Code);
                break;
            case PipeMirrorScanRequest m:
                w.WriteString("root", Wire(m.Root));
                break;
            case PipeMirrorScan m:
                w.WriteString("root", Wire(m.Root));
                w.WriteStartArray("files");
                foreach (var f in m.Files)
                {
                    w.WriteStartObject();
                    w.WriteString("path", f.Path);
                    w.WriteNumber("size", f.Size);
                    w.WriteNumber("mtime", f.Mtime);
                    w.WriteString("sha256", f.Sha256);
                    w.WriteEndObject();
                }
                w.WriteEndArray();
                break;
            case PipeMirrorPut m:
                w.WriteString("requestId", m.RequestId);
                w.WriteString("root", Wire(m.Root));
                w.WriteString("path", m.Path);
                w.WriteString("sha256", m.Sha256);
                w.WriteNumber("size", m.Size);
                w.WriteNumber("offset", m.Offset);
                w.WriteString("data", m.Data);
                w.WriteBoolean("final", m.Final);
                w.WriteNumber("mtime", m.Mtime);
                break;
            case PipeMirrorDelete m:
                w.WriteString("root", Wire(m.Root));
                w.WriteString("path", m.Path);
                break;
            case PipeMirrorAck m:
                w.WriteString("root", Wire(m.Root));
                w.WriteString("path", m.Path);
                w.WriteBoolean("ok", m.Ok);
                if (m.Code is not null) w.WriteString("code", m.Code);
                break;
            default:
                throw new ArgumentException($"not a pipe message type: {message.GetType().Name}", nameof(message));
        }
    }

    /// <summary>Parses one payload that <paramref name="from"/> sent. Never throws for bad input.</summary>
    public static PipeParseResult Parse(ReadOnlySpan<byte> utf8, PipeSender from)
    {
        // Strict UTF-8 first: JsonDocument would also reject bad sequences, but this gives a clear reason.
        try { _ = StrictUtf8.GetCharCount(utf8); }
        catch (DecoderFallbackException) { return PipeParseResult.Bad(null, "not valid UTF-8"); }

        JsonDocument doc;
        try
        {
            var reader = new Utf8JsonReader(utf8, new JsonReaderOptions { MaxDepth = DocOptions.MaxDepth });
            if (!JsonDocument.TryParseValue(ref reader, out var parsed)) return PipeParseResult.Bad(null, "not valid JSON");
            // TryParseValue stops after the first value: anything but whitespace after it is invalid.
            if (reader.BytesConsumed != utf8.Length && !IsWhitespace(utf8[(int)reader.BytesConsumed..]))
            {
                parsed.Dispose();
                return PipeParseResult.Bad(null, "trailing data after the JSON value");
            }
            doc = parsed;
        }
        catch (JsonException)
        {
            return PipeParseResult.Bad(null, "not valid JSON");
        }

        using (doc)
        {
            try
            {
                return ParseRoot(doc.RootElement, from);
            }
            catch (InvalidOperationException)
            {
                // JsonDocument accepts an escaped lone surrogate ("\uD800"); GetString() then
                // throws. Nothing of the payload (not even the type) goes into the result.
                return PipeParseResult.Bad(null, "a string is not valid UTF-16");
            }
        }
    }

    private static PipeParseResult ParseRoot(JsonElement root, PipeSender from)
    {
        if (root.ValueKind != JsonValueKind.Object) return PipeParseResult.Bad(null, "not a JSON object");
        if (!root.TryGetProperty("type", out var typeEl) || typeEl.ValueKind != JsonValueKind.String)
            return PipeParseResult.Bad(null, "no string type");
        var type = typeEl.GetString()!;
        PipeMessage? message;
        string? reason;
        try
        {
            (message, reason) = ParseBody(type, root);
        }
        catch (FieldException e)
        {
            (message, reason) = (null, e.Message);
        }
        if (reason == UnknownMarker) return PipeParseResult.UnknownType(type);
        if (message is null) return PipeParseResult.Bad(type, reason ?? "invalid");
        if (message.Sender != from) return PipeParseResult.Bad(type, $"{type} is not sent by the {Wire(from)}");
        return PipeParseResult.Ok(message);
    }

    /// <summary>Convenience for tests and tools: parses a JSON string.</summary>
    public static PipeParseResult Parse(string json, PipeSender from) => Parse(Encoding.UTF8.GetBytes(json), from);

    private const string UnknownMarker = "\u0000unknown";

    private static bool IsWhitespace(ReadOnlySpan<byte> rest)
    {
        foreach (var b in rest)
            if (b is not ((byte)' ' or (byte)'\t' or (byte)'\r' or (byte)'\n')) return false;
        return true;
    }

    private static (PipeMessage?, string?) ParseBody(string type, JsonElement o) => type switch
    {
        PipeHello.TypeName => (new PipeHello(Int(o, "pipeProtocol"), Str(o, "version", MaxVersionChars)), null),
        PipeWelcome.TypeName => (new PipeWelcome(Int(o, "pipeProtocol"), Str(o, "version", MaxVersionChars)), null),
        PipeLink.TypeName => (new PipeLink(
            Enum(o, "pi", LinkPiValues), Enum(o, "target", LinkTargetValues), OptStrings(o, "warnings", 16)), null),
        PipeCoreStatus.TypeName => (ParseCoreStatus(o), null),
        PipeTrayState.TypeName => (new PipeTrayState(Desktop(Obj(o, "pc"))), null),
        PipePcRequest.TypeName => (ParsePcRequest(o), null),
        PipePcResponse.TypeName => (ParsePcResponse(o), null),
        PipeDevSwitch.TypeName => (new PipeDevSwitch(Bool(o, "on")), null),
        PipeDevSwitchResult.TypeName => (new PipeDevSwitchResult(Bool(o, "on"), Bool(o, "ok"), OptStr(o, "code", MaxCodeChars)), null),
        PipeMirrorScanRequest.TypeName => (new PipeMirrorScanRequest(Enum(o, "root", MirrorRootValues)), null),
        PipeMirrorScan.TypeName => (ParseMirrorScan(o), null),
        PipeMirrorPut.TypeName => (ParseMirrorPut(o), null),
        PipeMirrorDelete.TypeName => (new PipeMirrorDelete(Enum(o, "root", MirrorRootValues), Str(o, "path", MaxPathChars)), null),
        PipeMirrorAck.TypeName => (new PipeMirrorAck(
            Enum(o, "root", MirrorRootValues), Str(o, "path", MaxPathChars), Bool(o, "ok"), OptStr(o, "code", MaxCodeChars)), null),
        _ => (null, UnknownMarker),
    };

    private static PipeCoreStatus ParseCoreStatus(JsonElement o)
    {
        var services = new List<CoreServiceStatus>();
        foreach (var s in Arr(o, "services", 64))
        {
            if (s.ValueKind != JsonValueKind.Object) throw new FieldException("services: items must be objects");
            services.Add(new CoreServiceStatus(
                Str(s, "name", MaxCodeChars), Str(s, "status", MaxCodeChars), NonNegLong(s, "checkedAt"), OptStr(s, "detail", MaxCodeChars)));
        }
        var inbox = Obj(o, "inbox");
        return new PipeCoreStatus(
            Str(o, "version", MaxVersionChars),
            services,
            new CoreInbox(NonNegInt(inbox, "dev"), NonNegInt(inbox, "notifications"), Bool(inbox, "notificationsUnavailable"), NonNegInt(inbox, "pc")),
            OptBool(o, "stale") ?? false);
    }

    private static PipePcRequest ParsePcRequest(JsonElement o)
    {
        var requestId = Str(o, "requestId", MaxRequestIdChars);
        var op = Str(o, "op", MaxCodeChars);
        if (!PipePcRequest.Ops.Contains(op)) throw new FieldException("op: unknown value");
        var action = OptStr(o, "action", MaxCodeChars);
        if (op == "run" && action is null) throw new FieldException("action: required for op run");
        var target = OptStr(o, "target", MaxPathChars, allowEmpty: true);
        JsonElement? parameters = null;
        if (o.TryGetProperty("params", out var p) && p.ValueKind != JsonValueKind.Null)
        {
            if (p.ValueKind != JsonValueKind.Object) throw new FieldException("params: must be an object");
            parameters = p.Clone();
        }
        return new PipePcRequest(requestId, op, action, target, parameters);
    }

    private static PipePcResponse ParsePcResponse(JsonElement o)
    {
        var code = Str(o, "code", MaxCodeChars);
        if (!PipePcResponse.Codes.Contains(code)) throw new FieldException("code: unknown value");
        JsonElement? data = o.TryGetProperty("data", out var d) && d.ValueKind != JsonValueKind.Null ? d.Clone() : null;
        return new PipePcResponse(Str(o, "requestId", MaxRequestIdChars), Bool(o, "ok"), code, data);
    }

    private static PipeMirrorScan ParseMirrorScan(JsonElement o)
    {
        var root = Enum(o, "root", MirrorRootValues);
        var files = new List<MirrorFile>();
        foreach (var f in Arr(o, "files", int.MaxValue))
        {
            if (f.ValueKind != JsonValueKind.Object) throw new FieldException("files: items must be objects");
            files.Add(new MirrorFile(Str(f, "path", MaxPathChars), NonNegLong(f, "size"), NonNegLong(f, "mtime"), Sha(f, "sha256")));
        }
        return new PipeMirrorScan(root, files);
    }

    private static PipeMirrorPut ParseMirrorPut(JsonElement o)
    {
        var data = Str(o, "data", int.MaxValue, allowEmpty: true);
        var buffer = new byte[PipeProtocol.MaxMirrorChunkBytes];
        if (!Convert.TryFromBase64String(data, buffer, out _))
            throw new FieldException($"data: not base64 or more than {PipeProtocol.MaxMirrorChunkBytes} bytes");
        return new PipeMirrorPut(
            Str(o, "requestId", MaxRequestIdChars), Enum(o, "root", MirrorRootValues), Str(o, "path", MaxPathChars),
            Sha(o, "sha256"), NonNegLong(o, "size"), NonNegLong(o, "offset"), data, Bool(o, "final"), NonNegLong(o, "mtime"));
    }

    // ------------------------------------------------------------ field readers

    /// <summary>A schema mismatch inside one message; caught in Parse and turned into Invalid.</summary>
    private sealed class FieldException(string message) : Exception(message);

    private static JsonElement Get(JsonElement o, string name, JsonValueKind kind, string what)
    {
        if (!o.TryGetProperty(name, out var v)) throw new FieldException($"{name}: required");
        if (v.ValueKind != kind) throw new FieldException($"{name}: must be {what}");
        return v;
    }

    private static string Str(JsonElement o, string name, int maxChars, bool allowEmpty = false)
    {
        var s = Get(o, name, JsonValueKind.String, "a string").GetString()!;
        if (!allowEmpty && s.Length == 0) throw new FieldException($"{name}: must not be empty");
        if (s.Length > maxChars) throw new FieldException($"{name}: longer than {maxChars} characters");
        return s;
    }

    private static string? OptStr(JsonElement o, string name, int maxChars, bool allowEmpty = false) =>
        o.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null ? Str(o, name, maxChars, allowEmpty) : null;

    private static bool Bool(JsonElement o, string name)
    {
        if (!o.TryGetProperty(name, out var v)) throw new FieldException($"{name}: required");
        return v.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => throw new FieldException($"{name}: must be a boolean"),
        };
    }

    private static bool? OptBool(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null ? Bool(o, name) : null;

    private static int Int(JsonElement o, string name)
    {
        var v = Get(o, name, JsonValueKind.Number, "an integer");
        if (!v.TryGetInt32(out var i)) throw new FieldException($"{name}: must be an integer");
        return i;
    }

    private static int NonNegInt(JsonElement o, string name)
    {
        var i = Int(o, name);
        if (i < 0) throw new FieldException($"{name}: must not be negative");
        return i;
    }

    private static long NonNegLong(JsonElement o, string name)
    {
        var v = Get(o, name, JsonValueKind.Number, "an integer");
        if (!v.TryGetInt64(out var i)) throw new FieldException($"{name}: must be an integer");
        if (i < 0) throw new FieldException($"{name}: must not be negative");
        return i;
    }

    private static JsonElement Obj(JsonElement o, string name) => Get(o, name, JsonValueKind.Object, "an object");

    private static JsonElement.ArrayEnumerator Arr(JsonElement o, string name, int maxItems)
    {
        var a = Get(o, name, JsonValueKind.Array, "an array");
        if (a.GetArrayLength() > maxItems) throw new FieldException($"{name}: more than {maxItems} items");
        return a.EnumerateArray();
    }

    private static IReadOnlyList<string>? OptStrings(JsonElement o, string name, int maxItems)
    {
        if (!o.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        var list = new List<string>();
        foreach (var item in Arr(o, name, maxItems))
        {
            if (item.ValueKind != JsonValueKind.String) throw new FieldException($"{name}: items must be strings");
            var s = item.GetString()!;
            if (s.Length == 0 || s.Length > MaxCodeChars) throw new FieldException($"{name}: item length out of range");
            list.Add(s);
        }
        return list;
    }

    private static PcDesktopState Desktop(JsonElement pc) =>
        new(Bool(pc, "locked"), Bool(pc, "fullscreen"), Bool(pc, "gameMode"),
            // Optional (T91): an older tray never sends it; anything but true counts as absent.
            pc.TryGetProperty("gameModeControl", out var control) && control.ValueKind == JsonValueKind.True,
            // Optional (T97.3): anything but true and false counts as absent.
            pc.TryGetProperty("speechContainersLeft", out var left) && left.ValueKind is JsonValueKind.True or JsonValueKind.False ? left.GetBoolean() : null);

    private static string Sha(JsonElement o, string name)
    {
        var s = Str(o, name, 64);
        if (s.Length != 64 || !s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
            throw new FieldException($"{name}: must be 64 lowercase hex characters");
        return s;
    }

    private static T Enum<T>(JsonElement o, string name, IReadOnlyDictionary<string, T> values)
    {
        var s = Str(o, name, MaxCodeChars);
        return values.TryGetValue(s, out var v) ? v : throw new FieldException($"{name}: unknown value");
    }

    // ------------------------------------------------------------ enum wire names

    private static readonly Dictionary<string, LinkPi> LinkPiValues = new(StringComparer.Ordinal)
    {
        ["connected"] = LinkPi.Connected, ["connecting"] = LinkPi.Connecting, ["rejected"] = LinkPi.Rejected,
    };

    private static readonly Dictionary<string, LinkTarget> LinkTargetValues = new(StringComparer.Ordinal)
    {
        ["pi"] = LinkTarget.Pi, ["dev"] = LinkTarget.Dev,
    };

    private static readonly Dictionary<string, MirrorRoot> MirrorRootValues = new(StringComparer.Ordinal)
    {
        ["data"] = MirrorRoot.Data, ["daily"] = MirrorRoot.Daily,
    };

    /// <summary>Wire name of an enum value of this contract.</summary>
    public static string Wire(LinkPi v) => v switch
    {
        LinkPi.Connected => "connected",
        LinkPi.Connecting => "connecting",
        LinkPi.Rejected => "rejected",
        _ => throw new ArgumentOutOfRangeException(nameof(v)),
    };

    /// <inheritdoc cref="Wire(LinkPi)"/>
    public static string Wire(LinkTarget v) => v switch
    {
        LinkTarget.Pi => "pi",
        LinkTarget.Dev => "dev",
        _ => throw new ArgumentOutOfRangeException(nameof(v)),
    };

    /// <inheritdoc cref="Wire(LinkPi)"/>
    public static string Wire(MirrorRoot v) => v switch
    {
        MirrorRoot.Data => "data",
        MirrorRoot.Daily => "daily",
        _ => throw new ArgumentOutOfRangeException(nameof(v)),
    };

    /// <inheritdoc cref="Wire(LinkPi)"/>
    public static string Wire(PipeSender v) => v switch
    {
        PipeSender.Tray => "tray",
        PipeSender.Service => "service",
        _ => throw new ArgumentOutOfRangeException(nameof(v)),
    };
}
