using System.Runtime.InteropServices;
using System.Text.Json;
using static ShadowTray.CoreAudioEndpoints;

namespace ShadowTray;

/// <summary>What one program plays, as in Windows' volume mixer.</summary>
public interface ISoundSession
{
    /// <summary>The program on that speaker; Windows keeps the volume under this name, also for its next start.</summary>
    string Id { get; }
    /// <summary>This one session of it.</summary>
    string Instance { get; }
    /// <summary>0 to 1.</summary>
    float Volume { get; set; }
}

public interface ISoundSessions
{
    /// <summary>What plays now on the default speaker.</summary>
    IReadOnlyList<ISoundSession> Playing();

    /// <summary>All of all speakers, also the silent ones.</summary>
    IReadOnlyList<ISoundSession> All();
}

/// <summary>
/// Turns the other programs down while Shadow listens to the user: what a video leaves in the microphone would count as
/// speech, so the recording would not end. The volumes from before are in a file until they are back, because Windows keeps
/// a program's volume: neither a crash of the tray nor the end of the program may leave it low. On a thread of its own, as
/// Windows' audio may hang.
/// </summary>
public sealed class OtherSounds : IDisposable
{
    /// <summary>-26 dB. With -16 dB the recording ended in time, but words of a film were still written into the command.</summary>
    public const float Factor = 0.05f;
    /// <summary>Never low for longer, whatever the page says; the longest recording is the page's, 60 s.</summary>
    public static readonly TimeSpan Longest = TimeSpan.FromSeconds(70);
    /// <summary>How often a program is looked for that was gone when its volume was to come back.</summary>
    private static readonly TimeSpan Look = TimeSpan.FromSeconds(30);

    /// <param name="From">The volume before.</param>
    /// <param name="To">The volume it was given.</param>
    public sealed record Lowered(string Id, string Instance, float From, float To);

    private readonly ISoundSessions _sessions;
    private readonly string _path;
    private readonly Action<string> _log;
    private readonly TimeSpan _longest, _look;
    private readonly AutoResetEvent _changed = new(false);
    private readonly Thread _thread;
    private readonly List<Lowered> _lowered = [];
    private volatile bool _low, _stop;
    /// <summary>Counts how often <see cref="Low"/> was switched on.</summary>
    private volatile int _turn;
    /// <summary>The file was read, so it may be written.</summary>
    private bool _loaded;
    /// <summary>The file still names programs that have their volume back: another program held it.</summary>
    private bool _stale;
    private string? _logged;

    public OtherSounds(ISoundSessions sessions, string path, Action<string> log, TimeSpan? longest = null, TimeSpan? look = null)
    {
        _sessions = sessions ?? throw new ArgumentNullException(nameof(sessions));
        _path = path ?? throw new ArgumentNullException(nameof(path));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _longest = longest ?? Longest;
        _look = look ?? Look;
        _thread = new Thread(Run) { IsBackground = true, Name = "other sounds" };
        _thread.Start();
    }

    /// <summary>Whether they are to be low now; returns at once. One thread.</summary>
    public bool Low
    {
        set
        {
            if (_low == value) return;
            if (value) _turn++;
            _low = value;
            _changed.Set();
        }
    }

    /// <summary>The volumes are back when this returns, unless Windows' audio hangs.</summary>
    public void Dispose()
    {
        _stop = true;
        _changed.Set();
        _thread.Join(TimeSpan.FromSeconds(2));
    }

    private void Run()
    {
        // The turn that took too long: not again before the next one.
        var spent = 0;
        while (true)
        {
            Load();
            // From the last time, too: else the low volume would pass for the one from before.
            Try(Restore);
            if (_stop) return;
            var turn = _turn;
            if (!_low || turn == spent || !_loaded)
            {
                _changed.WaitOne(_lowered.Count > 0 || _stale || !_loaded ? _look : Timeout.InfiniteTimeSpan);
                continue;
            }
            Try(Lower);
            var since = TimeProvider.System.GetTimestamp();
            while (_low && !_stop && _turn == turn)
            {
                var left = _longest - TimeProvider.System.GetElapsedTime(since);
                if (left > TimeSpan.Zero) _changed.WaitOne(left);
                else
                {
                    spent = turn;
                    break;
                }
            }
        }
    }

