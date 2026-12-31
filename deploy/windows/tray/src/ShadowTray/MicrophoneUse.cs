using System.ComponentModel;
using System.Runtime.InteropServices;

namespace ShadowTray;

/// <summary>
/// Which other programs record from a microphone (T105), looked at about once a second on a thread of its own, as Windows'
/// audio may hang. <see cref="CallPause"/> decides what follows from it.
/// </summary>
public sealed class MicrophoneUse : IDisposable
{
    private static readonly TimeSpan Every = TimeSpan.FromSeconds(1);

    /// <param name="Count">How often Windows has answered; only that it changes matters.</param>
    /// <param name="Programs">See <see cref="Others"/>.</param>
    public sealed record Look(long Count, IReadOnlyList<string> Programs);

    private readonly Func<IReadOnlyList<string>> _look;
    private readonly Action<string> _log;
    private readonly TimeSpan _every;
    private readonly AutoResetEvent _changed = new(false);
    private readonly Thread _thread;
    private volatile bool _on, _stop;
    private volatile Look _last = new(0, []);
    private string? _logged;

    /// <param name="look">The programs that record now; on the thread of this class.</param>
    public MicrophoneUse(Func<IReadOnlyList<string>> look, Action<string> log, TimeSpan? every = null)
    {
        _look = look ?? throw new ArgumentNullException(nameof(look));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _every = every ?? Every;
        _thread = new Thread(Run) { IsBackground = true, Name = "microphone use" };
        _thread.Start();
    }

    public Look Last => _last;

    /// <summary>Whether anybody wants to know; returns at once.</summary>
    public bool On
    {
        set
        {
            if (_on == value) return;
            _on = value;
            _changed.Set();
        }
    }

    public void Dispose()
    {
        _stop = true;
        _changed.Set();
        _thread.Join(TimeSpan.FromSeconds(2));
    }

    private void Run()
    {
        while (!_stop)
        {
            IReadOnlyList<string> programs = [];
            if (_on)
            {
                try
                {
                    programs = _look();
                }
                catch (Exception e)
                {
                    // Whatever a driver throws: then nobody records, and listening goes on as without this.
                    if (_logged != e.Message) _log($"warning: microphone use: {e.GetType().Name}: {e.Message}");
                    _logged = e.Message;
                }
            }
            _last = new Look(_last.Count + 1, programs);
            _changed.WaitOne(_on ? _every : Timeout.InfiniteTimeSpan);
        }
    }

    /// <summary>
    /// The names of the programs behind <paramref name="capturing"/>, without ".exe"; "" when a name cannot be read. Without
    /// the tray itself and the WebView2 of its mini window. The WebView2 of another program has that program's name.
    /// </summary>
    /// <param name="capturing">Process ids; 0 is Windows itself.</param>
    /// <param name="own">The tray's process id.</param>
    /// <param name="mini">The browser process of the mini window, 0 without one: after a restart of the tray it may be the one of before, whose parent is gone.</param>
    /// <param name="processes">All processes; only asked for when there is a program besides the tray.</param>
    public static IReadOnlyList<string> Others(IEnumerable<uint> capturing, uint own, uint mini, Func<IReadOnlyDictionary<uint, ProcessTable.Entry>> processes)
    {
        ArgumentNullException.ThrowIfNull(processes);
        uint[] others = [.. capturing.Where(p => p != 0 && !IsOwn(p)).Distinct()];
        if (others.Length == 0) return [];
        var all = processes();
        List<string> names = [];
        foreach (var other in others)
        {
            // A WebView2 records in a helper process: up to the program that shows it. Bounded, as a parent's id may be in use again.
            var id = other;
            for (var i = 0; i < 8 && !IsOwn(id) && IsWebView(id) && all.ContainsKey(all[id].Parent); i++) id = all[id].Parent;
            if (!IsOwn(id)) names.Add(all.TryGetValue(id, out var p) ? Path.GetFileNameWithoutExtension(p.File) : "");
        }
        return [.. names.Distinct(StringComparer.OrdinalIgnoreCase)];

        bool IsOwn(uint id) => id == own || (mini != 0 && id == mini);
        bool IsWebView(uint id) => all.TryGetValue(id, out var p) && string.Equals(p.File, "msedgewebview2.exe", StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>
/// Whether another program's use of the microphone counts as a call, with a delay both ways: a program that only looks at the
/// microphone ends no listening, and a short gap in a call does not start it. Counted in ticks of the UI timer, like
/// <see cref="MicrophoneNotice"/>. UI thread.
/// </summary>
public sealed class CallPause(Action<string> log)
{
    /// <summary>About as many seconds.</summary>
    public const int PauseTicks = 2, ResumeTicks = 3;
    /// <summary>Windows has not answered for so long: it hangs, and what it said last no longer counts.</summary>
    public const int HungTicks = 10;

    private long _seen;
    private int _silent, _differs;

    /// <summary>The program that has the microphone, "" when its name cannot be read; null: no call.</summary>
    public string? By { get; private set; }

    /// <summary>Called every second.</summary>
    public void Tick(MicrophoneUse.Look look, IReadOnlyCollection<string> ignored)
    {
        ArgumentNullException.ThrowIfNull(look);
        var isNew = look.Count != _seen;
        _silent = isNew ? 0 : _silent + 1;
        _seen = look.Count;
        if (_silent == HungTicks) log("warning: microphone use: Windows does not answer; going on as if no program used it");
        // The timer and the looks drift: one look must not count twice.
        if (!isNew && _silent < HungTicks) return;
        string[] users = _silent >= HungTicks ? [] : [.. look.Programs.Where(p => !ignored.Contains(p, StringComparer.OrdinalIgnoreCase))];
        // The one that is named stays while it records, also when another one joins.
        if (By is not null && users.Length > 0 && !users.Contains(By)) By = users[0];
        if (users.Length > 0 == By is not null)
        {
            _differs = 0;
            return;
        }
        if (++_differs < (By is null ? PauseTicks : ResumeTicks)) return;
        _differs = 0;
        var before = By;
        By = users.Length > 0 ? users[0] : null;
        log(By is null ? $"microphone no longer used by {Name(before)}: pause over" : $"microphone used by {Name(By)}: wake word paused, answers not spoken");
    }

    private static string Name(string? program) => string.IsNullOrEmpty(program) ? "another program" : program;

    /// <summary>Switched off: at once.</summary>
    public void Clear()
    {
        By = null;
        _silent = _differs = 0;
    }
}

/// <summary>All processes with their parents, as Windows lists them; also those of other users. Not covered by unit tests.</summary>
public static class ProcessTable
{
    public sealed record Entry(string File, uint Parent);

    private const uint SnapProcess = 2;

    /// <exception cref="Win32Exception">Windows gives no list.</exception>
    public static IReadOnlyDictionary<uint, Entry> Read()
    {
        var snapshot = CreateToolhelp32Snapshot(SnapProcess, 0);
        if (snapshot == -1) throw new Win32Exception();
        try
        {
            Dictionary<uint, Entry> found = [];
            var e = new ProcessEntry { Size = (uint)Marshal.SizeOf<ProcessEntry>() };
            for (var more = Process32FirstW(snapshot, ref e); more; more = Process32NextW(snapshot, ref e)) found[e.Id] = new Entry(e.File, e.Parent);
            return found;
        }
        finally
        {
            CloseHandle(snapshot);
        }
    }

    /// <summary>PROCESSENTRY32W.</summary>
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size, Usage, Id;
        public nuint Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string File;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern nint CreateToolhelp32Snapshot(uint flags, uint process);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32FirstW(nint snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32NextW(nint snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(nint handle);
}
