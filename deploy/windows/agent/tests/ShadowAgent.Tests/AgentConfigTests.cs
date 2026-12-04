using System.Reflection;
using System.Text;
using Microsoft.Extensions.Logging;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>agent.json, the DPAPI token file, and that the token never shows up in text.</summary>
public sealed class AgentConfigTests : IDisposable
{
    private const string Token = AgentLinkTests.TokenValue;
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-tests-" + Guid.NewGuid().ToString("N"));
    private readonly AgentPaths _paths;

    public AgentConfigTests()
    {
        _paths = new AgentPaths(_dir);
        Directory.CreateDirectory(_paths.AgentDir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); }
        catch (IOException) { }
    }

    private void WriteSettings(string json) => File.WriteAllText(_paths.SettingsFile, json);
    private void WriteToken(string token) => File.WriteAllBytes(_paths.TokenFile, AgentConfigLoader.ProtectToken(token));

    [Fact]
    public void Valid_files_give_the_endpoint_and_the_token()
    {
        WriteSettings("""{"pi":{"host":"192.0.2.10","port":8700},"future":"ignored"}""");
        WriteToken("  " + Token + "\r\n");
        var r = AgentConfigLoader.Load(_paths);
        Assert.True(r.Ok, r.Problem);
        Assert.Equal(new Uri("ws://192.0.2.10:8700/agent"), r.Settings!.AgentUri);
        Assert.Equal(Token, r.Token!.Reveal());
    }

    [Fact]
    public void Settings_with_comments_and_trailing_commas_are_accepted()
    {
        var s = AgentConfigLoader.ParseSettings("""
            // written by install-agent.ps1
            {"pi":{"host":"192.0.2.10","port":8700,},}
            """u8, "agent.json", out var problem);
        Assert.Null(problem);
        Assert.Equal(8700, s!.PiPort);
    }

    [Fact]
    public void The_development_Core_port_is_optional_and_always_on_loopback()
    {
        var none = AgentConfigLoader.ParseSettings("""{"pi":{"host":"192.0.2.10","port":8700}}"""u8, "agent.json", out var problem);
        Assert.Null(problem);
        Assert.Null(none!.DevAgentUri);
        Assert.Null(none.DevProblem);

        var dev = AgentConfigLoader.ParseSettings("""{"pi":{"host":"192.0.2.10","port":8700},"dev":{"port":8710,"host":"192.0.2.99"}}"""u8, "agent.json", out problem);
        Assert.Null(problem);
        Assert.Equal(new Uri("ws://127.0.0.1:8710/agent"), dev!.DevAgentUri); // a host in the file is not used
        Assert.Null(dev.DevProblem);
    }

    [Theory]
    [InlineData("""{"dev":{"port":0}}""")]
    [InlineData("""{"dev":{"port":"8710"}}""")]
    [InlineData("""{"dev":{"port":70000}}""")]
    [InlineData("""{"dev":8710}""")]
    [InlineData("""{"dev":{}}""")]
    public void A_bad_development_section_turns_the_switch_off_but_keeps_the_Pi_link(string devPart)
    {
        var json = """{"pi":{"host":"192.0.2.10","port":8700},""" + devPart[1..];
        var s = AgentConfigLoader.ParseSettings(System.Text.Encoding.UTF8.GetBytes(json), "agent.json", out var problem);
        Assert.Null(problem);
        Assert.Equal(8700, s!.PiPort);
        Assert.Null(s.DevAgentUri);
        Assert.Contains("dev.port", s.DevProblem);
    }

    [Theory]
    [InlineData("", "not valid JSON")]
    [InlineData("[]", "not a JSON object")]
    [InlineData("{}", "\"pi\" object is missing")]
    [InlineData("""{"pi":{"port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"pi.lan","port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"100.64.0.1.5","port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"10","port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"::1","port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"0.0.0.0","port":8700}}""", "pi.host")]
    [InlineData("""{"pi":{"host":"192.0.2.10"}}""", "pi.port")]
    [InlineData("""{"pi":{"host":"192.0.2.10","port":"8700"}}""", "pi.port")]
    [InlineData("""{"pi":{"host":"192.0.2.10","port":70000}}""", "pi.port")]
    [InlineData("""{"pi":{"host":"192.0.2.10","port":0}}""", "pi.port")]
    // An escaped lone surrogate parses as JSON, but GetString() throws InvalidOperationException.
    [InlineData("""{"pi":{"host":"192.0.2.\uD800","port":8700}}""", "not valid UTF-16")]
    public void Bad_settings_name_the_rule(string json, string expected)
    {
        WriteSettings(json);
        WriteToken(Token);
        var r = AgentConfigLoader.Load(_paths);
        Assert.False(r.Ok);
        Assert.Contains(expected, r.Problem);
        Assert.Contains("agent.json", r.Problem);
        Assert.Null(r.Token);
    }

    [Fact]
    public void Missing_files_are_reported_not_thrown()
    {
        var r = AgentConfigLoader.Load(_paths);
        Assert.Contains("agent.json is missing", r.Problem);
        WriteSettings("""{"pi":{"host":"192.0.2.10","port":8700}}""");
        r = AgentConfigLoader.Load(_paths);
        Assert.Contains("agent.token is missing", r.Problem);
    }

    [Fact]
    public void Token_not_protected_with_dpapi_cannot_be_decrypted()
    {
        WriteSettings("""{"pi":{"host":"192.0.2.10","port":8700}}""");
        File.WriteAllText(_paths.TokenFile, Token);
        var r = AgentConfigLoader.Load(_paths);
        Assert.Contains("cannot be decrypted", r.Problem);
        Assert.DoesNotContain(Token, r.Problem);
    }

    [Fact]
    public void Token_protected_with_other_entropy_is_refused()
    {
        var blob = System.Security.Cryptography.ProtectedData.Protect(
            Encoding.UTF8.GetBytes(Token), null, System.Security.Cryptography.DataProtectionScope.LocalMachine);
        Assert.Null(AgentConfigLoader.UnprotectToken(blob, "agent.token", out var problem));
        Assert.Contains("cannot be decrypted", problem);
    }

    [Fact]
    public void Empty_token_file_is_reported()
    {
        File.WriteAllBytes(_paths.TokenFile, []);
        Assert.Null(AgentConfigLoader.LoadToken(_paths.TokenFile, out var problem));
        Assert.Contains("unexpected size", problem);
    }

    [Theory]
    [InlineData("short-token")]
    [InlineData("agent-token-0123456789abcdef\u00010123456789")]
    public void Weak_or_odd_tokens_are_refused_without_echoing_them(string token)
    {
        WriteToken(token);
        Assert.Null(AgentConfigLoader.LoadToken(_paths.TokenFile, out var problem));
        Assert.NotNull(problem);
        Assert.DoesNotContain(token, problem);
    }

    [Fact]
    public void Token_text_never_appears_in_ToString_or_status()
    {
        Assert.True(AgentToken.TryCreate(Token, out var t, out _));
        Assert.Equal("AgentToken(***)", t!.ToString());
        Assert.DoesNotContain(Token, $"{t}");
        var result = new AgentConfigResult(null, t, null);
        Assert.DoesNotContain(Token, result.ToString());
        var opts = new AgentLinkOptions { Endpoint = new Uri("ws://192.0.2.10:1/agent"), Token = t, Version = "0.2" };
        Assert.DoesNotContain(Token, opts.ToString());
    }

    [Fact]
    public void Token_reaches_only_the_hello_frame()
    {
        Assert.True(AgentToken.TryCreate(Token, out var t, out _));
        var hello = AgentFrames.Hello(t!, "0.2", [], AgentStateReport.NoSession);
        Assert.Contains(Token, hello);
        // No public member hands the value out (Reveal is internal; tests see it through InternalsVisibleTo).
        var publicMembers = typeof(AgentToken).GetMembers(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static);
        Assert.DoesNotContain(publicMembers, m => m.Name == nameof(AgentToken.Reveal));
        Assert.DoesNotContain(typeof(AgentToken).GetProperties(BindingFlags.Public | BindingFlags.Instance), _ => true);
    }

    [Fact]
    public void File_logger_writes_rotating_lines_and_exceptions_without_stack_traces()
    {
        var logDir = Path.Combine(_dir, "logs");
        using (var provider = new RotatingFileLoggerProvider(new RotatingLog(logDir, "agent")))
        {
            var log = provider.CreateLogger("ShadowAgent.Link");
            log.LogInformation("hello {What}", "world");
            log.LogDebug("not written");
            log.LogWarning(new InvalidOperationException("boom", new IOException("inner")), "failed");
        }
        var lines = File.ReadAllLines(Path.Combine(logDir, "agent.log"));
        Assert.Equal(2, lines.Length);
        Assert.EndsWith("[info] Link: hello world", lines[0]);
        Assert.Contains("[warn] Link: failed (InvalidOperationException: boom (IOException: inner))", lines[1]);
    }

    [Fact]
    public void Version_comes_from_the_informational_version_and_falls_back_to_dev()
    {
        // Built from the repo-root VERSION (Directory.Build.props): X.Y or X.Y.Z.
        Assert.Matches(@"^\d+\.\d+(\.\d+)?$", AgentVersion.Current);
        var root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "..", "..", "..", "VERSION"));
        if (File.Exists(root)) Assert.Equal(File.ReadAllLines(root)[0].Trim(), AgentVersion.Current);
        Assert.Equal(AgentVersion.Dev, AgentVersion.FromAssembly(typeof(Assert).Assembly));
    }
}
