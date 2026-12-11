using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace ShadowTray;

/// <summary>One entry of the shell's AppsFolder (docs/11 D5 "Apps"; vault plan T31).</summary>
/// <param name="Id">The parsing name: an AUMID, or the known-folder path of a Win32 exe; <c>shell:AppsFolder\&lt;id&gt;</c> opens it.</param>
/// <param name="Name">The display name (the Start menu's).</param>
/// <param name="Store">A packaged (Store) app; never closed (docs/11 D2: Win32 apps with a known exe only).</param>
/// <param name="ExePath">Win32 only: the full path of the target exe (closing finds its processes by it); null when unknown.</param>
public sealed record PcAppEntry(string Id, string Name, bool Store, string? ExePath);

/// <summary>Lists the AppsFolder. An interface so tests never touch the shell. Throws when the shell cannot be read.</summary>
public interface IAppCatalog
{
    IReadOnlyList<PcAppEntry> Enumerate();

    /// <summary>
    /// The entry with this id read from the shell now (docs/11 D1 "re-validates every run": the
    /// shortcut behind an id may have changed since the list); null when there is none.
    /// </summary>
    PcAppEntry? Lookup(string id);
}

/// <summary>What closing or force-closing an app did.</summary>
public enum AppCloseOutcome
{
    /// <summary>No process of the exe runs in this session: <c>not_found</c>.</summary>
    NotRunning,

    /// <summary>It runs, but has no visible top-level window to send "close" to: <c>failed</c>.</summary>
    NoWindow,

    /// <summary>"Close" was posted to its windows / its processes were ended: <c>done</c>.</summary>
    Done,

    /// <summary>Windows refused (e.g. an elevated process): <c>failed</c>.</summary>
    Failed,
}

/// <summary>Closes and ends the processes of an exe. An interface so tests never close anything.</summary>
public interface IAppProcessControl
{
    /// <summary>Posts <c>WM_CLOSE</c> to the visible, unowned top-level windows of the exe's processes in this session.</summary>
    AppCloseOutcome Close(string exePath);

    /// <summary>Ends the exe's processes in this session.</summary>
    AppCloseOutcome Kill(string exePath);
}

/// <summary>
/// The tray's rules for apps (docs/11 D2 "Never targets", D5 "Apps"): which AppsFolder entries
/// are dropped from the inventory, and the inventory as it goes to the Core.
/// </summary>
/// <remarks>
/// <para>
/// Dropped: shells and consoles (<c>cmd</c>, PowerShell, Windows Terminal, WSL and Linux
/// consoles, Git Bash), script hosts (<c>wscript</c>, <c>cscript</c>, <c>mshta</c>),
/// <c>regedit</c>, <c>mmc</c> and <c>.msc</c> consoles, Control Panel, the Run dialog,
/// installers and uninstallers (name, id or exe containing <c>uninstall</c>, <c>kaldır</c>,
/// <c>setup</c>, <c>install</c>), Shadow's own processes, script targets (<c>.bat</c>,
/// <c>.cmd</c>, <c>.ps1</c>, <c>.vbs</c>, <c>.js</c>, …) and web links. For closing, also
/// <c>explorer</c>. The Core keeps the same list (core/src/pc/apps.ts <c>isDeniedApp</c>).
/// </para>
/// <para>
/// The inventory sent to the Core is <c>{"apps":[{id, name, kind, exe?}]}</c>: <c>kind</c>
/// <c>win32</c> / <c>store</c>, <c>exe</c> the file name only (the full path, which holds the
/// user's folder for per-user installs, stays here). At most <see cref="MaxApps"/> entries;
/// an id longer than <see cref="PcRequestRules.MaxTargetChars"/> (it could never come back as a
/// target) or a name longer than <see cref="MaxNameChars"/> is left out.
/// </para>
/// </remarks>
public static class PcAppRules
{
    public const int MaxApps = 2000;
    public const int MaxNameChars = 128;

