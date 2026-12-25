using System.Runtime.InteropServices;
using static ShadowTray.CoreAudioEndpoints;

namespace ShadowTray;

/// <summary>An open microphone: 16 kHz, mono, 16 bit. Disposing it closes it. One thread.</summary>
public interface IMicrophone : IDisposable
{
    /// <summary>What arrived since the last call; 0 when nothing did.</summary>
    /// <exception cref="MicrophoneException">The device is gone.</exception>
    int Read(short[] into);

    /// <summary>Whether it is still the default microphone.</summary>
    bool IsDefault { get; }
}

/// <summary>Why there is no microphone.</summary>
/// <param name="denied">Windows' privacy setting (or another rule) refuses it.</param>
/// <param name="silent">It opened, but gives nothing.</param>
public sealed class MicrophoneException(string message, bool denied = false, bool silent = false) : Exception(message)
{
    public bool Denied => denied;
    public bool Silent => silent;
}

/// <summary>
/// The default microphone in shared mode (WASAPI, plain COM interop as in <see cref="CoreAudioEndpoints"/>): other programs
/// use it at the same time. Windows converts to 16 kHz mono itself. Not covered by unit tests: it would take a real device.
/// </summary>
public sealed class WasapiMicrophone : IMicrophone
{
    private const int NotFound = unchecked((int)0x80070490), AccessDenied = unchecked((int)0x80070005);
    private const uint ClsCtxAll = 0x17, AutoConvertPcm = 0x80000000, DefaultQuality = 0x08000000, Silent = 2;
    /// <summary>One second, in 100 ns: so late may <see cref="Read"/> come without a gap.</summary>
    private const long Buffer = 10_000_000;

    /// <summary>16 kHz, mono, 16 bit.</summary>
    internal static WaveFormat Format => new() { Tag = 1, Channels = 1, Rate = WakeListener.Rate, BytesPerSecond = WakeListener.Rate * 2, Align = 2, Bits = 16 };

    private readonly string _id;
    private readonly IAudioClient _client;
    private readonly IAudioCaptureClient _capture;

    private WasapiMicrophone(string id, IAudioClient client, IAudioCaptureClient capture)
    {
        _id = id;
        _client = client;
        _capture = capture;
    }

    /// <exception cref="MicrophoneException">None, refused, or it does not start.</exception>
    public static WasapiMicrophone Open()
    {
        var device = Default(EDataFlow.Capture, out var id) ?? throw new MicrophoneException("there is no microphone");
        IAudioClient? client = null;
        try
        {
            var iid = typeof(IAudioClient).GUID;
            Check(device.Activate(ref iid, ClsCtxAll, IntPtr.Zero, out var o));
            client = (IAudioClient)o;
            var format = Format;
            Check(client.Initialize(0, AutoConvertPcm | DefaultQuality, Buffer, 0, ref format, IntPtr.Zero));
            iid = typeof(IAudioCaptureClient).GUID;
            Check(client.GetService(ref iid, out o));
            Check(client.Start());
            return new WasapiMicrophone(id, client, (IAudioCaptureClient)o);
        }
        catch
        {
            if (client is not null) Marshal.ReleaseComObject(client);
            throw;
        }
        finally
        {
            Marshal.ReleaseComObject(device);
        }
    }

    public bool IsDefault => DefaultId(EDataFlow.Capture) == _id;

    public int Read(short[] into)
    {
        var read = 0;
        while (true)
        {
            Check(_capture.GetNextPacketSize(out var next));
            if (next == 0 || read + next > into.Length) return read;
            Check(_capture.GetBuffer(out var data, out var frames, out var flags, IntPtr.Zero, IntPtr.Zero));
            if ((flags & Silent) != 0) Array.Clear(into, read, (int)frames);
            else Marshal.Copy(data, into, read, (int)frames);
            Check(_capture.ReleaseBuffer(frames));
            read += (int)frames;
        }
    }

    public void Dispose()
    {
        _client.Stop();
        Marshal.ReleaseComObject(_capture);
        Marshal.ReleaseComObject(_client);
    }

    /// <summary>The default device of that kind, or null when there is none.</summary>
    internal static string? DefaultId(EDataFlow flow)
    {
        if (Default(flow, out var id) is not { } device) return null;
        Marshal.ReleaseComObject(device);
        return id;
    }

    internal static IMMDevice? Default(EDataFlow flow, out string id)
    {
        id = "";
        var all = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        try
        {
            var hr = all.GetDefaultAudioEndpoint(flow, ERole.Console, out var device);
            if (hr == NotFound) return null;
            Check(hr);
            if (device is not null) Check(device.GetId(out id));
            return device;
        }
        finally
        {
            Marshal.ReleaseComObject(all);
        }
    }

    internal static void Check(int hr)
    {
        if (hr >= 0) return;
        throw hr == AccessDenied
            ? new MicrophoneException("Windows refuses the microphone (Settings > Privacy > Microphone)", denied: true)
            : new MicrophoneException($"the microphone failed (0x{hr:X8})");
    }

    /// <summary>WAVEFORMATEX.</summary>
    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    internal struct WaveFormat
    {
        public ushort Tag, Channels;
        public uint Rate, BytesPerSecond;
        public ushort Align, Bits, Extra;
    }

    /// <summary>The vtable in the order of audioclient.h; methods not used have no real signature.</summary>
    [ComImport]
    [Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint flags, long buffer, long period, ref WaveFormat format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long period, out long shortest);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr devicePosition, IntPtr time);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }
}
