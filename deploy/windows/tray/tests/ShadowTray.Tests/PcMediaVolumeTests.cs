using System.Collections.Concurrent;
using System.Text.Json;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>A media session that touches nothing: records the commands and answers <see cref="Result"/>.</summary>
internal sealed class FakeMediaSession(MediaPlayback status, string name = "s") : IMediaSession
{
    public string Name { get; } = name;
    private MediaPlayback _status = status;
    public bool StatusThrows { get; set; }
    public MediaPlayback Status
    {
        get => StatusThrows ? throw new InvalidOperationException("smtc") : _status;
        set => _status = value;
    }
    public bool Result { get; set; } = true;
    public bool Throw { get; set; }
    public bool Hang { get; set; }
    public List<string> Calls { get; } = [];

    private Task<bool> Do(string what)
    {
        lock (Calls) Calls.Add(what);
        if (Throw) return Task.FromException<bool>(new InvalidOperationException("smtc"));
        if (Hang) return new TaskCompletionSource<bool>().Task;
        return Task.FromResult(Result);
    }

    public Task<bool> PauseAsync() => Do("pause");
    public Task<bool> PlayAsync() => Do("play");
    public Task<bool> NextAsync() => Do("next");
    public Task<bool> PreviousAsync() => Do("previous");
}

internal sealed class FakeMediaTransport : IMediaTransport
{
    public MediaSnapshot? Snapshot { get; set; } = new([], null);
    public bool Throw { get; set; }
    public Action? OnRead { get; set; }

    public MediaSnapshot? Read()
    {
        OnRead?.Invoke();
        return Throw ? throw new InvalidOperationException("smtc") : Snapshot;
    }
}

internal sealed class FakeEndpoint : IAudioEndpoint
{
    private float _level = 0.5f;
    /// <summary>Widens the read-change-write window (the concurrency test).</summary>
    public int ReadDelayMs { get; set; }
    public float Level
    {
        get
        {
            var v = _level;
            if (ReadDelayMs > 0) Thread.Sleep(ReadDelayMs);
            return v;
        }
        set => _level = value;
    }
    public bool Muted { get; set; }
    public bool Throw { get; set; }
    public int Writes { get; private set; }
    /// <summary>The writes in order ("level 40", "muted False").</summary>
    public List<string> Log { get; } = [];

    public void SetLevel(float scalar)
    {
        if (Throw) throw new InvalidOperationException("audio");
        Writes++;
        Log.Add($"level {(int)Math.Round(scalar * 100)}");
        _level = scalar;
    }

    public void SetMuted(bool muted)
    {
        if (Throw) throw new InvalidOperationException("audio");
        Writes++;
        Log.Add($"muted {muted}");
        Muted = muted;
    }
}

internal sealed class FakeEndpoints : IAudioEndpoints
{
    public FakeEndpoint? Endpoint { get; set; } = new();
    public IAudioEndpoint? OpenDefault() => Endpoint;
}

public sealed class PcMediaControlTests
{
    private readonly FakeMediaTransport _transport = new();
    private bool _locked;

    private PcMediaControl Control() => new(_transport, () => _locked, TimeSpan.FromMilliseconds(200));

    private void Sessions(IMediaSession? current, params IMediaSession[] all) => _transport.Snapshot = new MediaSnapshot(all, current);

    [Fact]
    public void Pause_with_nothing_playing_is_done_already_and_sends_nothing()
    {
        var paused = new FakeMediaSession(MediaPlayback.Paused);
        Sessions(paused, paused);
        Assert.Equal(new MediaOutcome("done", Already: true), Control().Run("pause"));
        Assert.Empty(paused.Calls);
    }

    [Fact]
    public void Pause_pauses_every_playing_session_and_leaves_the_others()
    {
        var a = new FakeMediaSession(MediaPlayback.Playing, "a");
        var b = new FakeMediaSession(MediaPlayback.Playing, "b");
        var c = new FakeMediaSession(MediaPlayback.Paused, "c");
        Sessions(c, a, b, c);
        Assert.Equal(new MediaOutcome("done"), Control().Run("pause"));
        Assert.Equal(["pause"], a.Calls);
        Assert.Equal(["pause"], b.Calls);
        Assert.Empty(c.Calls);
    }

    [Fact]
    public void Pause_pauses_a_playing_current_session_that_is_not_in_the_list()
    {
        var current = new FakeMediaSession(MediaPlayback.Playing, "current");
        Sessions(current);
        Assert.Equal(new MediaOutcome("done"), Control().Run("pause"));
        Assert.Equal(["pause"], current.Calls);
    }

