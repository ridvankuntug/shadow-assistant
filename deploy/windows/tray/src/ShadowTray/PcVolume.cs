using System.Runtime.InteropServices;
using System.Text.Json;

namespace ShadowTray;

/// <summary>The default output device's master volume. An interface so tests never change the real one.</summary>
public interface IAudioEndpoint
{
    /// <summary>The master level, 0.0-1.0.</summary>
    float Level { get; }

    bool Muted { get; }

    void SetLevel(float scalar);

    void SetMuted(bool muted);
}

/// <summary>Opens the default output device.</summary>
public interface IAudioEndpoints
{
    /// <summary>The default render endpoint; null when there is none (no output device: <c>unsupported</c>).</summary>
    IAudioEndpoint? OpenDefault();
}

/// <summary>What one <c>pc_volume</c> call came to (<see cref="PcVolumeControl.Run"/>): the level after the call.</summary>
/// <param name="Code">A <see cref="PcResponseCodes"/> value.</param>
/// <param name="Already"><c>mute</c> / <c>unmute</c> that found the wanted state and changed nothing.</param>
public sealed record VolumeOutcome(string Code, int Percent = 0, bool Muted = false, bool Already = false)
{
    /// <summary><c>{percent, muted, already?}</c> for a <c>done</c> answer (docs/11 T77 decision 6).</summary>
    public JsonElement Data()
    {
        var d = new Dictionary<string, object> { ["percent"] = Percent, ["muted"] = Muted };
        if (Already) d["already"] = true;
        return JsonSerializer.SerializeToElement(d);
    }
}

/// <summary>
/// <c>pc_volume</c> (docs/11 T77 decision 2): Core Audio on the default output, no volume keys (2-point steps, no
/// absolute level, they need the input desktop). <c>set</c> is absolute and unmutes (T77.4); <c>up</c> / <c>down</c> = ±<see cref="Step"/>
/// points from the current level, clamped 0-100; <c>up</c> while muted also unmutes ("sesi aç" = "I want to hear
/// it"); <c>mute</c> / <c>unmute</c> are idempotent (<c>already</c> when nothing changed). Core Audio does not need
/// the desktop, so it runs while locked; a failure while locked is still answered <c>locked</c>.
/// </summary>
public sealed class PcVolumeControl
{
    public const int Step = 10;

    public static readonly IReadOnlySet<string> Ops = new HashSet<string>(StringComparer.Ordinal) { "set", "up", "down", "mute", "unmute" };

    private readonly IAudioEndpoints _endpoints;
    private readonly Func<bool> _isLocked;

    // Requests run in parallel (PcRequestDispatcher): read, change and the level answered are one step, so two
    // confirmed "up"s give +20, not +10 twice.
    private readonly object _gate = new();

    public PcVolumeControl(IAudioEndpoints endpoints, Func<bool> isLocked)
    {
        _endpoints = endpoints ?? throw new ArgumentNullException(nameof(endpoints));
        _isLocked = isLocked ?? throw new ArgumentNullException(nameof(isLocked));
    }

    /// <summary>Runs <paramref name="op"/> (checked: <paramref name="percent"/> 0-100 with <c>set</c> only). Never throws for audio errors.</summary>
    public VolumeOutcome Run(string op, int? percent)
    {
        lock (_gate) return RunLocked(op, percent);
    }

    private VolumeOutcome RunLocked(string op, int? percent)
    {
        try
        {
            var ep = _endpoints.OpenDefault();
            if (ep is null) return new VolumeOutcome(PcResponseCodes.Unsupported);
            var already = false;
            switch (op)
            {
                case "set":
                    if (percent is not { } p || p < 0 || p > 100) return new VolumeOutcome(PcResponseCodes.Rejected);
                    // The level first, then the unmute: the old, maybe loud, level is never heard.
                    ep.SetLevel(p / 100f);
                    if (ep.Muted) ep.SetMuted(false);
                    break;
                case "up":
                case "down":
                    var now = ToPercent(ep.Level);
                    var next = Math.Clamp(now + (op == "up" ? Step : -Step), 0, 100);
                    ep.SetLevel(next / 100f);
                    if (op == "up" && ep.Muted) ep.SetMuted(false);
                    break;
                case "mute":
                case "unmute":
                    var want = op == "mute";
                    if (ep.Muted == want) already = true;
                    else ep.SetMuted(want);
                    break;
                default:
                    return new VolumeOutcome(PcResponseCodes.Rejected);
            }
            return new VolumeOutcome(PcResponseCodes.Done, ToPercent(ep.Level), ep.Muted, already);
        }
        catch
        {
            return new VolumeOutcome(_isLocked() ? PcResponseCodes.Locked : PcResponseCodes.Failed);
        }
    }

