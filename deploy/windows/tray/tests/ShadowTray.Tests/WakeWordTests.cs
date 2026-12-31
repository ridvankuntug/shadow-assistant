using System.Text.Json;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>"Hey Shadow" (T42): the pipeline with a stand-in for the phrase model (wakeword/test-model), and the listener with made-up sound. No real microphone.</summary>
public sealed class WakeModelTests
{
    private static readonly string Features = Path.Combine(AppContext.BaseDirectory, "wakeword");
    internal static readonly string Folder = Path.Combine(AppContext.BaseDirectory, "wakeword-test");

    private static WakeModel Load(Func<WakeHead?>? personal = null) => new(Features, WakeModelFiles.Read(Folder), personal ?? (() => null));

    private static short[] Clip()
    {
        // As scripts write it: a 44-byte header, then the samples.
        var wav = File.ReadAllBytes(Path.Combine(Folder, "fixture.wav"));
        var samples = new short[(wav.Length - 44) / 2];
        Buffer.BlockCopy(wav, 44, samples, 0, samples.Length * 2);
        return samples;
    }

    private static List<double> Logits(WakeModel model, short[] clip)
    {
        var all = new List<double>();
        for (var i = 0; i + WakeModel.Step <= clip.Length; i += WakeModel.Step) all.Add(model.Logit(clip.AsSpan(i, WakeModel.Step)));
        return all;
    }

    [Fact]
    public void Gives_the_scores_of_the_page()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(Folder, "fixture.json")));
        // Written by the page's pipeline (ui/scripts/make-wake-standin.ts), step by step as here.
        var expected = doc.RootElement.GetProperty("stream").EnumerateArray().Select(e => e.GetDouble()).ToArray();
        using var model = Load();
        var logits = Logits(model, Clip());
        Assert.Equal(expected.Length, logits.Count);
        // The two start in different silence, which is gone after the window (16 steps) and the mel frames in front of it.
        for (var i = 26; i < expected.Length; i++) Assert.InRange(logits[i], expected[i] - 0.05, expected[i] + 0.05);
        Assert.True(expected[26..].Max() - expected[26..].Min() > 10); // it would not be a comparison otherwise
    }

    [Fact]
    public void The_phrase_in_the_clip_is_heard_once_also_right_after_a_reset()
    {
        using var model = Load();
        foreach (var clip in new[] { Clip(), Clip()[(3 * WakeListener.Rate / 2)..] })
        {
            var woke = 0;
            model.Reset();
            var listener = new WakeListener(model);
            listener.Woke += _ => woke++;
            listener.Feed(clip);
            listener.Feed(new short[3 * WakeListener.Rate]);
            Assert.Equal(1, woke);
        }
    }

    [Fact]
    public void A_personal_head_counts_only_for_this_very_model()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(Folder, "hey_shadow.json")));
        var own = WakeHead.Parse(doc.RootElement)!;
        var never = own with { Bias = own.Bias - 100 };
        WakeHead? personal = null;
        using var model = Load(() => personal);
        var clip = Clip();
        double Best()
        {
            model.Reset();
            return Logits(model, clip).Max();
        }
        var best = Best();
        Assert.True(best > 0);
        model.Hit(new short[WakeModel.Step]);
        Assert.InRange(model.Score, 0, 1);
        Assert.Equal(own.Version, model.Version);
        foreach (var other in new[] { never with { Version = "other" }, never with { Sha256 = "00" }, never with { Weights = [1] } })
        {
            personal = other;
            Assert.Equal(best, Best(), 3);
        }
        personal = never;
        Assert.Equal(best - 100, Best(), 3);
    }

    [Fact]
    public void No_phrase_model_comes_with_the_tray() =>
        Assert.Equal(["embedding_model.onnx", "melspectrogram.onnx"], Directory.GetFiles(Features).Select(Path.GetFileName).Order());

    [Theory]
    [InlineData("null")]
    [InlineData("""{"version":"1","sha256":"a","weights":[],"bias":0}""")]
    [InlineData("""{"version":"1","sha256":"a","weights":[1]}""")]
    [InlineData("""{"version":1,"sha256":"a","weights":[1],"bias":0}""")]
    [InlineData("""{"version":"1","sha256":"a","weights":[1e99],"bias":0}""")]
    [InlineData("""{"version":"1","sha256":"a","weights":[1],"bias":0,"threshold":1}""")]
    [InlineData("""{"version":"1","sha256":"a","weights":[1],"bias":0,"threshold":"0.5"}""")]
    public void A_broken_head_is_none(string json)
    {
        using var doc = JsonDocument.Parse(json);
        Assert.Null(WakeHead.Parse(doc.RootElement));
    }
}

