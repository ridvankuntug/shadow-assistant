using System.Runtime.InteropServices;
using static ShadowTray.CoreAudioEndpoints;

namespace ShadowTray;

/// <summary>
/// The microphone without the echo while the speaker plays something, the plain one otherwise: in silence there is no echo,
/// and Windows' canceller gives no audio when nothing has the speaker open. The plain one stays open all the time, and what
/// it hears is kept until the echo-free one has given audio too: when that one stops, nothing is missed. One thread.
/// </summary>
public sealed class SwitchingMicrophone : IMicrophone
{
    /// <summary>Speech and films have pauses; only after this long it goes back to the plain one.</summary>
    public static readonly TimeSpan Quiet = TimeSpan.FromSeconds(10);
    /// <summary>Without audio for this long the echo-free one does not work; less than WakeService waits.</summary>
    public static readonly TimeSpan Patience = TimeSpan.FromSeconds(3);
    /// <summary>The same when the speaker is silent: then it was closed.</summary>
    public static readonly TimeSpan Closed = TimeSpan.FromMilliseconds(500);
    /// <summary>The speaker counts as playing for this long after the last sound.</summary>
    public static readonly TimeSpan Playing = TimeSpan.FromSeconds(1);
    /// <summary>A sound this long after the echo-free one stopped is not the rest of what closed the speaker.</summary>
    public static readonly TimeSpan Rest = TimeSpan.FromMilliseconds(200);
    /// <summary>One that ran this long works.</summary>
    public static readonly TimeSpan Proven = TimeSpan.FromMinutes(1);
    /// <summary>After a failure; twice as long after each further one.</summary>
    public static readonly TimeSpan FirstRetry = TimeSpan.FromSeconds(30), LastRetry = TimeSpan.FromHours(1);

    private readonly Func<IMicrophone> _openEchoFree;
    private readonly Func<bool> _sounds, _recording;
    private readonly Func<string?> _speaker;
    private readonly Action<string> _log;
    private readonly TimeProvider _time;

    private readonly IMicrophone _plain;
    /// <summary>What <see cref="_plain"/> heard and nobody got yet; the oldest goes when it is full.</summary>
    private readonly short[] _kept = new short[WakeListener.Rate * 5];
    private int _count;
    private readonly short[] _buffer = new short[WakeListener.Rate];

    private IMicrophone? _echoFree;
    /// <summary>Whether <see cref="_echoFree"/> is the one that is listened to; before that it only has to show that it works.</summary>
    private bool _using;
    /// <summary>When the speaker was last heard, <see cref="_echoFree"/> opened, and last gave audio.</summary>
    private long? _sound;
    private long _opened, _heard;
    /// <summary>The speaker <see cref="_echoFree"/> was opened with, and whether it has given audio.</summary>
    private string? _with;
    private bool _gave;

    /// <summary>It stopped, and what the speaker does next shows whether that was a failure.</summary>
    private (long At, string Why)? _stopped;
    /// <summary>One that had worked was already tried again at once.</summary>
    private bool _again;
    /// <summary>When it failed, how long it is left alone, and with which speaker.</summary>
    private (long At, TimeSpan Wait, string? Speaker)? _failed;
    private TimeSpan _retry = FirstRetry;
    private string? _logged;
    private bool _told;

    /// <param name="sounds">Whether the default speaker plays something at this moment.</param>
    /// <param name="speaker">The id of the default speaker, or null.</param>
    /// <param name="recording">A command is being recorded: no switch without need.</param>
    /// <exception cref="MicrophoneException">The plain one does not open.</exception>
    public SwitchingMicrophone(Func<IMicrophone> echoFree, Func<IMicrophone> plain, Func<bool> sounds, Func<string?> speaker, Func<bool> recording,
        Action<string> log, TimeProvider? time = null)
    {
        _openEchoFree = echoFree;
        _sounds = sounds;
        _speaker = speaker;
        _recording = recording;
        _log = log;
        _time = time ?? TimeProvider.System;
        _plain = plain();
    }

    /// <summary>The echo-free one also ends with its speaker.</summary>
    public bool IsDefault => _plain.IsDefault && (!_using || _echoFree!.IsDefault);

    public int Read(short[] into)
    {
        if (_sounds()) _sound = Now;
        Keep(_plain.Read(_buffer));
        JudgeStop();
        var used = _using;
        if (_echoFree is not null)
        {
            if (ReadEchoFree(into) is var n and > 0) return n;
        }
        else if (SoundWithin(Playing) && _stopped is null && MayTry() && !_recording()) Open();
        return used && _using ? 0 : TakeKept(into);
    }

    public void Dispose()
    {
        _echoFree?.Dispose();
        _plain.Dispose();
    }

    private long Now => _time.GetTimestamp();

    private bool SoundWithin(TimeSpan time) => _sound is { } at && _time.GetElapsedTime(at) <= time;

    private void Keep(int samples)
    {
        var over = Math.Max(0, _count + samples - _kept.Length);
        Array.Copy(_kept, over, _kept, 0, _count - over);
        _count -= over;
        Array.Copy(_buffer, 0, _kept, _count, samples);
        _count += samples;
    }