    private static readonly HashSet<string> DeniedExes = new(StringComparer.OrdinalIgnoreCase)
    {
        "cmd", "powershell", "powershell_ise", "pwsh", "wt", "windowsterminal", "wsl", "wslhost", "bash",
        "wscript", "cscript", "mshta", "regedit", "regedt32", "mmc", "control", "rundll32",
        "node", "shadowtray", "shadowagent",
    };

    private static readonly HashSet<string> DeniedCloseExes = new(StringComparer.OrdinalIgnoreCase) { "explorer" };

    private static readonly string[] DeniedExtensions = [".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".msc", ".hta"];

    private static readonly string[] DeniedSubstrings =
    [
        "uninstall", "kaldir", "setup", "install", "powershell", "windowsterminal", "windows terminal", "komut istemi",
        "command prompt", "windowssubsystemforlinux", "kayit defteri", "registry editor", "denetim masasi", "control panel",
        "controlpanel", "rundialog",
    ];

    private static readonly HashSet<string> DeniedWords = new(StringComparer.Ordinal) { "cmd", "bash", "wsl", "terminal", "ubuntu", "debian", "kali", "opensuse" };

    private static readonly CultureInfo Turkish = CultureInfo.GetCultureInfo("tr-TR");

    /// <summary>
    /// Turkish lower case, Turkish letters folded to ASCII, everything but letters and digits a
    /// space, single spaces (the Core's <c>fold(cleanTurkish(…))</c>, close enough for the list).
    /// </summary>
    public static string Fold(string text)
    {
        var lower = text.Normalize(NormalizationForm.FormC).ToLower(Turkish);
        var sb = new StringBuilder(lower.Length);
        foreach (var ch in lower)
        {
            var c = ch switch
            {
                'ı' => 'i', 'ş' => 's', 'ğ' => 'g', 'ç' => 'c', 'ö' => 'o', 'ü' => 'u', 'â' => 'a', 'î' => 'i', 'û' => 'u',
                _ => ch,
            };
            sb.Append(char.IsLetterOrDigit(c) ? c : ' ');
        }
        return string.Join(' ', sb.ToString().Split(' ', StringSplitOptions.RemoveEmptyEntries));
    }

    private static string ExeBase(string fileName) =>
        fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? fileName[..^4] : fileName;

    /// <summary>Whether the entry is never a target (rules above); <paramref name="close"/> adds the close-only names.</summary>
    public static bool IsDenied(PcAppEntry app, bool close = false)
    {
        ArgumentNullException.ThrowIfNull(app);
        var exeName = app.ExePath is null ? null : Path.GetFileName(app.ExePath);
        var idLast = app.Id.Split('\\', '/')[^1];
        foreach (var p in new[] { app.Id, exeName })
        {
            if (p is null) continue;
            foreach (var ext in DeniedExtensions)
                if (p.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) return true;
            if (p.Contains("://", StringComparison.Ordinal)) return true;
        }
        foreach (var exe in new[] { exeName, idLast.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? idLast : null })
        {
            if (exe is null) continue;
            var b = ExeBase(exe);
            if (DeniedExes.Contains(b) || (close && DeniedCloseExes.Contains(b))) return true;
        }
        var name = Fold(app.Name);
        var texts = new List<string> { name, Fold(app.Id) };
        if (exeName is not null) texts.Add(Fold(exeName));
        // Id and exe are compared without spaces too ("WindowsTerminal", "Microsoft.Windows.ControlPanel").
        texts.Add(app.Id.ToLowerInvariant());
        foreach (var t in texts)
            foreach (var s in DeniedSubstrings)
                if (t.Contains(s, StringComparison.Ordinal)) return true;
        foreach (var w in name.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            if (DeniedWords.Contains(w)) return true;
        return false;
    }

    /// <summary>The entries that may be offered (not denied, sendable), at most <see cref="MaxApps"/>, first of a duplicate id.</summary>
    public static IReadOnlyList<PcAppEntry> Offerable(IEnumerable<PcAppEntry> entries)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var list = new List<PcAppEntry>();
        foreach (var e in entries)
        {
            if (list.Count >= MaxApps) break;
            if (string.IsNullOrWhiteSpace(e.Id) || e.Id.Length > PcRequestRules.MaxTargetChars || e.Id.Any(char.IsControl)) continue;
            if (string.IsNullOrWhiteSpace(e.Name) || e.Name.Length > MaxNameChars) continue;
            if (IsDenied(e) || !seen.Add(e.Id)) continue;
            list.Add(e);
        }
        return list;
    }

    /// <summary>The <c>data</c> of the <c>apps</c> answer (remarks).</summary>
    public static JsonElement InventoryJson(IReadOnlyList<PcAppEntry> offerable)
    {
        ArgumentNullException.ThrowIfNull(offerable);
        using var stream = new MemoryStream();
        using (var w = new Utf8JsonWriter(stream))
        {
            w.WriteStartObject();
            w.WriteStartArray("apps");
            foreach (var e in offerable)
            {
                w.WriteStartObject();
                w.WriteString("id", e.Id);
                w.WriteString("name", e.Name);
                w.WriteString("kind", e.Store ? "store" : "win32");
                if (!e.Store && e.ExePath is not null) w.WriteString("exe", Path.GetFileName(e.ExePath));
                w.WriteEndObject();
            }
            w.WriteEndArray();
            w.WriteEndObject();
        }
        using var doc = JsonDocument.Parse(stream.ToArray());
        return doc.RootElement.Clone();
    }

    /// <summary>
    /// The exe of a Win32 entry: the shortcut's target path if there is one, else the parsing name;
    /// a leading known-folder GUID (<c>{6D809377-…}\Steam\steam.exe</c>) is replaced by its path
    /// (<paramref name="knownFolder"/>), environment variables expanded. Null unless the result is
    /// a rooted path to an <c>.exe</c>.
    /// </summary>
    public static string? ResolveExePath(string parsingName, string? linkTarget, Func<Guid, string?> knownFolder)
    {
        ArgumentNullException.ThrowIfNull(knownFolder);
        var candidate = string.IsNullOrWhiteSpace(linkTarget) ? parsingName : linkTarget.Trim();
        if (string.IsNullOrWhiteSpace(candidate)) return null;
        if (candidate.StartsWith('{'))
        {
            var close = candidate.IndexOf('}');
            if (close < 0 || !Guid.TryParse(candidate[..(close + 1)], out var folderId)) return null;
            var folder = knownFolder(folderId);
            if (string.IsNullOrEmpty(folder)) return null;
            candidate = folder.TrimEnd('\\') + candidate[(close + 1)..];
        }
        candidate = Environment.ExpandEnvironmentVariables(candidate);
        if (!candidate.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !Path.IsPathFullyQualified(candidate)) return null;
        try
        {
            return Path.GetFullPath(candidate);
        }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return null;
        }
    }

