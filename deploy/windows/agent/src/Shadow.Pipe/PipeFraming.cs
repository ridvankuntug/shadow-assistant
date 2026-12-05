using System.Buffers.Binary;

namespace Shadow.Pipe;

/// <summary>Outcome of <see cref="PipeFrameReader.ReadAsync"/>.</summary>
public enum PipeFrameStatus
{
    /// <summary>One complete payload in <see cref="PipeFrame.Payload"/>.</summary>
    Frame,

    /// <summary>The peer closed the stream between two frames: a clean end.</summary>
    EndOfStream,

    /// <summary>The stream ended inside a length prefix or a payload.</summary>
    Truncated,

    /// <summary>The length prefix is 0 (no JSON can be empty).</summary>
    Empty,

    /// <summary>The length prefix is above <see cref="PipeFrameReader.MaxPayloadBytes"/>; the payload is not read.</summary>
    TooLarge,
}

/// <summary>One read result. <see cref="Payload"/> is set only for <see cref="PipeFrameStatus.Frame"/>.</summary>
public readonly record struct PipeFrame(PipeFrameStatus Status, byte[]? Payload, long DeclaredLength = 0)
{
    /// <summary>After anything but <see cref="PipeFrameStatus.Frame"/> the stream cannot be resynchronised: close the connection.</summary>
    public bool MustClose => Status != PipeFrameStatus.Frame;
}

/// <summary>
/// Frame format of the pipe (docs/13 §3.1): a 4-byte little-endian length, then that many
/// bytes of UTF-8 JSON. The length is read as an unsigned 32-bit value.
/// </summary>
public static class PipeFraming
{
    public const int HeaderBytes = 4;

    /// <summary>Header + payload in one buffer, so a single write keeps the frame together.</summary>
    /// <exception cref="ArgumentException">Empty payload or one above <paramref name="maxPayloadBytes"/> (a bug on the sending side).</exception>
    public static byte[] Encode(ReadOnlySpan<byte> payload, int maxPayloadBytes = PipeProtocol.MaxMessageBytes)
    {
        if (payload.Length == 0) throw new ArgumentException("a pipe message cannot be empty", nameof(payload));
        if (payload.Length > maxPayloadBytes)
            throw new ArgumentException($"pipe message of {payload.Length} bytes is above the {maxPayloadBytes}-byte limit", nameof(payload));
        var frame = new byte[HeaderBytes + payload.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)payload.Length);
        payload.CopyTo(frame.AsSpan(HeaderBytes));
        return frame;
    }
}

/// <summary>
/// Reads frames from a byte stream. Protocol problems (truncated, empty, oversized) are
/// returned as a status, not thrown; I/O errors and cancellation propagate as usual.
/// Not thread-safe: one reader per stream.
/// </summary>
public sealed class PipeFrameReader(Stream stream, int maxPayloadBytes = PipeProtocol.MaxMessageBytes)
{
    private readonly Stream _stream = stream ?? throw new ArgumentNullException(nameof(stream));
    private readonly byte[] _header = new byte[PipeFraming.HeaderBytes];

    public int MaxPayloadBytes { get; } = maxPayloadBytes > 0 ? maxPayloadBytes : throw new ArgumentOutOfRangeException(nameof(maxPayloadBytes));

    public async ValueTask<PipeFrame> ReadAsync(CancellationToken ct = default)
    {
        var got = await FillAsync(_header, ct).ConfigureAwait(false);
        if (got == 0) return new PipeFrame(PipeFrameStatus.EndOfStream, null);
        if (got < _header.Length) return new PipeFrame(PipeFrameStatus.Truncated, null);

        long length = BinaryPrimitives.ReadUInt32LittleEndian(_header);
        if (length == 0) return new PipeFrame(PipeFrameStatus.Empty, null);
        // Checked before allocating: a hostile prefix must not make us reserve memory.
        if (length > MaxPayloadBytes) return new PipeFrame(PipeFrameStatus.TooLarge, null, length);

        var payload = new byte[length];
        got = await FillAsync(payload, ct).ConfigureAwait(false);
        return got < payload.Length
            ? new PipeFrame(PipeFrameStatus.Truncated, null, length)
            : new PipeFrame(PipeFrameStatus.Frame, payload, length);
    }

    /// <summary>Reads until <paramref name="buffer"/> is full or the stream ends; returns the bytes read.</summary>
    private async ValueTask<int> FillAsync(byte[] buffer, CancellationToken ct)
    {
        var total = 0;
        while (total < buffer.Length)
        {
            var n = await _stream.ReadAsync(buffer.AsMemory(total), ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }
}

/// <summary>
/// Writes whole frames. Concurrent callers are serialised, so two messages never interleave
/// on the stream.
/// </summary>
public sealed class PipeFrameWriter(Stream stream, int maxPayloadBytes = PipeProtocol.MaxMessageBytes)
{
    private readonly Stream _stream = stream ?? throw new ArgumentNullException(nameof(stream));
    private readonly SemaphoreSlim _gate = new(1, 1);

    public async Task WriteAsync(PipeMessage message, CancellationToken ct = default) =>
        await WriteAsync(PipeSerializer.Serialize(message), ct).ConfigureAwait(false);

    public async Task WriteAsync(ReadOnlyMemory<byte> payload, CancellationToken ct = default) =>
        await TryWriteAsync(payload, null, ct).ConfigureAwait(false);

    /// <summary>
    /// Like <see cref="WriteAsync(PipeMessage, CancellationToken)"/>, but asks
    /// <paramref name="shouldWrite"/> once this write's turn has come (no other write in progress)
    /// and writes nothing when it answers false: a message that went stale while queued behind
    /// another write is not sent. True when the frame was written.
    /// </summary>
    public Task<bool> TryWriteAsync(PipeMessage message, Func<bool> shouldWrite, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(shouldWrite);
        return TryWriteAsync(PipeSerializer.Serialize(message), shouldWrite, ct);
    }

    private async Task<bool> TryWriteAsync(ReadOnlyMemory<byte> payload, Func<bool>? shouldWrite, CancellationToken ct)
    {
        var frame = PipeFraming.Encode(payload.Span, maxPayloadBytes);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (shouldWrite is not null && !shouldWrite()) return false;
            await _stream.WriteAsync(frame, ct).ConfigureAwait(false);
            await _stream.FlushAsync(ct).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _gate.Release();
        }
    }
}