    /// <summary>Whatever a driver throws: listening goes on without it, and so do the other programs.</summary>
    private void Try(Action action)
    {
        try
        {
            action();
        }
        catch (Exception e)
        {
            if (_logged != e.Message) _log($"warning: other sounds: {e.GetType().Name}: {e.Message}");
            _logged = e.Message;
        }
    }

    private void Lower()
    {
        List<(ISoundSession Session, float To)> found = [];
        foreach (var s in _sessions.Playing())
        {
            Try(() =>
            {
                var from = s.Volume;
                // Still low because Restore failed: that is not its volume from before.
                if (from <= 0.01f || _lowered.Exists(l => l.Instance == s.Instance || (l.Id == s.Id && IsLow(l, from)))) return;
                _lowered.Add(new Lowered(s.Id, s.Instance, from, from * Factor));
                found.Add((s, from * Factor));
            });
        }
        // First the file, then the volumes.
        if (found.Count == 0 || !Save()) return;
        foreach (var (session, to) in found) Try(() => session.Volume = to);
    }

    private static bool IsLow(Lowered l, float volume) => Math.Abs(volume - l.To) < 0.002f;

    /// <summary>What is not there now, or does not answer, stays in the list.</summary>
    private void Restore()
    {
        if (_stale) _stale = !Save();
        if (_lowered.Count == 0) return;
        HashSet<Lowered> done = [];
        foreach (var s in _sessions.All())
        {
            Try(() =>
            {
                var volume = s.Volume;
                if (_lowered.Find(l => l.Instance == s.Instance) is { } own)
                {
                    // Else the user has changed it meanwhile.
                    if (IsLow(own, volume)) s.Volume = own.From;
                    done.Add(own);
                }
                // Another session of the program starts with the volume Windows kept: the low one.
                else if (_lowered.Find(l => l.Id == s.Id && IsLow(l, volume)) is { } kept)
                {
                    s.Volume = kept.From;
                    done.Add(kept);
                }
            });
        }
        if (_lowered.RemoveAll(done.Contains) > 0) _stale = !Save();
    }

    private void Load()
    {
        if (_loaded) return;
        try
        {
            if (File.Exists(_path)) _lowered.AddRange(JsonSerializer.Deserialize<List<Lowered>>(File.ReadAllBytes(_path), JsonSerializerOptions.Web) ?? []);
            _loaded = true;
        }
        catch (JsonException e)
        {
            _log($"warning: could not read {_path}: {e.Message}");
            _loaded = true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Tried again: written over, a volume from before would be lost.
            Try(() => throw e);
        }
    }

    private bool Save() => TrayStateStore.TryWrite(_path, JsonSerializer.Serialize(_lowered, JsonSerializerOptions.Web), _log);
}

/// <summary>Windows' volume mixer (WASAPI). Not covered by unit tests, like <see cref="WasapiMicrophone"/>.</summary>
public sealed class WindowsSoundSessions : ISoundSessions
{
    private const uint ClsCtxAll = 0x17, ActiveDevices = 1;
    private const int ActiveSession = 1;

    public IReadOnlyList<ISoundSession> Playing()
    {
        List<ISoundSession> found = [];
        if (WasapiMicrophone.Default(EDataFlow.Render, out _) is { } device) Add(device, found, onlyPlaying: true);
        return found;
    }

    public IReadOnlyList<ISoundSession> All()
    {
        List<ISoundSession> found = [];
        var all = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        Check(all.EnumAudioEndpoints(EDataFlow.Render, ActiveDevices, out var devices));
        Check(devices.GetCount(out var count));
        for (var i = 0u; i < count; i++)
        {
            try
            {
                Check(devices.Item(i, out var device));
                Add(device, found, onlyPlaying: false);
            }
            catch (Exception)
            {
                // One speaker that does not answer must not keep the programs on the others low.
            }
        }
        return found;
    }

