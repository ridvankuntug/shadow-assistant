using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>Accepts or refuses the server without looking at it; records what it was asked.</summary>
internal sealed class FakeServerCheck(string? answer = null) : IPipeServerCheck
{
    private int _calls;
    public int Calls => Volatile.Read(ref _calls);
    public int LastPid { get; private set; }

    public string? Check(int serverProcessId, SecurityIdentifier? pipeOwner)
    {
        LastPid = serverProcessId;
        Interlocked.Increment(ref _calls);
        return answer;
    }
}

/// <summary>A service stand-in on a real named pipe with a unique test name (never the service's).</summary>
internal sealed class ServiceStandIn : IAsyncDisposable
{
    public NamedPipeServerStream Stream { get; }
    private readonly PipeFrameReader _reader;
    private readonly PipeFrameWriter _writer;

    public ServiceStandIn(string name)
    {
        Stream = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        _reader = new PipeFrameReader(Stream);
        _writer = new PipeFrameWriter(Stream);
    }

    public async Task WaitConnectedAsync() =>
        await Stream.WaitForConnectionAsync(new CancellationTokenSource(TimeSpan.FromSeconds(10)).Token);

    /// <summary>Waits for the tray, reads its pipe_hello and answers <paramref name="welcome"/> (null: no answer).</summary>
    public async Task<PipeHello> AcceptAsync(PipeWelcome? welcome)
    {
        await WaitConnectedAsync();
        var hello = Assert.IsType<PipeHello>(await ReadAsync());
        if (welcome is not null) await SendAsync(welcome);
        return hello;
    }

    /// <summary>Starts reading at once (a tray write completes only once this end has read it).</summary>
    public async Task<PipeMessage?> ReadAsync(int timeoutMs = 30_000)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        var frame = await _reader.ReadAsync(cts.Token);
        if (frame.Status == PipeFrameStatus.EndOfStream) return null;
        Assert.Equal(PipeFrameStatus.Frame, frame.Status);
        var parsed = PipeSerializer.Parse(frame.Payload, PipeSender.Tray);
        Assert.Equal(PipeParseKind.Message, parsed.Kind);
        return parsed.Message;
    }

    /// <summary>The next frame's status (EndOfStream when the tray closed without writing).</summary>
    public async Task<PipeFrameStatus> ReadStatusAsync(int timeoutMs = 30_000)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        return (await _reader.ReadAsync(cts.Token)).Status;
    }

    /// <summary>Reads whole frames until the stream ends or a frame cannot be read; returns the whole ones.</summary>
    public async Task<List<byte[]>> ReadFramesToEndAsync(int timeoutMs = 30_000)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        var frames = new List<byte[]>();
        while (true)
        {
            var frame = await _reader.ReadAsync(cts.Token);
            if (frame.MustClose) return frames;
            frames.Add(frame.Payload!);
        }
    }

    public Task SendAsync(PipeMessage message) => _writer.WriteAsync(message);

    public Task SendRawAsync(string json) => _writer.WriteAsync(Encoding.UTF8.GetBytes(json));

    public async ValueTask DisposeAsync() => await Stream.DisposeAsync();
}

// xUnit 2 calls DisposeAsync of IAsyncLifetime only (not of IAsyncDisposable).
public sealed class AgentPipeTests : IAsyncLifetime
{
    private readonly string _name = "ShadowAssistant.TrayTest." + Guid.NewGuid().ToString("N");
    private readonly ConcurrentQueue<string> _log = new();
    private readonly List<ServiceStandIn> _servers = [];
    private AgentPipe? _pipe;