public sealed class WakeListenerTests
{
    private const int Second = WakeListener.Rate;

    /// <summary>A step is the phrase when it holds this sample.</summary>
    private const short Phrase = 12345;

    private sealed class Scorer : IWakeScorer
    {
        public int Resets { get; private set; }
        public int Steps { get; private set; }
        public bool Hit(ReadOnlySpan<short> step)
        {
            Steps++;
            return step.Contains(Phrase);
        }
        public double Score { get; set; } = 0.9;
        public string Version => "7";
        public void Reset() => Resets++;
        public void Dispose() { }
    }

    private readonly Scorer _scorer = new();
    private readonly WakeListener _listener;
    private readonly Random _random = new(1);
    private readonly List<byte[]?> _ended = [];
    private int _woke;
    private WakeSound? _sound;
    private double _hum;

    public WakeListenerTests()
    {
        _listener = new WakeListener(_scorer);
        _listener.Woke += sound =>
        {
            _woke++;
            _sound = sound;
        };
        _listener.Ended += _ended.Add;
        Room(3);
    }

    /// <summary>A fan: a strong 50 Hz hum and some noise, plus speech-like sound when asked.</summary>
    private short[] Sound(double seconds, int voice = 0)
    {
        var s = new short[(int)(seconds * Second)];
        for (var i = 0; i < s.Length; i++)
        {
            _hum += 2 * Math.PI * 50 / Second;
            var syllable = Math.Abs(Math.Sin(2 * Math.PI * 2 * i / Second));
            s[i] = (short)(900 * Math.Sin(_hum) + _random.Next(-60, 61) + voice * syllable * Math.Sin(2 * Math.PI * 700 * i / Second));
        }
        return s;
    }

    private void Room(double seconds) => _listener.Feed(Sound(seconds));

    private void Say(double seconds) => _listener.Feed(Sound(seconds, voice: 1500));

    /// <summary>Two steps with the phrase, then the rest of it.</summary>
    private void HeyShadow(int steps = 2)
    {
        var s = Sound(steps * WakeModel.Step / (double)Second, voice: 1500);
        for (var i = 0; i < steps; i++) s[i * WakeModel.Step + 5] = Phrase;
        _listener.Feed(s);
    }

    private static double Seconds(byte[]? wav) => (wav!.Length - 44) / 2.0 / Second;

    /// <summary>The samples in the sound that woke it.</summary>
    private short[] Woken()
    {
        var wav = _sound!.Wav();
        var samples = new short[(wav.Length - 44) / 2];
        Buffer.BlockCopy(wav, 44, samples, 0, samples.Length * 2);
        return samples;
    }

    [Fact]
    public void What_woke_it_is_the_last_three_seconds_and_half_a_second_after()
    {
        var fed = new List<short>();
        void Feed(short[] s)
        {
            fed.AddRange(s);
            _listener.Feed(s);
        }
        _listener.Paused = true; // starts at a full step, with nothing heard
        _listener.Paused = false;
        Feed(Sound(8 * WakeModel.Step * 7 / (double)Second));
        var phrase = Sound(2 * WakeModel.Step / (double)Second, voice: 1500);
        phrase[5] = phrase[WakeModel.Step + 5] = Phrase;
        _scorer.Score = 0.83;
        Feed(phrase);
        Assert.Equal((0.83, "7"), (_sound!.Score, _sound.Model));
        var detection = fed.Count;
        const int before = 37 * WakeModel.Step; // 2.96 s
        Assert.Equal(fed[(detection - before)..], Woken());
        Feed(Sound(2));
        Assert.Equal(fed[(detection - before)..(detection + Second / 2)], Woken());
    }

