using System.Text.Json;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>docs/13 §8.5: the service's allow-list and input checks for <c>pc_request</c> (negative cases first).</summary>
public sealed class PcCommandRulesTests
{
    private static AgentInbound Parse(string json) => AgentFrames.Parse(json);

    [Theory]
    [InlineData("""{"type":"pc_request","op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":"","op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":"r 1","op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":"r/1","op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":"r-ş","op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":7,"op":"run","action":"pc_lock"}""")]
    [InlineData("""{"type":"pc_request","requestId":"a\n","op":"run","action":"pc_lock"}""")]
    public void Without_a_usable_requestId_it_is_invalid_and_nobody_is_answered(string json)
    {
        var r = Assert.IsType<AgentInbound.Invalid>(Parse(json));
        Assert.StartsWith("pc_request:", r.Reason);
    }

    [Fact]
    public void A_requestId_of_129_characters_is_invalid_128_is_fine()
    {
        Assert.IsType<AgentInbound.Invalid>(Parse($$"""{"type":"pc_request","requestId":"{{new string('a', 129)}}","op":"run","action":"pc_lock"}"""));
        Assert.IsType<AgentInbound.PcRequest>(Parse($$"""{"type":"pc_request","requestId":"{{new string('a', 128)}}","op":"run","action":"pc_lock"}"""));
    }

