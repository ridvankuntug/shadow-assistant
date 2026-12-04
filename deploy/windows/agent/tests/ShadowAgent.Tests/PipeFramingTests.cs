using System.Buffers.Binary;
using System.Text;
using Shadow.Pipe;

namespace ShadowAgent.Tests;

/// <summary>docs/13 §3.1 framing: 4-byte little-endian length + UTF-8 JSON, at most 8 MiB.</summary>
public sealed class PipeFramingTests
{
    /// <summary>A stream that hands out at most <c>chunk</c> bytes per read (pipes may split frames anywhere).</summary>
    private sealed class TrickleStream(byte[] data, int chunk) : MemoryStream(data)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) =>
            base.ReadAsync(buffer[..Math.Min(chunk, buffer.Length)], ct);
    }

    private static byte[] Header(uint length)
    {
        var h = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(h, length);
        return h;
    }

    [Fact]
    public void Encode_writes_little_endian_length_then_payload()
    {
        var frame = PipeFraming.Encode("{\"type\":\"x\"}"u8);
        Assert.Equal(new byte[] { 12, 0, 0, 0 }, frame[..4]);
        Assert.Equal("{\"type\":\"x\"}", Encoding.UTF8.GetString(frame, 4, frame.Length - 4));
    }

    [Fact]
    public void Encode_refuses_empty_and_oversized_payloads()
    {
        Assert.Throws<ArgumentException>(() => PipeFraming.Encode(ReadOnlySpan<byte>.Empty));
        Assert.Throws<ArgumentException>(() => PipeFraming.Encode(new byte[11], maxPayloadBytes: 10));
        Assert.Equal(14, PipeFraming.Encode(new byte[10], maxPayloadBytes: 10).Length);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(3)]
    [InlineData(4096)]
    public async Task Frames_split_across_reads_are_reassembled_and_back_to_back_frames_are_separate(int chunk)
    {
        var a = PipeFraming.Encode("{\"type\":\"a\"}"u8);
        var b = PipeFraming.Encode(Encoding.UTF8.GetBytes("{\"type\":\"b\",\"s\":\"ğüşıöç\"}"));
        var reader = new PipeFrameReader(new TrickleStream([.. a, .. b], chunk));
        var f1 = await reader.ReadAsync();
        var f2 = await reader.ReadAsync();
        var end = await reader.ReadAsync();
        Assert.Equal(PipeFrameStatus.Frame, f1.Status);
        Assert.Equal("{\"type\":\"a\"}", Encoding.UTF8.GetString(f1.Payload!));
        Assert.Equal("{\"type\":\"b\",\"s\":\"ğüşıöç\"}", Encoding.UTF8.GetString(f2.Payload!));
        Assert.Equal(PipeFrameStatus.EndOfStream, end.Status);
        Assert.True(end.MustClose);
        Assert.False(f1.MustClose);
    }

    [Fact]
    public async Task Empty_stream_is_a_clean_end()
    {
        Assert.Equal(PipeFrameStatus.EndOfStream, (await new PipeFrameReader(new MemoryStream()).ReadAsync()).Status);
    }

    [Theory]
    [InlineData(new byte[] { 5 })]
    [InlineData(new byte[] { 5, 0, 0 })]
    [InlineData(new byte[] { 5, 0, 0, 0, (byte)'{', (byte)'}' })]
    public async Task Stream_ending_inside_a_frame_is_truncated(byte[] data)
    {
        var f = await new PipeFrameReader(new MemoryStream(data)).ReadAsync();
        Assert.Equal(PipeFrameStatus.Truncated, f.Status);
        Assert.Null(f.Payload);
        Assert.True(f.MustClose);
    }

    [Fact]
    public async Task Trailing_partial_frame_after_a_good_one_is_truncated()
    {
        var good = PipeFraming.Encode("{\"type\":\"a\"}"u8);
        var reader = new PipeFrameReader(new MemoryStream([.. good, 9, 0]));
        Assert.Equal(PipeFrameStatus.Frame, (await reader.ReadAsync()).Status);
        Assert.Equal(PipeFrameStatus.Truncated, (await reader.ReadAsync()).Status);
    }

    [Fact]
    public async Task Zero_length_is_empty()
    {
        var f = await new PipeFrameReader(new MemoryStream(Header(0))).ReadAsync();
        Assert.Equal(PipeFrameStatus.Empty, f.Status);
        Assert.True(f.MustClose);
    }

    [Theory]
    [InlineData(PipeProtocol.MaxMessageBytes + 1L)]
    [InlineData((long)uint.MaxValue)]
    public async Task Length_above_8_MiB_is_too_large_without_reading_or_allocating_the_payload(long length)
    {
        // Only the header is present: a reader that tried to read the payload would report Truncated.
        var f = await new PipeFrameReader(new MemoryStream(Header((uint)length))).ReadAsync();
        Assert.Equal(PipeFrameStatus.TooLarge, f.Status);
        Assert.Equal(length, f.DeclaredLength);
        Assert.Null(f.Payload);
    }

    [Fact]
    public async Task Exactly_8_MiB_is_accepted()
    {
        var payload = new byte[PipeProtocol.MaxMessageBytes];
        payload.AsSpan().Fill((byte)' ');
        var f = await new PipeFrameReader(new MemoryStream(PipeFraming.Encode(payload))).ReadAsync();
        Assert.Equal(PipeFrameStatus.Frame, f.Status);
        Assert.Equal(PipeProtocol.MaxMessageBytes, f.Payload!.Length);
    }

    [Fact]
    public async Task Writer_and_reader_round_trip_a_message()
    {
        var ms = new MemoryStream();
        var writer = new PipeFrameWriter(ms);
        await writer.WriteAsync(new PipeHello(1, "0.2.57"));
        ms.Position = 0;
        var f = await new PipeFrameReader(ms).ReadAsync();
        var parsed = PipeSerializer.Parse(f.Payload!, PipeSender.Tray);
        Assert.Equal(new PipeHello(1, "0.2.57"), parsed.Message);
    }

    [Fact]
    public async Task Concurrent_writes_never_interleave()
    {
        var ms = new MemoryStream();
        var writer = new PipeFrameWriter(ms);
        var big = new string('x', 100_000);
        await Task.WhenAll(Enumerable.Range(0, 50).Select(i => Task.Run(() =>
            writer.WriteAsync(new PipePcResponse($"r-{i}", true, "done", System.Text.Json.JsonDocument.Parse($"\"{big}\"").RootElement)))));
        ms.Position = 0;
        var reader = new PipeFrameReader(ms);
        var ids = new HashSet<string>();
        for (var i = 0; i < 50; i++)
        {
            var f = await reader.ReadAsync();
            Assert.Equal(PipeFrameStatus.Frame, f.Status);
            var r = PipeSerializer.Parse(f.Payload!, PipeSender.Tray);
            Assert.Equal(PipeParseKind.Message, r.Kind);
            ids.Add(((PipePcResponse)r.Message!).RequestId);
        }
        Assert.Equal(50, ids.Count);
        Assert.Equal(PipeFrameStatus.EndOfStream, (await reader.ReadAsync()).Status);
    }

    [Fact]
    public async Task Writer_refuses_a_message_above_the_limit_and_writes_nothing()
    {
        var ms = new MemoryStream();
        var writer = new PipeFrameWriter(ms, maxPayloadBytes: 16);
        await Assert.ThrowsAsync<ArgumentException>(() => writer.WriteAsync(new PipeHello(1, "0.2.57")));
        Assert.Equal(0, ms.Length);
    }
}