    [Fact]
    public void Pause_pauses_a_playing_current_wrapper_beside_a_paused_list_entry()
    {
        // SMTC hands out a separate wrapper for the current session; its list entry may read a stale state.
        var inList = new FakeMediaSession(MediaPlayback.Paused, "in-list");
        var current = new FakeMediaSession(MediaPlayback.Playing, "current");
        Sessions(current, inList);
        Assert.Equal(new MediaOutcome("done"), Control().Run("pause"));
        Assert.Equal(["pause"], current.Calls);
        Assert.Empty(inList.Calls);
    }

    [Fact]
    public void Pause_does_not_pause_the_current_session_twice_when_it_is_the_listed_object()
    {
        var s = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(s, s);
        Assert.Equal(new MediaOutcome("done"), Control().Run("pause"));
        Assert.Equal(["pause"], s.Calls);
    }

    [Fact]
    public void Pause_is_done_when_one_of_several_paused()
    {
        var a = new FakeMediaSession(MediaPlayback.Playing) { Result = false };
        var b = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(null, a, b);
        Assert.Equal("done", Control().Run("pause").Code);
    }

    // --- A song pauses what plays (T95.7) ---

    private readonly FakeOpener _opener = new();

    private async Task<string> Open(string action, string parameters)
    {
        var executor = new PcRequestExecutor(new FakeLock(), () => _locked, _ => { }, urls: _opener, media: Control());
        var request = new PipePcRequest("r-1", "run", action, "x", JsonDocument.Parse(parameters).RootElement.Clone());
        return (await executor.ExecuteAsync(request)).Code;
    }

    private const string Song = """{"service":"youtube_music","titleId":"abcdefghi-_"}""";

    [Fact]
    public async Task A_song_pauses_what_plays_before_it_is_opened()
    {
        var film = new FakeMediaSession(MediaPlayback.Playing, "film");
        var music = new FakeMediaSession(MediaPlayback.Playing, "music");
        var paused = new FakeMediaSession(MediaPlayback.Paused, "paused");
        Sessions(film, film, music, paused);
        var before = 0;
        var song = new FakeMediaSession(MediaPlayback.Playing, "song");
        _opener.OnOpen = () =>
        {
            before = film.Calls.Count + music.Calls.Count;
            Sessions(song, film, music, paused, song);
        };
        Assert.Equal("done", await Open("pc_youtube", Song));
        Assert.Equal(2, before);
        Assert.Equal(["pause"], film.Calls);
        Assert.Equal(["pause"], music.Calls);
        Assert.Empty(paused.Calls);
        Assert.Empty(song.Calls);
    }

    [Theory]
    [InlineData("pc_youtube", """{"service":"youtube_music"}""")]
    [InlineData("pc_youtube", """{"service":"youtube"}""")]
    [InlineData("pc_watch", """{"service":"anizium","titleId":"12345"}""")]
    public async Task A_page_that_is_no_song_pauses_nothing(string action, string parameters)
    {
        var film = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(film, film);
        Assert.Equal("done", await Open(action, parameters));
        Assert.Empty(film.Calls);
    }

    [Theory]
    [InlineData("refused")]
    [InlineData("throws")]
    [InlineData("hangs")]
    [InlineData("unreadable")]
    [InlineData("no smtc")]
    public async Task The_song_is_opened_also_when_nothing_could_be_paused(string how)
    {
        var film = new FakeMediaSession(MediaPlayback.Playing) { Result = how != "refused", Throw = how == "throws", Hang = how == "hangs" };
        Sessions(film, film);
        _transport.Throw = how == "unreadable";
        if (how == "no smtc") _transport.Snapshot = null;
        Assert.Equal("done", await Open("pc_youtube", Song));
        Assert.Single(_opener.Opened);
    }

    [Fact]
    public async Task A_pause_that_comes_too_late_is_not_sent()
    {
        // The song has started by the time the sessions are read: it must not be the one that is paused.
        var song = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(song, song);
        using var opened = new ManualResetEventSlim();
        _transport.OnRead = () => opened.Wait(TimeSpan.FromSeconds(30));
        Assert.Equal("done", await Open("pc_youtube", Song));
        opened.Set();
        await Task.Delay(200);
        Assert.Empty(song.Calls);
    }

    [Theory]
    [InlineData("pause")]
    [InlineData("play")]
    [InlineData("next")]
    [InlineData("previous")]
    public void No_session_at_all_is_no_media(string op)
    {
        Sessions(null);
        Assert.Equal(new MediaOutcome("no_media"), Control().Run(op));
    }

