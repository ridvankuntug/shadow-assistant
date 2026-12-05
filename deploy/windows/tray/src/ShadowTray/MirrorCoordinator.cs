using System.Threading.Channels;
using Shadow.Pipe;

namespace ShadowTray;

/// <summary>
/// Connects <see cref="MirrorWriter"/> to the service pipe (docs/13 §7.4; T16.3): takes the
/// mirror messages <see cref="AgentPipe"/> raises, runs them one at a time and in order on a
/// worker (the pipe's read loop must not wait on disk work), and sends each answer on the
/// connection the request came on.
/// </summary>
/// <remarks>
/// <para>
/// Order: the read loop puts messages into a small bounded queue and blocks while it is full;
/// that is the back-pressure for a fast stream of chunks (the service sends the next chunk only
/// once its pipe write completed). Connection changes go through the same queue, so the
/// unfinished file is discarded after the last chunk of the old connection and before the first
/// message of the new one.
/// </para>
/// <para>
/// A root that is off or cannot be read has no "unavailable" answer in the pipe contract
/// (docs/13 §3.2). The coordinator then sends a <c>mirror_scan</c> the service's schema refuses
/// (<see cref="UnreadableScan"/>): the service skips that root for the round, writes nothing
/// and deletes nothing. An empty list is never sent for it (it would make every file look
/// missing). See the T16.3 report: the contract should get an explicit answer for this.
/// </para>
/// </remarks>
public sealed class MirrorCoordinator : IAsyncDisposable
{
    private abstract record Item;
    private sealed record Message(PipeMessage Body, long Connection) : Item;
    private sealed record Detach : Item;

    private readonly MirrorWriter _writer;
    private readonly Func<PipeMessage, long, Task<bool>> _send;
    private readonly Action<string> _log;
    private readonly Channel<Item> _queue;
    private readonly Task _worker;
    private long? _connection;

    /// <param name="send">Sends a tray message on the given connection (<see cref="AgentPipe.SendAsync"/>); false when it was not written.</param>
    /// <param name="queueCapacity">Messages the read loop may run ahead of the writer.</param>
    public MirrorCoordinator(MirrorWriter writer, Func<PipeMessage, long, Task<bool>> send, Action<string> log, int queueCapacity = 8)
    {
        _writer = writer ?? throw new ArgumentNullException(nameof(writer));
        _send = send ?? throw new ArgumentNullException(nameof(send));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        ArgumentOutOfRangeException.ThrowIfLessThan(queueCapacity, 1);
        _queue = Channel.CreateBounded<Item>(new BoundedChannelOptions(queueCapacity)
        {
            SingleReader = true,
            FullMode = BoundedChannelFullMode.Wait,
        });
        _worker = Task.Run(RunAsync);
    }

    /// <summary>Hooks a coordinator to <paramref name="pipe"/>'s events (received messages, attach, pipe down).</summary>
    public static MirrorCoordinator Connect(AgentPipe pipe, MirrorWriter writer, Action<string> log)
    {
        ArgumentNullException.ThrowIfNull(pipe);
        var c = new MirrorCoordinator(writer, (m, conn) => pipe.SendAsync(m, conn), log);
        pipe.Received += c.OnReceived;
        pipe.Attached += _ => c.OnDetached();
        pipe.StatusChanged += s =>
        {
            if (s.State == AgentPipeState.ServiceDown) c.OnDetached();
        };
        return c;
    }

    /// <summary>The answer sent for a root the service must skip: one entry the pipe schema refuses (empty path and hash).</summary>
    public static PipeMirrorScan UnreadableScan(MirrorRoot root) => new(root, [new MirrorFile("", 0, 0, "")]);

    /// <summary>For <see cref="AgentPipe.Received"/>: queues mirror messages, ignores the rest. Blocks while the queue is full.</summary>
    public void OnReceived(AgentPipeInbound inbound)
    {
        ArgumentNullException.ThrowIfNull(inbound);
        if (inbound.Message is not (PipeMirrorScanRequest or PipeMirrorPut or PipeMirrorDelete)) return;
        Enqueue(new Message(inbound.Message, inbound.Connection));
    }

    /// <summary>The connection ended (or a new one started): the unfinished file is discarded, in order with the queued messages.</summary>
    public void OnDetached() => Enqueue(new Detach());

    private void Enqueue(Item item)
    {
        if (_queue.Writer.TryWrite(item)) return;
        try
        {
            // The read loop waits here: back-pressure for the service's chunk stream.
            _queue.Writer.WriteAsync(item).AsTask().GetAwaiter().GetResult();
        }
        catch (ChannelClosedException)
        {
            // Disposed: nothing more is handled.
        }
    }

    private async Task RunAsync()
    {
        await foreach (var item in _queue.Reader.ReadAllAsync().ConfigureAwait(false))
        {
            if (item is Detach)
            {
                _connection = null;
                Guard(_writer.ConnectionEnded);
                continue;
            }
            var m = (Message)item;
            if (_connection != m.Connection)
            {
                // Messages of a newer connection: whatever the old one left is not continued.
                Guard(() => _writer.DiscardUnfinished("a new pipe connection"));
                _connection = m.Connection;
            }
            PipeMessage? reply;
            try
            {
                reply = Handle(m.Body);
            }
            catch (Exception e)
            {
                // The writer handles I/O errors itself; this is a bug. The request still gets its
                // answer (refused), so the service does not wait for it.
                _log($"error: mirror {m.Body.Type} failed: {e.GetType().Name}: {e.Message}");
                Guard(() => _writer.DiscardUnfinished("an internal error"));
                reply = Refused(m.Body);
            }
            try
            {
                if (reply is not null && !await _send(reply, m.Connection).ConfigureAwait(false))
                    _log($"mirror: {reply.Type} not sent (pipe connection gone)");
            }
            catch (Exception e)
            {
                _log($"error: mirror {reply!.Type} send failed: {e.GetType().Name}");
            }
        }
    }

    private void Guard(Action action)
    {
        try
        {
            action();
        }
        catch (Exception e)
        {
            _log($"error: mirror cleanup failed: {e.GetType().Name}: {e.Message}");
        }
    }

    /// <summary>The answer for a request whose handling threw.</summary>
    private static PipeMessage? Refused(PipeMessage message) => message switch
    {
        PipeMirrorScanRequest r => UnreadableScan(r.Root),
        PipeMirrorPut { Final: true } p => new PipeMirrorAck(p.Root, p.Path, false, MirrorWriter.Codes.Failed),
        PipeMirrorDelete d => new PipeMirrorAck(d.Root, d.Path, false, MirrorWriter.Codes.Failed),
        _ => null,
    };

    private PipeMessage? Handle(PipeMessage message) => message switch
    {
        PipeMirrorScanRequest r => _writer.Scan(r.Root) is { Files: { } files } ? new PipeMirrorScan(r.Root, files) : UnreadableScan(r.Root),
        PipeMirrorPut p => _writer.Put(p),
        PipeMirrorDelete d => _writer.Delete(d),
        _ => null,
    };

    /// <summary>Stops taking messages, lets the queued ones finish, discards an unfinished file.</summary>
    public async ValueTask DisposeAsync()
    {
        _queue.Writer.TryComplete();
        try
        {
            await _worker.ConfigureAwait(false);
        }
        finally
        {
            _writer.Dispose();
        }
    }
}