    /// <summary>
    /// A launcher stub that starts the real app (Squirrel's <c>Update.exe --processStart App.exe</c>,
    /// e.g. Discord): its processes are not the app's, so such an entry gets no exe (not closable).
    /// </summary>
    public static bool IsLauncherStub(string exePath) =>
        string.Equals(Path.GetFileName(exePath), "Update.exe", StringComparison.OrdinalIgnoreCase);

    /// <summary>A packaged app's parsing name is its AUMID (<c>Family_hash!App</c>), never a path.</summary>
    public static bool IsStoreId(string parsingName) =>
        parsingName.Contains('!', StringComparison.Ordinal) && !parsingName.Contains('\\', StringComparison.Ordinal);
}

/// <summary>
/// Runs work on a fresh STA thread, one call at a time (T31 review): a concurrent call waits its
/// turn for at most <c>queueWait</c>, then fails (<see cref="TimeoutException"/>); a call whose
/// worker does not finish within <c>timeout</c> fails (<see cref="TimeoutException"/>) and leaves
/// that worker behind as stuck. While a stuck worker is still alive every call fails at once
/// (<see cref="InvalidOperationException"/>), so at most one worker thread ever exists: hung shell
/// calls cannot pile up threads.
/// </summary>
public sealed class StaQueue
{
    private readonly TimeSpan _timeout;
    private readonly TimeSpan _queueWait;
    private readonly string _name;
    private readonly SemaphoreSlim _turn = new(1, 1);
    private readonly object _gate = new();
    private Thread? _stuck;

