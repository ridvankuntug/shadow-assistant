using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>Agent channel frames against the shapes core/src/agent-channel.ts reads and writes.</summary>
public sealed class AgentFramesTests
{
    [Fact]
    public void Hello_matches_the_core_parser_shape()
    {
        Assert.True(AgentToken.TryCreate(AgentLinkTests.TokenValue, out var t, out _));
        var full = new AgentStateReport("active", true, new PcDesktopState(false, true, false));
        var h = JsonDocument.Parse(AgentFrames.Hello(t!, "0.2.57", ["power"], full)).RootElement;
        Assert.Equal("agent_hello", h.GetProperty("type").GetString());
        Assert.Equal(1, h.GetProperty("agentProtocol").GetInt32());
        Assert.Equal("power", h.GetProperty("capabilities")[0].GetString());
        var pc = h.GetProperty("state").GetProperty("pc");
        Assert.True(pc.GetProperty("fullscreen").GetBoolean());
        Assert.Equal("active", h.GetProperty("state").GetProperty("session").GetString());
    }

    [Fact]
    public void Pc_is_null_while_tray_is_false()
    {
        var s = AgentFrames.State(new AgentStateReport("active", false, new PcDesktopState(true, true, true)));
        Assert.Equal("""{"type":"agent_state","session":"active","tray":false,"pc":null}""", s);
    }

    [Fact]
    public void Pong_and_bye()
    {
        Assert.Equal("""{"type":"pong","n":9007199254740991}""", AgentFrames.Pong(9007199254740991));
        Assert.Equal("""{"type":"agent_bye","reason":"stopping"}""", AgentFrames.Bye(ByeReason.Stopping));
    }

    [Fact]
    public void Welcome_ping_and_error_are_parsed()
    {
        var w = Assert.IsType<AgentInbound.Welcome>(AgentFrames.Parse(
            """{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"dev","warnings":["version_base",5,""]}"""));
        Assert.Equal(("dev", "0.2.61", 1), (w.Role, w.Version, w.AgentProtocol));
        Assert.Equal(["version_base"], w.Warnings);
        Assert.Empty(Assert.IsType<AgentInbound.Welcome>(AgentFrames.Parse(
            """{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""")).Warnings);
        Assert.Equal(42, Assert.IsType<AgentInbound.Ping>(AgentFrames.Parse("""{"type":"ping","n":42}""")).N);
        var e = Assert.IsType<AgentInbound.Error>(AgentFrames.Parse("""{"type":"error","code":"unauthorized","message":"invalid token"}"""));
        Assert.Equal(("unauthorized", "invalid token", (string?)null), (e.Code, e.Message, e.RequestId));
    }

    [Fact]
    public void Agent_mode_and_its_ack()
    {
        Assert.Equal("""{"type":"agent_mode","requestId":"m-1","mode":"dev"}""", AgentFrames.Mode("m-1"));
        Assert.Equal("m-1", Assert.IsType<AgentInbound.ModeAck>(AgentFrames.Parse("""{"type":"agent_mode_ack","requestId":"m-1"}""")).RequestId);
        Assert.IsType<AgentInbound.Invalid>(AgentFrames.Parse("""{"type":"agent_mode_ack"}"""));
        Assert.IsType<AgentInbound.Invalid>(AgentFrames.Parse("""{"type":"agent_mode_ack","requestId":""}"""));
    }

    [Theory]
    [InlineData("""{"type":"core_status","version":"0.2.61"}""", "core_status")]
    [InlineData("""{"type":"http_request","requestId":"h-1"}""", "http_request")]
    public void Other_types_are_ignored(string json, string type)
    {
        Assert.Equal(type, Assert.IsType<AgentInbound.Ignored>(AgentFrames.Parse(json)).Type);
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("""{"type":7}""")]
    [InlineData("""{"type":"ping"}""")]
    [InlineData("""{"type":"ping","n":1.5}""")]
    [InlineData("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"admin"}""")]
    [InlineData("""{"type":"agent_welcome","version":"0.2.61","role":"prod"}""")]
    // Escaped lone surrogates: JsonDocument accepts them, GetString() throws InvalidOperationException.
    [InlineData("""{"type":"\uD800"}""")]
    [InlineData("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"\uDC00"}""")]
    [InlineData("""{"type":"error","code":"x","message":"a\uD800b"}""")]
    public void Malformed_frames_are_invalid_not_thrown(string json)
    {
        Assert.IsType<AgentInbound.Invalid>(AgentFrames.Parse(json));
    }

    [Fact]
    public void A_lone_surrogate_is_invalid_and_its_text_is_not_echoed()
    {
        var bad = Assert.IsType<AgentInbound.Invalid>(AgentFrames.Parse("""{"type":"secret\uD800"}"""));
        Assert.DoesNotContain("secret", bad.Reason);
    }

    [Fact]
    public void Long_error_messages_are_truncated()
    {
        var e = Assert.IsType<AgentInbound.Error>(AgentFrames.Parse($$"""{"type":"error","code":"x","message":"{{new string('m', 1000)}}"}"""));
        Assert.True(e.Message.Length <= 257);
    }

    [Fact]
    public void Reconnect_steps_and_jitter_bounds()
    {
        double[] steps = [1, 2, 4, 8, 16, 30, 30, 30];
        Assert.Equal(steps, Enumerable.Range(0, 8).Select(i => ReconnectPolicy.Step(i).TotalSeconds));
        Assert.Equal(0.5, new ReconnectPolicy(() => 0).Delay(0).TotalSeconds);
        Assert.InRange(new ReconnectPolicy(() => 0.999999).Delay(5).TotalSeconds, 29.99, 30);
        // A broken random source never produces a zero or negative wait.
        Assert.Equal(0.5, new ReconnectPolicy(() => double.NaN).Delay(0).TotalSeconds);
        Assert.Equal(0.5, new ReconnectPolicy(() => -3).Delay(0).TotalSeconds);
        Assert.True(new ReconnectPolicy(() => 7).Delay(0).TotalSeconds < 1);
        var r = new ReconnectPolicy(Random.Shared.NextDouble);
        for (var i = 0; i < 1000; i++) Assert.InRange(r.Delay(5).TotalSeconds, 15, 30);
    }
}
