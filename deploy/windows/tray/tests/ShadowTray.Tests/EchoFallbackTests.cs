using Xunit;

namespace ShadowTray.Tests;

public sealed class EchoFallbackTests
{
    private sealed class Microphone(int samples, Exception? broken = null) : IMicrophone
    {
        public Exception? Broken = broken;
        public bool Disposed;
        public bool IsDefault => true;
        public int Read(short[] into) => Broken is { } e ? throw e : samples;
        public void Dispose() => Disposed = true;
    }

    private sealed class Clock : TimeProvider
    {
        private long _now;
        public override long GetTimestamp() => _now;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public void Pass(TimeSpan time) => _now += time.Ticks + 1;
    }

    private readonly Clock _clock = new();
    private const int EchoFree = 1, Plain = 2;
    private readonly List<string> _log = [];
    private Func<IMicrophone> _echoFree = () => new Microphone(EchoFree), _plain = () => new Microphone(Plain);
    private string? _speaker = "a";
    private readonly EchoFallback _fallback;

    public EchoFallbackTests() => _fallback = new EchoFallback(() => _echoFree(), () => _plain(), () => _speaker, _log.Add, _clock);

    private int Opened() => _fallback.Open().Read([]);

    [Fact]
    public void Listens_without_the_echo_when_that_works()
    {
        var inner = new Microphone(EchoFree);
        _echoFree = () => inner;
        var microphone = _fallback.Open();
        Assert.Equal(EchoFree, microphone.Read([]));
        Assert.True(microphone.IsDefault);
        // Lost after it worked for a while: the same again.
        _clock.Pass(EchoFallback.Proven);
        microphone.Read([]);
        inner.Broken = new MicrophoneException("gone");
        Assert.Throws<MicrophoneException>(() => microphone.Read([]));
        microphone.Dispose();
        Assert.True(inner.Disposed);
        inner.Broken = null;
        Assert.Equal(EchoFree, Opened());
        Assert.Empty(_log);
    }

    [Fact]
    public void Takes_the_plain_one_when_it_does_not_open_with_one_log_line_per_cause()
    {
        _echoFree = () => throw new MicrophoneException("there is no speaker");
        Assert.Equal(Plain, Opened());
        Assert.Equal(Plain, Opened());
        Assert.Contains("there is no speaker", Assert.Single(_log));
        _echoFree = () => throw new InvalidCastException("driver");
        Assert.Equal(Plain, Opened());
        Assert.Equal(2, _log.Count);
        _echoFree = () => new Microphone(EchoFree);
        Assert.Equal(EchoFree, Opened());
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(true, true)]
    [InlineData(false, true)]
    public void Takes_the_plain_one_when_it_fails_early(bool breaks, bool afterSomeSound)
    {
        for (var i = 0; i < 2; i++)
        {
            var samples = afterSomeSound ? 1 : 0;
            Exception? broken = null;
            _echoFree = () => new Changing(() => broken is { } e ? throw e : samples);
            var microphone = _fallback.Open();
            Assert.Equal(samples, microphone.Read([]));
            samples = 0;
            if (breaks) broken = new MicrophoneException("broken");
            else _clock.Pass(EchoFallback.Patience);
            Assert.Throws<MicrophoneException>(() => microphone.Read([]));
            // Still the plain one when that one failed too.
            var plain = _plain;
            _plain = () => throw new MicrophoneException("refused", denied: true);
            Assert.True(Assert.Throws<MicrophoneException>(_fallback.Open).Denied);
            _plain = plain;
            Assert.Equal(Plain, Opened());
        }
        Assert.Single(_log);
    }

    private sealed class Changing(Func<int> read) : IMicrophone
    {
        public bool IsDefault => true;
        public int Read(short[] into) => read();
        public void Dispose() { }
    }

    [Fact]
    public void Tries_again_after_a_while_that_gets_longer()
    {
        _echoFree = () => throw new MicrophoneException("busy");
        for (var wait = EchoFallback.FirstRetry; wait < EchoFallback.LastRetry; wait *= 2)
        {
            var microphone = _fallback.Open();
            _clock.Pass(wait * 0.9);
            Assert.True(microphone.IsDefault);
            _clock.Pass(wait * 0.1);
            Assert.False(microphone.IsDefault);
        }
        var last = _fallback.Open();
        _clock.Pass(EchoFallback.LastRetry);
        Assert.False(last.IsDefault);
        Assert.Single(_log);
        // Once it worked, from the start.
        _echoFree = () => new Microphone(EchoFree);
        var works = _fallback.Open();
        _clock.Pass(EchoFallback.Proven);
        works.Read([]);
        _echoFree = () => throw new MicrophoneException("busy");
        var again = _fallback.Open();
        _clock.Pass(EchoFallback.FirstRetry);
        Assert.False(again.IsDefault);
        Assert.Equal(2, _log.Count);
    }

    [Fact]
    public void Another_speaker_is_a_reason_to_open_again()
    {
        _speaker = null;
        _echoFree = () => throw new MicrophoneException("there is no speaker");
        var microphone = _fallback.Open();
        Assert.True(microphone.IsDefault);
        _speaker = "a";
        Assert.False(microphone.IsDefault);
        // The wait starts anew for it.
        _fallback.Open();
        _speaker = "b";
        microphone = _fallback.Open();
        _clock.Pass(EchoFallback.FirstRetry);
        Assert.False(microphone.IsDefault);
    }

    [Fact]
    public void Says_what_is_wrong_with_the_microphone_itself()
    {
        _echoFree = () => throw new MicrophoneException("x");
        _plain = () => throw new MicrophoneException("refused", denied: true);
        Assert.True(Assert.Throws<MicrophoneException>(_fallback.Open).Denied);
        Assert.Empty(_log);
    }
}
