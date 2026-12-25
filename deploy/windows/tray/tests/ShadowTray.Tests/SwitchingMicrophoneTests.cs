using Xunit;

namespace ShadowTray.Tests;

public sealed class SwitchingMicrophoneTests : IDisposable
{
    /// <summary>Gives one sample at a time: numbers from <paramref name="first"/> on.</summary>
    private sealed class Microphone(short first) : IMicrophone
    {
        public bool Mute;
        public Exception? Broken;
        public bool Disposed;
        public short Next = first;
        public bool IsDefault { get; set; } = true;
        public int Read(short[] into)
        {
            if (Broken is { } e) throw e;
            if (Mute) return 0;
            into[0] = Next++;
            return 1;
        }

        public void Dispose() => Disposed = true;
    }

    private sealed class Clock : TimeProvider
    {
        private long _now;
        public override long GetTimestamp() => _now;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public void Pass(TimeSpan time) => _now += time.Ticks + 1;
    }

    private const short EchoFree = -20_000, Plain = 1;
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(50);
    private readonly Clock _clock = new();
    private readonly List<string> _log = [];
    private readonly List<Microphone> _echoFree = [];
    private readonly Microphone _plain = new(Plain);
    private Func<IMicrophone> _open;
    private string? _speaker = "a";
    private bool _sounds, _recording;
    private readonly SwitchingMicrophone _microphone;

    public SwitchingMicrophoneTests()
    {
        _open = () => Add();
        _microphone = new SwitchingMicrophone(() => _open(), () => _plain, () => _sounds, () => _speaker, () => _recording, _log.Add, _clock);
    }

    public void Dispose() => _microphone.Dispose();

    private Microphone Add(bool mute = false, Exception? broken = null)
    {
        _echoFree.Add(new Microphone(EchoFree) { Mute = mute, Broken = broken });
        return _echoFree[^1];
    }

    private short[] Read()
    {
        _clock.Pass(Poll);
        var into = new short[WakeListener.Rate];
        return into[.._microphone.Read(into)];
    }

    private List<short> ReadFor(TimeSpan time)
    {
        List<short> heard = [];
        for (var end = _clock.GetTimestamp() + time.Ticks; _clock.GetTimestamp() < end;) heard.AddRange(Read());
        return heard;
    }

    private void HearsPlain() => Assert.True(Assert.Single(Read()) > 0);

    private void HearsEchoFree() => Assert.True(Assert.Single(Read()) < 0);

    private IEnumerable<string> Warnings => _log.Where(l => l.StartsWith("warning:", StringComparison.Ordinal));

    /// <summary>The speaker plays and the echo-free one listens.</summary>
    private void Play()
    {
        _sounds = true;
        HearsPlain(); // opens it
        HearsPlain(); // it works
        HearsEchoFree();
    }

    [Fact]
    public void Takes_the_echo_out_only_while_the_speaker_plays()
    {
        ReadFor(TimeSpan.FromMinutes(1));
        Assert.Empty(_echoFree);
        Play();
        // A pause in it.
        _sounds = false;
        ReadFor(SwitchingMicrophone.Quiet * 0.9);
        HearsEchoFree();
        ReadFor(SwitchingMicrophone.Quiet * 0.2);
        HearsPlain();
        Assert.True(_echoFree[0].Disposed);
        Play();
        Assert.Single(_log);
        Assert.Empty(Warnings);
    }

    [Fact]
    public void The_plain_one_goes_on_until_the_other_gives_audio()
    {
        _open = () => Add(mute: true);
        _sounds = true;
        for (var i = 0; i < 5; i++) HearsPlain();
        _echoFree[0].Mute = false;
        HearsPlain();
        HearsEchoFree();
        Assert.Single(_echoFree);
    }

    [Fact]
    public void Does_not_switch_during_a_command()
    {
        _recording = true;
        _sounds = true;
        ReadFor(TimeSpan.FromSeconds(5));
        Assert.Empty(_echoFree);
        // It begins while the other one opens.
        _recording = false;
        HearsPlain();
        _recording = true;
        Assert.All(ReadFor(TimeSpan.FromSeconds(5)), s => Assert.True(s > 0));
        _recording = false;
        HearsPlain();
        HearsEchoFree();
        _recording = true;
        _sounds = false;
        ReadFor(SwitchingMicrophone.Quiet * 2);
        HearsEchoFree();
        _recording = false;
        Read();
        HearsPlain();
    }

    [Theory]
    [InlineData(true, 0)]
    [InlineData(false, 0)]
    [InlineData(true, 1.5)]
    [InlineData(false, 1.5)]
    public void Misses_nothing_when_the_speaker_is_closed(bool error, double secondsAfterTheSound)
    {
        Play();
        _sounds = false;
        ReadFor(TimeSpan.FromSeconds(secondsAfterTheSound));
        HearsEchoFree();
        // Also during a command.
        _recording = true;
        var next = _plain.Next;
        if (error) _echoFree[0].Broken = new MicrophoneException("closed");
        else _echoFree[0].Mute = true;
        var heard = ReadFor(TimeSpan.FromSeconds(3));
        Assert.True(_echoFree[0].Disposed);
        Assert.Equal(Enumerable.Range(next, _plain.Next - next), heard.Select(s => (int)s));
        _recording = false;
        // No failure: the next sound is enough.
        Play();
        Assert.Empty(Warnings);
    }

    [Fact]
    public void Short_sounds_that_close_the_speaker_at_once_are_no_failures()
    {
        for (var i = 1; i <= 20; i++)
        {
            Play();
            Assert.Equal(i, _echoFree.Count);
            _sounds = false;
            _echoFree[^1].Broken = new MicrophoneException("closed");
            ReadFor(TimeSpan.FromSeconds(2));
        }
        Assert.Empty(Warnings);
    }

