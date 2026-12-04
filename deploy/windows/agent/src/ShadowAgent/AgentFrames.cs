using System.Buffers;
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

    private static string? ShortString(JsonElement o, string name, int max = MaxShortChars) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { } s && s.Length <= max ? s : null;

    private static bool TryGetInt32Safe(this JsonElement e, out int value)
    {
        value = 0;
        return e.ValueKind == JsonValueKind.Number && e.TryGetInt32(out value);
    }
}
