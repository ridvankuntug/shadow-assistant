using System.Buffers.Binary;

namespace ShadowTray;

/// <summary>
/// "Hey Shadow" in a running stream (T42): waits for the phrase and then records the command itself, because the user may say
/// both in one breath. The recording starts at the detection, which comes when the phrase has just been said, so the phrase
/// is not in it. All times are counted in samples; the page uses the same (ui/src/wake/command.ts). The audio stays in memory. Any thread; the events come on the
/// feeding thread, inside the lock: handlers only pass them on.
/// </summary>
public sealed class WakeListener
{
    public const int Rate = 16000;
    private const int Step = WakeModel.Step;
    /// <summary>Steps in a row at or above the threshold.</summary>
    private const int HitsNeeded = 2;
    /// <summary>After the phrase, no other one for this long.</summary>
    private const int RestSteps = 2 * Rate / Step;
    /// <summary>Where the loudest of the phrase is looked for, before the detection.</summary>
    private const int PhraseLength = Rate * 8 / 10;
    /// <summary>
    /// The end of the phrase itself may still come after the detection: voice counts after this time, or after a first
    /// <see cref="PhraseGap"/>.
    /// </summary>
    private const int PhraseTail = Rate * 3 / 10, PhraseGap = Rate / 10;
    /// <summary>So much voice after that is a command ("dur").</summary>
    private const int CommandVoice = Rate / 10;
    /// <summary>
    /// The phrase alone leaves at most 0.2 s of voice after the detection (measured) and is never sent. With more, a short
    /// word may have followed without a gap: sent as well.
    /// </summary>
    private const int PhraseVoice = Rate * 22 / 100;
    /// <summary>
    /// In dB: what is so much quieter than the loudest of the phrase and the command is not the user, who speaks to the
    /// microphone, but e.g. a television.
    /// </summary>
    private const double Background = 15;
    private const int EndSilence = Rate * 3 / 2, MaxLength = Rate * 30;
    /// <summary>The user may first wait for the window to open, which takes a few seconds when the page has to load.</summary>
    private const int NothingSaid = Rate * 8;

    /// <summary>
    /// Heard while Shadow spoke: its voice goes on until the speech has stopped and the room is quiet. No sound counts as
    /// voice this long, but it is kept in the recording (docs/20 "While Shadow speaks").
    /// </summary>
    private const int OwnVoice = Rate / 2;

    /// <summary>Steps kept from before a detection, for <see cref="WakeSound"/>: 3 s.</summary>
    private const int HeardSteps = 3 * Rate / Step;

    private readonly IWakeScorer _scorer;
    private readonly object _gate = new();
    private readonly short[] _step = new short[Step];
    private int _filled;
    private readonly VoiceLevel _level = new();
    private int _hits, _rest;
    /// <summary>The last steps listened to, a ring; <see cref="_heardSteps"/> were written since it was cleared.</summary>
    private readonly short[] _heard = new short[HeardSteps * Step];
    private int _heardSteps;
    private bool _paused, _speaking;

    /// <summary>The recording; null while waiting for the phrase.</summary>
    private List<short>? _recording;
    /// <summary>Samples since the detection, of voice in them and in the command, and since the last voice.</summary>
    private int _since, _sound, _voice, _silence;
    /// <summary>The phrase itself is over.</summary>
    private bool _phraseOver;
    /// <summary>Nothing counts as voice until so many samples after the detection.</summary>
    private int _ownVoice;
    private double _loudest;
    /// <summary>What woke it, until it has the sound after the detection too.</summary>
    private WakeSound? _wokeBy;

    /// <summary>The phrase was heard; the recording runs. With the sound that did it.</summary>
    public event Action<WakeSound>? Woke;

    /// <summary>The recording ended: a WAV file, or null when nothing was said after the phrase.</summary>
    public event Action<byte[]?>? Ended;

    public WakeListener(IWakeScorer scorer) => _scorer = scorer ?? throw new ArgumentNullException(nameof(scorer));

    /// <summary>Shadow speaks now and is listened over, so its own voice may be in what follows the phrase.</summary>
    public bool Speaking
    {
        set { lock (_gate) _speaking = value; }
    }

