using System.Collections.Concurrent;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>A fixed AppsFolder list; counts enumerations; can throw.</summary>
internal sealed class FakeCatalog : IAppCatalog
{
    private int _calls;
    public int Calls => Volatile.Read(ref _calls);
    public List<PcAppEntry> Entries { get; set; } = [];
    public Exception? Throw { get; set; }

    /// <summary>Runs on every <see cref="Enumerate"/> / <see cref="Lookup"/> (a slow shell: advance the clock).</summary>
    public Action? OnCall { get; set; }

    public IReadOnlyList<PcAppEntry> Enumerate()
    {
        Interlocked.Increment(ref _calls);
        OnCall?.Invoke();
        if (Throw is not null) throw Throw;
        return Entries.ToList();
    }

    /// <summary>What <see cref="Lookup"/> answers instead of the listed entry (a shortcut changed since the list).</summary>
    public Dictionary<string, PcAppEntry?> Now { get; } = new(StringComparer.OrdinalIgnoreCase);
    public int Lookups { get; private set; }

    public PcAppEntry? Lookup(string id)
    {
        Lookups++;
        OnCall?.Invoke();
        if (Throw is not null) throw Throw;
        return Now.TryGetValue(id, out var e) ? e : Entries.FirstOrDefault(x => string.Equals(x.Id, id, StringComparison.OrdinalIgnoreCase));
    }
}

/// <summary>Never closes anything: records the exe paths and answers <see cref="Outcome"/>.</summary>
internal sealed class FakeProcesses : IAppProcessControl
{
    public ConcurrentQueue<string> Closed { get; } = new();
    public ConcurrentQueue<string> Killed { get; } = new();
    public AppCloseOutcome Outcome { get; set; } = AppCloseOutcome.Done;

    public AppCloseOutcome Close(string exePath)
    {
        Closed.Enqueue(exePath);
        return Outcome;
    }

    public AppCloseOutcome Kill(string exePath)
    {
        Killed.Enqueue(exePath);
        return Outcome;
    }
}

public sealed class PcAppsTests
{
    private static readonly PcAppEntry Steam = new(@"{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\Steam\steam.exe", "Steam", false, @"C:\Program Files (x86)\Steam\steam.exe");
    private static readonly PcAppEntry Calc = new("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", "Hesap Makinesi", true, null);
    private static readonly PcAppEntry Cmd = new(@"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\cmd.exe", "Komut İstemi", false, @"C:\Windows\System32\cmd.exe");
    private static readonly PcAppEntry Explorer = new("Microsoft.Windows.Explorer", "Dosya Gezgini", false, @"C:\Windows\explorer.exe");
    private static readonly PcAppEntry NoExe = new("Some.App.Id", "Readme", false, null);

    private readonly FakeLock _lock = new();
    private readonly ManualTime _time = new();
    private readonly ConcurrentQueue<string> _log = new();
    private readonly FakeCatalog _catalog = new() { Entries = [Steam, Calc, Cmd, Explorer, NoExe] };
    private readonly FakeOpener _launcher = new();
    private readonly FakeProcesses _processes = new();
    private bool _locked;

    private PcRequestExecutor Executor(bool? openWhileLocked = null) =>
        new(_lock, () => _locked, _log.Enqueue, _time, apps: _catalog, appLauncher: _launcher, processes: _processes, openWhileLocked: openWhileLocked);

    private static PipePcRequest Run(string action, string? target, string id = "r-1") => new(id, "run", action, target);

    // ------------------------------------------------------------------ rules

