using System.Text.Json;

namespace ShadowTray;

public enum WakeState
{
    /// <summary>Not wanted now; the microphone is closed.</summary>
    Off,
    Listening,
    NoMicrophone,
    /// <summary>Windows refuses the microphone.</summary>
    Denied,
    /// <summary>The model or its runtime does not load; tried again when switched on again.</summary>
    Broken,
}

/// <summary>
/// Keeps the microphone open for <see cref="WakeListener"/> while it is wanted (T42), on a thread of its own. Off = the
/// microphone is closed (Windows shows a sign while it is open) and the model is unloaded. Without a microphone it tries
/// again quietly, with one log line per cause.
/// </summary>
public sealed class WakeService : IDisposable
{
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(50), DeviceCheck = TimeSpan.FromSeconds(2), NoAudio = TimeSpan.FromSeconds(5);
    /// <summary>A microphone that worked this long may have its next failure logged again.</summary>
    private static readonly TimeSpan Settled = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan DefaultRetry = TimeSpan.FromSeconds(5);

    private readonly Func<IWakeScorer> _load;
    private readonly Func<IMicrophone> _open;
    private readonly Action<WakeSound> _woke;
    private readonly Action<byte[]?> _ended;
    private readonly Action<string> _log;
    private readonly TimeSpan _retry;
    private readonly AutoResetEvent _changed = new(false);
    private readonly HashSet<string> _logged = [];
    private readonly Thread _thread;
    private readonly object _pauseGate = new();
    private bool _paused, _speaking;
    private volatile bool _on, _stop, _reload;
    private volatile WakeState _state;
    private volatile WakeListener? _listener;
    private volatile bool _trying;
    private long _heard;

    /// <param name="woke">The phrase was heard, with the sound that did it; on the service's thread, like <paramref name="ended"/>.</param>
    /// <param name="ended">The recording after it: a WAV file, or null when nothing was said.</param>
    public WakeService(Func<IWakeScorer> load, Func<IMicrophone> open, Action<WakeSound> woke, Action<byte[]?> ended, Action<string> log, TimeSpan? retry = null)
    {
        _load = load ?? throw new ArgumentNullException(nameof(load));
        _open = open ?? throw new ArgumentNullException(nameof(open));
        _woke = woke ?? throw new ArgumentNullException(nameof(woke));
        _ended = ended ?? throw new ArgumentNullException(nameof(ended));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _retry = retry ?? DefaultRetry;
        _thread = new Thread(Run) { IsBackground = true, Name = "wake word" };
        _thread.Start();
    }

    public WakeState State => _state;

    /// <summary>
    /// The microphone is wanted, and no error says why it would give nothing. Also while the call that opens it does not
    /// return, which holds up only the service's own thread.
    /// </summary>
    public bool WaitingForAudio => _on && _trying;

    /// <summary>How often the microphone has given audio; only that it changes matters.</summary>
    public long Heard => Interlocked.Read(ref _heard);

    public bool On
    {
        get => _on;
        set
        {
            if (_on == value) return;
            _on = value;
            _changed.Set();
        }
    }

    /// <summary>A command is being recorded.</summary>
    public bool Recording => _listener is { Recording: true };

    /// <summary>See <see cref="WakeListener.Paused"/>; the microphone stays open for these moments.</summary>
    public bool Paused
    {
        set
        {
            // Together with the start in ListenWhileOn, or a new listener could keep the older of two values.
            lock (_pauseGate)
            {
                _paused = value;
                if (_listener is { } l) l.Paused = value;
            }
        }
    }

    /// <summary>See <see cref="WakeListener.Speaking"/>.</summary>
    public bool Speaking
    {
        set
        {
            lock (_pauseGate)
            {
                _speaking = value;
                if (_listener is { } l) l.Speaking = value;
            }
        }
    }

    /// <summary>Another model: loads it if it is on, now or when it is switched on. A running recording ends first.</summary>
    public void Reload()
    {
        _reload = true;
        _changed.Set();
    }

    public void Cancel() => _listener?.Cancel();