    public StaQueue(TimeSpan timeout, TimeSpan queueWait, string name)
    {
        _timeout = timeout;
        _queueWait = queueWait;
        _name = name ?? throw new ArgumentNullException(nameof(name));
    }

    /// <summary>The result of <paramref name="work"/> run on an STA thread; throws as described on the class, or when the work threw.</summary>
    public T? Run<T>(Func<T?> work) where T : class
    {
        ArgumentNullException.ThrowIfNull(work);
        ThrowIfStuck();
        if (!_turn.Wait(_queueWait)) throw new TimeoutException($"{_name} call waited too long for an earlier one");
        try
        {
            // The call ahead may have timed out while this one waited.
            ThrowIfStuck();
            T? result = null;
            Exception? error = null;
            var thread = new Thread(() =>
            {
                try
                {
                    result = work();
                }
                catch (Exception e)
                {
                    error = e;
                }
            })
            { IsBackground = true, Name = _name };
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            if (!thread.Join(_timeout))
            {
                lock (_gate) _stuck = thread;
                throw new TimeoutException($"{_name} call timed out");
            }
            if (error is not null) throw new InvalidOperationException($"{_name} call failed: " + error.GetType().Name, error);
            return result;
        }
        finally
        {
            _turn.Release();
        }
    }

    private void ThrowIfStuck()
    {
        lock (_gate)
        {
            if (_stuck is null) return;
            if (_stuck.IsAlive) throw new InvalidOperationException($"an earlier {_name} call is still stuck");
            _stuck = null;
        }
    }
}

/// <summary>
/// The real AppsFolder list (docs/11 D5 "Source"): <c>FOLDERID_AppsFolder</c> through the shell
/// (<c>SHGetKnownFolderItem</c> → <c>IEnumShellItems</c>), and one entry
/// (<c>SHCreateItemFromParsingName("shell:AppsFolder\&lt;id&gt;")</c>), each on an STA thread
/// within <see cref="Timeout"/> (the service waits 9 s for an answer). Display name, parsing name
/// and, for shortcuts, <c>System.Link.TargetParsingPath</c>.
/// </summary>
/// <remarks>
/// <para>
/// Every shortcut target is checked against the deny list whatever the id looks like (a Win32
/// shortcut may carry an AUMID with <c>!</c>); an entry counts as a Store app only without a
/// shortcut target. A launcher stub target (<see cref="PcAppRules.IsLauncherStub"/>) gives no exe:
/// such an app is openable, not closable.
/// </para>
/// <para>
/// The calls go through one <see cref="StaQueue"/>: one shell worker at a time, a concurrent call
/// waits its turn (at most <see cref="QueueWait"/>), and a call while an earlier worker is still
/// stuck in the shell (after its timeout) fails at once instead of starting another thread.
/// </para>
/// <para>The shell part is not covered by unit tests (it needs a real desktop shell); verified live (T31 morning list).</para>
/// </remarks>
public sealed class ShellAppsFolder : IAppCatalog
{
    public static readonly TimeSpan Timeout = TimeSpan.FromSeconds(6);

