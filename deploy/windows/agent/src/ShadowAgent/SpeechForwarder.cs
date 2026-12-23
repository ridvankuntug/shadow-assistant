using System.Net;
using System.Net.Http.Headers;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>One <c>http_request</c> of the Core (docs/13 §5.2), checked for form only.</summary>
public sealed record HttpForwardRequest(string RequestId, string Service, string Method, string Path, MediaTypeHeaderValue? ContentType, byte[]? Body, TimeSpan Timeout);

/// <summary>What goes into <c>http_response</c>: an answer of the local service, or <see cref="Error"/> alone.</summary>
public sealed record HttpForwardReply(int Status, string? ContentType, byte[] Body, string? Error = null)
{
    public static HttpForwardReply Fail(string error) => new(0, null, [], error);
}

/// <summary><c>http_response.error</c> (the Core's AGENT_HTTP_ERRORS).</summary>
public static class HttpForwardErrors
{
    public const string Unreachable = "unreachable";
    public const string Timeout = "timeout";
    public const string NotAllowed = "not_allowed";
    public const string TooLarge = "too_large";
    public const string Busy = "busy";
}

/// <summary>
/// The restricted HTTP forwarder of docs/13 §5.2 (T15.2): the Core on the Pi reaches whisper-svc and
/// tts-svc, which listen on this PC's loopback only, through the agent channel.
/// </summary>
/// <remarks>
/// This list decides, never the Pi (§8.5): service name -> base address from this PC's own
/// configuration, and per service the exact (method, path) pairs. Only Content-Type passes in
/// either direction; no redirects, no proxy, no cookies. Bodies are audio and spoken text: they are
/// held in memory for the request only and never logged. The log has service, path, status, byte
/// counts and duration; a refused request is logged without its path, which is not ours.
/// </remarks>
public sealed partial class SpeechForwarder : IDisposable
{
    /// <summary>Largest request and response body (the Core's MAX_AGENT_HTTP_BODY_BYTES, whisper-svc's own upload limit).</summary>
    public const int MaxBodyBytes = 25 * 1024 * 1024;
    /// <summary>Upper bound for the Core's <c>timeoutMs</c>.</summary>
    public static readonly TimeSpan MaxTimeout = TimeSpan.FromSeconds(120);
    internal const int MaxContentTypeChars = 128;

    /// <summary>Where the services listen unless agent.json says otherwise (services/*/README.md).</summary>
    public static readonly IReadOnlyDictionary<string, Uri> DefaultBases = new Dictionary<string, Uri>(StringComparer.Ordinal)
    {
        ["whisper-svc"] = new("http://127.0.0.1:8701"),
        ["tts-svc"] = new("http://127.0.0.1:8702"),
    };

