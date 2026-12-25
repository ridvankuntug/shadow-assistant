using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Shadow.Pipe;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// A small HTTP/1.1 server on 127.0.0.1 standing in for whisper-svc / tts-svc: one request per
/// connection, the raw head kept so a test sees every header that arrived.
/// </summary>
internal sealed class FakeHttp : IAsyncDisposable
{
    internal sealed record Reply(int Status, string? ContentType, byte[] Body, string ExtraHeaders = "", bool Chunked = false);

    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly Func<string, byte[], CancellationToken, Task<Reply>> _answer;
    private readonly CancellationTokenSource _stop = new();
    private readonly List<string> _heads = [];
    private int _gone;

    /// <param name="answer">Head, body, and a token cancelled when the client goes away.</param>
    public FakeHttp(Func<string, byte[], CancellationToken, Task<Reply>> answer)
    {
        _answer = answer;
        _listener.Start();
        _ = AcceptAsync();
    }

    public Uri Base => new($"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}");
    public IReadOnlyList<string> Heads { get { lock (_heads) return _heads.ToArray(); } }
    /// <summary>Clients that closed their connection before they got an answer.</summary>
    public int Gone => Volatile.Read(ref _gone);

    private async Task AcceptAsync()
    {
        while (!_stop.IsCancellationRequested)
        {
            try
            {
                _ = ServeAsync(await _listener.AcceptTcpClientAsync(_stop.Token));
            }
            catch (Exception)
            {
                // Stopped, or Windows cancelled the accept because the thread that issued it ended: accept again.
            }
        }
    }

    private async Task ServeAsync(TcpClient client)
    {
        using var owned = client;
        var stream = client.GetStream();
        try
        {
            var head = new StringBuilder();
            var one = new byte[1];
            while (!head.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal))
            {
                if (await stream.ReadAsync(one) == 0) return;
                head.Append((char)one[0]);
            }
            lock (_heads) _heads.Add(head.ToString());
            var length = head.ToString().Split("\r\n").FirstOrDefault(l => l.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase));
            var body = new byte[length is null ? 0 : int.Parse(length.Split(':')[1], CultureInfo.InvariantCulture)];
            await stream.ReadExactlyAsync(body);

            using var gone = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
            var answered = false;
            var watch = Task.Run(async () =>
            {
                try { _ = await stream.ReadAsync(new byte[1]); } catch (Exception) { }
                if (Volatile.Read(ref answered)) return;
                Interlocked.Increment(ref _gone);
                gone.Cancel();
            });
            var reply = await _answer(head.ToString(), body, gone.Token);
            Volatile.Write(ref answered, true);
            var framing = reply.Chunked ? "Transfer-Encoding: chunked" : $"Content-Length: {reply.Body.Length}";
            var type = reply.ContentType is null ? "" : $"Content-Type: {reply.ContentType}\r\n";
            await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {reply.Status} X\r\n{type}{reply.ExtraHeaders}{framing}\r\nConnection: close\r\n\r\n"));
            if (reply.Chunked) await stream.WriteAsync(Encoding.ASCII.GetBytes($"{reply.Body.Length:x}\r\n"));
            await stream.WriteAsync(reply.Body);
            if (reply.Chunked) await stream.WriteAsync("\r\n0\r\n\r\n"u8.ToArray());
            // Closing with the read still pending would reset the connection under the answer.
            client.Client.Shutdown(SocketShutdown.Send);
            await watch;
        }
        catch (Exception)
        {
            // The client went away; the tests look at Gone and at the forwarder's answer.
        }
    }

    public ValueTask DisposeAsync()
    {
        _stop.Cancel();
        _listener.Stop();
        return ValueTask.CompletedTask;
    }
}

/// <summary>The forwarder itself (docs/13 §5.2, T15.2): allow-list, headers, limits, timeout, cancel, log.</summary>
public sealed class SpeechForwarderTests
{
    private readonly ListLogger _log = new();

    private SpeechForwarder Forwarder(Uri uri) =>
        new(new Dictionary<string, Uri> { ["whisper-svc"] = uri, ["tts-svc"] = uri }, TimeProvider.System, _log);