    /// <summary>How long a call waits for an earlier one to finish ("open Steam and Discord" in parallel, <c>apps</c> during a <c>run</c>).</summary>
    public static readonly TimeSpan QueueWait = TimeSpan.FromSeconds(6);

    private readonly StaQueue _sta = new(Timeout, QueueWait, "AppsFolder");

    public IReadOnlyList<PcAppEntry> Enumerate() => _sta.Run(EnumerateHere) ?? [];

    public PcAppEntry? Lookup(string id)
    {
        ArgumentNullException.ThrowIfNull(id);
        return _sta.Run(() => LookupHere(id));
    }

    private static IReadOnlyList<PcAppEntry> EnumerateHere()
    {
        var list = new List<PcAppEntry>();
        var folderId = FOLDERID_AppsFolder;
        var iidItem = IID_IShellItem;
        SHGetKnownFolderItem(ref folderId, 0, IntPtr.Zero, ref iidItem, out var folderObj);
        var folder = (IShellItem)folderObj;
        object? enumObj = null;
        try
        {
            var bhid = BHID_EnumItems;
            var iidEnum = IID_IEnumShellItems;
            Marshal.ThrowExceptionForHR(folder.BindToHandler(IntPtr.Zero, ref bhid, ref iidEnum, out enumObj));
            var items = (IEnumShellItems)enumObj;
            var one = new IShellItem[1];
            // A real Start menu has a few hundred entries; the bound keeps a broken enumerator finite.
            for (var i = 0; i < PcAppRules.MaxApps * 2; i++)
            {
                var hr = items.Next(1, one, out var fetched);
                // A failure is not the end of the list: the caller answers "failed", never a short list.
                if (hr < 0) Marshal.ThrowExceptionForHR(hr);
                if (hr != 0 || fetched == 0) break;
                var item = one[0];
                try
                {
                    var entry = Read(item);
                    if (entry is not null) list.Add(entry);
                }
                finally
                {
                    Marshal.ReleaseComObject(item);
                }
            }
        }
        finally
        {
            if (enumObj is not null) Marshal.ReleaseComObject(enumObj);
            Marshal.ReleaseComObject(folder);
        }
        return list;
    }

    private static PcAppEntry? LookupHere(string id)
    {
        var iidItem = IID_IShellItem;
        if (SHCreateItemFromParsingName(@"shell:AppsFolder\" + id, IntPtr.Zero, ref iidItem, out var obj) < 0 || obj is null) return null;
        var item = (IShellItem)obj;
        try
        {
            var entry = Read(item);
            // The shell may resolve a different item; only the same id counts.
            return entry is not null && string.Equals(entry.Id, id, StringComparison.OrdinalIgnoreCase) ? entry : null;
        }
        finally
        {
            Marshal.ReleaseComObject(item);
        }
    }

    private static PcAppEntry? Read(IShellItem item)
    {
        var name = DisplayName(item, SIGDN_NORMALDISPLAY)?.Trim();
        var id = DisplayName(item, SIGDN_PARENTRELATIVEPARSING)?.Trim();
        if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(id)) return null;
        string? target = null;
        if (item is IShellItem2 item2)
        {
            var key = PKEY_Link_TargetParsingPath;
            if (item2.GetString(ref key, out var p) == 0 && p != IntPtr.Zero)
            {
                target = Marshal.PtrToStringUni(p);
                Marshal.FreeCoTaskMem(p);
            }
        }
        if (string.IsNullOrWhiteSpace(target)) target = null;
        // Web links never enter the list (docs/11 D2: no arbitrary URLs).
        if (id.Contains("://", StringComparison.Ordinal)) return null;
        if (target is not null && (target.Contains("://", StringComparison.Ordinal) || target.StartsWith("http", StringComparison.OrdinalIgnoreCase))) return null;
        // Every shortcut target against the deny list (scripts, shells …), whatever the id looks like.
        if (target is not null && PcAppRules.IsDenied(new PcAppEntry(id, name, false, target))) return null;
        var store = target is null && PcAppRules.IsStoreId(id);
        var exe = store ? null : PcAppRules.ResolveExePath(id, target, KnownFolderPath);
        if (exe is not null && PcAppRules.IsLauncherStub(exe)) exe = null;
        return new PcAppEntry(id, name, store, exe);
    }

    private static string? DisplayName(IShellItem item, uint sigdn)
    {
        if (item.GetDisplayName(sigdn, out var p) != 0 || p == IntPtr.Zero) return null;
        try
        {
            return Marshal.PtrToStringUni(p);
        }
        finally
        {
            Marshal.FreeCoTaskMem(p);
        }
    }

    private static string? KnownFolderPath(Guid id)
    {
        if (SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out var p) != 0 || p == IntPtr.Zero) return null;
        try
        {
            return Marshal.PtrToStringUni(p);
        }
        finally
        {
            Marshal.FreeCoTaskMem(p);
        }
    }

