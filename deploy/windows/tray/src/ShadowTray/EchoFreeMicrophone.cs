using System.Runtime.InteropServices;
using static ShadowTray.CoreAudioEndpoints;

namespace ShadowTray;

/// <summary>
/// The default microphone without what the default speaker plays: Windows' own echo canceller (the Voice Capture DSP) opens
/// both devices itself. So "Hey Shadow" is heard while Shadow speaks (docs/20 "While Shadow speaks"). It gives no audio, or an
/// error, while no program has the speaker open (measured); <see cref="SwitchingMicrophone"/> sees to that. Not covered by
/// unit tests, like <see cref="WasapiMicrophone"/>.
/// </summary>
public sealed class EchoFreeMicrophone : IMicrophone
{
    private const uint Incomplete = 0x01000000;
    /// <summary>In samples: 200 ms, more than the DSP ever gives at once.</summary>
    private const int Chunk = WakeListener.Rate / 5;
    /// <summary>The DSP keeps only 100 ms (measured), so a thread of its own fetches it, and <see cref="Read"/> may be late.</summary>
    private static readonly TimeSpan Fetch = TimeSpan.FromMilliseconds(20);

    private readonly string _microphone, _speaker;
    private readonly IMediaObject _dsp;
    private readonly MediaBuffer _buffer;
    private readonly IntPtr _bufferCom;
    private readonly Thread _thread;
    private readonly ManualResetEvent _stop = new(false);
    private readonly object _gate = new();
    /// <summary>What was fetched and not read yet, at most 1 s.</summary>
    private readonly short[] _waiting = new short[WakeListener.Rate];
    private int _count;
    private Exception? _failed;

    private EchoFreeMicrophone(string microphone, string speaker, IMediaObject dsp)
    {
        _microphone = microphone;
        _speaker = speaker;
        _dsp = dsp;
        _buffer = new MediaBuffer(Chunk * 2);
        _bufferCom = Marshal.GetComInterfaceForObject<MediaBuffer, IMediaBuffer>(_buffer);
        _thread = new Thread(FetchAll) { IsBackground = true, Name = "echo-free microphone", Priority = ThreadPriority.AboveNormal };
        _thread.Start();
    }

    /// <exception cref="MicrophoneException">No microphone, no speaker, or Windows does not open them this way.</exception>
    public static EchoFreeMicrophone Open()
    {
        var microphone = Index(EDataFlow.Capture, out var microphoneId);
        var speaker = Index(EDataFlow.Render, out var speakerId);
        var dsp = (IMediaObject)new VoiceCaptureDsp();
        try
        {
            var settings = (IPropertyStore)dsp;
            Set(settings, Property.SystemMode, 0); // one microphone channel, with echo cancellation
            Set(settings, Property.DeviceIndexes, speaker << 16 | microphone);
            // Only the echo goes; what the model and the recognition hear stays as it is (measured with these values).
            Set(settings, Property.FeatureMode, true);
            Set(settings, Property.NoiseSuppression, 0);
            Set(settings, Property.AutomaticGain, false);
            Set(settings, Property.EchoSuppression, 2); // passes over what is left, the most there is
            Set(settings, Property.CenterClip, false);
            Set(settings, Property.NoiseFill, false);
            SetFormat(dsp);
            WasapiMicrophone.Check(dsp.AllocateStreamingResources());
            // The DSP looked the places up itself; a device that came or went meanwhile shifts them.
            if (Index(EDataFlow.Capture, out var microphoneNow) != microphone || Index(EDataFlow.Render, out var speakerNow) != speaker || microphoneNow != microphoneId || speakerNow != speakerId)
            {
                dsp.FreeStreamingResources();
                throw new MicrophoneException("the devices changed while it opened");
            }
            return new EchoFreeMicrophone(microphoneId, speakerId, dsp);
        }
        catch
        {
            Marshal.FinalReleaseComObject(dsp);
            throw;
        }
    }

    /// <summary>With another speaker the echo comes from there, so that counts as another device too.</summary>
    public bool IsDefault => WasapiMicrophone.DefaultId(EDataFlow.Capture) == _microphone && WasapiMicrophone.DefaultId(EDataFlow.Render) == _speaker;

