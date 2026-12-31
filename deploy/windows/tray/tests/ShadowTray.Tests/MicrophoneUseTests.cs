using System.Diagnostics;
using Xunit;
using static ShadowTray.ProcessTable;

namespace ShadowTray.Tests;

public sealed class MicrophoneUseTests
{
    private const uint Tray = 100;

    private static readonly Dictionary<uint, Entry> Processes = new()
    {
        [1] = new("explorer.exe", 9999),
        [Tray] = new("ShadowTray.exe", 1),
        [101] = new("msedgewebview2.exe", Tray),
        [102] = new("msedgewebview2.exe", 101),
        [200] = new("Discord.exe", 1),
        [201] = new("Discord.exe", 200),
        [300] = new("ms-teams.exe", 1),
        [301] = new("msedgewebview2.exe", 300),
        [302] = new("MSEdgeWebView2.exe", 301),
        [400] = new("msedgewebview2.exe", 9999),
        [500] = new("msedgewebview2.exe", 501),
        [501] = new("msedgewebview2.exe", 500),
    };

    private static IReadOnlyList<string> Others(params uint[] capturing) => MicrophoneUse.Others(capturing, Tray, 0, () => Processes);

    [Fact]
    public void The_tray_its_mini_window_and_Windows_itself_do_not_count()
    {
        Assert.Empty(Others(Tray, 0, 101, 102));
        // The usual case, every second: no list of all processes for it.
        Assert.Empty(MicrophoneUse.Others([Tray, 0], Tray, 0, () => throw new InvalidOperationException()));
    }

    [Fact]
    public void The_browser_of_the_mini_window_does_not_count_also_when_an_earlier_tray_started_it()
    {
        Dictionary<uint, Entry> all = new(Processes) { [401] = new("msedgewebview2.exe", 400) };
        Assert.Equal(["msedgewebview2"], MicrophoneUse.Others([401], Tray, 0, () => all));
        Assert.Equal(["ms-teams"], MicrophoneUse.Others([400, 401, 302], Tray, 400, () => all));
    }

    [Fact]
    public void Another_program_counts_by_name_also_with_its_own_WebView2()
    {
        Assert.Equal(["Discord"], Others(Tray, 201, 200, 102));
        Assert.Equal(["ms-teams"], Others(302));
        Assert.Equal(["msedgewebview2"], Others(400)); // the program that showed it is gone
        Assert.Equal(["msedgewebview2"], Others(500)); // an id in use again
        Assert.Equal([""], Others(777));
    }

    [Fact]
    public void Looks_again_and_again_while_wanted_and_a_failure_means_nobody()
    {
        List<string> log = [];
        var fails = false;
        var looks = 0;
        using var use = new MicrophoneUse(() =>
        {
            Interlocked.Increment(ref looks);
            return Volatile.Read(ref fails) ? throw new InvalidCastException("no audio") : ["Discord"];
        }, line => { lock (log) log.Add(line); }, TimeSpan.FromMilliseconds(5));
        Until(() => use.Last.Count > 0);
        Assert.Equal(0, looks);
        use.On = true;
        Until(() => use.Last.Programs is ["Discord"]);
        Volatile.Write(ref fails, true);
        Until(() => use.Last.Programs.Count == 0);
        var count = use.Last.Count;
        Until(() => use.Last.Count > count + 3);
        lock (log) Assert.Contains("no audio", Assert.Single(log));
        Volatile.Write(ref fails, false);
        Until(() => use.Last.Programs is ["Discord"]);
        use.On = false;
        Until(() => use.Last.Programs.Count == 0);
    }

    private static void Until(Func<bool> done)
    {
        for (var clock = Stopwatch.StartNew(); !done(); Thread.Sleep(5)) Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30));
    }
}

public sealed class CallPauseTests
{
    private readonly List<string> _log = [];
    private readonly CallPause _call;
    private long _count;

    public CallPauseTests() => _call = new CallPause(_log.Add);

    private string? Tick(string[] programs, int times = 1, string[]? ignored = null)
    {
        for (var i = 0; i < times; i++) _call.Tick(new MicrophoneUse.Look(++_count, programs), ignored ?? []);
        return _call.By;
    }

    [Fact]
    public void Starts_and_ends_with_a_delay_and_short_changes_do_nothing()
    {
        Assert.Null(Tick(["Discord"], CallPause.PauseTicks - 1));
        Assert.Null(Tick([]));
        Assert.Null(Tick(["Discord"], CallPause.PauseTicks - 1));
        Assert.Equal("Discord", Tick(["Discord"]));
        Assert.Equal("Discord", Tick([], CallPause.ResumeTicks - 1));
        Assert.Equal("Discord", Tick(["Discord"]));
        Assert.Equal("Discord", Tick([], CallPause.ResumeTicks - 1));
        Assert.Null(Tick([]));
        Assert.Equal(2, _log.Count);
        Assert.All(_log, l => Assert.Contains("Discord", l));
    }

    [Fact]
    public void One_look_counts_once_however_often_the_timer_ticks()
    {
        void Same(string[] programs)
        {
            for (var i = 0; i < CallPause.HungTicks - 1; i++) _call.Tick(new MicrophoneUse.Look(_count, programs), []);
        }
        Tick(["Discord"], CallPause.PauseTicks - 1);
        Same(["Discord"]);
        Assert.Null(_call.By);
        Assert.Equal("Discord", Tick(["Discord"]));
        Tick([], CallPause.ResumeTicks - 1);
        Same([]);
        Assert.Equal("Discord", _call.By);
        Assert.Null(Tick([]));
    }

    [Fact]
    public void Names_the_program_that_still_records()
    {
        Tick(["Discord"], CallPause.PauseTicks);
        Assert.Equal("Discord", Tick(["obs64", "Discord"]));
        Assert.Equal("obs64", Tick(["obs64"]));
        Tick([], CallPause.ResumeTicks);
        Assert.Equal("", Tick([""], CallPause.PauseTicks));
    }

    [Fact]
    public void An_ignored_program_does_not_count_also_when_it_is_ignored_during_the_pause()
    {
        Assert.Null(Tick(["obs64"], 10, ["OBS64"]));
        Assert.Equal("Discord", Tick(["obs64", "Discord"], CallPause.PauseTicks, ["obs64"]));
        Assert.Null(Tick(["obs64", "Discord"], CallPause.ResumeTicks, ["obs64", "Discord"]));
    }

    [Fact]
    public void When_Windows_hangs_the_last_answer_ends_to_count()
    {
        Tick(["Discord"], CallPause.PauseTicks);
        _log.Clear();
        MicrophoneUse.Look same = new(_count, ["Discord"]);
        for (var i = 0; i < CallPause.HungTicks - 1; i++) _call.Tick(same, []);
        Assert.Equal("Discord", _call.By);
        for (var i = 0; i < 60; i++) _call.Tick(same, []);
        Assert.Null(_call.By);
        Assert.Single(_log, l => l.Contains("does not answer", StringComparison.Ordinal));
        Assert.Equal("Discord", Tick(["Discord"], CallPause.PauseTicks));
    }

    [Fact]
    public void Switched_off_it_ends_at_once()
    {
        Tick(["Discord"], CallPause.PauseTicks);
        _call.Clear();
        Assert.Null(_call.By);
        Assert.Null(Tick(["Discord"]));
    }
}