    private static HttpForwardRequest Post(string service, string path, string body = "ses", string type = "audio/webm", int timeoutMs = 10_000) =>
        new("h-1", service, "POST", path, MediaTypeHeaderValue.Parse(type), Encoding.UTF8.GetBytes(body), TimeSpan.FromMilliseconds(timeoutMs));

    private static HttpForwardRequest Get(string service, string path) => new("h-1", service, "GET", path, null, null, TimeSpan.FromSeconds(10));

    private static Func<string, byte[], CancellationToken, Task<FakeHttp.Reply>> Always(FakeHttp.Reply r) => (_, _, _) => Task.FromResult(r);

    [Fact]
    public async Task An_allowed_request_passes_with_Content_Type_alone_and_the_answer_with_status_type_and_body()
    {
        byte[]? got = null;
        await using var http = new FakeHttp((_, body, _) =>
        {
            got = body;
            return Task.FromResult(new FakeHttp.Reply(503, "application/json; charset=utf-8", "{}"u8.ToArray(), "X-Voice: gizli\r\nSet-Cookie: a=b\r\n"));
        });
        using var f = Forwarder(http.Base);
        var r = await f.SendAsync(Post("whisper-svc", "/transcribe?language=tr"), CancellationToken.None);
        Assert.Equal((503, "application/json; charset=utf-8", "{}", null), (r.Status, r.ContentType, Encoding.UTF8.GetString(r.Body), r.Error));
        Assert.Equal("ses", Encoding.UTF8.GetString(got!));
        await f.SendAsync(Get("tts-svc", "/health"), CancellationToken.None);

        Assert.StartsWith("POST /transcribe?language=tr HTTP/1.1\r\n", http.Heads[0]);
        Assert.StartsWith("GET /health HTTP/1.1\r\n", http.Heads[1]);
        static string[] Names(string head) => head.Split("\r\n").Skip(1).Where(l => l != "").Select(l => l.Split(':')[0]).Order().ToArray();
        Assert.Equal(["Content-Length", "Content-Type", "Host"], Names(http.Heads[0]));
        Assert.Equal(["Host"], Names(http.Heads[1])); // the cookie did not come back either
    }

    [Theory]
    [InlineData("whisper-svc", "POST", "/transcribe", true)]
    [InlineData("whisper-svc", "POST", "/transcribe?language=en", true)]
    [InlineData("tts-svc", "POST", "/synthesize", true)]
    [InlineData("tts-svc", "GET", "/health", true)]
    [InlineData("tts-svc", "POST", "/transcribe", false)]
    [InlineData("whisper-svc", "POST", "/synthesize", false)]
    [InlineData("whisper-svc", "GET", "/transcribe", false)]
    [InlineData("whisper-svc", "POST", "/health", false)]
    [InlineData("whisper-svc", "DELETE", "/health", false)]
    [InlineData("whisper-svc", "post", "/transcribe", false)]
    [InlineData("whisper-svc", "POST", "/transcribe?language=tr&x=1", false)]
    [InlineData("whisper-svc", "POST", "/transcribe?language=tr\n", false)]
    [InlineData("whisper-svc", "POST", "/transcribe?language=../x", false)]
    [InlineData("whisper-svc", "GET", "/health?x=1", false)]
    [InlineData("whisper-svc", "GET", "/health/../docs", false)]
    [InlineData("whisper-svc", "GET", "//192.0.2.1/health", false)]
    [InlineData("whisper-svc", "GET", "http://192.0.2.1/health", false)]
    [InlineData("whisper-svc", "GET", "@192.0.2.1/health", false)]
    [InlineData("whisper-svc", "GET", "", false)]
    [InlineData("tts-svc", "GET", "/docs", false)]
    [InlineData("wake-svc", "GET", "/health", false)]
    [InlineData("Whisper-svc", "GET", "/health", false)]
    public async Task Only_the_listed_service_method_and_path_reach_the_service(string service, string method, string path, bool allowed)
    {
        await using var http = new FakeHttp(Always(new FakeHttp.Reply(200, null, [])));
        using var f = Forwarder(http.Base);
        var r = await f.SendAsync(new HttpForwardRequest("h-1", service, method, path, null, null, TimeSpan.FromSeconds(10)), CancellationToken.None);
        Assert.Equal(allowed ? null : "not_allowed", r.Error);
        Assert.Equal(allowed ? 1 : 0, http.Heads.Count);
    }