    public int Read(short[] into)
    {
        lock (_gate)
        {
            if (_failed is { } e) throw e;
            var n = Math.Min(_count, into.Length);
            Array.Copy(_waiting, into, n);
            _count -= n;
            Array.Copy(_waiting, n, _waiting, 0, _count);
            return n;
        }
    }

    public void Dispose()
    {
        _stop.Set();
        // A driver that hangs keeps what it still uses.
        if (!_thread.Join(TimeSpan.FromSeconds(1))) return;
        _dsp.FreeStreamingResources();
        Marshal.FinalReleaseComObject(_dsp);
        Marshal.Release(_bufferCom);
        _buffer.Free();
        _stop.Dispose();
    }

    private void FetchAll()
    {
        try
        {
            while (!_stop.WaitOne(Fetch))
            {
                while (FetchOne()) { }
            }
        }
        catch (Exception e)
        {
            lock (_gate) _failed = e;
        }
    }

    /// <returns>Whether there is more.</returns>
    private bool FetchOne()
    {
        _buffer.Length = 0;
        var output = new OutputBuffer { Buffer = _bufferCom };
        WasapiMicrophone.Check(_dsp.ProcessOutput(0, 1, ref output, out _));
        var samples = _buffer.Length / 2;
        lock (_gate)
        {
            // Nobody reads: the oldest goes.
            var over = Math.Max(0, _count + samples - _waiting.Length);
            Array.Copy(_waiting, over, _waiting, 0, _count - over);
            _count -= over;
            Marshal.Copy(_buffer.Data, _waiting, _count, samples);
            _count += samples;
        }
        return samples > 0 && (output.Status & Incomplete) != 0;
    }

    /// <summary>The place of the default device among the active ones: the DSP knows devices only by that.</summary>
    private static int Index(EDataFlow flow, out string id)
    {
        const uint active = 1;
        id = WasapiMicrophone.DefaultId(flow) ?? throw new MicrophoneException(flow == EDataFlow.Capture ? "there is no microphone" : "there is no speaker");
        var all = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        IMMDeviceCollection? devices = null;
        try
        {
            WasapiMicrophone.Check(all.EnumAudioEndpoints(flow, active, out devices));
            WasapiMicrophone.Check(devices.GetCount(out var count));
            for (var i = 0; i < count; i++)
            {
                WasapiMicrophone.Check(devices.Item((uint)i, out var device));
                var hr = device.GetId(out var other);
                Marshal.ReleaseComObject(device);
                WasapiMicrophone.Check(hr);
                if (other == id) return i;
            }
            throw new MicrophoneException("the default device is not active");
        }
        finally
        {
            if (devices is not null) Marshal.ReleaseComObject(devices);
            Marshal.ReleaseComObject(all);
        }
    }

    private static void Set(IPropertyStore settings, Property property, int value) =>
        Set(settings, property, new Variant { Type = 3 /* VT_I4 */, Value = value });

    private static void Set(IPropertyStore settings, Property property, bool value) =>
        Set(settings, property, new Variant { Type = 11 /* VT_BOOL */, Value = value ? 0xFFFF : 0 });

    private static void Set(IPropertyStore settings, Property property, Variant value)
    {
        var key = new PropertyKey { Set = new Guid("6F52C567-0360-4BD2-9617-CCBF1421C939"), Id = (int)property };
        WasapiMicrophone.Check(settings.SetValue(ref key, ref value));
    }

    /// <summary>16 kHz, mono, 16 bit; one of the few formats it gives.</summary>
    private static void SetFormat(IMediaObject dsp)
    {
        var format = WasapiMicrophone.Format;
        var memory = Marshal.AllocCoTaskMem(Marshal.SizeOf<WasapiMicrophone.WaveFormat>());
        try
        {
            Marshal.StructureToPtr(format, memory, false);
            var type = new MediaType
            {
                Major = new Guid("73647561-0000-0010-8000-00AA00389B71"), // audio
                Sub = new Guid("00000001-0000-0010-8000-00AA00389B71"), // PCM
                FixedSize = 1,
                SampleSize = format.Align,
                FormatType = new Guid("05589F81-C356-11CE-BF01-00AA0055595A"), // WAVEFORMATEX
                FormatLength = (uint)Marshal.SizeOf<WasapiMicrophone.WaveFormat>(),
                Format = memory,
            };
            WasapiMicrophone.Check(dsp.SetOutputType(0, ref type, 0));
        }
        finally
        {
            Marshal.FreeCoTaskMem(memory);
        }
    }