    [Fact]
    public void What_was_heard_before_a_pause_or_a_recording_is_not_kept()
    {
        _listener.Paused = true;
        _listener.Paused = false;
        HeyShadow();
        Assert.Equal(2 * WakeModel.Step, Woken().Length);
        _listener.Cancel();
        var kept = Woken();
        Room(1); // no part of the wake that was dropped
        Assert.Equal(kept, Woken());
        Room(1.5);
        HeyShadow();
        Assert.InRange(Woken().Length, 2 * WakeModel.Step + 1, (int)(2.7 * Second));
    }

    [Fact]
    public void One_step_is_not_enough_two_are()
    {
        HeyShadow(steps: 1);
        Room(1);
        Assert.Equal(0, _woke);
        HeyShadow();
        Assert.Equal(1, _woke);
    }

    [Fact]
    public void The_command_in_the_same_breath_is_recorded_from_the_detection_until_silence()
    {
        HeyShadow();
        Say(2);
        Room(1.2);
        Assert.Empty(_ended);
        Room(0.6);
        // 2 s of speech, 1.5 s of silence; nothing of the phrase.
        Assert.InRange(Seconds(Assert.Single(_ended)), 3.4, 3.7);
    }

    [Fact]
    public void A_pause_after_the_phrase_and_within_the_command_is_allowed()
    {
        HeyShadow();
        Say(0.3); // the end of the phrase
        Room(3);
        Say(1);
        Room(1.2);
        Say(1);
        Assert.Empty(_ended);
        Room(2);
        Assert.InRange(Seconds(Assert.Single(_ended)), 7.8, 8.4);
    }

    [Fact]
    public void Nothing_said_ends_after_eight_seconds_without_a_recording()
    {
        HeyShadow();
        Say(0.1);
        Room(7.7);
        Assert.Empty(_ended);
        Room(0.5);
        Assert.Null(Assert.Single(_ended));
    }

    [Fact]
    public void A_user_who_waits_for_the_window_is_waited_for()
    {
        HeyShadow();
        Say(0.1);
        Room(6);
        Assert.Empty(_ended);
        Say(1);
        Room(2);
        Assert.NotNull(Assert.Single(_ended));
    }

    [Theory]
    [InlineData(0.1, 0.3)] // the end of the phrase, a short gap, "dur"
    [InlineData(0, 0.5)]
    public void A_single_short_word_in_the_same_breath_is_sent(double gap, double voice)
    {
        HeyShadow();
        if (gap > 0)
        {
            Say(0.1);
            Room(gap + 0.1);
        }
        Say(voice);
        Room(2);
        Assert.NotNull(Assert.Single(_ended));
    }

    [Theory]
    [InlineData(0.24)] // hardly longer than the end of the phrase
    [InlineData(0.36)]
    public void Hardly_anything_after_the_phrase_is_sent_too_but_waited_for_more(double voice)
    {
        HeyShadow();
        Say(voice);
        Room(6);
        Assert.Empty(_ended);
        Room(2);
        Assert.NotNull(Assert.Single(_ended));
    }

    /// <summary>Typing or a mouse: 20 ms, seven times a second, as loud as the speech.</summary>
    private void Clicks(double seconds)
    {
        var s = Sound(seconds);
        for (var i = 0; i < s.Length; i++)
        {
            if (i % (Second / 7) < Second / 50) s[i] = (short)(s[i] + _random.Next(-3000, 3001));
        }
        _listener.Feed(s);
    }

    [Fact]
    public void Clicks_are_no_command_and_do_not_hold_it_open()
    {
        HeyShadow();
        Clicks(8.1);
        Assert.Null(Assert.Single(_ended));
        HeyShadow();
        Say(1);
        Clicks(2);
        Assert.NotNull(_ended[1]);
    }

    [Fact]
    public void A_television_behind_the_user_does_not_hold_it_open()
    {
        HeyShadow();
        Say(2);
        for (var i = 0; i < 8; i++) _listener.Feed(Sound(0.25, voice: 200)); // well above the room, far below the user
        Assert.InRange(Seconds(Assert.Single(_ended)), 3.2, 4);
    }