    /// <summary>The processes that record from a microphone now, of any; opens none (T105). Asked every second, so it frees what it got.</summary>
    public static IReadOnlyList<uint> Capturing()
    {
        List<uint> found = [];
        Exception? failed = null;
        var all = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        IMMDeviceCollection? devices = null;
        try
        {
            Check(all.EnumAudioEndpoints(EDataFlow.Capture, ActiveDevices, out devices));
            Check(devices.GetCount(out var count));
            for (var i = 0u; i < count; i++)
            {
                try
                {
                    Check(devices.Item(i, out var device));
                    AddCapturing(device, found);
                }
                catch (Exception e)
                {
                    // One that does not answer must not hide a call on another one.
                    failed = e;
                }
            }
        }
        finally
        {
            if (devices is not null) Marshal.ReleaseComObject(devices);
            Marshal.ReleaseComObject(all);
        }
        return found.Count == 0 && failed is not null ? throw failed : found;
    }

    private static void AddCapturing(IMMDevice device, List<uint> to)
    {
        object? manager = null;
        IAudioSessionEnumerator? sessions = null;
        try
        {
            var iid = typeof(IAudioSessionManager2).GUID;
            Check(device.Activate(ref iid, ClsCtxAll, IntPtr.Zero, out manager));
            Check(((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions));
            Check(sessions.GetCount(out var count));
            for (var i = 0; i < count; i++)
            {
                object? session = null;
                try
                {
                    Check(sessions.GetSession(i, out session));
                    if (session is not IAudioSessionControl2 control) continue;
                    Check(control.GetState(out var state));
                    if (state != ActiveSession) continue;
                    Check(control.GetProcessId(out var process));
                    to.Add(process);
                }
                catch (Exception)
                {
                    // Just ending.
                }
                finally
                {
                    if (session is not null) Marshal.ReleaseComObject(session);
                }
            }
        }
        finally
        {
            if (sessions is not null) Marshal.ReleaseComObject(sessions);
            if (manager is not null) Marshal.ReleaseComObject(manager);
            Marshal.ReleaseComObject(device);
        }
    }

    private static void Add(IMMDevice device, List<ISoundSession> to, bool onlyPlaying)
    {
        var iid = typeof(IAudioSessionManager2).GUID;
        Check(device.Activate(ref iid, ClsCtxAll, IntPtr.Zero, out var o));
        Check(((IAudioSessionManager2)o).GetSessionEnumerator(out var sessions));
        Check(sessions.GetCount(out var count));
        for (var i = 0; i < count; i++)
        {
            try
            {
                Check(sessions.GetSession(i, out var session));
                if (session is not IAudioSessionControl2 control || session is not ISimpleAudioVolume volume) continue;
                Check(control.GetState(out var state));
                if (onlyPlaying && state != ActiveSession) continue;
                Check(control.GetSessionIdentifier(out var id));
                Check(control.GetSessionInstanceIdentifier(out var instance));
                to.Add(new Session(id, instance, volume));
            }
            catch (Exception)
            {
                // Nor may one program that is just ending.
            }
        }
    }

    private static void Check(int hr) => Marshal.ThrowExceptionForHR(hr);

    private sealed class Session(string id, string instance, ISimpleAudioVolume volume) : ISoundSession
    {
        private static Guid _none = Guid.Empty;

        public string Id => id;
        public string Instance => instance;

        public float Volume
        {
            get
            {
                Check(volume.GetMasterVolume(out var level));
                return level;
            }
            set => Check(volume.SetMasterVolume(value, ref _none));
        }
    }

    // The vtables in the order of audiopolicy.h and audioclient.h, up to what is used; the other methods have no real signature.

    [ComImport]
    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        [PreserveSig] int GetAudioSessionControl();
        [PreserveSig] int GetSimpleAudioVolume();
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport]
    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }

    [ComImport]
    [Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out int state);
        [PreserveSig] int GetDisplayName();
        [PreserveSig] int SetDisplayName();
        [PreserveSig] int GetIconPath();
        [PreserveSig] int SetIconPath();
        [PreserveSig] int GetGroupingParam();
        [PreserveSig] int SetGroupingParam();
        [PreserveSig] int RegisterAudioSessionNotification();
        [PreserveSig] int UnregisterAudioSessionNotification();
        [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetProcessId(out uint id);
    }

    [ComImport]
    [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume
    {
        [PreserveSig] int SetMasterVolume(float level, ref Guid context);
        [PreserveSig] int GetMasterVolume(out float level);
    }
}