    [Fact]
    public async Task A_redirect_is_handed_back_not_followed()
    {
        await using var other = new FakeHttp(Always(new FakeHttp.Reply(200, null, [])));
        await using var http = new FakeHttp(Always(new FakeHttp.Reply(307, null, [], $"Location: {other.Base}health\r\n")));
        using var f = Forwarder(http.Base);
        Assert.Equal(307, (await f.SendAsync(Get("tts-svc", "/health"), CancellationToken.None)).Status);
        Assert.Empty(other.Heads);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_answer_above_the_limit_is_too_large_with_or_without_a_length(bool chunked)
    {
        await using var http = new FakeHttp(Always(new FakeHttp.Reply(200, "audio/wav", new byte[200_001], Chunked: chunked)));
        using var f = new SpeechForwarder(new Dictionary<string, Uri> { ["tts-svc"] = http.Base }, TimeProvider.System, _log) { BodyLimit = 200_000 };
        var r = await f.SendAsync(Post("tts-svc", "/synthesize"), CancellationToken.None);
        Assert.Equal("too_large", r.Error);
        Assert.Empty(r.Body);
    }

    [Fact]
    public async Task A_timeout_and_a_cancel_both_end_the_local_request()
    {
        await using var http = new FakeHttp(async (_, _, gone) =>
        {
            await Task.Delay(Timeout.Infinite, gone);
            throw new InvalidOperationException();
        });
        var time = new ManualTime();
        using var f = new SpeechForwarder(new Dictionary<string, Uri> { ["whisper-svc"] = http.Base }, time, _log);
        // The time is up only once the request has arrived, however long that takes.
        var late = f.SendAsync(Post("whisper-svc", "/transcribe", timeoutMs: 100), CancellationToken.None);
        await Wait.UntilAsync(() => http.Heads.Count == 1, "first request arrived");
        await time.FireAsync(TimeSpan.FromMilliseconds(100));
        Assert.Equal("timeout", (await late).Error);
        await Wait.UntilAsync(() => http.Gone == 1, "connection closed after the timeout");

        using var cancel = new CancellationTokenSource();
        var running = f.SendAsync(Post("whisper-svc", "/transcribe"), cancel.Token);
        await Wait.UntilAsync(() => http.Heads.Count == 2, "second request arrived");
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
        await Wait.UntilAsync(() => http.Gone == 2, "connection closed after the cancel");
    }

    [Fact]
    public async Task Nothing_listening_is_unreachable()
    {
        Uri uri;
        await using (var http = new FakeHttp(Always(new FakeHttp.Reply(200, null, [])))) uri = http.Base;
        using var f = Forwarder(uri);
        Assert.Equal("unreachable", (await f.SendAsync(Get("whisper-svc", "/health"), CancellationToken.None)).Error);
    }

    [Fact]
    public async Task The_log_has_service_path_status_and_sizes_never_a_body_or_a_refused_path()
    {
        await using var http = new FakeHttp(Always(new FakeHttp.Reply(200, "application/json", "GIZLI-CEVAP"u8.ToArray())));
        using var f = Forwarder(http.Base);
        await f.SendAsync(Post("tts-svc", "/synthesize", "GIZLI-METIN"), CancellationToken.None);
        await f.SendAsync(Post("tts-svc", "/GIZLI-YOL", "GIZLI-METIN"), CancellationToken.None);
        Assert.Contains(_log.Lines, l => l.Contains("tts-svc /synthesize: 200 (11 bytes in, 11 bytes out,"));
        Assert.DoesNotContain(_log.Lines, l => l.Contains("GIZLI") || l.Contains(Convert.ToBase64String("GIZLI"u8)[..6]));
    }

    [Theory]
    [InlineData("http://127.0.0.1:8701", true)]
    [InlineData("http://127.0.0.1:8701/", true)]
    [InlineData("http://[::1]:8701", true)]
    [InlineData("http://localhost:8701", false)]
    [InlineData("https://127.0.0.1:8701", false)]
    [InlineData("http://192.0.2.10:8701", false)]
    [InlineData("http://0.0.0.0:8701", false)]
    [InlineData("http://127.0.0.1:8701/x", false)]
    [InlineData("http://127.0.0.1:8701/?a=b", false)]
    [InlineData("http://a@127.0.0.1:8701", false)]
    [InlineData("127.0.0.1:8701", false)]
    [InlineData("", false)]
    public void Only_a_plain_loopback_IP_is_a_base_address(string text, bool ok)
    {
        Assert.Equal(ok, SpeechForwarder.LoopbackBase(text) is not null);
        if (!ok && Uri.TryCreate(text, UriKind.Absolute, out var uri))
            Assert.Throws<ArgumentException>(() => new SpeechForwarder(new Dictionary<string, Uri> { ["tts-svc"] = uri }, TimeProvider.System, _log));
    }

    [Fact]
    public void Settings_without_speech_use_the_defaults_a_bad_entry_turns_only_its_service_off()
    {
        static AgentSettings Parse(string speech)
        {
            var s = AgentConfigLoader.ParseSettings(Encoding.UTF8.GetBytes("""{"pi":{"host":"192.0.2.10","port":8700}""" + speech + "}"), "agent.json", out var problem);
            Assert.Null(problem);
            return s!;
        }
        var none = Parse("");
        Assert.Null(none.SpeechProblem);
        Assert.Equal(["http://127.0.0.1:8701/", "http://127.0.0.1:8702/"], none.Speech.Values.Select(u => u.AbsoluteUri).Order());

        var moved = Parse(""","speech":{"tts-svc":"http://127.0.0.1:9002","other":"http://192.0.2.1"}""");
        Assert.Null(moved.SpeechProblem);
        Assert.Equal(new Uri("http://127.0.0.1:9002"), moved.Speech["tts-svc"]);
        Assert.Equal(["tts-svc", "whisper-svc"], moved.Speech.Keys.Order());

        var bad = Parse(""","speech":{"tts-svc":"http://192.0.2.77:8702"}""");
        Assert.Equal(["whisper-svc"], bad.Speech.Keys);
        Assert.Contains("speech.tts-svc", bad.SpeechProblem);
        Assert.DoesNotContain("192.0.2.77", bad.SpeechProblem);
        Assert.Empty(Parse(""","speech":false""").Speech);
    }
}

/// <summary>The link's part of docs/13 §5.2 under a manual clock and a scripted socket: frames, bound, cancel, drop, large frames.</summary>
public sealed class AgentLinkHttpTests : IAsyncDisposable
{
    private static readonly TimeSpan Watchdog = TimeSpan.FromSeconds(15);