    [Fact]
    public void The_next_sound_right_after_the_speaker_was_closed_is_no_failure()
    {
        Play();
        _sounds = false;
        _echoFree[0].Broken = new MicrophoneException("closed");
        ReadFor(TimeSpan.FromSeconds(0.5));
        _sounds = true;
        ReadFor(TimeSpan.FromSeconds(1));
        HearsEchoFree();
        Assert.Equal(2, _echoFree.Count);
        Assert.Empty(Warnings);
    }

    [Fact]
    public void A_speaker_that_goes_away_is_no_failure_of_the_next_one()
    {
        _open = () => Add(broken: new MicrophoneException("gone"));
        _sounds = true;
        HearsPlain();
        HearsPlain();
        Assert.True(_echoFree[0].Disposed);
        _speaker = "b";
        _open = () => Add();
        ReadFor(TimeSpan.FromSeconds(1.5));
        HearsEchoFree();
        Assert.Empty(Warnings);
    }

    public static TheoryData<string> Failures => ["does not open", "no audio at first", "error at first", "no audio later", "error later"];

    [Theory]
    [MemberData(nameof(Failures))]
    public void Stays_with_the_plain_one_when_the_other_fails_and_tries_again_later(string how)
    {
        var error = new InvalidCastException("driver");
        var later = how.EndsWith("later", StringComparison.Ordinal);
        _open = () =>
        {
            var m = Add(mute: how == "no audio at first", broken: how == "error at first" ? error : null);
            return how == "does not open" ? throw error : m;
        };
        // Until it is known that it failed.
        var known = SwitchingMicrophone.Patience + SwitchingMicrophone.Playing;
        _sounds = true;
        void Fail()
        {
            HearsPlain();
            HearsPlain();
            HearsEchoFree();
            if (how == "error later") _echoFree[^1].Broken = error;
            else _echoFree[^1].Mute = true;
        }

        // One that had worked is tried again at once, one time.
        if (later)
        {
            Fail();
            while (_echoFree.Count == 1) Read();
            HearsPlain();
            HearsEchoFree();
            _echoFree[^1].Broken = error;
            ReadFor(known);
            _clock.Pass(SwitchingMicrophone.FirstRetry);
        }
        var (before, first) = later ? (2, SwitchingMicrophone.FirstRetry * 2) : (0, SwitchingMicrophone.FirstRetry);
        for (var (wait, tries) = (first, before + 1); tries <= before + 9; tries++)
        {
            if (later) Fail();
            else HearsPlain();
            Assert.Equal(tries, _echoFree.Count);
            var next = _plain.Next;
            Assert.Equal(Enumerable.Range(next, 1), ReadFor(known * 1.1).Select(s => (int)s).Take(1));
            HearsPlain();
            if (how != "does not open") Assert.True(_echoFree[^1].Disposed);
            // Left alone for almost the whole wait.
            _clock.Pass(wait - known * 1.5);
            HearsPlain();
            Assert.Equal(tries, _echoFree.Count);
            _clock.Pass(known * 1.5);
            wait = wait * 2 < SwitchingMicrophone.LastRetry ? wait * 2 : SwitchingMicrophone.LastRetry;
        }
        Assert.All(Warnings, w => Assert.Contains("no echo cancellation (", w));
        Assert.Equal(how == "no audio later" ? 2 : 1, Warnings.Count());
    }

    [Fact]
    public void Starts_with_a_short_wait_again_once_it_worked_or_with_another_speaker()
    {
        var known = SwitchingMicrophone.Playing * 1.2;
        var tries = 0;
        var works = false;
        _open = () => ++tries > 0 && works ? Add() : throw new MicrophoneException("busy");
        _sounds = true;
        ReadFor(known);
        _clock.Pass(SwitchingMicrophone.FirstRetry);
        ReadFor(known);
        Assert.Equal(2, tries);
        _clock.Pass(SwitchingMicrophone.FirstRetry);
        Read();
        Assert.Equal(2, tries);
        _speaker = "b";
        ReadFor(known);
        Assert.Equal(3, tries);
        works = true;
        _clock.Pass(SwitchingMicrophone.FirstRetry);
        Play();
        Assert.Single(Warnings);

        ReadFor(SwitchingMicrophone.Proven * 1.1);
        _echoFree[0].Broken = new MicrophoneException("busy");
        works = false;
        ReadFor(known * 2);
        HearsPlain();
        Assert.Equal(2, Warnings.Count());
        works = true;
        _clock.Pass(SwitchingMicrophone.FirstRetry);
        Play();
    }

    [Fact]
    public void Says_what_is_wrong_with_the_microphone_itself()
    {
        Play();
        _plain.Broken = new MicrophoneException("refused", denied: true);
        Assert.True(Assert.Throws<MicrophoneException>(() => Read()).Denied);
        Assert.Throws<MicrophoneException>(() =>
            new SwitchingMicrophone(() => Add(), () => throw new MicrophoneException("none"), () => false, () => null, () => false, _log.Add));
    }

    [Fact]
    public void Is_the_default_as_long_as_the_open_ones_are_and_closes_both()
    {
        Play();
        Assert.True(_microphone.IsDefault);
        _echoFree[0].IsDefault = false;
        Assert.False(_microphone.IsDefault);
        _echoFree[0].IsDefault = true;
        _plain.IsDefault = false;
        Assert.False(_microphone.IsDefault);
        _microphone.Dispose();
        Assert.True(_plain.Disposed && _echoFree[0].Disposed);
    }
}