    [Fact]
    public void A_recording_ends_after_thirty_seconds()
    {
        HeyShadow();
        Say(32);
        Assert.Equal(30, Seconds(Assert.Single(_ended)), 1);
    }

    [Fact]
    public void A_fan_that_gets_louder_does_not_hold_the_recording_open()
    {
        HeyShadow();
        Say(1);
        var loud = Sound(8);
        for (var i = 0; i < loud.Length; i++) loud[i] *= 3;
        _listener.Feed(loud);
        Assert.InRange(Seconds(Assert.Single(_ended)), 4.2, 8.2);
    }

    [Fact]
    public void Two_seconds_of_rest_after_the_phrase()
    {
        HeyShadow();
        _listener.Cancel();
        Room(0.5);
        HeyShadow();
        Assert.Equal(1, _woke);
        Room(1.6);
        HeyShadow();
        Assert.Equal(2, _woke);
        Assert.Empty(_ended);
    }

    [Fact]
    public void Paused_hears_nothing_and_starts_afresh()
    {
        HeyShadow(steps: 1);
        _listener.Paused = true;
        var steps = _scorer.Steps;
        HeyShadow();
        Assert.Equal((0, steps), (_woke, _scorer.Steps));
        var resets = _scorer.Resets;
        _listener.Paused = false;
        Assert.Equal(resets + 1, _scorer.Resets);
        HeyShadow(steps: 1); // the one before the pause does not count
        Assert.Equal(0, _woke);
        HeyShadow();
        // Nothing from during or before the pause is in the recording.
        _listener.Paused = true; // the page listens now: the recording goes on
        Say(1);
        Room(2);
        Assert.InRange(Seconds(Assert.Single(_ended)), 2.4, 2.7);
    }

    [Fact]
    public void A_press_sends_what_was_said_never_the_phrase_alone()
    {
        HeyShadow();
        Say(1);
        _listener.Finish();
        Assert.InRange(Seconds(_ended[0]), 0.9, 1.1);
        _listener.Finish();
        Assert.Single(_ended);
        Room(2);
        HeyShadow();
        _listener.Finish();
        Assert.Null(_ended[1]);
        Room(2);
        HeyShadow();
        Say(0.16); // the end of the phrase
        _listener.Finish();
        Assert.Null(_ended[2]);
    }

    [Fact]
    public void What_is_left_of_Shadows_own_voice_is_no_command_but_stays_in_the_recording()
    {
        HeyShadow();
        Say(0.48);
        Room(2);
        Assert.NotNull(Assert.Single(_ended)); // the limits without speech
        _ended.Clear();

        _listener.Speaking = true;
        HeyShadow();
        _listener.Speaking = false; // what counts is the moment of the detection
        Say(0.48);
        Room(3);
        Assert.Empty(_ended); // the user pauses first
        Say(1);
        Room(2);
        Assert.InRange(Seconds(Assert.Single(_ended)), 6, 6.7);

        _listener.Speaking = true;
        HeyShadow();
        Say(0.48);
        Room(8);
        Assert.Null(_ended[1]);
        Room(1);
        HeyShadow();
        Say(1.4); // in one breath
        Room(2);
        Assert.InRange(Seconds(_ended[2]), 2.7, 3.2);
    }

    [Fact]
    public void A_lost_microphone_ends_it_as_if_nothing_was_said()
    {
        HeyShadow();
        Say(2);
        _listener.Abort();
        Assert.Null(Assert.Single(_ended));
        _listener.Abort();
        Assert.Single(_ended);
    }

    [Fact]
    public void The_recording_is_a_16_kHz_mono_wav()
    {
        var wav = WakeListener.Wav([1, -2]);
        Assert.Equal(48, wav.Length);
        Assert.Equal("RIFF", System.Text.Encoding.ASCII.GetString(wav, 0, 4));
        Assert.Equal("WAVEfmt ", System.Text.Encoding.ASCII.GetString(wav, 8, 8));
        Assert.Equal(40, BitConverter.ToInt32(wav, 4));
        Assert.Equal((1, 16000, 32000), (BitConverter.ToInt16(wav, 22), BitConverter.ToInt32(wav, 24), BitConverter.ToInt32(wav, 28)));
        Assert.Equal(4, BitConverter.ToInt32(wav, 40));
        Assert.Equal((1, -2), (BitConverter.ToInt16(wav, 44), BitConverter.ToInt16(wav, 46)));
    }
}

