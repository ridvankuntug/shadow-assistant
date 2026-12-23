using System.Net.WebSockets;
using System.Text;

namespace ShadowAgent;

public enum AgentReceiveKind
{
    /// <summary>One complete text message in <see cref="AgentReceive.Text"/>.</summary>
    Text,
    /// <summary>A binary message: a protocol error on this channel (docs/13 §1.1).</summary>
    Binary,
    /// <summary>A message above <see cref="AgentFrames.MaxFrameBytes"/>; the rest was not read.</summary>
    TooLarge,
    /// <summary>The peer's close frame; <see cref="AgentReceive.CloseCode"/> holds its code.</summary>
    Closed,
}

public readonly record struct AgentReceive(AgentReceiveKind Kind, string? Text = null, int? CloseCode = null, string? CloseReason = null);

/// <summary>Raised by <see cref="IAgentSocket.ConnectAsync"/> when the server refused the upgrade with an HTTP status.</summary>
public sealed class AgentConnectRefusedException(int statusCode)
    : Exception($"the server answered HTTP {statusCode} instead of a WebSocket upgrade")
{
    public int StatusCode { get; } = statusCode;
}

/// <summary>
/// The one WebSocket the link uses; an interface so the connection logic can be tested with a
/// scripted fake. One receive and one send may run at the same time, as with ClientWebSocket.
/// </summary>
public interface IAgentSocket : IDisposable
{
    Task ConnectAsync(Uri uri, CancellationToken ct);
    Task SendTextAsync(string text, CancellationToken ct);
    Task<AgentReceive> ReceiveAsync(CancellationToken ct);
    /// <summary>
    /// Bytes read so far of the message the current (or last) <see cref="ReceiveAsync"/> is
    /// about. Read from another thread: it tells a large frame still arriving from a dead peer.
    /// </summary>
    long MessageBytes { get; }
    /// <summary>Sends our close frame; the peer's close arrives through <see cref="ReceiveAsync"/>.</summary>
    Task CloseOutputAsync(int code, string reason, CancellationToken ct);
    /// <summary>Ends the connection at once; a pending receive completes with an exception.</summary>
    void Abort();
}

public interface IAgentSocketFactory
{
    IAgentSocket Create();
}

/// <summary><see cref="ClientWebSocket"/> behind <see cref="IAgentSocket"/>.</summary>
public sealed class ClientAgentSocket : IAgentSocket
{
    private readonly ClientWebSocket _ws = new();
    private readonly byte[] _buffer = new byte[16 * 1024];
    private long _messageBytes;

    public long MessageBytes => Interlocked.Read(ref _messageBytes);

    public ClientAgentSocket()
    {
        // Liveness is the application ping of docs/13 §1.4; no protocol-level keep-alive on top.
        _ws.Options.KeepAliveInterval = TimeSpan.Zero;
        _ws.Options.CollectHttpResponseDetails = true;
        // No proxy: the Pi is on the LAN (§1.1) and a proxy would change the source address.
        _ws.Options.Proxy = null;
    }

    public async Task ConnectAsync(Uri uri, CancellationToken ct)
    {
        try
        {
            await _ws.ConnectAsync(uri, ct).ConfigureAwait(false);
        }
        catch (WebSocketException) when (_ws.HttpStatusCode != 0 && (int)_ws.HttpStatusCode != 101)
        {
            throw new AgentConnectRefusedException((int)_ws.HttpStatusCode);
        }
    }

    public Task SendTextAsync(string text, CancellationToken ct) =>
        _ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, endOfMessage: true, ct);

    public async Task<AgentReceive> ReceiveAsync(CancellationToken ct)
    {
        Interlocked.Exchange(ref _messageBytes, 0);
        using var message = new MemoryStream();
        while (true)
        {
            var r = await _ws.ReceiveAsync(_buffer, ct).ConfigureAwait(false);
            if (r.MessageType == WebSocketMessageType.Close)
                return new AgentReceive(AgentReceiveKind.Closed, CloseCode: (int?)r.CloseStatus ?? 1005, CloseReason: r.CloseStatusDescription);
            if (message.Length + r.Count > AgentFrames.MaxFrameBytes) return new AgentReceive(AgentReceiveKind.TooLarge);
            message.Write(_buffer, 0, r.Count);
            Interlocked.Add(ref _messageBytes, r.Count);
            if (!r.EndOfMessage) continue;
            return r.MessageType == WebSocketMessageType.Binary
                ? new AgentReceive(AgentReceiveKind.Binary)
                : new AgentReceive(AgentReceiveKind.Text, Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length));
        }
    }

    public Task CloseOutputAsync(int code, string reason, CancellationToken ct) =>
        _ws.State is WebSocketState.Open or WebSocketState.CloseReceived
            ? _ws.CloseOutputAsync((WebSocketCloseStatus)code, reason, ct)
            : Task.CompletedTask;

    public void Abort() => _ws.Abort();

    public void Dispose() => _ws.Dispose();
}

public sealed class ClientAgentSocketFactory : IAgentSocketFactory
{
    public IAgentSocket Create() => new ClientAgentSocket();
}
