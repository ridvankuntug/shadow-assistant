using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>
/// Remembers every <c>requestId</c> for <see cref="Keep"/> (docs/13 §1.7 "Duplicates"): a repeat
/// gets the first answer (or waits for it while the first is still running) and runs nothing.
/// </summary>
/// <remarks>
/// At most <see cref="Capacity"/> ids are kept; past that the oldest is forgotten early. The
/// Core never resends (no queue), so this is defence in depth and the bound only keeps a
/// misbehaving peer from growing memory without limit.
/// </remarks>
public sealed class RequestMemory(TimeProvider time, int capacity = RequestMemory.DefaultCapacity)
{
    public const int DefaultCapacity = 4096;
    public static readonly TimeSpan Keep = TimeSpan.FromMinutes(10);

    private readonly object _gate = new();
    private readonly Dictionary<string, Task<PcReply>> _replies = new(StringComparer.Ordinal);
    private readonly Queue<(string Id, DateTimeOffset At)> _order = new();

    public int Capacity { get; } = capacity > 0 ? capacity : throw new ArgumentOutOfRangeException(nameof(capacity));

    /// <summary>
    /// The answer for <paramref name="requestId"/>: <paramref name="run"/>'s on the first call,
    /// the same one on every repeat within <see cref="Keep"/> (<paramref name="repeat"/> true,
    /// <paramref name="run"/> not called). <paramref name="run"/> must not throw; an exception
    /// still becomes a <c>failed</c> answer.
    /// </summary>
    public Task<PcReply> Run(string requestId, Func<Task<PcReply>> run, out bool repeat)
    {
        TaskCompletionSource<PcReply> first;
        lock (_gate)
        {
            var now = time.GetUtcNow();
            while (_order.TryPeek(out var oldest) && now - oldest.At >= Keep) Forget();
            if (_replies.TryGetValue(requestId, out var known))
            {
                repeat = true;
                return known;
            }
            while (_order.Count >= Capacity) Forget();
            first = new TaskCompletionSource<PcReply>(TaskCreationOptions.RunContinuationsAsynchronously);
            _replies[requestId] = first.Task;
            _order.Enqueue((requestId, now));
        }
        repeat = false;
        _ = CompleteAsync(requestId, run, first);
        return first.Task;
    }

    private void Forget()
    {
        var (id, _) = _order.Dequeue();
        _replies.Remove(id);
    }

    private static async Task CompleteAsync(string requestId, Func<Task<PcReply>> run, TaskCompletionSource<PcReply> first)
    {
        try
        {
            first.TrySetResult(await run().ConfigureAwait(false));
        }
        catch (Exception)
        {
            first.TrySetResult(PcReply.Fail(requestId, PcCodes.Failed));
        }
    }
}

/// <summary>
/// Executes a <c>pc_request</c> from the Core by its action (docs/13 §1.7): power in the service,
/// <c>pc_lock</c> and every desktop action through the tray, nothing queued.
/// </summary>
/// <remarks>
/// <list type="table">
/// <item><term>power</term><description><see cref="PowerController"/>: <c>done</c>, or <c>rejected</c> within 60 s of the last one; runs without a tray.</description></item>
/// <item><term><c>pc_lock</c></term><description>the tray; without one <c>already_locked</c> with <c>ok:true</c> (M5: no session = already locked, the wanted state holds).</description></item>
/// <item><term>other</term><description>the tray; without one <c>no_session</c> at once.</description></item>
/// </list>
/// Every request goes through <see cref="RequestMemory"/> first, including refused ones. The
/// log line names the requestId, op, action and code only, never <c>target</c> or
/// <c>params</c> (search texts, titles: docs/13 §8.6).
/// </remarks>
public sealed class CommandRouter(TrayHub tray, PowerController power, RequestMemory memory, ILogger log, IAuditLog audit)
{
    /// <summary>Answers one <see cref="AgentInbound.PcRequest"/> or <see cref="AgentInbound.PcRejected"/>.</summary>
    public async Task<PcReply> HandleAsync(AgentInbound frame, CancellationToken ct)
    {
        var (requestId, run) = frame switch
        {
            AgentInbound.PcRequest r => (r.Command.RequestId, (Func<Task<PcReply>>)(() => ExecuteAsync(r.Command, ct))),
            AgentInbound.PcRejected r => (r.RequestId, () => Task.FromResult(Refuse(r))),
            _ => throw new ArgumentException("not a pc_request", nameof(frame)),
        };
        var reply = await memory.Run(requestId, run, out var repeat).ConfigureAwait(false);
        if (repeat) log.LogWarning("pc_request {RequestId} repeated; the first answer ({Code}) is sent again, nothing runs", requestId, reply.Code);
        return reply;
    }

    private PcReply Refuse(AgentInbound.PcRejected r)
    {
        log.LogWarning("pc_request {RequestId} rejected: {Reason}", r.RequestId, r.Reason);
        audit.Write(AuditEvent.FrameRejected, $"pc_request rejected (requestId {r.RequestId}): {r.Reason}.");
        return PcReply.Fail(r.RequestId, PcCodes.Rejected);
    }

    private async Task<PcReply> ExecuteAsync(PcCommand command, CancellationToken ct)
    {
        PcReply reply;
        switch (command.Kind)
        {
            case PcActionKind.Power:
                reply = power.Request(command);
                break;
            case PcActionKind.Lock:
                reply = await tray.ForwardAsync(command, ct).ConfigureAwait(false)
                    ?? new PcReply(command.RequestId, true, PcCodes.AlreadyLocked);
                break;
            default:
                reply = await tray.ForwardAsync(command, ct).ConfigureAwait(false)
                    ?? PcReply.Fail(command.RequestId, PcCodes.NoSession);
                break;
        }
        log.LogInformation("pc_request {RequestId} {Op} {Action} -> {Code}", command.RequestId, command.Op, command.Action ?? "-", reply.Code);
        return reply;
    }
}
