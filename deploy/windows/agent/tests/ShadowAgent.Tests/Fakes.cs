using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Threading.Channels;
using Microsoft.Extensions.Logging;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// A clock that moves only on <see cref="Advance"/>. Every timer remembers the duration it was
/// armed with, so a test can wait until the code under test is really waiting for, say, the
/// 15 s watchdog before moving time (no race between the test thread and the link).
/// </summary>
internal sealed class ManualTime : TimeProvider
{
    private readonly object _gate = new();
    private readonly List<ManualTimer> _timers = [];
    private DateTimeOffset _now = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private TimeSpan _wallShift;

    /// <summary>The wall clock: monotonic time plus every <see cref="ShiftWallClock"/>.</summary>
    public override DateTimeOffset GetUtcNow()
    {
        lock (_gate) return _now + _wallShift;
    }

    public override long TimestampFrequency => TimeSpan.TicksPerSecond;

    /// <summary>Monotonic: moved only by <see cref="Advance"/>, never by <see cref="ShiftWallClock"/>.</summary>
    public override long GetTimestamp()
    {
        lock (_gate) return _now.UtcTicks;
    }

    /// <summary>Moves the wall clock only (an NTP correction or the user setting the time); timers and timestamps keep going.</summary>
    public void ShiftWallClock(TimeSpan by)
    {
        lock (_gate) _wallShift += by;
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        var t = new ManualTimer(this, callback, state);
        lock (_gate) _timers.Add(t);
        t.Change(dueTime, period);
        return t;
    }

    /// <summary>Durations of the timers that are armed now.</summary>
    public List<TimeSpan> Armed()
    {
        lock (_gate) return _timers.Where(t => t.Due is not null).Select(t => t.Duration).ToList();
    }

    /// <summary>Waits (real time, up to 30 s) until a timer of exactly <paramref name="duration"/> is armed.</summary>
    public async Task WaitArmedAsync(TimeSpan duration)
    {
        var end = DateTime.UtcNow.AddSeconds(30);
        while (!Armed().Contains(duration))
        {
            if (DateTime.UtcNow > end) throw new TimeoutException($"no timer of {duration} armed; armed: {string.Join(", ", Armed())}");
            await Task.Delay(2);
        }
    }

    /// <summary>Waits for a timer of <paramref name="duration"/>, then moves time by it (firing it).</summary>
    public async Task FireAsync(TimeSpan duration)
    {
        await WaitArmedAsync(duration);
        Advance(duration);
    }

    public void Advance(TimeSpan by)
    {
        List<ManualTimer> due;
        lock (_gate)
        {
            _now += by;
            due = _timers.Where(t => t.Due is { } d && d <= _now).OrderBy(t => t.Due).ToList();
            foreach (var t in due) t.Fired(_now);
        }
        foreach (var t in due) t.Invoke();
    }

    internal sealed class ManualTimer(ManualTime owner, TimerCallback callback, object? state) : ITimer
    {
        public DateTimeOffset? Due { get; private set; }
        public TimeSpan Duration { get; private set; }
        private TimeSpan _period = Timeout.InfiniteTimeSpan;

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            lock (owner._gate)
            {
                _period = period;
                Duration = dueTime;
                Due = dueTime == Timeout.InfiniteTimeSpan ? null : owner._now + dueTime;
            }
            return true;
        }

        internal void Fired(DateTimeOffset now) =>
            Due = _period == Timeout.InfiniteTimeSpan || _period == TimeSpan.Zero ? null : now + _period;

        internal void Invoke() => callback(state);

        public void Dispose()
        {
            lock (owner._gate)
            {
                Due = null;
                owner._timers.Remove(this);
            }
        }

        public ValueTask DisposeAsync()
        {
            Dispose();
            return ValueTask.CompletedTask;
        }
    }
}

/// <summary>A scripted WebSocket: the test feeds inbound frames and reads what the link sent.</summary>
internal sealed class FakeSocket : IAgentSocket
{
    private readonly Channel<AgentReceive> _inbound = Channel.CreateUnbounded<AgentReceive>();
    private readonly CancellationTokenSource _abort = new();

    /// <summary>Thrown from ConnectAsync when set.</summary>
    public Exception? ConnectError { get; init; }
    /// <summary>Echo our close frame back as the peer's close (what a well-behaved server does).</summary>
    public bool EchoClose { get; init; } = true;

    public Uri? ConnectedTo { get; private set; }
    public DateTimeOffset ConnectedAt { get; private set; }
    public ConcurrentQueue<string> Sent { get; } = new();
    public ConcurrentQueue<(int Code, string Reason)> Closes { get; } = new();
    public bool Aborted => _abort.IsCancellationRequested;
    public bool Disposed { get; private set; }
    public TimeProvider? Time { get; set; }
    /// <summary>Bytes of a frame that is still arriving (<see cref="IAgentSocket.MessageBytes"/>).</summary>
    public long MessageBytes { get; set; }

    public Task ConnectAsync(Uri uri, CancellationToken ct)
    {
        ConnectedTo = uri;
        ConnectedAt = Time?.GetUtcNow() ?? default;
        if (ConnectError is not null) throw ConnectError;
        return Task.CompletedTask;
    }