    private int TakeKept(short[] into)
    {
        var n = Math.Min(_count, into.Length);
        Array.Copy(_kept, into, n);
        _count -= n;
        Array.Copy(_kept, n, _kept, 0, _count);
        return n;
    }

    /// <returns>What it gave if it is the one listened to, otherwise 0. It may be closed after that.</returns>
    private int ReadEchoFree(short[] into)
    {
        try
        {
            var n = _echoFree!.Read(_using ? into : _buffer);
            if (n == 0)
            {
                if (_time.GetElapsedTime(_heard) > (SoundWithin(Playing) ? Patience : Closed)) Stop("the echo canceller gives no audio");
                return 0;
            }
            _heard = Now;
            _gave = true;
            if (_time.GetElapsedTime(_opened) > Proven)
            {
                _logged = null;
                _retry = FirstRetry;
                _again = false;
            }
            var recording = _recording();
            if (!_using)
            {
                // From the next time on; the plain one has heard the same.
                _using = !recording;
                if (_using && !_told) _log("wake word: listening without what the speaker plays while it plays something");
                _told |= _using;
                return 0;
            }
            _count = 0;
            if (!SoundWithin(Quiet) && !recording) Close();
            return n;
        }
        catch (Exception e)
        {
            // Whatever a driver throws. If the microphone itself is gone, the plain one says so.
            Stop(Reason(e));
            return 0;
        }
    }

    private void Open()
    {
        _with = _speaker();
        _gave = false;
        try
        {
            _echoFree = _openEchoFree();
            _opened = _heard = Now;
        }
        catch (Exception e)
        {
            Stop(Reason(e));
        }
    }

    private void Close()
    {
        var microphone = _echoFree;
        _echoFree = null;
        _using = false;
        microphone?.Dispose();
    }

    private void Stop(string why)
    {
        _stopped = (Now, why);
        Close();
    }

    /// <summary>
    /// Whatever played may just have closed the speaker, which is no failure. It is one when the speaker still plays after it;
    /// but that may be the next sound already, so one that had worked gets a second try at once.
    /// </summary>
    private void JudgeStop()
    {
        if (_stopped is not { } s || _time.GetElapsedTime(s.At) < Playing) return;
        _stopped = null;
        if (_sound is not { } sound || _time.GetElapsedTime(s.At, sound) <= Rest)
        {
            _again = false;
            return;
        }
        if (_speaker() != _with) return;
        if (_gave && !_again)
        {
            _again = true;
            return;
        }
        if (_logged != s.Why) _log($"warning: wake word: no echo cancellation ({s.Why}); listening without it");
        _logged = s.Why;
        _failed = (Now, _retry, _with);
        _retry = _retry * 2 < LastRetry ? _retry * 2 : LastRetry;
    }

    private bool MayTry()
    {
        if (_failed is not { } f) return true;
        if (_speaker() != f.Speaker)
        {
            _failed = null;
            _retry = FirstRetry;
            return true;
        }
        return _time.GetElapsedTime(f.At) >= f.Wait;
    }

    private static string Reason(Exception e) => e is MicrophoneException ? e.Message : $"{e.GetType().Name}: {e.Message}";
}

/// <summary>
/// Whether the default speaker plays something: Windows' own level meter, which opens no stream. Not covered by unit tests,
/// like <see cref="WasapiMicrophone"/>. One thread.
/// </summary>
public sealed class SpeakerSound
{
    /// <summary>-60 dB; the noise of a running stream without sound is below.</summary>
    private const float Threshold = 0.001f;
    private static readonly TimeSpan DeviceCheck = TimeSpan.FromSeconds(2);

    private IAudioMeterInformation? _meter;
    private long? _checked;

    /// <summary>The default speaker, or null.</summary>
    public string? Id { get; private set; }

    /// <summary>False as well when there is no speaker or Windows does not say.</summary>
    public bool Now()
    {
        try
        {
            if (_checked is not { } at || TimeProvider.System.GetElapsedTime(at) > DeviceCheck)
            {
                _checked = TimeProvider.System.GetTimestamp();
                Find();
            }
            if (_meter is null) return false;
            WasapiMicrophone.Check(_meter.GetPeakValue(out var peak));
            return peak > Threshold;
        }
        catch (Exception e) when (e is MicrophoneException or COMException or InvalidCastException)
        {
            Release();
            return false;
        }
    }

    private void Release()
    {
        if (_meter is { } m) Marshal.ReleaseComObject(m);
        _meter = null;
        Id = null;
    }

    private void Find()
    {
        var device = WasapiMicrophone.Default(EDataFlow.Render, out var id);
        try
        {
            if (device is not null && id == Id) return;
            Release();
            if (device is null) return;
            var iid = typeof(IAudioMeterInformation).GUID;
            WasapiMicrophone.Check(device.Activate(ref iid, 0x17, IntPtr.Zero, out var o));
            _meter = (IAudioMeterInformation)o;
            Id = id;
        }
        finally
        {
            if (device is not null) Marshal.ReleaseComObject(device);
        }
    }

    /// <summary>The vtable of endpointvolume.h, up to what is used.</summary>
    [ComImport]
    [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioMeterInformation
    {
        [PreserveSig] int GetPeakValue(out float peak);
    }
}