    [Fact]
    public void Play_with_something_playing_is_done_already()
    {
        var a = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(a, a);
        Assert.Equal(new MediaOutcome("done", Already: true), Control().Run("play"));
        Assert.Empty(a.Calls);
    }

    [Fact]
    public void Play_resumes_the_current_session_when_it_is_paused()
    {
        var other = new FakeMediaSession(MediaPlayback.Paused, "other");
        var current = new FakeMediaSession(MediaPlayback.Paused, "current");
        Sessions(current, current, other);
        Assert.Equal(new MediaOutcome("done"), Control().Run("play"));
        Assert.Equal(["play"], current.Calls);
        Assert.Empty(other.Calls);
    }

    [Fact]
    public void Play_takes_the_last_paused_session_when_the_current_one_is_not_paused()
    {
        var current = new FakeMediaSession(MediaPlayback.Other, "current");
        var first = new FakeMediaSession(MediaPlayback.Paused, "first");
        var last = new FakeMediaSession(MediaPlayback.Paused, "last");
        Sessions(current, current, first, last);
        Assert.Equal("done", Control().Run("play").Code);
        Assert.Equal(["play"], last.Calls);
        Assert.Empty(first.Calls);
        Assert.Empty(current.Calls);
    }

    [Fact]
    public void Play_with_no_paused_and_no_current_session_is_no_media()
    {
        var stopped = new FakeMediaSession(MediaPlayback.Other);
        Sessions(null, stopped);
        Assert.Equal(new MediaOutcome("no_media"), Control().Run("play"));
        Assert.Empty(stopped.Calls);
    }

    [Theory]
    [InlineData("next")]
    [InlineData("previous")]
    public void Next_and_previous_act_on_the_playing_session_before_the_current_one(string op)
    {
        var current = new FakeMediaSession(MediaPlayback.Paused, "current");
        var playing = new FakeMediaSession(MediaPlayback.Playing, "playing");
        Sessions(current, current, playing);
        Assert.Equal(new MediaOutcome("done"), Control().Run(op));
        Assert.Equal([op], playing.Calls);
        Assert.Empty(current.Calls);
    }

    [Fact]
    public void Next_without_a_playing_session_uses_the_current_one()
    {
        var current = new FakeMediaSession(MediaPlayback.Paused);
        Sessions(current, current);
        Assert.Equal("done", Control().Run("next").Code);
        Assert.Equal(["next"], current.Calls);
    }

    [Fact]
    public void Next_with_neither_playing_nor_current_is_no_media()
    {
        Sessions(null, new FakeMediaSession(MediaPlayback.Paused));
        Assert.Equal(new MediaOutcome("no_media"), Control().Run("next"));
    }

    [Fact]
    public void A_refused_command_is_failed_or_locked_while_locked()
    {
        var a = new FakeMediaSession(MediaPlayback.Playing) { Result = false };
        Sessions(a, a);
        Assert.Equal(new MediaOutcome("failed"), Control().Run("pause"));
        _locked = true;
        Assert.Equal(new MediaOutcome("locked"), Control().Run("pause"));
    }

    [Fact]
    public void A_faulted_or_hanging_command_counts_as_refused()
    {
        var a = new FakeMediaSession(MediaPlayback.Paused) { Throw = true };
        Sessions(a, a);
        Assert.Equal("failed", Control().Run("play").Code);
        a.Throw = false;
        a.Hang = true;
        Assert.Equal("failed", Control().Run("play").Code);
    }

    [Fact]
    public void A_state_that_cannot_be_read_fails_the_call_never_already()
    {
        var a = new FakeMediaSession(MediaPlayback.Playing) { StatusThrows = true };
        Sessions(a, a);
        Assert.Equal(new MediaOutcome("failed"), Control().Run("pause"));
        Assert.Empty(a.Calls);
        _locked = true;
        Assert.Equal(new MediaOutcome("locked"), Control().Run("pause"));
    }

    [Fact]
    public void The_current_session_is_used_as_given_even_when_it_is_not_a_list_object()
    {
        // SMTC hands out a new wrapper for the current session; two tabs of one browser share an app id.
        var tab1 = new FakeMediaSession(MediaPlayback.Paused, "tab1");
        var tab2InList = new FakeMediaSession(MediaPlayback.Paused, "tab2");
        var tab2Current = new FakeMediaSession(MediaPlayback.Paused, "tab2-current");
        Sessions(tab2Current, tab1, tab2InList);
        Assert.Equal("done", Control().Run("play").Code);
        Assert.Equal(["play"], tab2Current.Calls);
        Assert.Empty(tab1.Calls);
        Assert.Empty(tab2InList.Calls);
    }