    /// <summary>
    /// While true the audio is dropped unheard (the page records, or Shadow speaks and is not to be listened over). A
    /// recording goes on.
    /// </summary>
    public bool Paused
    {
        get { lock (_gate) return _paused; }
        set
        {
            lock (_gate)
            {
                if (_paused == value) return;
                _paused = value;
                if (_recording is null) Forget();
            }
        }
    }

    /// <summary>The phrase was heard and what follows is being recorded.</summary>
    public bool Recording
    {
        get { lock (_gate) return _recording is not null; }
    }

    /// <summary>Drops a recording, without <see cref="Ended"/>.</summary>
    public void Cancel()
    {
        lock (_gate)
        {
            if (_recording is null) return;
            _recording = null;
            Forget();
        }
    }

    /// <summary>The microphone is gone: a recording ends as if nothing was said. Half a command is not sent.</summary>
    public void Abort()
    {
        lock (_gate)
        {
            if (_recording is not null) End(said: false);
            else Forget();
        }
    }

    /// <summary>
    /// Ends a recording now (a press of the talk key). Handed over only if something was said, by the same measure as after
    /// the silence: the end of the phrase alone is no command.
    /// </summary>
    public void Finish()
    {
        lock (_gate)
        {
            if (_recording is not null) End(Said);
        }
    }

    public void Feed(ReadOnlySpan<short> samples)
    {
        lock (_gate)
        {
            while (!samples.IsEmpty)
            {
                var n = Math.Min(samples.Length, Step - _filled);
                samples[..n].CopyTo(_step.AsSpan(_filled));
                samples = samples[n..];
                _filled += n;
                if (_filled < Step) return;
                _filled = 0;
                OnStep();
            }
        }
    }

    private bool Said => _voice >= CommandVoice || _sound > PhraseVoice;

    private void OnStep()
    {
        if (_rest > 0) _rest--;
        if (_recording is not null) Record();
        else if (!_paused) Listen();
    }

    private void Listen()
    {
        for (var i = 0; i < Step; i += VoiceLevel.Frame) _level.Add(_step.AsSpan(i, VoiceLevel.Frame));
        _step.CopyTo(_heard, _heardSteps++ % HeardSteps * Step);
        _hits = _scorer.Hit(_step) ? _hits + 1 : 0;
        if (_hits < HitsNeeded || _rest > 0) return;
        _rest = RestSteps;
        _recording = new List<short>(10 * Rate);
        _since = _sound = _voice = _silence = 0;
        _phraseOver = false;
        _ownVoice = _speaking ? OwnVoice : 0;
        _loudest = _level.Loudest(PhraseLength);
        _wokeBy = new WakeSound(Heard(), _scorer.Score, _scorer.Version);
        Woke?.Invoke(_wokeBy);
    }

    /// <summary>The ring, oldest first.</summary>
    private short[] Heard()
    {
        if (_heardSteps <= HeardSteps) return _heard[..(_heardSteps * Step)];
        var oldest = _heardSteps % HeardSteps * Step;
        return [.. _heard.AsSpan(oldest), .. _heard.AsSpan(0, oldest)];
    }

    private void Record()
    {
        _recording!.AddRange(_step);
        if (_wokeBy?.Add(_step) == false) _wokeBy = null;
        for (var i = 0; i < Step; i += VoiceLevel.Frame)
        {
            var (level, voiceFrom) = _level.Add(_step.AsSpan(i, VoiceLevel.Frame));
            _loudest = Math.Max(_loudest, level);
            var voice = level > Math.Max(voiceFrom, _loudest - Background);
            _since += VoiceLevel.Frame;
            if (_since <= _ownVoice) continue;
            _silence = voice ? 0 : _silence + VoiceLevel.Frame;
            _phraseOver |= _since > PhraseTail || _silence >= PhraseGap;
            if (voice) _sound += VoiceLevel.Frame;
            if (voice && _phraseOver) _voice += VoiceLevel.Frame;
        }
        if (_voice < CommandVoice)
        {
            if (_since >= NothingSaid) End(Said);
        }
        else if (_silence >= EndSilence || _recording.Count >= MaxLength) End(said: true);
    }