    /// <summary>MFPKEY_WMAAECMA_*, wmcodecdsp.h.</summary>
    private enum Property
    {
        SystemMode = 2,
        DeviceIndexes = 4,
        FeatureMode = 5,
        NoiseSuppression = 8,
        AutomaticGain = 9,
        EchoSuppression = 10,
        CenterClip = 12,
        NoiseFill = 13,
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey
    {
        public Guid Set;
        public int Id;
    }

    /// <summary>PROPVARIANT with a number or a truth value.</summary>
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct Variant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public int Value;
    }

    /// <summary>DMO_MEDIA_TYPE.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct MediaType
    {
        public Guid Major, Sub;
        public int FixedSize, Temporal;
        public uint SampleSize;
        public Guid FormatType;
        public IntPtr Unknown;
        public uint FormatLength;
        public IntPtr Format;
    }

    /// <summary>DMO_OUTPUT_DATA_BUFFER.</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct OutputBuffer
    {
        public IntPtr Buffer;
        public uint Status;
        public long Time, Duration;
    }

    /// <summary>Where the DSP writes to.</summary>
    private sealed class MediaBuffer(int size) : IMediaBuffer
    {
        public IntPtr Data { get; } = Marshal.AllocHGlobal(size);
        public int Length { get; set; }

        public int SetLength(uint length)
        {
            Length = (int)length;
            return 0;
        }

        public int GetMaxLength(out uint length)
        {
            length = (uint)size;
            return 0;
        }

        /// <summary>The caller may leave out either.</summary>
        public int GetBufferAndLength(IntPtr buffer, IntPtr length)
        {
            if (buffer != IntPtr.Zero) Marshal.WriteIntPtr(buffer, Data);
            if (length != IntPtr.Zero) Marshal.WriteInt32(length, Length);
            return 0;
        }

        public void Free() => Marshal.FreeHGlobal(Data);
    }

    [ComImport]
    [Guid("745057C7-F353-4F2D-A7EE-58434477730E")]
    private class VoiceCaptureDsp
    {
    }

    [ComImport]
    [Guid("59EFF8B9-938C-4A26-82F2-95CB84CDC837")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMediaBuffer
    {
        [PreserveSig] int SetLength(uint length);
        [PreserveSig] int GetMaxLength(out uint length);
        [PreserveSig] int GetBufferAndLength(IntPtr buffer, IntPtr length);
    }

    [ComImport]
    [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out Variant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref Variant value);
    }

    /// <summary>The vtable in the order of mediaobj.h; methods not used have no real signature.</summary>
    [ComImport]
    [Guid("D8AD0F58-5494-4102-97C5-EC798E59BCF4")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMediaObject
    {
        [PreserveSig] int GetStreamCount();
        [PreserveSig] int GetInputStreamInfo();
        [PreserveSig] int GetOutputStreamInfo();
        [PreserveSig] int GetInputType();
        [PreserveSig] int GetOutputType();
        [PreserveSig] int SetInputType();
        [PreserveSig] int SetOutputType(uint stream, ref MediaType type, uint flags);
        [PreserveSig] int GetInputCurrentType();
        [PreserveSig] int GetOutputCurrentType();
        [PreserveSig] int GetInputSizeInfo();
        [PreserveSig] int GetOutputSizeInfo();
        [PreserveSig] int GetInputMaxLatency();
        [PreserveSig] int SetInputMaxLatency();
        [PreserveSig] int Flush();
        [PreserveSig] int Discontinuity();
        [PreserveSig] int AllocateStreamingResources();
        [PreserveSig] int FreeStreamingResources();
        [PreserveSig] int GetInputStatus();
        [PreserveSig] int ProcessInput();
        [PreserveSig] int ProcessOutput(uint flags, uint count, ref OutputBuffer output, out uint status);
    }
}