    [Fact]
    public void Play_with_the_current_session_playing_is_already()
    {
        var current = new FakeMediaSession(MediaPlayback.Playing);
        Sessions(current);
        Assert.Equal(new MediaOutcome("done", Already: true), Control().Run("play"));
        Assert.Empty(current.Calls);
    }

    [Fact]
    public void No_smtc_is_unsupported_and_a_read_error_failed()
    {
        _transport.Snapshot = null;
        Assert.Equal(new MediaOutcome("unsupported"), Control().Run("pause"));
        _transport.Throw = true;
        Assert.Equal(new MediaOutcome("failed"), Control().Run("pause"));
        _locked = true;
        Assert.Equal(new MediaOutcome("locked"), Control().Run("pause"));
    }
}

public sealed class PcVolumeControlTests
{
    private readonly FakeEndpoints _endpoints = new();
    private bool _locked;
    private FakeEndpoint Ep => _endpoints.Endpoint!;

    private PcVolumeControl Control() => new(_endpoints, () => _locked);

    [Theory]
    [InlineData(0)]
    [InlineData(30)]
    [InlineData(100)]
    public void Set_is_absolute(int percent)
    {
        Assert.Equal(new VolumeOutcome("done", percent, false), Control().Run("set", percent));
        Assert.Equal(percent / 100f, Ep.Level, 3);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(40)]
    public void Set_while_muted_sets_the_level_first_then_unmutes(int percent)
    {
        Ep.Level = 0.9f;
        Ep.Muted = true;
        Assert.Equal(new VolumeOutcome("done", percent, false), Control().Run("set", percent));
        Assert.Equal([$"level {percent}", "muted False"], Ep.Log);
    }

    [Fact]
    public void Set_while_not_muted_writes_only_the_level()
    {
        Control().Run("set", 40);
        Assert.Equal(["level 40"], Ep.Log);
    }

    [Fact]
    public void A_refused_set_leaves_mute_alone()
    {
        Ep.Muted = true;
        Assert.Equal("rejected", Control().Run("set", 101).Code);
        Assert.True(Ep.Muted);
        Assert.Empty(Ep.Log);
    }

    [Theory]
    [InlineData(0.50f, "up", 60)]
    [InlineData(0.50f, "down", 40)]
    [InlineData(0.95f, "up", 100)]
    [InlineData(0.04f, "down", 0)]
    [InlineData(1.00f, "up", 100)]
    [InlineData(0.00f, "down", 0)]
    [InlineData(0.333f, "up", 43)]
    public void Steps_are_ten_points_clamped(float level, string op, int expected)
    {
        Ep.Level = level;
        Assert.Equal(new VolumeOutcome("done", expected, false), Control().Run(op, null));
    }

    [Fact]
    public void Up_unmutes_and_down_does_not()
    {
        Ep.Muted = true;
        Assert.Equal(new VolumeOutcome("done", 40, true), Control().Run("down", null));
        Assert.Equal(new VolumeOutcome("done", 50, false), Control().Run("up", null));
    }

    [Fact]
    public void Mute_and_unmute_are_idempotent()
    {
        Assert.Equal(new VolumeOutcome("done", 50, true), Control().Run("mute", null));
        var writes = Ep.Writes;
        Assert.Equal(new VolumeOutcome("done", 50, true, Already: true), Control().Run("mute", null));
        Assert.Equal(writes, Ep.Writes);
        Assert.Equal(new VolumeOutcome("done", 50, false), Control().Run("unmute", null));
        Assert.Equal(new VolumeOutcome("done", 50, false, Already: true), Control().Run("unmute", null));
    }

    [Fact]
    public void No_output_device_is_unsupported()
    {
        _endpoints.Endpoint = null;
        Assert.Equal(new VolumeOutcome("unsupported"), Control().Run("mute", null));
    }

    [Fact]
    public void An_audio_error_is_failed_or_locked_while_locked()
    {
        Ep.Throw = true;
        Assert.Equal(new VolumeOutcome("failed"), Control().Run("set", 10));
        _locked = true;
        Assert.Equal(new VolumeOutcome("locked"), Control().Run("set", 10));
    }

    [Fact]
    public void Set_without_a_valid_percent_is_rejected()
    {
        Assert.Equal("rejected", Control().Run("set", null).Code);
        Assert.Equal("rejected", Control().Run("set", 101).Code);
        Assert.Equal(0, Ep.Writes);
    }