    [Theory]
    [InlineData(@"{X}\cmd.exe", "Komut İstemi", @"C:\Windows\System32\cmd.exe")]
    [InlineData(@"{X}\WindowsPowerShell\v1.0\powershell.exe", "Windows PowerShell", @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")]
    [InlineData("Microsoft.WindowsTerminal_8wekyb3d8bbwe!App", "Terminal", null)]
    [InlineData("CanonicalGroupLimited.Ubuntu_79rhkp1fndgsc!ubuntu", "Ubuntu", null)]
    [InlineData(@"{X}\Git\git-bash.exe", "Git Bash", @"C:\Program Files\Git\git-bash.exe")]
    [InlineData(@"{X}\regedit.exe", "Kayıt Defteri Düzenleyicisi", @"C:\Windows\regedit.exe")]
    [InlineData(@"{X}\tools\run.bat", "Run tools", null)]
    [InlineData(@"{X}\compmgmt.msc", "Bilgisayar Yönetimi", null)]
    [InlineData("Microsoft.Windows.ControlPanel", "Denetim Masası", null)]
    [InlineData(@"{X}\App\unins000.exe", "App'i kaldır", @"C:\App\unins000.exe")]
    [InlineData(@"{X}\Microsoft Visual Studio\Installer\setup.exe", "Visual Studio Installer", @"C:\VS\Installer\setup.exe")]
    [InlineData(@"{X}\Shadow\ShadowTray.exe", "Shadow", @"C:\Shadow\ShadowTray.exe")]
    [InlineData("https://example.org/", "Example", null)]
    [InlineData("App.Id", "Launcher script", @"C:\x\start.ps1")]
    public void Never_targets_are_denied(string id, string name, string? exe) =>
        Assert.True(PcAppRules.IsDenied(new PcAppEntry(id, name, false, exe)), name);

    [Fact]
    public void Ordinary_apps_are_not_denied_and_explorer_only_for_close()
    {
        foreach (var a in new[] { Steam, Calc, Explorer, NoExe }) Assert.False(PcAppRules.IsDenied(a), a.Name);
        Assert.True(PcAppRules.IsDenied(Explorer, close: true));
        Assert.False(PcAppRules.IsDenied(Steam, close: true));
    }

    [Fact]
    public void Offerable_drops_denied_long_and_duplicate_entries_and_caps_the_list()
    {
        var list = PcAppRules.Offerable([Steam, Cmd, Calc, Steam with { Name = "Dup", Id = Steam.Id.ToUpperInvariant() },
            new PcAppEntry(new string('a', 257), "Long id", true, null), new PcAppEntry("n", new string('n', 129), true, null),
            new PcAppEntry("c\u0007", "Control", true, null), new PcAppEntry("e", "  ", true, null)]);
        Assert.Equal([Steam, Calc], list);
        var many = PcAppRules.Offerable(Enumerable.Range(0, PcAppRules.MaxApps + 3).Select(i => new PcAppEntry($"i{i}", $"N{i}", true, null)));
        Assert.Equal(PcAppRules.MaxApps, many.Count);
    }

    [Fact]
    public void Inventory_json_sends_the_exe_file_name_only()
    {
        var json = PcAppRules.InventoryJson([Steam, Calc, NoExe]).GetRawText();
        Assert.Equal(
            """{"apps":[{"id":"{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}\\Steam\\steam.exe","name":"Steam","kind":"win32","exe":"steam.exe"},""" +
            """{"id":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App","name":"Hesap Makinesi","kind":"store"},""" +
            """{"id":"Some.App.Id","name":"Readme","kind":"win32"}]}""",
            json);
        Assert.DoesNotContain("Program Files", json);
    }

    [Fact]
    public void Exe_path_from_the_link_target_or_a_known_folder_parsing_name()
    {
        var pf = new Guid("6D809377-6AF0-444B-8957-A3773F02200E");
        string? Known(Guid g) => g == pf ? @"C:\Program Files" : null;
        Assert.Equal(@"C:\Program Files\App\app.exe", PcAppRules.ResolveExePath("App.Id", @"C:\Program Files\App\app.exe", Known));
        Assert.Equal(@"C:\Program Files\Steam\steam.exe", PcAppRules.ResolveExePath(@"{6D809377-6AF0-444B-8957-A3773F02200E}\Steam\steam.exe", null, Known));
        Assert.Null(PcAppRules.ResolveExePath(@"{00000000-0000-0000-0000-000000000001}\x.exe", null, Known));
        Assert.Null(PcAppRules.ResolveExePath("Chrome", null, Known));
        Assert.Null(PcAppRules.ResolveExePath("App.Id", @"C:\docs\readme.txt", Known));
        Assert.Null(PcAppRules.ResolveExePath("App.Id", @"relative\app.exe", Known));
        Assert.True(PcAppRules.IsStoreId(Calc.Id));
        Assert.False(PcAppRules.IsStoreId(Steam.Id));
        Assert.False(PcAppRules.IsStoreId("Chrome"));
    }

    [Fact]
    public void Fold_matches_the_cores_normalization_for_the_list()
    {
        Assert.Equal("kayit defteri duzenleyicisi", PcAppRules.Fold("Kayıt Defteri Düzenleyicisi"));
        Assert.Equal("komut istemi", PcAppRules.Fold("KOMUT İSTEMİ"));
        Assert.Equal("app i kaldir", PcAppRules.Fold("App'i kaldır"));
    }

    // ------------------------------------------------------------------ executor

    [Fact]
    public async Task Apps_answers_the_offerable_list()
    {
        var answer = await Executor().ExecuteAsync(new PipePcRequest("r-1", "apps"));
        Assert.True(answer.Ok);
        Assert.Equal("done", answer.Code);
        var ids = answer.Data!.Value.GetProperty("apps").EnumerateArray().Select(a => a.GetProperty("id").GetString()).ToList();
        Assert.Equal([Steam.Id, Calc.Id, Explorer.Id, NoExe.Id], ids);
        Assert.DoesNotContain(_log, l => l.Contains("Steam", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Apps_failure_is_failed()
    {
        _catalog.Throw = new TimeoutException();
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(new PipePcRequest("r-1", "apps")));
    }

    [Fact]
    public async Task Open_app_opens_the_appsfolder_id_through_the_launcher()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id.ToLowerInvariant()));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal([@"shell:AppsFolder\" + Steam.Id], _launcher.Opened);
    }

    [Fact]
    public async Task Open_app_unknown_or_denied_id_is_not_found_after_one_fresh_list_and_runs_nothing()
    {
        var ex = Executor();
        Assert.Equal(new PipePcResponse("r-1", false, "not_found"), await ex.ExecuteAsync(Run("pc_open_app", "nope")));
        Assert.Equal(2, _catalog.Calls);
        Assert.Equal(new PipePcResponse("r-2", false, "not_found"), await ex.ExecuteAsync(Run("pc_open_app", Cmd.Id, "r-2")));
        Assert.Empty(_launcher.Opened);
    }

    [Fact]
    public async Task Open_app_installed_after_the_cached_list_is_found_on_the_fresh_list()
    {
        var ex = Executor();
        await ex.ExecuteAsync(Run("pc_open_app", Steam.Id));
        var newApp = new PcAppEntry("New.App", "New", false, @"C:\New\new.exe");
        _catalog.Entries.Add(newApp);
        Assert.Equal(new PipePcResponse("r-2", true, "done"), await ex.ExecuteAsync(Run("pc_open_app", "New.App", "r-2")));
        Assert.Equal(2, _catalog.Calls);
    }

    [Fact]
    public async Task A_shortcut_changed_since_the_list_is_checked_again_before_it_runs()
    {
        // Same id, but the shell now points it at a shell: never opened or closed.
        _catalog.Now[Steam.Id] = Steam with { ExePath = @"C:\Windows\System32\cmd.exe" };
        Assert.Equal(new PipePcResponse("r-1", false, "not_found"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id)));
        Assert.Equal(new PipePcResponse("r-2", false, "not_found"), await Executor().ExecuteAsync(Run("pc_force_close_app", Steam.Id, "r-2")));
        // Gone from the shell meanwhile.
        _catalog.Now[Steam.Id] = null;
        Assert.Equal(new PipePcResponse("r-3", false, "not_found"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id, "r-3")));
        Assert.Empty(_launcher.Opened);
        Assert.Empty(_processes.Killed);
        // The fresh entry is what runs: its exe path, not the listed one.
        _catalog.Now[Steam.Id] = Steam with { ExePath = @"D:\Steam\steam.exe" };
        await Executor().ExecuteAsync(Run("pc_close_app", Steam.Id, "r-4"));
        Assert.Equal([@"D:\Steam\steam.exe"], _processes.Closed);
    }

    [Fact]
    public void Launcher_stubs_are_recognized()
    {
        Assert.True(PcAppRules.IsLauncherStub(@"C:\Users\u\AppData\Local\Discord\Update.exe"));
        Assert.False(PcAppRules.IsLauncherStub(@"C:\Program Files\App\app.exe"));
    }

    [Fact]
    public async Task Open_app_is_tried_while_locked_and_a_failure_then_is_answered_locked()
    {
        _locked = true;
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id)));
        Assert.Equal([@"shell:AppsFolder\" + Steam.Id], _launcher.Opened);
        Assert.Equal(0, _lock.Calls);
        _launcher.Result = false;
        Assert.Equal(new PipePcResponse("r-2", false, "locked"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id, "r-2")));
    }

    [Fact]
    public async Task Open_app_is_refused_while_locked_with_the_policy_off_and_failed_when_the_launcher_fails()
    {
        _locked = true;
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), await Executor(openWhileLocked: false).ExecuteAsync(Run("pc_open_app", Steam.Id)));
        Assert.Empty(_launcher.Opened);
        Assert.Equal(0, _catalog.Calls);
        _locked = false;
        _launcher.Result = false;
        Assert.Equal(new PipePcResponse("r-2", false, "failed"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id, "r-2")));
    }

    [Theory]
    [InlineData(AppCloseOutcome.Done, true, "done")]
    [InlineData(AppCloseOutcome.NotRunning, false, "not_found")]
    [InlineData(AppCloseOutcome.NoWindow, false, "failed")]
    [InlineData(AppCloseOutcome.Failed, false, "failed")]
    public async Task Close_and_force_close_use_the_full_exe_path(AppCloseOutcome outcome, bool ok, string code)
    {
        _processes.Outcome = outcome;
        Assert.Equal(new PipePcResponse("r-1", ok, code), await Executor().ExecuteAsync(Run("pc_close_app", Steam.Id)));
        Assert.Equal(new PipePcResponse("r-2", ok, code), await Executor().ExecuteAsync(Run("pc_force_close_app", Steam.Id, "r-2")));
        Assert.Equal([Steam.ExePath!], _processes.Closed);
        Assert.Equal([Steam.ExePath!], _processes.Killed);
    }

    [Fact]
    public async Task Close_runs_while_locked()
    {
        _locked = true;
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await Executor().ExecuteAsync(Run("pc_close_app", Steam.Id)));
    }

    [Theory]
    [InlineData("pc_close_app")]
    [InlineData("pc_force_close_app")]
    public async Task Store_apps_apps_without_an_exe_and_explorer_are_never_closed(string action)
    {
        var ex = Executor();
        Assert.Equal("unsupported", (await ex.ExecuteAsync(Run(action, Calc.Id, "r-1"))).Code);
        Assert.Equal("unsupported", (await ex.ExecuteAsync(Run(action, NoExe.Id, "r-2"))).Code);
        Assert.Equal("unsupported", (await ex.ExecuteAsync(Run(action, Explorer.Id, "r-3"))).Code);
        Assert.Empty(_processes.Closed);
        Assert.Empty(_processes.Killed);
    }

    // ------------------------------------------------------------------ time budget (T31 review)

    [Theory]
    [InlineData("pc_open_app")]
    [InlineData("pc_close_app")]
    public async Task A_run_over_its_time_budget_after_the_shell_lookup_does_nothing_and_fails(string action)
    {
        // List read 4 s, shell entry 4 s: 8 s, over the 7 s budget (the service waits 9 s).
        _catalog.OnCall = () => _time.Advance(TimeSpan.FromSeconds(4));
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Run(action, Steam.Id)));
        Assert.Equal(1, _catalog.Lookups);
        Assert.Empty(_launcher.Opened);
        Assert.Empty(_processes.Closed);
        Assert.Contains(_log, l => l.Contains("nothing run (failed)", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_run_over_its_time_budget_after_the_list_skips_the_shell_lookup()
    {
        _catalog.OnCall = () => _time.Advance(TimeSpan.FromSeconds(8));
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Run("pc_force_close_app", Steam.Id)));
        Assert.Equal(0, _catalog.Lookups);
        Assert.Empty(_processes.Killed);
    }

    [Fact]
    public async Task A_run_that_uses_exactly_its_time_budget_still_acts()
    {
        _catalog.OnCall = () => _time.Advance(PcRequestExecutor.AppRunBudget / 2);
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await Executor().ExecuteAsync(Run("pc_open_app", Steam.Id)));
        Assert.Equal([@"shell:AppsFolder\" + Steam.Id], _launcher.Opened);
    }

    [Fact]
    public void The_run_budget_stays_under_the_services_wait()
    {
        // TrayHubOptions.TrayWait (deploy/windows/agent) is 9 s; keep room for the action and the answer.
        Assert.True(PcRequestExecutor.AppRunBudget <= TimeSpan.FromSeconds(9) - TimeSpan.FromSeconds(2));
    }

    // ------------------------------------------------------------------ StaQueue (T31 review)

    private static readonly TimeSpan Long = TimeSpan.FromSeconds(10);

    [Fact]
    public async Task Sta_queue_runs_concurrent_calls_one_after_the_other_on_sta_threads()
    {
        var q = new StaQueue(Long, Long, "test");
        using var release = new ManualResetEventSlim();
        using var firstIn = new ManualResetEventSlim();
        var running = 0;
        var most = 0;
        var states = new ConcurrentQueue<ApartmentState>();
        string Work(string name, bool hold)
        {
            var now = Interlocked.Increment(ref running);
            InterlockedMax(ref most, now);
            states.Enqueue(Thread.CurrentThread.GetApartmentState());
            if (hold)
            {
                firstIn.Set();
                release.Wait(Long);
            }
            Interlocked.Decrement(ref running);
            return name;
        }
        var first = Task.Run(() => q.Run(() => Work("first", hold: true)));
        Assert.True(firstIn.Wait(Long));
        var second = Task.Run(() => q.Run(() => Work("second", hold: false)));
        await Task.Delay(200);
        Assert.False(second.IsCompleted);
        release.Set();
        Assert.Equal("first", await first);
        Assert.Equal("second", await second);
        Assert.Equal(1, most);
        Assert.All(states, s => Assert.Equal(ApartmentState.STA, s));
    }

    [Fact]
    public async Task Sta_queue_gives_up_waiting_after_the_queue_wait()
    {
        var q = new StaQueue(Long, TimeSpan.FromMilliseconds(200), "test");
        using var release = new ManualResetEventSlim();
        using var firstIn = new ManualResetEventSlim();
        var first = Task.Run(() => q.Run(() =>
        {
            firstIn.Set();
            release.Wait(Long);
            return "first";
        }));
        Assert.True(firstIn.Wait(Long));
        var ran = false;
        Assert.Throws<TimeoutException>(() => q.Run(() =>
        {
            ran = true;
            return "second";
        }));
        Assert.False(ran);
        release.Set();
        Assert.Equal("first", await first);
        Assert.Equal("third", q.Run(() => "third"));
    }

    [Fact]
    public async Task Sta_queue_fails_at_once_while_a_timed_out_worker_is_stuck_and_never_starts_another()
    {
        var q = new StaQueue(TimeSpan.FromMilliseconds(200), Long, "test");
        using var release = new ManualResetEventSlim();
        Thread? stuck = null;
        // A queued call waiting behind the one that times out fails too, without running.
        using var firstIn = new ManualResetEventSlim();
        var first = Task.Run(() => q.Run(() =>
        {
            stuck = Thread.CurrentThread;
            firstIn.Set();
            release.Wait(Long);
            return "first";
        }));
        Assert.True(firstIn.Wait(Long));
        var queuedRan = false;
        var queued = Task.Run(() => q.Run(() =>
        {
            queuedRan = true;
            return "queued";
        }));
        await Assert.ThrowsAsync<TimeoutException>(() => first);
        await Assert.ThrowsAsync<InvalidOperationException>(() => queued);
        var sw = System.Diagnostics.Stopwatch.StartNew();
        Assert.Throws<InvalidOperationException>(() => q.Run(() => "later"));
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(1));
        Assert.False(queuedRan);
        // Once the stuck worker ends, calls work again.
        release.Set();
        Assert.True(stuck!.Join(Long));
        Assert.Equal("again", q.Run(() => "again"));
    }

    [Fact]
    public void Sta_queue_wraps_a_failure_of_the_work()
    {
        var q = new StaQueue(Long, Long, "test");
        var e = Assert.Throws<InvalidOperationException>(() => q.Run<string>(() => throw new FormatException()));
        Assert.IsType<FormatException>(e.InnerException);
        Assert.Equal("ok", q.Run(() => "ok"));
    }

    private static void InterlockedMax(ref int target, int value)
    {
        int seen;
        while ((seen = Volatile.Read(ref target)) < value && Interlocked.CompareExchange(ref target, value, seen) != seen) { }
    }

    [Fact]
    public async Task Without_the_app_parts_the_actions_stay_unsupported()
    {
        var ex = new PcRequestExecutor(_lock, () => _locked, _log.Enqueue, _time, apps: _catalog);
        Assert.Equal("unsupported", (await ex.ExecuteAsync(Run("pc_open_app", Steam.Id))).Code);
        Assert.Equal("unsupported", (await ex.ExecuteAsync(Run("pc_close_app", Steam.Id, "r-2"))).Code);
        Assert.Empty(_launcher.Opened);
    }
}