    private readonly IReadOnlyDictionary<string, Uri> _bases;
    private readonly TimeProvider _time;
    private readonly ILogger _log;
    private readonly HttpClient _http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        UseCookies = false,
        AutomaticDecompression = DecompressionMethods.None,
        // No trace headers: only Content-Type passes.
        ActivityHeadersPropagator = null,
        // Below the services' keep-alive (uvicorn: 5 s), so a request never meets a connection they are closing.
        PooledConnectionIdleTimeout = TimeSpan.FromSeconds(2),
    })
    {
        Timeout = System.Threading.Timeout.InfiniteTimeSpan, // per request, below
    };

    public SpeechForwarder(IReadOnlyDictionary<string, Uri> bases, TimeProvider time, ILogger log)
    {
        ArgumentNullException.ThrowIfNull(bases);
        foreach (var uri in bases.Values)
            if (LoopbackBase(uri.OriginalString) is null) throw new ArgumentException("a speech service base address is not loopback", nameof(bases));
        _bases = bases;
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    /// <summary><see cref="MaxBodyBytes"/>; only tests lower it.</summary>
    internal int BodyLimit { get; init; } = MaxBodyBytes;

    /// <summary>At least one service has an address (the <c>voice</c> capability).</summary>
    public bool Enabled => _bases.Count > 0;

    public void Dispose() => _http.Dispose();

    /// <summary>
    /// <c>http://&lt;loopback-ip&gt;[:port]</c> without path, query or user info; null for anything else.
    /// An IP literal only: a name such as <c>localhost</c> could be pointed elsewhere.
    /// </summary>
    public static Uri? LoopbackBase(string text) =>
        Uri.TryCreate(text, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttp &&
        IPAddress.TryParse(uri.Host, out var ip) && IPAddress.IsLoopback(ip) &&
        uri.PathAndQuery == "/" && uri.Fragment == "" && uri.UserInfo == ""
            ? uri
            : null;

    /// <summary>The permitted (method, path) pairs: exactly what core/src/speech.ts and the health checks ask.</summary>
    internal static bool Allowed(string service, string method, string path) => (service, method) switch
    {
        ("whisper-svc", "POST") => TranscribePath().IsMatch(path),
        ("tts-svc", "POST") => path == "/synthesize",
        ("whisper-svc" or "tts-svc", "GET") => path == "/health",
        _ => false,
    };

    /// <summary>Runs one request. Throws only when <paramref name="cancel"/> ended it (nobody waits for the answer then).</summary>
    public async Task<HttpForwardReply> SendAsync(HttpForwardRequest request, CancellationToken cancel)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (!_bases.TryGetValue(request.Service, out var address) || !Allowed(request.Service, request.Method, request.Path) ||
            (request.Method == "GET" && request.Body is not null))
        {
            _log.LogWarning("http_request {RequestId} refused: not on the allow-list", request.RequestId);
            return HttpForwardReply.Fail(HttpForwardErrors.NotAllowed);
        }
        var started = _time.GetTimestamp();
        var sent = request.Body?.Length ?? 0;
        using var timeout = new CancellationTokenSource(request.Timeout < MaxTimeout ? request.Timeout : MaxTimeout, _time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, timeout.Token);
        HttpForwardReply reply;
        try
        {
            reply = await ForwardAsync(address, request, linked.Token).ConfigureAwait(false);
        }
        catch (Exception) when (cancel.IsCancellationRequested)
        {
            _log.LogInformation("{Service} {Path}: cancelled ({Sent} bytes in, {Ms:0} ms)",
                request.Service, request.Path, sent, _time.GetElapsedTime(started).TotalMilliseconds);
            throw new OperationCanceledException(cancel);
        }
        catch (Exception) when (timeout.IsCancellationRequested)
        {
            reply = HttpForwardReply.Fail(HttpForwardErrors.Timeout);
        }
        catch (Exception e) when (e is HttpRequestException or IOException)
        {
            reply = HttpForwardReply.Fail(HttpForwardErrors.Unreachable);
        }
        // Health checks come every 30 s; a good one is not worth a line.
        var level = request.Path == "/health" && reply.Error is null ? LogLevel.Debug : LogLevel.Information;
        _log.Log(level, "{Service} {Path}: {Result} ({Sent} bytes in, {Received} bytes out, {Ms:0} ms)",
            request.Service, request.Path, reply.Error ?? reply.Status.ToString(System.Globalization.CultureInfo.InvariantCulture),
            sent, reply.Body.Length, _time.GetElapsedTime(started).TotalMilliseconds);
        return reply;
    }

    private async Task<HttpForwardReply> ForwardAsync(Uri address, HttpForwardRequest request, CancellationToken ct)
    {
        using var message = new HttpRequestMessage(new HttpMethod(request.Method), new Uri(address, request.Path));
        if (request.Method != "GET")
        {
            // Written in parts, not as one send: on a development PC the loopback stalled on sends of 1-2 MB.
            message.Content = new StreamContent(new MemoryStream(request.Body ?? []), 64 * 1024);
            message.Content.Headers.ContentType = request.ContentType;
        }
        using var response = await _http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.Content.Headers.ContentLength > BodyLimit) return HttpForwardReply.Fail(HttpForwardErrors.TooLarge);
        using var body = new MemoryStream();
        await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        var buffer = new byte[64 * 1024];
        int n;
        while ((n = await stream.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
        {
            if (body.Length + n > BodyLimit) return HttpForwardReply.Fail(HttpForwardErrors.TooLarge);
            body.Write(buffer, 0, n);
        }
        // A Content-Type the frame would not carry is left out; the Core then takes its default.
        var contentType = response.Content.Headers.ContentType?.ToString();
        return new HttpForwardReply((int)response.StatusCode, contentType is { Length: <= MaxContentTypeChars } ? contentType : null, body.ToArray());
    }

    /// <summary>whisper-svc takes the language as the only query parameter; \z, since $ would let a newline follow.</summary>
    [GeneratedRegex(@"\A/transcribe(\?language=[A-Za-z]{1,8})?\z", RegexOptions.CultureInvariant)]
    private static partial Regex TranscribePath();
}