public sealed class WakeServiceTests : IDisposable
{
    private sealed class Scorer(Action disposed) : IWakeScorer
    {
        public bool Hit(ReadOnlySpan<short> step) => step[0] == 1;
        public double Score => 1;
        public string Version => "1";
        public void Reset() { }
        public void Dispose() => disposed();
    }

    private sealed class Microphone(WakeServiceTests test) : IMicrophone
    {
        public volatile bool Default = true;
        public volatile Exception? Broken;
        public short Value = test._loudSteps > 0 ? (short)1 : (short)0;
        private readonly Random _noise = new(1);
        private int _step;
        public bool IsDefault => Default;
        public int Read(short[] into)
        {
            if (Broken is { } e) throw e;
            Array.Fill(into, Value, 0, WakeModel.Step);
            // Two seconds of room, the phrase (two steps), then so many loud steps.
            if (Value == 1 && test._loudSteps > 0 && ++_step is var n && n > 25 + 2)
            {
                var loud = n <= 25 + 2 + test._loudSteps;
                for (var i = 0; i < WakeModel.Step; i++) into[i] = (short)(loud ? _noise.Next(-3000, 3000) : 0);
            }
            else if (test._loudSteps > 0 && _step <= 25) into[0] = 0;
            return WakeModel.Step;
        }
        public void Dispose() => Interlocked.Decrement(ref test._openNow);
    }

    private readonly System.Collections.Concurrent.ConcurrentQueue<string> _log = new();
    private readonly System.Collections.Concurrent.ConcurrentQueue<byte[]?> _ended = new();
    private readonly WakeService _service;
    private volatile Microphone? _microphone;
    private volatile Exception? _openFails, _loadFails;
    private volatile Action? _opening;
    private int _opened, _openNow, _loadedNow, _loads, _woke, _loudSteps;

    public WakeServiceTests() => _service = new WakeService(() =>
    {
        if (_loadFails is { } e) throw e;
        Interlocked.Increment(ref _loads);
        Interlocked.Increment(ref _loadedNow);
        return new Scorer(() => Interlocked.Decrement(ref _loadedNow));
    }, () =>
    {
        Interlocked.Increment(ref _opened);
        _opening?.Invoke();
        if (_openFails is { } e) throw e;
        Interlocked.Increment(ref _openNow);
        return _microphone = new Microphone(this);
    }, _ => Interlocked.Increment(ref _woke), _ended.Enqueue, _log.Enqueue, TimeSpan.FromMilliseconds(20));

    public void Dispose() => _service.Dispose();

    private static void Until(Func<bool> done) => Assert.True(SpinWait.SpinUntil(done, TimeSpan.FromSeconds(10)));

    [Fact]
    public void The_microphone_is_open_and_the_model_loaded_only_while_it_is_on()
    {
        Assert.Equal((WakeState.Off, 0), (_service.State, _opened));
        _service.On = true;
        Until(() => _service.State == WakeState.Listening && _openNow == 1);
        _service.On = false;
        Until(() => _service.State == WakeState.Off && _openNow == 0 && _loadedNow == 0);
        _service.On = true;
        Until(() => _openNow == 1);
        _service.Dispose();
        Assert.Equal((0, 0), (_openNow, _loadedNow));
    }

    [Fact]
    public void Without_a_microphone_it_tries_again_with_one_log_line_per_cause()
    {
        _openFails = new MicrophoneException("none");
        _service.On = true;
        Until(() => _opened > 3);
        Assert.Equal(WakeState.NoMicrophone, _service.State);
        _openFails = new MicrophoneException("refused", denied: true);
        Until(() => _service.State == WakeState.Denied);
        _openFails = new InvalidCastException("driver");
        Until(() => _log.Count == 3);
        _openFails = null;
        Until(() => _service.State == WakeState.Listening);
        _microphone!.Broken = new MicrophoneException("none");
        Until(() => _openNow == 1 && _microphone.Broken is null);
        Assert.Equal(4, _log.Count);
    }