    private static int ToPercent(float scalar) => Math.Clamp((int)Math.Round(scalar * 100f, MidpointRounding.AwayFromZero), 0, 100);
}

/// <summary>
/// Core Audio (<c>IMMDeviceEnumerator</c> → default render endpoint → <c>IAudioEndpointVolume</c>), plain COM
/// interop, no package. Opened anew for each call, so a changed default device is the one used.
/// </summary>
public sealed class CoreAudioEndpoints : IAudioEndpoints
{
    // HRESULT_FROM_WIN32(ERROR_NOT_FOUND): no render endpoint.
    private const int ENotFound = unchecked((int)0x80070490);

    public IAudioEndpoint? OpenDefault()
    {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        try
        {
            var hr = enumerator.GetDefaultAudioEndpoint(EDataFlow.Render, ERole.Multimedia, out var device);
            // Only "no endpoint" is unsupported; any other failure throws (the call answers locked / failed).
            if (hr == ENotFound) return null;
            Marshal.ThrowExceptionForHR(hr);
            if (device is null) throw new COMException("no default render endpoint object", hr);
            try
            {
                var iid = typeof(IAudioEndpointVolume).GUID;
                Marshal.ThrowExceptionForHR(device.Activate(ref iid, ClsCtxAll, IntPtr.Zero, out var obj));
                return new Endpoint((IAudioEndpointVolume)obj);
            }
            finally
            {
                Marshal.ReleaseComObject(device);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(enumerator);
        }
    }

    private const uint ClsCtxAll = 0x17;

    private sealed class Endpoint(IAudioEndpointVolume volume) : IAudioEndpoint
    {
        private static Guid NoContext = Guid.Empty;

        public float Level
        {
            get
            {
                Marshal.ThrowExceptionForHR(volume.GetMasterVolumeLevelScalar(out var v));
                return v;
            }
        }

        public bool Muted
        {
            get
            {
                Marshal.ThrowExceptionForHR(volume.GetMute(out var m));
                return m;
            }
        }

        public void SetLevel(float scalar) => Marshal.ThrowExceptionForHR(volume.SetMasterVolumeLevelScalar(Math.Clamp(scalar, 0f, 1f), ref NoContext));

        public void SetMuted(bool muted) => Marshal.ThrowExceptionForHR(volume.SetMute(muted, ref NoContext));
    }

    // Also used by WasapiMicrophone, EchoFreeMicrophone and SpeakerSound.
    internal enum EDataFlow
    {
        Render = 0,
        Capture = 1,
    }

    internal enum ERole
    {
        Console = 0,
        Multimedia = 1,
    }

    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorCom
    {
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig]
        int EnumAudioEndpoints(EDataFlow dataFlow, uint stateMask, out IMMDeviceCollection devices);

        [PreserveSig]
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice? endpoint);
    }

    [ComImport]
    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceCollection
    {
        [PreserveSig]
        int GetCount(out uint count);

        [PreserveSig]
        int Item(uint index, out IMMDevice device);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig]
        int Activate(ref Guid iid, uint clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);

        [PreserveSig]
        int OpenPropertyStore(uint access, out IntPtr properties);

        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    }

    /// <summary>The vtable up to <c>GetMute</c>, in the order of endpointvolume.h.</summary>
    [ComImport]
    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume
    {
        [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int GetChannelCount(out uint count);
        [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid context);
        [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
        [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
        [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
        [PreserveSig] int SetChannelVolumeLevel(uint channel, float levelDb, ref Guid context);
        [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
        [PreserveSig] int GetChannelVolumeLevel(uint channel, out float levelDb);
        [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
        [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
        [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }
}
