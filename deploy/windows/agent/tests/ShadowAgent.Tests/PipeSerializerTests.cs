using System.Text;
using System.Text.Json;
using Shadow.Pipe;

namespace ShadowAgent.Tests;

/// <summary>docs/13 §3.2: every message type, a fixed schema, unknown types as a result (not an exception).</summary>
public sealed class PipeSerializerTests
{
    private const string Sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private static JsonElement J(string json) => JsonDocument.Parse(json).RootElement.Clone();

    public static TheoryData<PipeMessage> AllMessages() =>
    [
        new PipeHello(1, "0.2.57"),
        new PipeWelcome(1, "0.2.57"),
        new PipeLink(LinkPi.Connected, LinkTarget.Pi),
        new PipeLink(LinkPi.Rejected, LinkTarget.Dev, ["version_base"]),
        new PipeLink(LinkPi.Connecting, LinkTarget.Pi),
        new PipeCoreStatus("0.2.61",
            [new CoreServiceStatus("home-assistant", "ok", 1_700_000_000_000), new CoreServiceStatus("whisper-svc", "down", 1, "pc_off")],
            new CoreInbox(2, 1, false, 0)),
        new PipeCoreStatus("0.2.61", [], new CoreInbox(0, 0, true, 3), Stale: true),
        new PipeTrayState(new PcDesktopState(true, false, true)),
        new PipePcRequest("r-8f2c", "run", "pc_open_app", "notepad", J("""{"a":1}""")),
        new PipePcRequest("r-1", "apps"),
        new PipePcResponse("r-8f2c", true, "done", J("""{"items":[1,2]}""")),
        new PipePcResponse("r-2", false, "no_session"),
        new PipeDevSwitch(true),
        new PipeDevSwitchResult(true, false, "no_ack"),
        new PipeDevSwitchResult(false, true),
        new PipeMirrorScanRequest(MirrorRoot.Data),
        new PipeMirrorScan(MirrorRoot.Daily, [new MirrorFile("2026/11/27.md", 120, 1_700_000_000_000, Sha)]),
        new PipeMirrorPut("m-1", MirrorRoot.Data, "notes/a.json", Sha, 3, 0, "YWJj", true, 1_700_000_000_000),
        new PipeMirrorDelete(MirrorRoot.Data, "old.json"),
        new PipeMirrorAck(MirrorRoot.Daily, "x.md", false, "bad_hash"),
    ];

    [Theory]
    [MemberData(nameof(AllMessages))]
    public void Every_message_round_trips_from_its_sender(PipeMessage message)
    {
        var bytes = PipeSerializer.Serialize(message);
        var r = PipeSerializer.Parse(bytes, message.Sender);
        Assert.Equal(PipeParseKind.Message, r.Kind);
        Assert.Equal(message, r.Message);
        Assert.Equal(message.Type, r.Type);
        Assert.Null(r.Reason);
    }

    [Theory]
    [MemberData(nameof(AllMessages))]
    public void Every_message_from_the_wrong_end_is_invalid(PipeMessage message)
    {
        var other = message.Sender == PipeSender.Tray ? PipeSender.Service : PipeSender.Tray;
        var r = PipeSerializer.Parse(PipeSerializer.Serialize(message), other);
        Assert.Equal(PipeParseKind.Invalid, r.Kind);
        Assert.Null(r.Message);
        Assert.Contains("is not sent by", r.Reason);
    }

    [Fact]
    public void Wire_shapes_match_the_design()
    {
        Assert.Equal("""{"type":"pipe_hello","pipeProtocol":1,"version":"0.2.57"}""", PipeSerializer.SerializeToString(new PipeHello(1, "0.2.57")));
        Assert.Equal("""{"type":"link","pi":"rejected","target":"dev","warnings":["version_base"]}""",
            PipeSerializer.SerializeToString(new PipeLink(LinkPi.Rejected, LinkTarget.Dev, ["version_base"])));
        Assert.Equal("""{"type":"link","pi":"connected","target":"pi"}""", PipeSerializer.SerializeToString(new PipeLink(LinkPi.Connected, LinkTarget.Pi, [])));
        Assert.Equal("""{"type":"tray_state","pc":{"locked":false,"fullscreen":true,"gameMode":false}}""",
            PipeSerializer.SerializeToString(new PipeTrayState(new PcDesktopState(false, true, false))));
        Assert.Equal("""{"type":"tray_state","pc":{"locked":false,"fullscreen":true,"gameMode":false,"gameModeControl":true}}""",
            PipeSerializer.SerializeToString(new PipeTrayState(new PcDesktopState(false, true, false, true))));
        Assert.Equal("""{"type":"dev_switch","on":true}""", PipeSerializer.SerializeToString(new PipeDevSwitch(true)));
    }

    [Theory]
    [InlineData("", false)]
    [InlineData(""","gameModeControl":true""", true)]
    [InlineData(""","gameModeControl":false""", false)]
    [InlineData(""","gameModeControl":"yes" """, false)]
    public void Game_mode_control_is_optional_and_only_true_counts(string field, bool expected)
    {
        var r = PipeSerializer.Parse($$$"""{"type":"tray_state","pc":{"locked":false,"fullscreen":false,"gameMode":true{{{field}}}}}""", PipeSender.Tray);
        Assert.Equal(new PipeTrayState(new PcDesktopState(false, false, true, expected)), r.Message);
    }