    [Fact]
    public async Task Parallel_steps_are_serialized_and_none_is_lost()
    {
        Ep.ReadDelayMs = 50;
        var control = Control();
        var runs = await Task.WhenAll(Task.Run(() => control.Run("up", null)), Task.Run(() => control.Run("up", null)));
        Assert.All(runs, r => Assert.Equal("done", r.Code));
        Ep.ReadDelayMs = 0;
        Assert.Equal(70, (int)Math.Round(Ep.Level * 100));
        Assert.Equal([60, 70], runs.Select(r => r.Percent).Order());
    }

    [Fact]
    public void Data_is_percent_muted_and_already_only_when_set()
    {
        Assert.Equal("""{"percent":30,"muted":false}""", new VolumeOutcome("done", 30, false).Data().GetRawText());
        Assert.Equal("""{"percent":30,"muted":true,"already":true}""", new VolumeOutcome("done", 30, true, true).Data().GetRawText());
    }
}

/// <summary>The executor's media / volume path (T77): checks, then the controls; answers and data on the pipe.</summary>
public sealed class PcRequestExecutorMediaTests
{
    private readonly FakeLock _lock = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly FakeMediaTransport _transport = new();
    private readonly FakeEndpoints _endpoints = new();
    private bool _locked;

    private PcRequestExecutor Executor() => new(_lock, () => _locked, _log.Enqueue,
        media: new PcMediaControl(_transport, () => _locked, TimeSpan.FromMilliseconds(200)),
        volume: new PcVolumeControl(_endpoints, () => _locked));

    private static PipePcRequest Run(string action, string p, string id = "r-1") =>
        new(id, "run", action, null, JsonDocument.Parse(p).RootElement.Clone());

    [Fact]
    public async Task Pause_answers_done_with_empty_data_or_already()
    {
        var s = new FakeMediaSession(MediaPlayback.Playing);
        _transport.Snapshot = new MediaSnapshot([s], s);
        var answer = await Executor().ExecuteAsync(Run("pc_media", """{"op":"pause"}"""));
        Assert.True(answer.Ok);
        Assert.Equal("done", answer.Code);
        Assert.Equal("{}", answer.Data!.Value.GetRawText());
        s.Status = MediaPlayback.Paused;
        answer = await Executor().ExecuteAsync(Run("pc_media", """{"op":"pause"}"""));
        Assert.Equal("""{"already":true}""", answer.Data!.Value.GetRawText());
    }

    [Fact]
    public async Task No_media_is_ok_false()
    {
        Assert.Equal(new PipePcResponse("r-1", false, "no_media"), await Executor().ExecuteAsync(Run("pc_media", """{"op":"play"}""")));
    }

    [Fact]
    public async Task Media_runs_while_locked()
    {
        _locked = true;
        var s = new FakeMediaSession(MediaPlayback.Playing);
        _transport.Snapshot = new MediaSnapshot([s], s);
        Assert.Equal("done", (await Executor().ExecuteAsync(Run("pc_media", """{"op":"pause"}"""))).Code);
        Assert.Equal(["pause"], s.Calls);
    }

    [Fact]
    public async Task Volume_answers_the_level_after_the_call()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_volume", """{"op":"set","percent":30}"""));
        Assert.Equal(new PipePcResponse("r-1", true, "done", JsonDocument.Parse("""{"percent":30,"muted":false}""").RootElement), answer);
        _locked = true;
        answer = await Executor().ExecuteAsync(Run("pc_volume", """{"op":"down"}""", "r-2"));
        Assert.Equal("""{"percent":20,"muted":false}""", answer.Data!.Value.GetRawText());
    }

    [Fact]
    public async Task Without_the_controls_both_are_unsupported()
    {
        var bare = new PcRequestExecutor(_lock, () => false, _log.Enqueue);
        Assert.Equal("unsupported", (await bare.ExecuteAsync(Run("pc_media", """{"op":"pause"}"""))).Code);
        Assert.Equal("unsupported", (await bare.ExecuteAsync(Run("pc_volume", """{"op":"mute"}""", "r-2"))).Code);
    }

    [Theory]
    [InlineData("""{"op":"play_pause"}""")]
    [InlineData("""{"op":"stop"}""")]
    public async Task The_old_media_ops_are_rejected_and_nothing_runs(string p)
    {
        var s = new FakeMediaSession(MediaPlayback.Playing);
        _transport.Snapshot = new MediaSnapshot([s], s);
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), await Executor().ExecuteAsync(Run("pc_media", p)));
        Assert.Empty(s.Calls);
    }

    [Fact]
    public void No_media_passes_the_pipe_schema()
    {
        // The service parses the tray's answer with the shared schema (Shadow.Pipe): the new code must be known there.
        Assert.Contains(PcResponseCodes.NoMedia, PipePcResponse.Codes);
    }
}