    public void Finish() => _listener?.Finish();

    private void Run()
    {
        while (!_stop)
        {
            if (_on) ListenWhileOn();
            _state = WakeState.Off;
            if (!_on && !_stop) _changed.WaitOne();
        }
    }

    private bool Go => _on && !_stop && (!_reload || _listener is { Recording: true });

    /// <summary>With one model, until it is not wanted any more or there is another one.</summary>
    private void ListenWhileOn()
    {
        _reload = false;
        IWakeScorer scorer;
        try
        {
            scorer = _load();
        }
        catch (Exception e)
        {
            LogOnce("error: wake word: " + LoadProblem(e));
            _state = WakeState.Broken;
            while (Go) _changed.WaitOne();
            return;
        }
        using (scorer)
        {
            var listener = new WakeListener(scorer);
            listener.Woke += _woke;
            listener.Ended += _ended;
            lock (_pauseGate)
            {
                _listener = listener;
                listener.Paused = _paused;
                listener.Speaking = _speaking;
            }
            while (Go)
            {
                _trying = true;
                try
                {
                    using var microphone = _open();
                    Listen(microphone, listener);
                }
                catch (Exception e)
                {
                    // Anything a driver throws ends here; the thread must go on.
                    _trying = e is MicrophoneException { Silent: true };
                    _state = e is MicrophoneException { Denied: true } ? WakeState.Denied : WakeState.NoMicrophone;
                    LogOnce($"warning: wake word: {(e is MicrophoneException ? e.Message : $"{e.GetType().Name}: {e.Message}")}; trying again");
                    listener.Abort();
                    if (Go) _changed.WaitOne(_retry);
                }
            }
            _trying = false;
            listener.Abort();
            _listener = null;
        }
    }

    /// <summary>Until it is not wanted any more or another microphone is the default.</summary>
    private void Listen(IMicrophone microphone, WakeListener listener)
    {
        _state = WakeState.Listening;
        LogOnce("wake word: listening on the default microphone");
        var buffer = new short[WakeListener.Rate];
        long opened = Environment.TickCount64, heard = opened, check = opened;
        while (Go)
        {
            var n = microphone.Read(buffer);
            var now = Environment.TickCount64;
            if (n > 0)
            {
                heard = now;
                Interlocked.Increment(ref _heard);
                listener.Feed(buffer.AsSpan(0, n));
            }
            else if (now - heard > NoAudio.TotalMilliseconds) throw new MicrophoneException("the microphone gives no audio", silent: true);
            if (now - check > DeviceCheck.TotalMilliseconds)
            {
                check = now;
                if (!microphone.IsDefault) return;
                if (now - opened > Settled.TotalMilliseconds) _logged.Clear();
            }
            _changed.WaitOne(Poll);
        }
    }

    /// <summary>Why the model does not load, for the log.</summary>
    public static string LoadProblem(Exception e)
    {
        ArgumentNullException.ThrowIfNull(e);
        // The runtime's own types fail first, with the missing DLL inside.
        for (var inner = e; inner is not null; inner = inner.InnerException)
        {
            if (inner is DllNotFoundException)
                return "onnxruntime.dll does not load; install the Microsoft Visual C++ Redistributable 2015-2022 (x64), which it needs. " + inner.Message;
        }
        return $"the model does not load: {e.GetType().Name}: {e.Message}";
    }

    private void LogOnce(string line)
    {
        if (_logged.Add(line)) _log(line);
    }

    public void Dispose()
    {
        _stop = true;
        _changed.Set();
        // The microphone is closed when this returns, unless a driver hangs.
        if (Thread.CurrentThread != _thread) _thread.Join(TimeSpan.FromSeconds(2));
    }
}

/// <summary>
/// <c>%LOCALAPPDATA%\ShadowAssistant\wake.json</c>: the menu switches of this PC (default on), the programs that do not
/// count as a call, and the last personal head the page sent, so it is there before the page is. Missing or broken: on,
/// without a personal head. UI thread, except
/// <see cref="Head"/>.
/// </summary>
public sealed class WakeStore
{
    private readonly string _path;
    private readonly Action<string> _log;
    private readonly List<string> _ignored = [];
    private volatile WakeHead? _head;