    [Theory]
    [InlineData("", null)]
    [InlineData(""","speechContainersLeft":true""", true)]
    [InlineData(""","speechContainersLeft":false""", false)]
    [InlineData(""","speechContainersLeft":"yes" """, null)]
    public void Left_speech_containers_are_optional_and_only_true_and_false_count(string field, bool? expected)
    {
        var state = new PipeTrayState(new PcDesktopState(false, false, true, SpeechContainersLeft: expected));
        Assert.Equal(state, PipeSerializer.Parse($$$"""{"type":"tray_state","pc":{"locked":false,"fullscreen":false,"gameMode":true{{{field}}}}}""", PipeSender.Tray).Message);
        var written = expected is { } left ? $",\"speechContainersLeft\":{(left ? "true" : "false")}" : "";
        Assert.Equal($$$"""{"type":"tray_state","pc":{"locked":false,"fullscreen":false,"gameMode":true{{{written}}}}}""", PipeSerializer.SerializeToString(state));
    }

    [Fact]
    public void Unknown_type_is_a_distinct_result_not_an_exception()
    {
        var r = PipeSerializer.Parse("""{"type":"teleport","x":1}""", PipeSender.Tray);
        Assert.Equal(PipeParseKind.Unknown, r.Kind);
        Assert.Equal("teleport", r.Type);
        Assert.Null(r.Message);
    }

    [Fact]
    public void Very_long_unknown_type_is_truncated_for_the_log()
    {
        var r = PipeSerializer.Parse($$"""{"type":"{{new string('t', 500)}}"}""", PipeSender.Tray);
        Assert.Equal(PipeParseKind.Unknown, r.Kind);
        Assert.True(r.Type!.Length <= 65);
    }

    [Fact]
    public void Unknown_fields_are_ignored()
    {
        var r = PipeSerializer.Parse("""{"type":"pipe_hello","pipeProtocol":1,"version":"0.2.57","extra":{"deep":[1]}}""", PipeSender.Tray);
        Assert.Equal(new PipeHello(1, "0.2.57"), r.Message);
    }

    [Theory]
    [InlineData("", "not valid JSON")]
    [InlineData("not json", "not valid JSON")]
    [InlineData("[1,2]", "not a JSON object")]
    [InlineData("\"pipe_hello\"", "not a JSON object")]
    [InlineData("{}", "no string type")]
    [InlineData("""{"type":5}""", "no string type")]
    [InlineData("""{"type":"pipe_hello","pipeProtocol":1,"version":"0.2.57"} {}""", "trailing data")]
    [InlineData("""{"type":"pipe_hello","version":"0.2.57"}""", "pipeProtocol: required")]
    [InlineData("""{"type":"pipe_hello","pipeProtocol":"1","version":"0.2.57"}""", "pipeProtocol: must be an integer")]
    [InlineData("""{"type":"pipe_hello","pipeProtocol":1.5,"version":"0.2.57"}""", "pipeProtocol: must be an integer")]
    [InlineData("""{"type":"pipe_hello","pipeProtocol":1,"version":""}""", "version: must not be empty")]
    [InlineData("""{"type":"tray_state","pc":{"locked":1,"fullscreen":false,"gameMode":false}}""", "locked: must be a boolean")]
    [InlineData("""{"type":"tray_state"}""", "pc: required")]
    [InlineData("""{"type":"dev_switch","on":null}""", "on: must be a boolean")]
    [InlineData("""{"type":"pc_response","requestId":"r","ok":true,"code":"interrupted"}""", "code: unknown value")]
    [InlineData("""{"type":"mirror_scan","root":"home","files":[]}""", "root: unknown value")]
    [InlineData("""{"type":"mirror_scan","root":"data","files":[{"path":"a","size":-1,"mtime":0,"sha256":"x"}]}""", "size: must not be negative")]
    [InlineData("""{"type":"mirror_scan","root":"data","files":[{"path":"a","size":1,"mtime":0,"sha256":"ABC"}]}""", "sha256: must be 64 lowercase hex")]
    [InlineData("""{"type":"mirror_ack","root":"data","path":"a","ok":"yes"}""", "ok: must be a boolean")]
    // Escaped lone surrogates: JsonDocument accepts them, GetString() throws InvalidOperationException.
    [InlineData("""{"type":"\uD800"}""", "not valid UTF-16")]
    [InlineData("""{"type":"pipe_hello","pipeProtocol":1,"version":"0.2.\uDC00"}""", "not valid UTF-16")]
    public void Malformed_messages_are_invalid_with_a_reason(string json, string reason)
    {
        var from = json.Contains("mirror_scan") || json.Contains("mirror_ack") || json.Contains("tray_state") || json.Contains("dev_switch") ||
                   json.Contains("pc_response") || json.Contains("pipe_hello") ? PipeSender.Tray : PipeSender.Service;
        var r = PipeSerializer.Parse(json, from);
        Assert.Equal(PipeParseKind.Invalid, r.Kind);
        Assert.Null(r.Message);
        Assert.Contains(reason, r.Reason);
    }