    /// <summary>What an unanswered question of an antivirus does.</summary>
    [Fact]
    public void An_open_call_that_does_not_return_is_seen_from_outside()
    {
        using var answered = new ManualResetEventSlim();
        _opening = () => answered.Wait(TimeSpan.FromSeconds(10));
        _service.On = true;
        Until(() => _opened == 1);
        Assert.Equal((true, 0L), (_service.WaitingForAudio, _service.Heard));
        // Locking the PC meanwhile: not wanted any more, nothing to wait for.
        _service.On = false;
        Assert.False(_service.WaitingForAudio);
        _service.On = true;
        answered.Set();
        Until(() => _service.Heard > 0);
        _service.On = false;
        Until(() => _service.State == WakeState.Off && _openNow == 0);
        Assert.False(_service.WaitingForAudio);
    }

    [Fact]
    public void A_microphone_with_an_error_is_not_waited_for()
    {
        _openFails = new MicrophoneException("none");
        _service.On = true;
        Until(() => _service.State == WakeState.NoMicrophone);
        Until(() => !_service.WaitingForAudio);
        _openFails = new MicrophoneException("silent", silent: true);
        var opened = _opened;
        Until(() => _opened > opened + 1); // the last one with the other error is over
        opened = _opened;
        Until(() =>
        {
            Assert.True(_service.WaitingForAudio);
            return _opened > opened + 2;
        });
    }

    [Fact]
    public void A_microphone_lost_during_the_recording_ends_it()
    {
        _service.On = true;
        Until(() => _microphone is not null);
        _microphone!.Value = 1;
        Until(() => _woke == 1);
        _microphone.Broken = new MicrophoneException("gone");
        Until(() => _ended.Count == 1);
        Assert.Null(_ended.Single());
    }

    [Fact]
    public void Follows_another_default_microphone()
    {
        _service.On = true;
        Until(() => _microphone is not null);
        _microphone!.Default = false;
        Until(() => _opened == 2 && _openNow == 1 && _service.State == WakeState.Listening);
    }

    [Fact]
    public void Paused_before_or_after_the_start_counts()
    {
        _service.Paused = true;
        _service.On = true;
        Until(() => _microphone is not null);
        _microphone!.Value = 1;
        Thread.Sleep(200);
        Assert.Equal(0, _woke);
        _service.Paused = false;
        Until(() => _woke == 1);
    }

    [Fact]
    public void A_missing_runtime_is_named_also_inside_another_error()
    {
        Assert.Contains("Visual C++", WakeService.LoadProblem(new TypeInitializationException("x", new DllNotFoundException("y"))));
        Assert.DoesNotContain("Visual C++", WakeService.LoadProblem(new FileNotFoundException("y")));
    }

    [Fact]
    public void Another_model_is_loaded_in_place_of_the_old_one_also_after_one_that_failed()
    {
        _service.On = true;
        Until(() => _loads == 1 && _service.State == WakeState.Listening);
        _service.Reload();
        Until(() => _loads == 2 && _openNow == 1 && _loadedNow == 1);
        _loadFails = new InvalidDataException("sha256");
        _service.Reload();
        Until(() => _service.State == WakeState.Broken && _openNow == 0);
        _loadFails = null;
        _service.Reload();
        Until(() => _service.State == WakeState.Listening);
        Assert.Equal(1, _loadedNow);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void That_Shadow_speaks_reaches_a_listener_that_opens_later(bool speaking)
    {
        _loudSteps = 6; // 0.48 s behind the phrase
        _service.Speaking = speaking;
        _service.On = true;
        Until(() => !_ended.IsEmpty);
        Assert.Equal(speaking, _ended.First() is null);
    }

    [Fact]
    public void Another_model_waits_for_the_end_of_a_running_recording()
    {
        _service.On = true;
        Until(() => _microphone is not null);
        _microphone!.Value = 1;
        Until(() => _woke == 1);
        _service.Paused = true; // as while the page shows the turn
        _service.Reload();
        Thread.Sleep(200);
        Assert.Equal((1, 0), (_loads, _ended.Count));
        _service.Finish();
        Until(() => _loads == 2 && _loadedNow == 1);
        Assert.Null(Assert.Single(_ended)); // nothing was said yet
    }

    [Fact]
    public void A_model_that_does_not_load_is_said_once_and_never_opens_the_microphone()
    {
        _loadFails = new DllNotFoundException("onnxruntime");
        _service.On = true;
        Until(() => _service.State == WakeState.Broken);
        Assert.Equal(0, _opened);
        Assert.Contains("onnxruntime", Assert.Single(_log));
        _service.On = false;
        Until(() => _service.State == WakeState.Off);
    }
}

public sealed class WakeStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-wake-" + Guid.NewGuid().ToString("N"));
    private readonly List<string> _log = [];
    private string File => Path.Combine(_dir, "wake.json");

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private WakeStore Open() => new(File, _log.Add);