    /// <summary>When set, the first send waits for this task before it counts as sent (a hello that is slow to go out).</summary>
    public Task? HoldFirstSend { get; set; }
    private int _sends;

    /// <summary>Called with every frame once it counts as sent (a scripted Core answering, e.g. the mirror).</summary>
    public Action<FakeSocket, string>? OnSent { get; set; }

    public Task SendTextAsync(string text, CancellationToken ct)
    {
        if (Aborted) throw new WebSocketException("aborted");
        if (HoldSend?.Invoke(text) is { } slow) return SendSlowlyAsync(slow, text, ct);
        if (HoldFirstSend is { } hold && Interlocked.Increment(ref _sends) == 1)
            return HoldThenRecordAsync(hold, text);
        Sent.Enqueue(text);
        OnSent?.Invoke(this, text);
        return Task.CompletedTask;
    }

    /// <summary>A task to wait for before the given frame counts as sent (a body on a slow link); null: sent at once.</summary>
    public Func<string, Task?>? HoldSend { get; set; }

    private async Task SendSlowlyAsync(Task slow, string text, CancellationToken ct)
    {
        await slow.WaitAsync(ct).ConfigureAwait(false);
        Sent.Enqueue(text);
    }

    private async Task HoldThenRecordAsync(Task hold, string text)
    {
        await hold.ConfigureAwait(false);
        Sent.Enqueue(text);
        OnSent?.Invoke(this, text);
    }

    /// <summary>
    /// When set and nothing is queued, every receive completes at once with this text frame: a
    /// peer that always has a frame ready (the receive task is already complete each round).
    /// </summary>
    public volatile string? Flood;

    public Task<AgentReceive> ReceiveAsync(CancellationToken ct)
    {
        if (Flood is { } text && !Aborted && !_inbound.Reader.TryPeek(out _))
            return Task.FromResult(new AgentReceive(AgentReceiveKind.Text, text));
        return ReceiveQueuedAsync(ct);
    }

    private async Task<AgentReceive> ReceiveQueuedAsync(CancellationToken ct)
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, _abort.Token);
            return await _inbound.Reader.ReadAsync(linked.Token);
        }
        catch (OperationCanceledException)
        {
            throw new WebSocketException("aborted");
        }
    }

    public Task CloseOutputAsync(int code, string reason, CancellationToken ct)
    {
        Closes.Enqueue((code, reason));
        if (EchoClose) Push(new AgentReceive(AgentReceiveKind.Closed, CloseCode: code, CloseReason: reason));
        return Task.CompletedTask;
    }

    public void Abort() => _abort.Cancel();

    public void Dispose() => Disposed = true;

    public void Push(AgentReceive r) => _inbound.Writer.TryWrite(r);

    public void PushText(string json) => Push(new AgentReceive(AgentReceiveKind.Text, json));

    public void PushClose(int code, string reason = "") => Push(new AgentReceive(AgentReceiveKind.Closed, CloseCode: code, CloseReason: reason));
}

internal sealed class FakeSocketFactory(TimeProvider time) : IAgentSocketFactory
{
    private readonly ConcurrentQueue<FakeSocket> _scripted = new();
    public List<FakeSocket> Created { get; } = [];

    /// <summary>Applied to every socket handed out (before it connects).</summary>
    public Action<FakeSocket>? Configure { get; set; }

    /// <summary>The next sockets to hand out; once empty, plain connectable sockets.</summary>
    public void Enqueue(params FakeSocket[] sockets)
    {
        foreach (var s in sockets) _scripted.Enqueue(s);
    }

    public IAgentSocket Create()
    {
        var s = _scripted.TryDequeue(out var next) ? next : new FakeSocket();
        s.Time = time;
        Configure?.Invoke(s);
        lock (Created) Created.Add(s);
        return s;
    }

    public int Count
    {
        get { lock (Created) return Created.Count; }
    }

    public FakeSocket this[int i]
    {
        get { lock (Created) return Created[i]; }
    }
}

/// <summary>Collects every log line, with exception text, so tests can search them.</summary>
internal sealed class ListLogger : ILogger, ILoggerFactory, ILoggerProvider
{
    private readonly ConcurrentQueue<string> _lines = new();
    public IReadOnlyList<string> Lines => _lines.ToArray();

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
        _lines.Enqueue($"{logLevel}: {formatter(state, exception)}{(exception is null ? "" : " " + exception)}");

    public ILogger CreateLogger(string categoryName) => this;
    public void AddProvider(ILoggerProvider provider) { }
    public void Dispose() { }
}

internal sealed class ListAudit : IAuditLog
{
    private readonly ConcurrentQueue<(AuditEvent Kind, string Message)> _entries = new();
    public IReadOnlyList<(AuditEvent Kind, string Message)> Entries => _entries.ToArray();
    public void Write(AuditEvent kind, string message) => _entries.Enqueue((kind, message));
}

internal static class Wait
{
    public static async Task UntilAsync(Func<bool> condition, string what, int timeoutMs = 30_000)
    {
        var end = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition())
        {
            if (DateTime.UtcNow > end) throw new TimeoutException($"timed out waiting for: {what}");
            await Task.Delay(2);
        }
    }
}