    [Theory]
    [InlineData("""{"type":"pc_request","requestId":"r","op":"format_disk"}""", "op: unknown value")]
    [InlineData("""{"type":"pc_request","requestId":"r","op":"run"}""", "action: required for op run")]
    [InlineData("""{"type":"pc_request","requestId":"r","op":"run","action":"a","params":[1]}""", "params: must be an object")]
    [InlineData("""{"type":"link","pi":"maybe","target":"pi"}""", "pi: unknown value")]
    [InlineData("""{"type":"link","pi":"connected","target":"pi","warnings":[1]}""", "warnings: items must be strings")]
    [InlineData("""{"type":"core_status","version":"1","services":[],"inbox":{"dev":-1,"notifications":0,"notificationsUnavailable":false,"pc":0}}""", "dev: must not be negative")]
    [InlineData("""{"type":"core_status","version":"1","services":[1],"inbox":{"dev":0,"notifications":0,"notificationsUnavailable":false,"pc":0}}""", "services: items must be objects")]
    public void Malformed_service_messages_are_invalid(string json, string reason)
    {
        var r = PipeSerializer.Parse(json, PipeSender.Service);
        Assert.Equal(PipeParseKind.Invalid, r.Kind);
        Assert.Contains(reason, r.Reason);
    }

    [Fact]
    public void Request_id_longer_than_128_is_invalid()
    {
        var r = PipeSerializer.Parse($$"""{"type":"pc_response","requestId":"{{new string('r', 129)}}","ok":true,"code":"done"}""", PipeSender.Tray);
        Assert.Equal(PipeParseKind.Invalid, r.Kind);
        Assert.Contains("longer than 128", r.Reason);
    }

    [Fact]
    public void Mirror_chunk_data_must_be_base64_of_at_most_1_MiB()
    {
        string Put(string data) =>
            $$"""{"type":"mirror_put","requestId":"m","root":"data","path":"a","sha256":"{{Sha}}","size":1,"offset":0,"data":"{{data}}","final":true,"mtime":0}""";
        Assert.Equal(PipeParseKind.Message, PipeSerializer.Parse(Put(""), PipeSender.Service).Kind);
        Assert.Equal(PipeParseKind.Message, PipeSerializer.Parse(Put(Convert.ToBase64String(new byte[PipeProtocol.MaxMirrorChunkBytes])), PipeSender.Service).Kind);
        Assert.Equal(PipeParseKind.Invalid, PipeSerializer.Parse(Put(Convert.ToBase64String(new byte[PipeProtocol.MaxMirrorChunkBytes + 1])), PipeSender.Service).Kind);
        Assert.Equal(PipeParseKind.Invalid, PipeSerializer.Parse(Put("not base64!"), PipeSender.Service).Kind);
    }

    [Fact]
    public void Invalid_utf8_is_invalid_not_an_exception()
    {
        var bytes = Encoding.UTF8.GetBytes("""{"type":"pipe_hello","pipeProtocol":1,"version":"X"}""");
        bytes[^3] = 0xC3; // a lead byte followed by '"': broken sequence
        var r = PipeSerializer.Parse(bytes, PipeSender.Tray);
        Assert.Equal(PipeParseKind.Invalid, r.Kind);
        Assert.Equal("not valid UTF-8", r.Reason);
    }

    [Fact]
    public void Deep_nesting_is_invalid_not_a_stack_problem()
    {
        var deep = """{"type":"pc_request","requestId":"r","op":"run","action":"a","params":""" + new string('[', 200) + new string(']', 200) + "}";
        Assert.Equal(PipeParseKind.Invalid, PipeSerializer.Parse(deep, PipeSender.Service).Kind);
    }

    [Fact]
    public void Reasons_never_echo_field_values()
    {
        const string secret = "SECRET-VALUE-0123456789";
        string[] cases =
        [
            $$"""{"type":"pc_response","requestId":"r","ok":true,"code":"{{secret}}"}""",
            $$"""{"type":"pipe_hello","pipeProtocol":"{{secret}}","version":"1"}""",
            $$"""{"type":"link","pi":"{{secret}}","target":"pi"}""",
            $$"""{"type":"mirror_ack","root":"{{secret}}","path":"a","ok":true}""",
            $$"""not json {{secret}}""",
        ];
        foreach (var json in cases)
        {
            var r = PipeSerializer.Parse(json, PipeSender.Tray);
            Assert.DoesNotContain(secret, r.Reason ?? "");
            Assert.DoesNotContain(secret, r.ToString());
        }
    }

    [Fact]
    public void Parsed_json_values_outlive_the_document()
    {
        var r = PipeSerializer.Parse("""{"type":"pc_response","requestId":"r","ok":true,"code":"done","data":{"k":[1,2,3]}}""", PipeSender.Tray);
        var data = ((PipePcResponse)r.Message!).Data!.Value;
        GC.Collect();
        Assert.Equal(3, data.GetProperty("k").GetArrayLength());
    }
}