    [Theory]
    // op / action
    [InlineData("""{"op":"exec","action":"pc_lock"}""")]
    [InlineData("""{"action":"pc_lock"}""")]
    [InlineData("""{"op":5,"action":"pc_lock"}""")]
    [InlineData("""{"op":"run"}""")]
    [InlineData("""{"op":"run","action":"pc_hibernate"}""")]
    [InlineData("""{"op":"run","action":"cmd.exe"}""")]
    [InlineData("""{"op":"run","action":"PC_SLEEP"}""")]
    [InlineData("""{"op":"run","action":"pc_find","target":"steam"}""")]
    [InlineData("""{"op":"run","action":"pc_status"}""")]
    // power: nothing passes through
    [InlineData("""{"op":"run","action":"pc_shutdown","params":{"force":true}}""")]
    [InlineData("""{"op":"run","action":"pc_shutdown","params":{"delay":0}}""")]
    [InlineData("""{"op":"run","action":"pc_restart","params":{"message":"bye"}}""")]
    [InlineData("""{"op":"run","action":"pc_sleep","target":"now"}""")]
    [InlineData("""{"op":"run","action":"pc_sleep","params":"hibernate"}""")]
    [InlineData("""{"op":"run","action":"pc_lock","target":"x"}""")]
    // targets
    [InlineData("""{"op":"run","action":"pc_open_app"}""")]
    [InlineData("""{"op":"run","action":"pc_open_app","target":""}""")]
    [InlineData("""{"op":"run","action":"pc_open_app","target":5}""")]
    [InlineData("""{"op":"run","action":"pc_open_app","target":"  "}""")]
    [InlineData("""{"op":"run","action":"pc_open_app","target":"steam","params":{"args":"-x"}}""")]
    // params schemas
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"set"}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"set","percent":101}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"set","percent":-1}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"set","percent":30.5}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"set","percent":"30"}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"up","percent":10}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"loud"}}""")]
    [InlineData("""{"op":"run","action":"pc_volume"}""")]
    [InlineData("""{"op":"run","action":"pc_volume","target":"x","params":{"op":"up"}}""")]
    [InlineData("""{"op":"run","action":"pc_volume","params":{"op":"up","op":"set"}}""")]
    [InlineData("""{"op":"run","action":"pc_media","params":{"op":"eject"}}""")]
    // docs/11 T77: the toggle and stop are gone (SMTC pause / play instead).
    [InlineData("""{"op":"run","action":"pc_media","params":{"op":"play_pause"}}""")]
    [InlineData("""{"op":"run","action":"pc_media","params":{"op":"stop"}}""")]
    [InlineData("""{"op":"run","action":"pc_media"}""")]
    [InlineData("""{"op":"run","action":"pc_game_mode_on","target":"whisper-svc"}""")]
    [InlineData("""{"op":"run","action":"pc_game_mode_off","params":{"force":true}}""")]
    [InlineData("""{"op":"run","action":"pc_media","params":{"op":"pause","percent":5}}""")]
    [InlineData("""{"op":"run","action":"pc_media","target":"x","params":{"op":"pause"}}""")]
    [InlineData("""{"op":"run","action":"pc_youtube","target":"lofi","params":{"service":"vimeo"}}""")]
    [InlineData("""{"op":"run","action":"pc_youtube","target":"lofi"}""")]
    [InlineData("""{"op":"run","action":"pc_youtube","target":"x","params":{"service":"youtube_music","titleId":"abc&list=x"}}""")]
    [InlineData("""{"op":"run","action":"pc_youtube","target":"x","params":{"service":"youtube_music","titleId":"abcdefghi-_","resume":true}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"hbo_max","season":0}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"hbo_max","episode":10000}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"hbo_max","url":"https://example.org/"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"netflix"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"youtube"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"anizium","titleId":"https://example.org/"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"anizium","titleId":"1?u=2"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"anizium","titleId":""}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"anizium","titleId":123}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x","params":{"service":"prime_video","titleId":"0TESTTESTTEST01","resume":"true"}}""")]
    [InlineData("""{"op":"run","action":"pc_watch","target":"x"}""")]
    // apps / games take nothing
    [InlineData("""{"op":"apps","action":"pc_open_app"}""")]
    [InlineData("""{"op":"games","target":"steam"}""")]
    [InlineData("""{"op":"apps","params":{"all":true}}""")]
    // a field twice
    [InlineData("""{"op":"run","action":"pc_lock","action":"pc_shutdown"}""")]
    public void A_frame_that_fails_a_rule_is_rejected_with_its_requestId(string body)
    {
        var json = body.Insert(1, "\"type\":\"pc_request\",\"requestId\":\"r-1\",");
        var r = Assert.IsType<AgentInbound.PcRejected>(Parse(json));
        Assert.Equal("r-1", r.RequestId);
        Assert.StartsWith("pc_request:", r.Reason);
    }

    [Fact]
    public void A_target_of_257_characters_is_rejected_256_is_fine()
    {
        Assert.IsType<AgentInbound.PcRejected>(Parse($$"""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_web_search","target":"{{new string('q', 257)}}"}"""));
        Assert.IsType<AgentInbound.PcRequest>(Parse($$"""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_web_search","target":"{{new string('q', 256)}}"}"""));
    }

    [Fact]
    public void Reasons_never_echo_values_from_the_frame()
    {
        var r = Assert.IsType<AgentInbound.PcRejected>(Parse(
            """{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_open_app","target":"steam","params":{"SECRET_KEY":"SECRET_VALUE"}}"""));
        Assert.DoesNotContain("SECRET", r.Reason);
        var a = Assert.IsType<AgentInbound.PcRejected>(Parse("""{"type":"pc_request","requestId":"r-1","op":"run","action":"SECRET_ACTION"}"""));
        Assert.DoesNotContain("SECRET", a.Reason);
    }

    public static TheoryData<string, PcActionKind> Accepted => new()
    {
        { """{"op":"run","action":"pc_sleep"}""", PcActionKind.Power },
        { """{"op":"run","action":"pc_shutdown","target":"","params":{}}""", PcActionKind.Power },
        { """{"op":"run","action":"pc_restart","params":null}""", PcActionKind.Power },
        { """{"op":"run","action":"pc_lock"}""", PcActionKind.Lock },
        { """{"op":"run","action":"pc_open_app","target":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_focus_app","target":"steam"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_close_app","target":"steam"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_force_close_app","target":"steam"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_open_site","target":"example.org"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_web_search","target":"hava durumu"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_play_game","target":"steam:570"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_youtube","target":"lofi","params":{"service":"youtube_music"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_youtube","target":"lofi","params":{"service":"youtube_music","titleId":"abcdefghi-_"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_watch","target":"dizi","params":{"service":"prime_video","season":2,"episode":5}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_watch","target":"dizi 2. sezon 3. bölüm","params":{"service":"hbo_max"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_watch","target":"anime","params":{"service":"anizium"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_watch","target":"anime","params":{"service":"anizium","titleId":"12345","season":1,"episode":2}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_watch","target":"dizi","params":{"service":"prime_video","titleId":"0TESTTESTTEST01","resume":true}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_volume","params":{"op":"set","percent":0}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_volume","params":{"op":"mute"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_volume","params":{"op":"up"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_volume","params":{"op":"down"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_volume","params":{"op":"unmute"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_media","params":{"op":"pause"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_game_mode_on"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_game_mode_off"}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_media","params":{"op":"play"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_media","params":{"op":"next"}}""", PcActionKind.Desktop },
        { """{"op":"run","action":"pc_media","params":{"op":"previous"}}""", PcActionKind.Desktop },
        { """{"op":"apps"}""", PcActionKind.Desktop },
        { """{"op":"games","params":{}}""", PcActionKind.Desktop },
    };

    [Theory]
    [MemberData(nameof(Accepted))]
    public void Catalogue_actions_with_their_schema_pass(string body, PcActionKind kind)
    {
        var json = body.Insert(1, "\"type\":\"pc_request\",\"requestId\":\"r_A-9\",\"unknownField\":1,");
        var c = Assert.IsType<AgentInbound.PcRequest>(Parse(json)).Command;
        Assert.Equal("r_A-9", c.RequestId);
        Assert.Equal(kind, c.Kind);
    }

    [Fact]
    public void The_forwarded_message_is_built_from_the_checked_fields_only()
    {
        var c = Assert.IsType<AgentInbound.PcRequest>(Parse(
            """{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_volume","target":"","params":{"op":"set","percent":30},"extra":"x"}""")).Command;
        Assert.Equal("""{"type":"pc_request","requestId":"r-1","op":"run","action":"pc_volume","params":{"op":"set","percent":30}}""",
            Shadow.Pipe.PipeSerializer.SerializeToString(c.ToPipe()));
        var power = Assert.IsType<AgentInbound.PcRequest>(Parse("""{"type":"pc_request","requestId":"r-2","op":"run","action":"pc_sleep","params":{}}""")).Command;
        Assert.Null(power.Params);
        Assert.Null(power.Target);
    }

    [Fact]
    public void Pc_response_frame_carries_data_only_when_present()
    {
        Assert.Equal("""{"type":"pc_response","requestId":"r-1","ok":false,"code":"no_session"}""",
            AgentFrames.PcResponse(PcReply.Fail("r-1", PcCodes.NoSession)));
        using var doc = JsonDocument.Parse("""[{"id":"a"}]""");
        Assert.Equal("""{"type":"pc_response","requestId":"r-2","ok":true,"code":"done","data":[{"id":"a"}]}""",
            AgentFrames.PcResponse(new PcReply("r-2", true, "done", doc.RootElement.Clone())));
    }
}