    private const uint SIGDN_NORMALDISPLAY = 0;
    private const uint SIGDN_PARENTRELATIVEPARSING = 0x80018001;

    private static readonly Guid FOLDERID_AppsFolder = new("1e87508d-89c2-42f0-8a7e-645a0f50ca58");
    private static readonly Guid BHID_EnumItems = new("94f60519-2850-4924-aa5a-d15e84868039");
    private static readonly Guid IID_IShellItem = new("43826d1e-e718-42ee-bc55-a1e261c37bfe");
    private static readonly Guid IID_IEnumShellItems = new("70629033-e363-4a28-a567-0db78006e6d7");
    private static readonly PropertyKey PKEY_Link_TargetParsingPath = new(new Guid("b9b4b3fc-2b51-4a42-b5d8-324146afcf25"), 2);

    [StructLayout(LayoutKind.Sequential)]
    private readonly struct PropertyKey(Guid fmtid, uint pid)
    {
        public readonly Guid FmtId = fmtid;
        public readonly uint Pid = pid;
    }

    [DllImport("shell32.dll", PreserveSig = false)]
    private static extern void SHGetKnownFolderItem(ref Guid rfid, uint flags, IntPtr token, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr bindContext, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object? ppv);

    [DllImport("shell32.dll")]
    private static extern int SHGetKnownFolderPath(ref Guid rfid, uint flags, IntPtr token, out IntPtr path);

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        [PreserveSig]
        int BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);

        void _GetParent();

        [PreserveSig]
        int GetDisplayName(uint sigdnName, out IntPtr ppszName);

        void _GetAttributes();
        void _Compare();
    }

    // Only the members used are real; the placeholders keep the vtable order (IShellItem's first).
    [ComImport, Guid("7e9fb0d3-919f-4307-ab2e-9b1860310c93"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem2
    {
        void _BindToHandler();
        void _GetParent();
        void _GetDisplayName();
        void _GetAttributes();
        void _Compare();
        void _GetPropertyStore();
        void _GetPropertyStoreWithCreateObject();
        void _GetPropertyStoreForKeys();
        void _GetPropertyDescriptionList();
        void _Update();
        void _GetProperty();
        void _GetCLSID();
        void _GetFileTime();
        void _GetInt32();

        [PreserveSig]
        int GetString(ref PropertyKey key, out IntPtr ppsz);
    }

    [ComImport, Guid("70629033-e363-4a28-a567-0db78006e6d7"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IEnumShellItems
    {
        [PreserveSig]
        int Next(uint celt, [Out, MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.Interface, SizeParamIndex = 0)] IShellItem[] rgelt, out uint fetched);
    }
}

/// <summary>
/// The real process control (docs/11 D2 <c>pc_close_app</c> / <c>pc_force_close_app</c>): the
/// processes of one exe path in the tray's own session. Each process is opened once and its
/// handle kept until the action is done, so its id cannot be reused by another process in
/// between: the session (<c>ProcessIdToSessionId</c>) and the full image path
/// (<c>QueryFullProcessImageName</c>) are checked on that handle, the windows are matched to the
/// pinned ids, and ending one is <c>TerminateProcess</c> on the same handle. Close =
/// <c>WM_CLOSE</c> posted to the visible, unowned top-level windows (the app may still ask to save).
/// </summary>
/// <remarks>Not covered by unit tests (it would close real programs); verified live (T31 morning list).</remarks>
public sealed class Win32AppProcesses : IAppProcessControl
{
    public AppCloseOutcome Close(string exePath)
    {
        var targets = Open(exePath);
        try
        {
            if (targets.Count == 0) return AppCloseOutcome.NotRunning;
            var pids = targets.Keys.ToHashSet();
            var windows = new List<IntPtr>();
            EnumWindows((hwnd, _) =>
            {
                GetWindowThreadProcessId(hwnd, out var pid);
                if (pids.Contains(pid) && IsWindowVisible(hwnd) && GetWindow(hwnd, GW_OWNER) == IntPtr.Zero) windows.Add(hwnd);
                return true;
            }, IntPtr.Zero);
            if (windows.Count == 0) return AppCloseOutcome.NoWindow;
            var posted = 0;
            foreach (var hwnd in windows)
                if (PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) posted++;
            return posted > 0 ? AppCloseOutcome.Done : AppCloseOutcome.Failed;
        }
        finally
        {
            foreach (var h in targets.Values) h.Dispose();
        }
    }

    public AppCloseOutcome Kill(string exePath)
    {
        var targets = Open(exePath);
        try
        {
            if (targets.Count == 0) return AppCloseOutcome.NotRunning;
            var failed = 0;
            foreach (var h in targets.Values)
            {
                // Ended meanwhile counts as ended.
                if (!TerminateProcess(h, 1) && WaitForSingleObject(h, 0) != WAIT_OBJECT_0) failed++;
            }
            return failed == 0 ? AppCloseOutcome.Done : AppCloseOutcome.Failed;
        }
        finally
        {
            foreach (var h in targets.Values) h.Dispose();
        }
    }

    /// <summary>Open handles of the exe's processes in this session, by process id (the caller disposes them).</summary>
    private static Dictionary<uint, SafeProcessHandle> Open(string exePath)
    {
        var want = Path.GetFullPath(exePath);
        uint session;
        using (var me = Process.GetCurrentProcess()) session = (uint)me.SessionId;
        var found = new Dictionary<uint, SafeProcessHandle>();
        foreach (var p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(want)))
        {
            uint pid;
            using (p) pid = (uint)p.Id;
            // Terminate right where allowed; an elevated process can still be queried (closing it then fails, as it should).
            var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
            if (h.IsInvalid)
            {
                h.Dispose();
                h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
                if (h.IsInvalid)
                {
                    h.Dispose();
                    continue;
                }
            }
            // From here the id is pinned by the handle: the checks below are about this very process.
            var ours = ProcessIdToSessionId(pid, out var s) && s == session && ImagePath(h) is { } path &&
                       string.Equals(Path.GetFullPath(path), want, StringComparison.OrdinalIgnoreCase);
            if (ours && found.TryAdd(pid, h)) continue;
            h.Dispose();
        }
        return found;
    }

    private static string? ImagePath(SafeProcessHandle h)
    {
        var sb = new StringBuilder(1024);
        var size = sb.Capacity;
        return QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString(0, size) : null;
    }

    private const uint WM_CLOSE = 0x0010;
    private const uint GW_OWNER = 4;
    private const uint PROCESS_TERMINATE = 0x0001;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint WAIT_OBJECT_0 = 0;

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "QueryFullProcessImageNameW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder name, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(SafeProcessHandle process, uint exitCode);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
}