    public WakeStore(string path, Action<string> log)
    {
        _path = path ?? throw new ArgumentNullException(nameof(path));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        try
        {
            if (!File.Exists(path)) return;
            using var doc = JsonDocument.Parse(File.ReadAllBytes(path));
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new JsonException("not an object");
            Enabled = !root.TryGetProperty("enabled", out var on) || on.ValueKind != JsonValueKind.False;
            PauseInCall = !root.TryGetProperty("pauseInCall", out var pause) || pause.ValueKind != JsonValueKind.False;
            if (root.TryGetProperty("ignoredPrograms", out var ignored) && ignored.ValueKind == JsonValueKind.Array)
                _ignored.AddRange(ignored.EnumerateArray().Where(p => p.ValueKind == JsonValueKind.String).Select(p => p.GetString()!));
            if (root.TryGetProperty("head", out var head)) _head = WakeHead.Parse(head);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        {
            log($"warning: could not read {path}: {e.Message}");
        }
    }

    public bool Enabled { get; private set; } = true;

    /// <summary>Not listening and not speaking answers while another program uses the microphone (T105).</summary>
    public bool PauseInCall { get; private set; } = true;

    /// <summary>The programs (process names without ".exe") whose use of the microphone does not count.</summary>
    public IReadOnlyList<string> Ignored => _ignored;

    /// <summary>The personal head; any thread.</summary>
    public WakeHead? Head => _head;

    public void SetEnabled(bool on)
    {
        Enabled = on;
        Save();
    }

    public void SetPauseInCall(bool on)
    {
        PauseInCall = on;
        Save();
    }

    public void SetIgnored(string program, bool on)
    {
        _ignored.RemoveAll(p => string.Equals(p, program, StringComparison.OrdinalIgnoreCase));
        if (on) _ignored.Add(program);
        Save();
    }

    /// <summary>Null: back to the base head. The page sends it after every connect, so only a change is written.</summary>
    public void SetHead(WakeHead? head)
    {
        var before = Json();
        _head = head;
        if (Json() != before) Save();
    }

    private void Save() => TrayStateStore.TryWrite(_path, Json(), _log);

    private string Json() => JsonSerializer.Serialize(new { enabled = Enabled, pauseInCall = PauseInCall, ignoredPrograms = _ignored, head = _head }, JsonSerializerOptions.Web);
}

/// <summary>What the menu says about listening.</summary>
public static class WakeText
{
    /// <summary>Under the menu item while there is no model.</summary>
    public const string NoModelHint = "Model çekirdekte kurulu değil ya da henüz alınmadı. Nereye konacağı arayüzde: Ayarlar, Hey Shadow.";

    private const string Item = "\"Hey Shadow\" ile uyandır";

    /// <param name="wanted">The switch is on.</param>
    /// <param name="oldPage">The Pi's page does not know the wake word.</param>
    /// <param name="noModel">None is installed on the Core, or the tray has not got it yet.</param>
    /// <param name="usedBy"><see cref="CallPause.By"/>.</param>
    public static string Menu(bool wanted, bool gameMode, bool oldPage, bool noModel, WakeState state, string? usedBy = null) => !wanted ? Item : $"{Item} ({state switch
    {
        _ when gameMode => "oyun modunda kapalı",
        _ when oldPage => "Pi'nin arayüzü eski",
        _ when noModel => "model yok",
        _ when usedBy is not null => $"duraklatıldı: {(usedBy.Length > 0 ? usedBy : "başka bir program")} mikrofonu kullanıyor",
        WakeState.Listening => "dinliyor",
        WakeState.NoMicrophone => "mikrofon yok",
        WakeState.Denied => "Windows mikrofon izni vermiyor",
        WakeState.Broken => "çalışmıyor, loga bakın",
        _ => "dinlemiyor",
    }})";
}