    private static readonly PipeWelcome Welcome = new(PipeProtocol.Version, "0.2.7");

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        if (_pipe is not null) await _pipe.DisposeAsync();
        foreach (var s in _servers) await s.DisposeAsync();
    }

    private ServiceStandIn Server()
    {
        var s = new ServiceStandIn(_name);
        _servers.Add(s);
        return s;
    }

    private AgentPipe Pipe(IPipeServerCheck? check = null, string version = "0.2.3", TimeSpan? protocolWait = null, TimeSpan? welcomeTimeout = null)
    {
        _pipe = new AgentPipe(new AgentPipeOptions
        {
            PipeName = _name,
            ServerCheck = check ?? new FakeServerCheck(),
            Version = version,
            ConnectTimeout = TimeSpan.FromMilliseconds(200),
            WelcomeTimeout = welcomeTimeout ?? TimeSpan.FromSeconds(5),
            MinBackoff = TimeSpan.FromMilliseconds(50),
            MaxBackoff = TimeSpan.FromMilliseconds(200),
            ProtocolMismatchWait = protocolWait ?? TimeSpan.FromMinutes(10),
        }, _log.Enqueue);
        return _pipe;
    }

    /// <summary>The real clock, except that timers of one length wait for the test.</summary>
    private sealed class HeldTimers(TimeSpan held) : TimeProvider
    {
        private readonly ConcurrentQueue<Action> _held = new();

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime != held) return base.CreateTimer(callback, state, dueTime, period);
            _held.Enqueue(() => callback(state));
            return base.CreateTimer(_ => { }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }

        /// <summary>Like a timer, on a thread of the pool.</summary>
        public void FireFirst()
        {
            Assert.True(_held.TryDequeue(out var fire));
            _ = Task.Run(fire);
        }
    }

    private static async Task Until(Func<bool> condition, int timeoutMs = 30_000)
    {
        var end = Environment.TickCount64 + timeoutMs;
        while (!condition())
        {
            if (Environment.TickCount64 > end) Assert.Fail("condition not met in time");
            await Task.Delay(10);
        }
    }

    private string Log => string.Join("\n", _log);

    [Fact]
    public void Production_default_check_is_the_installed_service_check()
    {
        var opts = new AgentPipeOptions();
        Assert.IsType<InstalledServiceCheck>(opts.ServerCheck);
        Assert.Equal(PipeProtocol.PipeName, opts.PipeName);
    }

    [Fact]
    public void Null_check_is_refused()
    {
        Assert.Throws<ArgumentNullException>(() => new AgentPipe(new AgentPipeOptions { ServerCheck = null! }, _ => { }));
    }

    [Fact]
    public async Task Hello_carries_protocol_and_version_then_link_sets_the_state()
    {
        var server = Server();
        var check = new FakeServerCheck();
        var pipe = Pipe(check, version: "0.2.3");
        var statuses = new ConcurrentQueue<AgentPipeStatus>();
        pipe.StatusChanged += statuses.Enqueue;
        pipe.Start();

        var hello = await server.AcceptAsync(Welcome);
        Assert.Equal(PipeProtocol.Version, hello.PipeProtocol);
        Assert.Equal("0.2.3", hello.Version);
        Assert.Equal(Environment.ProcessId, check.LastPid);

        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);
        Assert.Equal("0.2.7", pipe.Status.ServiceVersion);
        Assert.False(pipe.Status.VersionBaseDiffers);
        Assert.NotNull(pipe.CurrentConnection);

        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        Assert.Equal(LinkTarget.Pi, pipe.Status.Target);

        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Dev, ["w1"]));
        await Until(() => pipe.Status.Target == LinkTarget.Dev);
        Assert.Equal(["w1"], pipe.Status.Warnings);

        await server.SendAsync(new PipeLink(LinkPi.Connecting, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);
        Assert.Equal(LinkPi.Connecting, pipe.Status.Pi);

        await server.SendAsync(new PipeLink(LinkPi.Rejected, LinkTarget.Pi));
        await Until(() => pipe.Status.Pi == LinkPi.Rejected);
        Assert.Equal(AgentPipeState.PiUnreachable, pipe.Status.State);
    }

    [Fact]
    public async Task Without_a_service_the_state_is_service_down_and_it_connects_once_one_appears()
    {
        var pipe = Pipe();
        pipe.Start();
        await Until(() => pipe.Status is { State: AgentPipeState.ServiceDown, Problem: "service pipe not available" });
        Assert.False(await pipe.SendAsync(new PipeTrayState(new PcDesktopState(false, false, false))));

        var server = Server();
        await server.AcceptAsync(Welcome);
        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);
        // The "not available" line is logged once, not per attempt.
        Assert.Single(_log, l => l.Contains("service pipe not available"));
    }

    [Fact]
    public async Task A_server_that_fails_the_check_gets_nothing()
    {
        var server = Server();
        var pipe = Pipe(new FakeServerCheck("fake: not the service"));
        pipe.Start();
        await server.WaitConnectedAsync();
        Assert.Equal(PipeFrameStatus.EndOfStream, await server.ReadStatusAsync());
        await Until(() => pipe.Status.Problem == "pipe server is not the installed service");
        Assert.Equal(AgentPipeState.ServiceDown, pipe.Status.State);
        Assert.Contains("fake: not the service", Log);
    }

    [Fact]
    public async Task Another_pipe_protocol_closes_and_waits_long()
    {
        var server = Server();
        var check = new FakeServerCheck();
        var pipe = Pipe(check);
        pipe.Start();
        await server.AcceptAsync(new PipeWelcome(PipeProtocol.Version + 1, "0.2.7"));
        Assert.Equal(PipeFrameStatus.EndOfStream, await server.ReadStatusAsync());
        await Until(() => pipe.Status.ProtocolMismatch);
        Assert.Equal(AgentPipeState.ServiceDown, pipe.Status.State);
        Assert.Null(pipe.CurrentConnection);

        // A new instance is there, but the tray waits ProtocolMismatchWait (10 min here).
        await server.DisposeAsync();
        var again = Server();
        await Task.Delay(700);
        Assert.Equal(1, check.Calls);
        Assert.False(again.Stream.IsConnected);
    }

    [Theory]
    [InlineData("0.2.3", "0.3.1", true)]
    [InlineData("0.2.3", "0.2.99", false)]
    [InlineData("0.2", "0.2.5", false)]
    [InlineData("0.0.0-dev", "0.3.1", false)]
    [InlineData("0.2.3", "garbage", false)]
    public async Task Another_version_base_is_a_warning_only(string tray, string service, bool warns)
    {
        var server = Server();
        var pipe = Pipe(version: tray);
        pipe.Start();
        await server.AcceptAsync(new PipeWelcome(PipeProtocol.Version, service));
        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);
        Assert.Equal(warns, pipe.Status.VersionBaseDiffers);
        Assert.Equal(warns, Log.Contains("version_base"));

        // Still working: a link arrives and is applied, and the flag stays.
        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        Assert.Equal(warns, pipe.Status.VersionBaseDiffers);
    }

    [Fact]
    public async Task First_message_other_than_welcome_closes()
    {
        var server = Server();
        var pipe = Pipe();
        pipe.Start();
        await server.AcceptAsync(null);
        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        Assert.Equal(PipeFrameStatus.EndOfStream, await server.ReadStatusAsync());
        Assert.Contains("not pipe_welcome", Log);
        Assert.Equal(AgentPipeState.ServiceDown, pipe.Status.State);
    }

    [Fact]
    public async Task No_welcome_in_time_closes()
    {
        var server = Server();
        var pipe = Pipe(welcomeTimeout: TimeSpan.FromMilliseconds(300));
        pipe.Start();
        await server.AcceptAsync(null);
        Assert.Equal(PipeFrameStatus.EndOfStream, await server.ReadStatusAsync());
        await Until(() => Log.Contains("no pipe_welcome"));
        Assert.Equal(AgentPipeState.ServiceDown, pipe.Status.State);
    }

    [Fact]
    public async Task Unknown_and_invalid_messages_are_dropped_and_the_pipe_stays()
    {
        var server = Server();
        var pipe = Pipe();
        var received = new ConcurrentQueue<AgentPipeInbound>();
        pipe.Received += received.Enqueue;
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await server.SendRawAsync("""{"type":"something_new","x":1}""");
        await server.SendRawAsync("""{"type":"link","pi":"sideways","target":"pi"}""");
        await server.SendRawAsync("""{"type":"tray_state","pc":{"locked":true,"fullscreen":false,"gameMode":false}}"""); // wrong sender
        await server.SendRawAsync("not json");
        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        Assert.Empty(received);
        Assert.Contains("unknown type something_new dropped", Log);
        Assert.Contains("invalid service message dropped (link", Log);
        Assert.Contains("invalid service message dropped (tray_state", Log);
    }

    [Fact]
    public async Task An_oversized_frame_closes_the_connection()
    {
        var server = Server();
        var pipe = Pipe();
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);
        // Length prefix above 8 MiB; the payload is never read.
        await server.Stream.WriteAsync(BitConverter.GetBytes((uint)(PipeProtocol.MaxMessageBytes + 1)));
        await server.Stream.FlushAsync();
        await Until(() => pipe.Status.State == AgentPipeState.ServiceDown);
        Assert.Contains("TooLarge", Log);
    }

    [Fact]
    public async Task Core_status_is_kept_and_turns_stale_when_the_pipe_drops_then_it_reconnects()
    {
        var server = Server();
        var pipe = Pipe();
        var core = new ConcurrentQueue<PipeCoreStatus>();
        pipe.CoreStatusChanged += core.Enqueue;
        pipe.Start();
        await server.AcceptAsync(Welcome);
        var status = new PipeCoreStatus("0.2.9", [new CoreServiceStatus("home-assistant", "ok", 1)], new CoreInbox(2, 1, false, 0));
        await server.SendAsync(status);
        await Until(() => pipe.CoreStatus is not null);
        Assert.Equal(status, pipe.CoreStatus);
        Assert.False(pipe.CoreStatus!.Stale);

        await server.SendAsync(status); // unchanged: no second event
        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        Assert.Single(core);

        var first = pipe.CurrentConnection;
        await server.DisposeAsync();
        var next = Server();
        await Until(() => pipe.Status.State == AgentPipeState.ServiceDown);
        Assert.True(pipe.CoreStatus!.Stale);
        Assert.Equal(2, pipe.CoreStatus.Inbox.Dev);
        Assert.Equal(2, core.Count);

        await next.AcceptAsync(Welcome);
        await Until(() => pipe.CurrentConnection is not null);
        Assert.NotEqual(first, pipe.CurrentConnection);
        // Still the stale one until the service sends a new one.
        Assert.True(pipe.CoreStatus!.Stale);
    }

    [Fact]
    public async Task Service_messages_are_raised_with_their_connection_and_answers_do_not_cross_connections()
    {
        var server = Server();
        var pipe = Pipe();
        var received = new ConcurrentQueue<AgentPipeInbound>();
        var attached = new ConcurrentQueue<long>();
        pipe.Received += received.Enqueue;
        pipe.Attached += attached.Enqueue;
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await server.SendAsync(new PipePcRequest("r-1", "run", "pc_lock"));
        await server.SendAsync(new PipeDevSwitchResult(true, false, "no_ack"));
        await server.SendAsync(new PipeMirrorScanRequest(MirrorRoot.Daily));
        await Until(() => received.Count == 3);
        var items = received.ToArray();
        Assert.IsType<PipePcRequest>(items[0].Message);
        Assert.IsType<PipeDevSwitchResult>(items[1].Message);
        Assert.IsType<PipeMirrorScanRequest>(items[2].Message);
        var connection = items[0].Connection;
        Assert.Equal([connection], attached);

        // A pipe write completes once the other end has read it: read first, as the service always does.
        var read = server.ReadAsync();
        Assert.True(await pipe.SendAsync(new PipePcResponse("r-1", true, "done"), connection));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await read);

        await server.DisposeAsync();
        var next = Server();
        await next.AcceptAsync(Welcome);
        await Until(() => pipe.CurrentConnection is { } c && c != connection);
        Assert.False(await pipe.SendAsync(new PipePcResponse("r-1", true, "done"), connection));
        read = next.ReadAsync();
        Assert.True(await pipe.SendAsync(new PipeMirrorScan(MirrorRoot.Daily, [])));
        Assert.Equal(new PipeMirrorScan(MirrorRoot.Daily, []), await read);
    }

    [Theory]
    [InlineData(false, false)] // the write's time is up (SendTimeout)
    [InlineData(true, false)]  // the caller cancels the write while under way
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task A_write_queued_behind_a_cut_write_is_not_written_to_that_connection(bool cancel, bool large)
    {
        var server = Server();
        Task<List<byte[]>>? serverRead = null;
        var hooked = 0;
        var sendTimeout = TimeSpan.FromMinutes(5);
        var deadlines = new HeldTimers(sendTimeout);
        _pipe = new AgentPipe(new AgentPipeOptions
        {
            PipeName = _name,
            ServerCheck = new FakeServerCheck(),
            Version = "0.2.3",
            ConnectTimeout = TimeSpan.FromMilliseconds(200),
            SendTimeout = sendTimeout,
            MinBackoff = TimeSpan.FromMilliseconds(50),
            MaxBackoff = TimeSpan.FromMilliseconds(200),
        }, line =>
        {
            _log.Enqueue(line);
            // The cut write's warning is logged after its write ended and before the pipe is
            // closed. Hold that point open with the service reading again: a write that could
            // start now would be read (and complete) on this connection.
            if (line.Contains("closing the pipe") && Interlocked.Exchange(ref hooked, 1) == 0)
            {
                serverRead = server.ReadFramesToEndAsync();
                Thread.Sleep(300);
            }
        }, deadlines);
        var pipe = _pipe;
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await Until(() => pipe.CurrentConnection is not null);
        var connection = pipe.CurrentConnection;

        // The service stand-in reads nothing until the hook above, so the first write blocks (a
        // pipe write completes only once the other end has read it) until it is cut. Large: a
        // cut write can leave half a frame in the pipe; small: the whole frame, or nothing.
        var files = Enumerable.Range(0, large ? 20_000 : 1)
            .Select(i => new MirrorFile($"notes/{i:D5}.md", i, 1_700_000_000, new string('a', 64)))
            .ToList();
        using var cut = new CancellationTokenSource();
        var first = pipe.SendAsync(new PipeMirrorScan(MirrorRoot.Daily, files), connection, cut.Token);
        await Task.Delay(100);
        Assert.False(first.IsCompleted);
        // Queued behind the first write.
        var queuedMessage = new PipePcResponse("queued-1", true, "done");
        var queued = pipe.SendAsync(queuedMessage, connection);
        await Task.Delay(100);
        Assert.False(queued.IsCompleted);

        if (cancel)
        {
            cut.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        }
        else
        {
            // Only the first write's time is up, not the queued one's.
            deadlines.FireFirst();
            Assert.False(await first);
        }
        Assert.False(await queued);
        // Only the cut write closed the pipe; the queued one found it closed and wrote nothing.
        Assert.Single(_log, l => l.Contains("closing the pipe"));

        // Whatever the cut write left in the pipe, the queued message is not among it.
        await Until(() => Volatile.Read(ref serverRead) is not null);
        var queuedBytes = PipeSerializer.Serialize(queuedMessage);
        foreach (var payload in await serverRead!)
            Assert.False(payload.AsSpan().SequenceEqual(queuedBytes), "the queued message was written after the cut write");
        Assert.Equal(0, await server.Stream.ReadAsync(new byte[1]));
    }

    [Fact]
    public async Task Only_tray_messages_can_be_sent()
    {
        var pipe = Pipe();
        await Assert.ThrowsAsync<ArgumentException>(() => pipe.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi)));
        await Assert.ThrowsAsync<ArgumentException>(() => pipe.SendAsync(new PipeHello(1, "0.2")));
    }

    [Fact]
    public async Task Dev_switch_on_needs_the_pi_link_but_off_goes_out_with_the_pipe()
    {
        var server = Server();
        var pipe = Pipe();
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await Until(() => pipe.Status.State == AgentPipeState.PiUnreachable);

        Assert.False(await pipe.SendAsync(new PipeDevSwitch(true)));
        var read = server.ReadAsync();
        Assert.True(await pipe.SendAsync(new PipeDevSwitch(false)));
        Assert.Equal(new PipeDevSwitch(false), await read);

        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        read = server.ReadAsync();
        Assert.True(await pipe.SendAsync(new PipeDevSwitch(true)));
        Assert.Equal(new PipeDevSwitch(true), await read);
    }

    [Fact]
    public async Task A_throwing_listener_is_logged_and_the_pipe_keeps_reading()
    {
        var server = Server();
        var pipe = Pipe();
        pipe.Received += _ => throw new InvalidOperationException("boom");
        pipe.Start();
        await server.AcceptAsync(Welcome);
        await server.SendAsync(new PipePcRequest("r-1", "apps"));
        await server.SendAsync(new PipeLink(LinkPi.Connected, LinkTarget.Pi));
        await Until(() => pipe.Status.State == AgentPipeState.Connected);
        Assert.Contains("listener failed", Log);
    }

    [Fact]
    public void Backoff_doubles_up_to_the_limit()
    {
        var pipe = new AgentPipe(new AgentPipeOptions
        {
            ServerCheck = new FakeServerCheck(), PipeName = _name,
            MinBackoff = TimeSpan.FromSeconds(1), MaxBackoff = TimeSpan.FromSeconds(30),
        }, _ => { });
        Assert.Equal(TimeSpan.FromSeconds(1), pipe.Backoff(0));
        Assert.Equal(TimeSpan.FromSeconds(2), pipe.Backoff(1));
        Assert.Equal(TimeSpan.FromSeconds(16), pipe.Backoff(4));
        Assert.Equal(TimeSpan.FromSeconds(30), pipe.Backoff(5));
        Assert.Equal(TimeSpan.FromSeconds(30), pipe.Backoff(1000));
    }
}

public sealed class TrayVersionTests
{
    [Theory]
    [InlineData("0.2", "0.2")]
    [InlineData("0.2.57", "0.2")]
    [InlineData("1.02.3", "1.2")]
    [InlineData(" 0.3.1 ", "0.3")]
    [InlineData("0.0.0-dev", null)]
    [InlineData("0.2\n", "0.2")]
    [InlineData("v0.2", null)]
    [InlineData("", null)]
    [InlineData(null, null)]
    public void Base_parses_release_versions_only(string? version, string? expected) =>
        Assert.Equal(expected, TrayVersion.Base(version));

    [Fact]
    public void Current_is_a_release_version_or_dev()
    {
        var v = TrayVersion.Current;
        Assert.True(v == TrayVersion.Dev || TrayVersion.Base(v) is not null, v);
    }
}