    [Fact]
    public void On_without_a_file_and_keeps_the_switch_and_the_head()
    {
        var store = Open();
        Assert.True(store.Enabled);
        Assert.Null(store.Head);
        store.SetHead(null);
        Assert.False(System.IO.File.Exists(File)); // nothing changed
        store.SetHead(new WakeHead("1", "ab", [0.25f, -1f], 0.5f, 0.6));
        store.SetEnabled(false);
        store = Open();
        Assert.False(store.Enabled);
        Assert.Equal([0.25f, -1f], store.Head!.Weights);
        Assert.Equal(("1", "ab", 0.5f, 0.6), (store.Head.Version, store.Head.Sha256, store.Head.Bias, store.Head.Threshold));
        store.SetHead(null);
        Assert.Null(Open().Head);
        Assert.False(Open().Enabled);
        Assert.Empty(_log);
    }

    [Fact]
    public void Pauses_in_a_call_unless_switched_off_and_keeps_the_ignored_programs()
    {
        Directory.CreateDirectory(_dir);
        // A file from before the switch.
        System.IO.File.WriteAllText(File, """{"enabled":false,"head":null}""");
        var store = Open();
        Assert.True(store.PauseInCall);
        Assert.Empty(store.Ignored);
        store.SetPauseInCall(false);
        store.SetIgnored("obs64", true);
        store.SetIgnored("OBS64", true);
        store.SetIgnored("Discord", true);
        store = Open();
        Assert.False(store.PauseInCall);
        Assert.False(store.Enabled);
        Assert.Equal(["OBS64", "Discord"], store.Ignored);
        store.SetIgnored("obs64", false);
        store.SetPauseInCall(true);
        store = Open();
        Assert.True(store.PauseInCall);
        Assert.Equal(["Discord"], store.Ignored);
        System.IO.File.WriteAllText(File, """{"pauseInCall":1,"ignoredPrograms":[2,"a"]}""");
        Assert.True(Open().PauseInCall);
        Assert.Equal(["a"], Open().Ignored);
        Assert.Empty(_log);
    }

    [Theory]
    [InlineData("nonsense")]
    [InlineData("[]")]
    public void A_broken_file_means_on_without_a_head(string content)
    {
        Directory.CreateDirectory(_dir);
        System.IO.File.WriteAllText(File, content);
        Assert.True(Open().Enabled);
        Assert.Null(Open().Head);
        Assert.NotEmpty(_log);
    }

    [Theory]
    [InlineData(false, false, false, true, WakeState.Off, "\"Hey Shadow\" ile uyandır")]
    [InlineData(true, false, false, false, WakeState.Listening, "\"Hey Shadow\" ile uyandır (dinliyor)")]
    [InlineData(true, true, false, false, WakeState.Off, "\"Hey Shadow\" ile uyandır (oyun modunda kapalı)")]
    [InlineData(true, false, true, false, WakeState.Off, "\"Hey Shadow\" ile uyandır (Pi'nin arayüzü eski)")]
    [InlineData(true, false, false, false, WakeState.NoMicrophone, "\"Hey Shadow\" ile uyandır (mikrofon yok)")]
    [InlineData(true, false, false, true, WakeState.Off, "\"Hey Shadow\" ile uyandır (model yok)")]
    public void The_menu_says_whether_it_listens(bool wanted, bool gameMode, bool oldPage, bool noModel, WakeState state, string text) =>
        Assert.Equal(text, WakeText.Menu(wanted, gameMode, oldPage, noModel, state));