    private void End(bool said)
    {
        var wav = said ? Wav(_recording!) : null;
        _recording = null;
        Forget();
        Ended?.Invoke(wav);
    }

    /// <summary>What was heard so far is no part of what comes next. The noise floor stays.</summary>
    private void Forget()
    {
        _filled = 0;
        _hits = 0;
        _wokeBy = null;
        _heardSteps = 0;
        Array.Clear(_heard);
        _scorer.Reset();
    }

    /// <summary>16 kHz mono 16-bit.</summary>
    public static byte[] Wav(List<short> samples)
    {
        ArgumentNullException.ThrowIfNull(samples);
        var data = samples.Count * 2;
        var wav = new byte[44 + data];
        "RIFF"u8.CopyTo(wav);
        BinaryPrimitives.WriteInt32LittleEndian(wav.AsSpan(4), 36 + data);
        "WAVEfmt "u8.CopyTo(wav.AsSpan(8));
        BinaryPrimitives.WriteInt32LittleEndian(wav.AsSpan(16), 16);
        BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(20), 1);
        BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(22), 1);
        BinaryPrimitives.WriteInt32LittleEndian(wav.AsSpan(24), Rate);
        BinaryPrimitives.WriteInt32LittleEndian(wav.AsSpan(28), Rate * 2);
        BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(32), 2);
        BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(34), 16);
        "data"u8.CopyTo(wav.AsSpan(36));
        BinaryPrimitives.WriteInt32LittleEndian(wav.AsSpan(40), data);
        for (var i = 0; i < samples.Count; i++) BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(44 + 2 * i), samples[i]);
        return wav;
    }
}

/// <summary>
/// Voice or room noise, by level: a fan hums all the time, so what counts is how far a frame is above the quietest
/// moment of the last seconds. Speech has such moments too (between words), so the floor holds while somebody talks and
/// still follows a fan that gets louder.
/// </summary>
public sealed class VoiceLevel
{
    /// <summary>20 ms.</summary>
    public const int Frame = 320;
    private const double Margin = 6;
    /// <summary>In dB of full scale; a muted microphone is below it.</summary>
    private const double LowestFloor = -75;
    private const int Middle = 5, FloorFrames = 4 * WakeListener.Rate / Frame;

    private readonly double[] _power = new double[Middle];
    private readonly double[] _levels = new double[FloorFrames];
    private long _frames;
    private short _last;

    /// <summary>Adds the next frame of the stream.</summary>
    /// <returns>The level in dB, and what is voice in this room starts at.</returns>
    public (double Level, double VoiceFrom) Add(ReadOnlySpan<short> frame)
    {
        // The difference to 0.97 of the sample before takes out most of a 50 Hz hum and leaves speech.
        double sum = 0;
        foreach (var s in frame)
        {
            var d = s - 0.97 * _last;
            sum += d * d;
            _last = s;
        }
        _power[_frames % Middle] = sum / Frame / (32768.0 * 32768.0) + 1e-12;
        // The middle one of 100 ms: a click or a key is shorter than half of it and does not show.
        var sorted = _power[..(int)Math.Min(_frames + 1, Middle)];
        Array.Sort(sorted);
        var level = Decibel(sorted[sorted.Length / 2]);
        _levels[_frames % FloorFrames] = level;
        _frames++;
        var floor = double.MaxValue;
        foreach (var l in _levels.AsSpan(0, (int)Math.Min(_frames, FloorFrames))) floor = Math.Min(floor, l);
        return (level, Math.Max(floor, LowestFloor) + Margin);
    }

    /// <summary>The highest level of the last samples.</summary>
    public double Loudest(int samples)
    {
        var loudest = LowestFloor;
        for (var i = 1; i <= Math.Min(samples / Frame, _frames); i++) loudest = Math.Max(loudest, _levels[(_frames - i) % FloorFrames]);
        return loudest;
    }

    private static double Decibel(double power) => 10 * Math.Log10(power);
}