    private readonly ManualTime _time = new();
    private readonly FakeSocketFactory _sockets;
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly AgentLink _link;
    private Func<HttpForwardRequest, CancellationToken, Task<HttpForwardReply>> _http = (_, _) => Task.FromResult(Ok("tamam"));
    private Task? _run;

    public AgentLinkHttpTests()
    {
        _sockets = new FakeSocketFactory(_time);
        Assert.True(AgentToken.TryCreate(AgentLinkTests.TokenValue, out var token, out _));
        _link = new AgentLink(
            new AgentLinkOptions { Endpoint = new Uri("ws://192.0.2.10:8700/agent"), Token = token!, Version = "0.2.57", Http = (r, ct) => _http(r, ct) },
            _sockets, _time, () => 0.5, _log, _audit);
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null) await _run.WaitAsync(TimeSpan.FromSeconds(30));
    }

    private static HttpForwardReply Ok(string body) => new(200, "application/json", Encoding.UTF8.GetBytes(body));

    private async Task<FakeSocket> ConnectAsync()
    {
        _run = Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count > 0 && !_sockets[0].Sent.IsEmpty, "hello");
        _sockets[0].PushText("""{"type":"agent_welcome","agentProtocol":1,"version":"0.2.61","role":"prod"}""");
        await Wait.UntilAsync(() => _link.Status.Pi == LinkPi.Connected, "connected");
        return _sockets[0];
    }

    private static string Request(string id, string fields = "\"body\":\"c2Vz\"") =>
        $$"""{"type":"http_request","requestId":"{{id}}","service":"whisper-svc","method":"POST","path":"/transcribe?language=tr","contentType":"audio/webm","timeoutMs":60000,{{fields}}}""";

    private static List<JsonElement> Frames(FakeSocket s, string type) =>
        s.Sent.Select(t => JsonDocument.Parse(t).RootElement).Where(e => e.GetProperty("type").GetString() == type).ToList();

    private static async Task<JsonElement> AnswerAsync(FakeSocket s, string id)
    {
        await Wait.UntilAsync(() => Frames(s, "http_response").Any(f => f.GetProperty("requestId").GetString() == id), $"answer to {id}");
        return Frames(s, "http_response").Single(f => f.GetProperty("requestId").GetString() == id);
    }

    [Fact]
    public async Task A_request_reaches_the_forwarder_and_its_answer_the_Core()
    {
        HttpForwardRequest? got = null;
        _http = (r, _) => { got = r; return Task.FromResult(Ok("a+b/ç")); };
        var s = await ConnectAsync();
        s.PushText(Request("h-1"));
        var a = await AnswerAsync(s, "h-1");
        Assert.Equal(200, a.GetProperty("status").GetInt32());
        Assert.Equal("application/json", a.GetProperty("contentType").GetString());
        Assert.Equal("a+b/ç", Encoding.UTF8.GetString(a.GetProperty("body").GetBytesFromBase64()));
        Assert.False(a.TryGetProperty("error", out _));
        Assert.Equal(("whisper-svc", "POST", "/transcribe?language=tr", "audio/webm", "ses", 60.0),
            (got!.Service, got.Method, got.Path, got.ContentType!.ToString(), Encoding.UTF8.GetString(got.Body!), got.Timeout.TotalSeconds));

        _http = (_, _) => Task.FromResult(HttpForwardReply.Fail("not_allowed"));
        s.PushText(Request("h-2"));
        Assert.Equal("""{"type":"http_response","requestId":"h-2","error":"not_allowed"}""", (await AnswerAsync(s, "h-2")).GetRawText());
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.FrameRejected && e.Message.Contains("h-2"));
    }

    [Theory]
    [InlineData("\"body\":\"%%\"", "not_allowed")]
    [InlineData("\"body\":5", "not_allowed")]
    [InlineData("\"timeoutMs\":0", "not_allowed")]
    [InlineData("\"timeoutMs\":\"1\"", "not_allowed")]
    [InlineData("\"contentType\":\"a\\r\\nX: y\"", "not_allowed")]
    [InlineData("\"path\":7", "not_allowed")]
    [InlineData("\"service\":null", "not_allowed")]
    public async Task A_malformed_request_is_refused_and_the_channel_stays(string field, string error)
    {
        _http = (_, _) => throw new InvalidOperationException("must not run");
        var s = await ConnectAsync();
        s.PushText(Request("h-1", field)); // a repeated name: the last one counts
        Assert.Equal(error, (await AnswerAsync(s, "h-1")).GetProperty("error").GetString());
        s.PushText(Request("../x"));
        s.PushText("""{"type":"http_request"}""");
        s.PushText("""{"type":"http_cancel"}""");
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => Frames(s, "pong").Count == 1, "pong");
        Assert.Single(Frames(s, "http_response"));
        Assert.False(s.Aborted);
    }

    [Fact]
    public void A_body_above_25_MB_is_too_large()
    {
        var body = Convert.ToBase64String(new byte[SpeechForwarder.MaxBodyBytes + 1]);
        var r = Assert.IsType<AgentInbound.HttpRejected>(AgentFrames.Parse(Request("h-1", $"\"body\":\"{body}\"")));
        Assert.Equal(("h-1", "too_large"), (r.RequestId, r.Code));
    }

    [Fact]
    public async Task The_number_of_running_requests_is_bounded_and_cancel_frees_a_place_without_an_answer()
    {
        var cancelled = 0;
        _http = async (_, ct) =>
        {
            try { await Task.Delay(Timeout.Infinite, ct); }
            finally { Interlocked.Increment(ref cancelled); }
            throw new InvalidOperationException();
        };
        var s = await ConnectAsync();
        for (var i = 1; i <= AgentLink.MaxHttpRequests; i++) s.PushText(Request($"h-{i}"));
        s.PushText(Request("h-more"));
        Assert.Equal("busy", (await AnswerAsync(s, "h-more")).GetProperty("error").GetString());

        s.PushText("""{"type":"http_cancel","requestId":"h-3"}""");
        await Wait.UntilAsync(() => Volatile.Read(ref cancelled) == 1, "h-3 cancelled");
        await Task.Delay(50); // real time: its place is given back just after
        s.PushText(Request("h-next"));
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => Frames(s, "pong").Count == 1, "pong while requests run");
        Assert.Single(Frames(s, "http_response"));

        s.PushClose(1006);
        await Wait.UntilAsync(() => Volatile.Read(ref cancelled) == AgentLink.MaxHttpRequests + 1, "every request ended with the channel");
    }

    [Fact]
    public async Task A_request_before_the_welcome_is_dropped()
    {
        _run = Task.Run(() => _link.RunAsync(_stop.Token));
        await Wait.UntilAsync(() => _sockets.Count > 0 && !_sockets[0].Sent.IsEmpty, "hello");
        _sockets[0].PushText(Request("h-1"));
        await Wait.UntilAsync(() => _log.Lines.Any(l => l.Contains("http_request before agent_welcome")), "dropped");
    }

    [Fact]
    public async Task A_large_frame_still_arriving_holds_the_watchdog_off_a_stalled_one_does_not()
    {
        var s = await ConnectAsync();
        s.MessageBytes = 5_000_000;
        await _time.FireAsync(Watchdog);
        await _time.WaitArmedAsync(Watchdog); // armed again
        s.MessageBytes = 9_000_000;
        await _time.FireAsync(Watchdog);
        await _time.WaitArmedAsync(Watchdog);
        Assert.False(s.Aborted);
        s.MessageBytes += 1_000; // a trickle is not progress
        await _time.FireAsync(Watchdog);
        await Wait.UntilAsync(() => s.Aborted, "aborted");
    }

    [Fact]
    public async Task A_pong_waits_behind_a_large_answer_without_dropping_the_session_and_ahead_of_the_next_answer()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _http = (_, _) => Task.FromResult(new HttpForwardReply(200, "audio/wav", new byte[15 * 1024 * 1024])); // 20 MB in base64: 20 s more
        var s = await ConnectAsync();
        var sending = 0;
        s.HoldSend = text => text.Contains("http_response") && Interlocked.Increment(ref sending) == 1 ? release.Task : null;
        s.PushText(Request("h-1"));
        await Wait.UntilAsync(() => Volatile.Read(ref sending) == 1, "first answer on its way");
        s.PushText(Request("h-2"));
        await Task.Delay(300); // real time: the second answer is built and waits
        s.PushText("""{"type":"ping","n":1}""");
        await Wait.UntilAsync(() => _time.Armed().Count(t => t > TimeSpan.FromSeconds(24) && t < TimeSpan.FromSeconds(26)) == 2, "the pong waits with the same allowance");
        _time.Advance(TimeSpan.FromSeconds(14)); // well past the 5 s of an ordinary send
        await Task.Delay(50);
        Assert.False(s.Aborted);
        release.SetResult();
        await AnswerAsync(s, "h-2");
        Assert.Equal(["http_response", "pong", "http_response"],
            s.Sent.Select(t => JsonDocument.Parse(t).RootElement.GetProperty("type").GetString()).Where(t => t is "http_response" or "pong"));
        Assert.False(s.Aborted);
    }
}