    [Theory]
    [InlineData(true, false, "Discord", "\"Hey Shadow\" ile uyandır (duraklatıldı: Discord mikrofonu kullanıyor)")]
    [InlineData(true, false, "", "\"Hey Shadow\" ile uyandır (duraklatıldı: başka bir program mikrofonu kullanıyor)")]
    [InlineData(true, true, "Discord", "\"Hey Shadow\" ile uyandır (oyun modunda kapalı)")]
    [InlineData(false, false, "Discord", "\"Hey Shadow\" ile uyandır")]
    public void The_menu_says_who_has_the_microphone(bool wanted, bool gameMode, string usedBy, string text) =>
        Assert.Equal(text, WakeText.Menu(wanted, gameMode, false, false, WakeState.Off, usedBy));
}

public sealed class WakeModelStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-wake-model-" + Guid.NewGuid().ToString("N"));
    private readonly List<string> _log = [];
    private int _changed;
    private static readonly byte[] Network = File.ReadAllBytes(Path.Combine(WakeModelTests.Folder, "hey_shadow.onnx"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private WakeModelStore Open() => new(_dir, () => _changed++, _log.Add);

    private static WakeModelInfo Info(string? sha = null, string version = "1")
    {
        sha ??= Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(Network));
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(new { version, sha256 = sha, weights = new[] { 1 }, bias = 0, frames = 16 }));
        return WakeModelInfo.Parse(doc.RootElement)!;
    }

    private string[] Files => Directory.Exists(_dir) ? [.. Directory.GetFiles(_dir).Select(p => Path.GetFileName(p)!).Order()] : [];

    [Fact]
    public void Nothing_stored_is_no_model_and_no_word_about_it()
    {
        var store = Open();
        Assert.False(store.Has);
        Assert.False(store.Offer(null));
        Assert.Empty(_log);
        Assert.Equal(0, _changed);
    }

    [Fact]
    public void The_model_of_the_Core_is_asked_for_once_and_there_at_the_next_start()
    {
        var store = Open();
        Assert.True(store.Offer(Info()));
        Assert.False(store.Has);
        store.Store(Network);
        Assert.True(store.Has);
        Assert.Equal(["hey_shadow.json", "hey_shadow.onnx"], Files);
        store = Open();
        Assert.True(store.Has);
        Assert.False(store.Offer(Info()));
        Assert.Equal(1, _changed);
        // The same network with another description: no loading.
        Assert.False(store.Offer(Info(version: "2")));
        Assert.Equal(2, _changed);
        Assert.Equal("2", WakeModelFiles.Read(_dir).Info.Head.Version);
    }

    [Fact]
    public void Another_model_or_none_drops_the_old_one()
    {
        var store = Open();
        store.Offer(Info());
        store.Store(Network);
        Assert.True(store.Offer(Info(new string('a', 64))));
        Assert.False(store.Has);
        Assert.Empty(Files);
        store.Store(Network); // not the one that was named
        Assert.False(store.Has);
        Assert.Empty(Files);
        Assert.Contains("sha256", _log[^1]);
        store.Offer(Info());
        store.Store(Network);
        Assert.False(store.Offer(null));
        Assert.False(store.Has);
        Assert.Empty(Files);
        store.Store(Network); // nobody asked
        Assert.Empty(Files);
    }

    [Fact]
    public void A_changed_file_is_never_loaded()
    {
        var store = Open();
        store.Offer(Info());
        store.Store(Network);
        File.WriteAllBytes(Path.Combine(_dir, "hey_shadow.onnx"), [.. Network, 0]);
        Assert.Throws<InvalidDataException>(() => WakeModelFiles.Read(_dir));
        _log.Clear();
        store = Open();
        Assert.False(store.Has);
        Assert.Single(_log);
        Assert.Empty(Files);
        Assert.True(store.Offer(Info())); // so it is loaded again
    }
}
