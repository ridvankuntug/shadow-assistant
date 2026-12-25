using System.Collections.Concurrent;
using System.Text.Json;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>Never locks anything: counts calls and answers <see cref="Result"/>.</summary>
internal sealed class FakeLock : IWorkstationLock
{
    private int _calls;
    public int Calls => Volatile.Read(ref _calls);
    public bool Result { get; set; } = true;
    public Exception? Throw { get; set; }

    public bool Lock()
    {
        Interlocked.Increment(ref _calls);
        if (Throw is not null) throw Throw;
        return Result;
    }
}

/// <summary>A clock that only moves when told.</summary>
internal sealed class ManualTime : TimeProvider
{
    private DateTimeOffset _now = new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero);
    public override DateTimeOffset GetUtcNow() => _now;

    // Elapsed time (GetElapsedTime) follows Advance too.
    public override long GetTimestamp() => _now.UtcTicks;
    public override long TimestampFrequency => TimeSpan.TicksPerSecond;
    public void Advance(TimeSpan by) => _now += by;
}

/// <summary>Never opens anything: records the URLs and answers <see cref="Result"/>.</summary>
internal sealed class FakeOpener : IUrlOpener
{
    public ConcurrentQueue<string> Opened { get; } = new();
    public bool Result { get; set; } = true;
    public Action? OnOpen { get; set; }

    public bool Open(string url)
    {
        Opened.Enqueue(url);
        OnOpen?.Invoke();
        return Result;
    }
}

public sealed class PcRequestExecutorTests
{
    private readonly FakeLock _lock = new();
    private readonly ManualTime _time = new();
    private readonly ConcurrentQueue<string> _log = new();
    private bool _locked;

    private PcRequestExecutor Executor() => new(_lock, () => _locked, _log.Enqueue, _time);

    private static JsonElement Json(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static PipePcRequest Run(string action, string? target = null, string? p = null, string id = "r-1") =>
        new(id, "run", action, target, p is null ? null : Json(p));

    [Fact]
    public async Task Lock_runs_LockWorkStation_through_the_seam()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Lock_when_already_locked_runs_nothing()
    {
        _locked = true;
        var answer = await Executor().ExecuteAsync(Run("pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "already_locked"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task Lock_failure_is_failed()
    {
        _lock.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Run("pc_lock")));
        _lock.Throw = new InvalidOperationException("x");
        Assert.Equal(new PipePcResponse("r-2", false, "failed"), await Executor().ExecuteAsync(Run("pc_lock", id: "r-2")));
    }

    [Theory]
    [InlineData("pc_open_app", "app-id", null)]
    [InlineData("pc_focus_app", "app-id", null)]
    [InlineData("pc_close_app", "app-id", null)]
    [InlineData("pc_force_close_app", "app-id", null)]
    [InlineData("pc_play_game", "steam:1", null)]
    [InlineData("pc_volume", null, """{"op":"set","percent":40}""")]
    [InlineData("pc_volume", null, """{"op":"mute"}""")]
    [InlineData("pc_media", null, """{"op":"next"}""")]
    [InlineData("pc_media", "", """{"op":"pause"}""")]
    public async Task Catalogue_actions_without_an_executor_yet_are_unsupported(string action, string? target, string? p)
    {
        var answer = await Executor().ExecuteAsync(Run(action, target, p));
        Assert.Equal(new PipePcResponse("r-1", false, "unsupported"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Theory]
    [InlineData("apps")]
    [InlineData("games")]
    public async Task Inventories_are_unsupported_for_now(string op)
    {
        var answer = await Executor().ExecuteAsync(new PipePcRequest("r-1", op));
        Assert.Equal("unsupported", answer.Code);
    }

    public static TheoryData<PipePcRequest> Bad => new()
    {
        // Not the tray's: power runs in the service, find/status in the Core, the rest unknown.
        Run("pc_sleep"), Run("pc_shutdown"), Run("pc_restart"), Run("pc_find", "x"), Run("pc_status"),
        Run("pc_run_command", "cmd"), Run("PC_LOCK"), new PipePcRequest("r-1", "run"),
        // Op not in the enum (the parser refuses it too; the executor does not rely on that).
        new PipePcRequest("r-1", "shell"),
        // Targets.
        Run("pc_lock", "x"), Run("pc_open_app"), Run("pc_open_app", "   "), Run("pc_open_app", new string('a', 257)), Run("pc_focus_app"),
        Run("pc_volume", "x", """{"op":"up"}"""),
        // Params.
        Run("pc_lock", null, """{"delay":5}"""), Run("pc_open_app", "a", """{"force":true}"""),
        Run("pc_volume"), Run("pc_volume", null, """{"op":"set"}"""), Run("pc_volume", null, """{"op":"up","percent":5}"""),
        Run("pc_volume", null, """{"op":"set","percent":101}"""), Run("pc_volume", null, """{"op":"set","percent":"5"}"""),
        Run("pc_volume", null, """{"op":"set","percent":5.5}"""), Run("pc_volume", null, """{"op":"louder"}"""),
        Run("pc_media", null, """{"op":"next","op":"stop"}"""), Run("pc_youtube", "x"),
        // docs/11 T77: the toggle and stop are gone; media takes no percent and no target.
        Run("pc_media", null, """{"op":"play_pause"}"""), Run("pc_media", null, """{"op":"stop"}"""),
        Run("pc_media", null, """{"op":"pause","percent":5}"""), Run("pc_media", "x", """{"op":"pause"}"""), Run("pc_media"),
        Run("pc_youtube", "x", """{"service":"vimeo"}"""), Run("pc_watch", "x", """{"service":"hbo_max","season":0}"""),
        Run("pc_watch", "x", """{"service":"hbo_max","episode":10000}"""), Run("pc_watch", "x"),
        Run("pc_watch", "x", """{"service":"netflix"}"""), Run("pc_watch", "x", """{"service":"youtube"}"""),
        Run("pc_watch", null, """{"service":"prime_video"}"""),
        new PipePcRequest("r-1", "run", "pc_lock", null, Json("[1]")),
        // Inventory ops take nothing.
        new PipePcRequest("r-1", "apps", "pc_lock"), new PipePcRequest("r-1", "apps", null, "x"),
        new PipePcRequest("r-1", "games", null, null, Json("""{"a":1}""")),
    };

    [Theory]
    [MemberData(nameof(Bad))]
    public async Task Requests_that_fail_the_checks_are_rejected_and_nothing_runs(PipePcRequest request)
    {
        var answer = await Executor().ExecuteAsync(request);
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), answer);
        Assert.Equal(0, _lock.Calls);
    }

    [Theory]
    [InlineData("r 1")]
    [InlineData("r-1\n")]
    [InlineData("r/1")]
    [InlineData("ı")]
    public async Task A_bad_requestId_is_rejected_and_not_remembered(string id)
    {
        var executor = Executor();
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock", id: id))).Code);
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock", id: id))).Code);
        Assert.Equal(0, _lock.Calls);
        Assert.DoesNotContain(_log, l => l.Contains(id.Trim()));
    }

    [Fact]
    public async Task A_requestId_of_129_characters_is_rejected()
    {
        var answer = await Executor().ExecuteAsync(Run("pc_lock", id: new string('a', 129)));
        Assert.Equal("rejected", answer.Code);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task A_repeat_within_10_minutes_returns_the_first_answer_and_runs_nothing()
    {
        var executor = Executor();
        var first = await executor.ExecuteAsync(Run("pc_lock"));
        _locked = true; // would answer already_locked if it ran again
        _time.Advance(TimeSpan.FromMinutes(9));
        var again = await executor.ExecuteAsync(Run("pc_open_app", "other"));
        Assert.Equal(first, again);
        Assert.Equal(1, _lock.Calls);
        Assert.Contains(_log, l => l.Contains("repeated"));

        // After 10 minutes the id is forgotten: it runs (here: already locked).
        _time.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal("already_locked", (await executor.ExecuteAsync(Run("pc_lock"))).Code);
    }

    [Fact]
    public async Task A_rejected_answer_is_remembered_too()
    {
        var executor = Executor();
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_sleep"))).Code);
        Assert.Equal("rejected", (await executor.ExecuteAsync(Run("pc_lock"))).Code);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task The_memory_is_bounded()
    {
        var executor = Executor();
        for (var i = 0; i <= PcRequestExecutor.MaxRemembered; i++)
            await executor.ExecuteAsync(new PipePcRequest("a" + i, "apps"));
        // "a0" was pushed out by the bound: it runs again (a lock now, to see it).
        await executor.ExecuteAsync(Run("pc_lock", id: "a0"));
        Assert.Equal(1, _lock.Calls);
        // That insert pushed out "a1"; "a2" is still remembered.
        Assert.Equal("unsupported", (await executor.ExecuteAsync(Run("pc_lock", id: "a2"))).Code);
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Concurrent_repeats_run_once()
    {
        var executor = Executor();
        var answers = await Task.WhenAll(Enumerable.Range(0, 32).Select(_ => Task.Run(() => executor.ExecuteAsync(Run("pc_lock")))));
        Assert.All(answers, a => Assert.Equal("done", a.Code));
        Assert.Equal(1, _lock.Calls);
    }

    [Fact]
    public async Task Logs_never_carry_the_target()
    {
        var executor = Executor();
        await executor.ExecuteAsync(Run("pc_open_app", "secret-app-name"));
        await executor.ExecuteAsync(Run("pc_lock", "secret-target", id: "r-2"));
        Assert.DoesNotContain(_log, l => l.Contains("secret"));
    }

    // ------------------------------------------------------------------ sites and searches (T32)

    private readonly FakeOpener _opener = new();

    private PcRequestExecutor SiteExecutor(IReadOnlyDictionary<string, SearchTemplate>? templates = null, bool? openWhileLocked = null) =>
        new(_lock, () => _locked, _log.Enqueue, _time, _opener, templates, openWhileLocked: openWhileLocked);

    /// <summary>The real table with <paramref name="services"/> switched off (the "not verified yet" path).</summary>
    private static Dictionary<string, SearchTemplate> WithDisabled(params string[] services) =>
        PcSites.SearchTemplates.ToDictionary(kv => kv.Key, kv => services.Contains(kv.Key) ? kv.Value with { Enabled = false } : kv.Value, StringComparer.Ordinal);

    [Theory]
    [InlineData("example.org", "https://example.org/")]
    [InlineData("www.youtube.com", "https://www.youtube.com/")]
    [InlineData("music.youtube.com", "https://music.youtube.com/")]
    [InlineData("xn--bcher-kva.de", "https://xn--bcher-kva.de/")]
    public async Task A_site_opens_https_host_root_only(string host, string url)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_open_site", host));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal([url], _opener.Opened);
    }

    [Theory]
    [InlineData("1.2.3.4")]
    [InlineData("127.0.0.1")]
    [InlineData("2130706433")]
    [InlineData("0x7f.1")]
    [InlineData("[::1]")]
    [InlineData("::1")]
    [InlineData("localhost")]
    [InlineData("foo.localhost")]
    [InlineData("intranet")]
    [InlineData("nas.local")]
    [InlineData("printer.lan")]
    [InlineData("svc.internal")]
    [InlineData("box.home.arpa")]
    [InlineData("example.org:8080")]
    [InlineData("user@example.org")]
    [InlineData("example.org/path")]
    [InlineData("https://example.org/")]
    [InlineData("http://example.org")]
    [InlineData("javascript:alert(1)")]
    [InlineData("Example.org")]
    [InlineData("bücher.de")]
    [InlineData("example.org.")]
    [InlineData("example..org")]
    [InlineData("-a.example.org")]
    [InlineData("under_score.example.org")]
    [InlineData("example.org?q=1")]
    [InlineData("example.org#x")]
    [InlineData("exa mple.org")]
    [InlineData("example.org\n")]
    public async Task A_site_that_is_not_a_plain_public_host_is_rejected_and_nothing_opens(string host)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_open_site", host));
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), answer);
        Assert.Empty(_opener.Opened);
    }

    [Fact]
    public async Task Searches_use_the_fixed_templates_with_the_query_url_encoded()
    {
        var executor = SiteExecutor();
        Assert.Equal("done", (await executor.ExecuteAsync(Run("pc_web_search", "hava durumu & yağmur?", id: "r-1"))).Code);
        Assert.Equal("done", (await executor.ExecuteAsync(Run("pc_youtube", "lofi/çalışma#1", """{"service":"youtube"}""", id: "r-2"))).Code);
        Assert.Equal(
            [
                "https://www.google.com/search?q=hava%20durumu%20%26%20ya%C4%9Fmur%3F",
                "https://www.youtube.com/results?search_query=lofi%2F%C3%A7al%C4%B1%C5%9Fma%231",
            ],
            _opener.Opened);
    }

    [Fact]
    public async Task A_disabled_template_is_unsupported_and_nothing_opens()
    {
        var answer = await SiteExecutor(WithDisabled("youtube_music")).ExecuteAsync(Run("pc_youtube", "song", """{"service":"youtube_music"}"""));
        Assert.Equal(new PipePcResponse("r-1", false, "unsupported"), answer);
        Assert.Empty(_opener.Opened);
    }

    [Fact]
    public void The_template_table_is_https_with_the_query_last()
    {
        Assert.Equal(
            ["anizium", "hbo_max", "prime_video", "web", "youtube", "youtube_music"],
            PcSites.SearchTemplates.Keys.Order(StringComparer.Ordinal));
        foreach (var (service, t) in PcSites.SearchTemplates)
        {
            // docs/11 D6: every service in the table was verified (web/youtube with T32, the rest 2026-12-10).
            Assert.True(t.Enabled, service);
            Assert.NotNull(t.Prefix);
            Assert.StartsWith("https://", t.Prefix);
            Assert.EndsWith("=", t.Prefix);
        }
        Assert.Null(PcSites.SearchUrl("netflix", "x", out var problem));
        Assert.Equal(PcSites.SearchProblem.Unknown, problem);
        Assert.Null(PcSites.SearchUrl("web", "  ", out problem));
        Assert.Equal(PcSites.SearchProblem.EmptyQuery, problem);
    }

    [Theory]
    // docs/11 D6 verification checklist: templates verified in the browser on 2026-12-10.
    [InlineData("prime_video", "şahsiyet", "https://www.primevideo.com/search?phrase=%C5%9Fahsiyet")]
    [InlineData("prime_video", "the boys", "https://www.primevideo.com/search?phrase=the%20boys")]
    [InlineData("hbo_max", "şahsiyet", "https://www.hbomax.com/search/result?q=%C5%9Fahsiyet")]
    [InlineData("hbo_max", "the boys", "https://www.hbomax.com/search/result?q=the%20boys")]
    [InlineData("anizium", "şahsiyet", "https://anizium.co/search?value=%C5%9Fahsiyet")]
    [InlineData("anizium", "the boys", "https://anizium.co/search?value=the%20boys")]
    [InlineData("youtube_music", "şahsiyet", "https://music.youtube.com/search?q=%C5%9Fahsiyet")]
    [InlineData("youtube_music", "the boys", "https://music.youtube.com/search?q=the%20boys")]
    public void Verified_services_build_their_search_url(string service, string query, string expected)
    {
        Assert.Equal(expected, PcSites.SearchUrl(service, query, out var problem));
        Assert.Equal(PcSites.SearchProblem.None, problem);
    }

    [Theory]
    [InlineData("pc_watch", "prime_video", "https://www.primevideo.com/search?phrase=%C5%9Fahsiyet%202.%20sezon%203.%20b%C3%B6l%C3%BCm")]
    [InlineData("pc_watch", "hbo_max", "https://www.hbomax.com/search/result?q=%C5%9Fahsiyet%202.%20sezon%203.%20b%C3%B6l%C3%BCm")]
    [InlineData("pc_watch", "anizium", "https://anizium.co/search?value=%C5%9Fahsiyet%202.%20sezon%203.%20b%C3%B6l%C3%BCm")]
    [InlineData("pc_youtube", "youtube_music", "https://music.youtube.com/search?q=%C5%9Fahsiyet%202.%20sezon%203.%20b%C3%B6l%C3%BCm")]
    public async Task A_verified_service_opens_its_search_page(string action, string service, string expected)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run(action, "şahsiyet 2. sezon 3. bölüm", $$"""{"service":"{{service}}"}"""));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal([expected], _opener.Opened);
        Assert.DoesNotContain(_log, l => l.Contains("sezon", StringComparison.Ordinal));
    }

    // T35.2: a title of the user's list; made-up ids.
    [Theory]
    [InlineData("""{"service":"anizium","titleId":"12345"}""", "https://anizium.co/anime/12345")]
    [InlineData("""{"service":"anizium","titleId":"12345","season":2,"episode":3}""", "https://anizium.co/watch/12345?season=2&episode=3")]
    [InlineData("""{"service":"anizium","titleId":"12345","season":2}""", "https://anizium.co/anime/12345")]
    [InlineData("""{"service":"prime_video","titleId":"0TESTTESTTEST01"}""", "https://www.primevideo.com/detail/0TESTTESTTEST01")]
    [InlineData("""{"service":"prime_video","titleId":"0TESTTESTTEST01","resume":false}""", "https://www.primevideo.com/detail/0TESTTESTTEST01")]
    [InlineData("""{"service":"prime_video","titleId":"0TESTTESTTEST01","resume":true}""", "https://www.primevideo.com/detail/0TESTTESTTEST01?autoplay=1")]
    public async Task A_title_id_opens_the_page_built_here(string parameters, string expected)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_watch", "dizi", parameters));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal([expected], _opener.Opened);
        Assert.DoesNotContain(_log, l => l.Contains("12345", StringComparison.Ordinal) || l.Contains("TESTTEST", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("""{"service":"hbo_max","titleId":"12345"}""")]
    [InlineData("""{"service":"prime_video","titleId":"12345"}""")]
    [InlineData("""{"service":"prime_video","titleId":"0testtesttest01"}""")]
    [InlineData("""{"service":"anizium","titleId":"1/../x"}""")]
    [InlineData("""{"service":"anizium","titleId":"1?u=2"}""")]
    [InlineData("""{"service":"anizium","titleId":"1%2F2"}""")]
    [InlineData("""{"service":"anizium","titleId":"12345\n"}""")]
    [InlineData("""{"service":"anizium","titleId":"https://example.org/"}""")]
    [InlineData("""{"service":"anizium","titleId":""}""")]
    [InlineData("""{"service":"anizium","titleId":12345}""")]
    [InlineData("""{"service":"prime_video","titleId":"0TESTTESTTEST01","resume":1}""")]
    public async Task A_bad_title_id_is_rejected_and_opens_nothing(string parameters)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_watch", "dizi", parameters));
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), answer);
        Assert.Empty(_opener.Opened);
    }

    // T35.3: a song found by the Core; made-up ids.
    [Fact]
    public async Task A_song_id_opens_the_song_with_its_radio()
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_youtube", "song", """{"service":"youtube_music","titleId":"abcdefghi-_"}"""));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Equal(["https://music.youtube.com/watch?v=abcdefghi-_&list=RDAMVMabcdefghi-_"], _opener.Opened);
        Assert.DoesNotContain(_log, l => l.Contains("abcdefghi", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("""{"service":"youtube","titleId":"abcdefghi-_"}""")]
    [InlineData("""{"service":"youtube_music","titleId":"abcdefghi-"}""")]
    [InlineData("""{"service":"youtube_music","titleId":"abcdefghi-_1"}""")]
    [InlineData("""{"service":"youtube_music","titleId":"abcdefghi&v"}""")]
    [InlineData("""{"service":"youtube_music","titleId":"abcdefghij\n"}""")]
    [InlineData("""{"service":"youtube_music","titleId":""}""")]
    public async Task A_bad_song_id_is_rejected_and_opens_nothing(string parameters)
    {
        var answer = await SiteExecutor().ExecuteAsync(Run("pc_youtube", "song", parameters));
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), answer);
        Assert.Empty(_opener.Opened);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("http://example.org/search?q=")]
    [InlineData("javascript:alert(1)//")]
    public void An_enabled_template_without_a_usable_prefix_counts_as_disabled(string? prefix)
    {
        var table = new Dictionary<string, SearchTemplate>(StringComparer.Ordinal) { ["anizium"] = new(prefix, Enabled: true) };
        Assert.Null(PcSites.SearchUrl(table, "anizium", "dizi", out var problem));
        Assert.Equal(PcSites.SearchProblem.Disabled, problem);
        // The same table with a real https prefix opens (the check is the prefix, not the service).
        table["anizium"] = new("https://example.org/search?q=", Enabled: true);
        Assert.Equal("https://example.org/search?q=dizi%201", PcSites.SearchUrl(table, "anizium", "dizi 1", out problem));
        Assert.Equal(PcSites.SearchProblem.None, problem);
    }

    [Theory]
    [InlineData("prime_video")]
    [InlineData("hbo_max")]
    [InlineData("anizium")]
    public async Task Pc_watch_is_unsupported_while_its_service_is_disabled_and_nothing_opens(string service)
    {
        var answer = await SiteExecutor(WithDisabled(service)).ExecuteAsync(Run("pc_watch", "dizi 2. sezon 3. bölüm", $$"""{"service":"{{service}}"}"""));
        Assert.Equal(new PipePcResponse("r-1", false, "unsupported"), answer);
        Assert.Empty(_opener.Opened);
        Assert.DoesNotContain(_log, l => l.Contains("dizi", StringComparison.Ordinal));
    }

    [Fact]
    public void Opening_while_locked_is_the_default_T31_1()
    {
        Assert.True(PcLockPolicy.OpenWhileLocked);
    }

    [Theory]
    [InlineData("pc_open_site", "example.org", null)]
    [InlineData("pc_web_search", "x", null)]
    [InlineData("pc_youtube", "x", """{"service":"youtube"}""")]
    [InlineData("pc_watch", "dizi", """{"service":"prime_video"}""")]
    public async Task Sites_and_searches_are_opened_while_locked(string action, string target, string? p)
    {
        _locked = true;
        var answer = await SiteExecutor().ExecuteAsync(Run(action, target, p));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), answer);
        Assert.Single(_opener.Opened);
        Assert.Equal(0, _lock.Calls);
    }

    [Fact]
    public async Task A_page_that_could_not_be_opened_while_locked_is_answered_locked()
    {
        _locked = true;
        _opener.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), await SiteExecutor().ExecuteAsync(Run("pc_open_site", "example.org")));
    }

    [Fact]
    public async Task Pc_watch_is_refused_while_locked_and_nothing_opens_with_the_policy_off()
    {
        _locked = true;
        var answer = await SiteExecutor(openWhileLocked: false).ExecuteAsync(Run("pc_watch", "dizi", """{"service":"prime_video"}"""));
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), answer);
        Assert.Empty(_opener.Opened);
    }

    [Theory]
    [InlineData("pc_open_site", "example.org", null)]
    [InlineData("pc_web_search", "x", null)]
    [InlineData("pc_youtube", "x", """{"service":"youtube"}""")]
    public async Task Sites_and_searches_are_refused_while_locked_and_nothing_opens_with_the_policy_off(string action, string target, string? p)
    {
        _locked = true;
        var answer = await SiteExecutor(openWhileLocked: false).ExecuteAsync(Run(action, target, p));
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), answer);
        Assert.Empty(_opener.Opened);
    }

    [Fact]
    public async Task An_opener_failure_is_failed_and_no_opener_is_unsupported()
    {
        _opener.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await SiteExecutor().ExecuteAsync(Run("pc_open_site", "example.org")));
        Assert.Equal(new PipePcResponse("r-1", false, "unsupported"), await Executor().ExecuteAsync(Run("pc_open_site", "example.org")));
    }

    [Fact]
    public async Task A_lock_while_opening_is_answered_locked()
    {
        _opener.Result = false;
        _opener.OnOpen = () => _locked = true;
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), await SiteExecutor().ExecuteAsync(Run("pc_open_site", "example.org")));
    }

    [Fact]
    public async Task Site_and_search_logs_carry_neither_the_host_nor_the_query()
    {
        var executor = SiteExecutor();
        await executor.ExecuteAsync(Run("pc_open_site", "secret-host.example.org", id: "r-1"));
        await executor.ExecuteAsync(Run("pc_web_search", "secret query", id: "r-2"));
        await executor.ExecuteAsync(Run("pc_open_site", "secret.local", id: "r-3"));
        _opener.Result = false;
        await executor.ExecuteAsync(Run("pc_youtube", "secret song", """{"service":"youtube"}""", id: "r-4"));
        Assert.DoesNotContain(_log, l => l.Contains("secret"));
    }
}

/// <summary>A UI thread stand-in: posted callbacks wait in a queue until <see cref="Pump"/>, or run at once.</summary>
internal sealed class QueueContext(bool inline) : SynchronizationContext
{
    private readonly ConcurrentQueue<(SendOrPostCallback, object?)> _queue = new();
    public override void Post(SendOrPostCallback d, object? state)
    {
        if (inline) d(state);
        else _queue.Enqueue((d, state));
    }
    public int Pump()
    {
        var n = 0;
        while (_queue.TryDequeue(out var item)) { item.Item1(item.Item2); n++; }
        return n;
    }
}

// Only the paths that never reach the shell: nothing here opens a browser.
public sealed class DesktopUrlOpenerTests
{
    private readonly ConcurrentQueue<string> _log = new();

    [Fact]
    public void A_request_the_UI_thread_did_not_start_in_time_is_cancelled_and_never_runs_later()
    {
        var ui = new QueueContext(inline: false);
        var lockChecks = 0;
        var opener = new DesktopUrlOpener(ui, () => { lockChecks++; return false; }, _log.Enqueue, TimeSpan.FromMilliseconds(50));
        Assert.False(opener.Open("https://example.org/"));
        Assert.Equal(1, ui.Pump()); // the UI thread frees up: the callback returns at once
        Assert.Equal(0, lockChecks);
        Assert.Contains(_log, l => l.Contains("cancelled"));
    }

    [Fact]
    public void A_session_locked_while_waiting_opens_nothing_with_the_policy_off()
    {
        var opener = new DesktopUrlOpener(new QueueContext(inline: true), () => true, _log.Enqueue, openWhileLocked: false);
        Assert.False(opener.Open("https://example.org/"));
        Assert.Contains(_log, l => l.Contains("locked meanwhile"));
    }
}

// xUnit 2 calls DisposeAsync of IAsyncLifetime only (not of IAsyncDisposable).
public sealed class PcRequestDispatcherTests : IAsyncLifetime
{
    private readonly string _name = "ShadowAssistant.TrayTest." + Guid.NewGuid().ToString("N");
    private readonly ConcurrentQueue<string> _log = new();
    private readonly ServiceStandIn _server;
    private readonly AgentPipe _pipe;

    public PcRequestDispatcherTests()
    {
        _server = new ServiceStandIn(_name);
        _pipe = new AgentPipe(new AgentPipeOptions
        {
            PipeName = _name, ServerCheck = new FakeServerCheck(), Version = "0.2.1",
            ConnectTimeout = TimeSpan.FromMilliseconds(200), MinBackoff = TimeSpan.FromMilliseconds(50), MaxBackoff = TimeSpan.FromMilliseconds(200),
        }, _log.Enqueue);
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        await _pipe.DisposeAsync();
        await _server.DisposeAsync();
    }

    [Fact]
    public async Task A_pc_request_is_executed_and_answered_on_the_pipe()
    {
        var fake = new FakeLock();
        using var dispatcher = new PcRequestDispatcher(_pipe, new PcRequestExecutor(fake, () => false, _log.Enqueue), _log.Enqueue);
        _pipe.Start();
        await _server.AcceptAsync(new PipeWelcome(PipeProtocol.Version, "0.2.1"));
        await _server.SendAsync(new PipePcRequest("r-1", "run", "pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await _server.ReadAsync());
        await _server.SendAsync(new PipePcRequest("r-2", "run", "pc_sleep"));
        Assert.Equal(new PipePcResponse("r-2", false, "rejected"), await _server.ReadAsync());
        await _server.SendAsync(new PipePcRequest("r-1", "run", "pc_lock"));
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await _server.ReadAsync());
        Assert.Equal(1, fake.Calls);
    }

    [Fact]
    public async Task A_pc_request_the_schema_refuses_is_answered_rejected_when_its_id_is_usable()
    {
        var fake = new FakeLock();
        using var dispatcher = new PcRequestDispatcher(_pipe, new PcRequestExecutor(fake, () => false, _log.Enqueue), _log.Enqueue);
        _pipe.Start();
        await _server.AcceptAsync(new PipeWelcome(PipeProtocol.Version, "0.2.1"));
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"r-9","op":"shell"}""");
        Assert.Equal(new PipePcResponse("r-9", false, "rejected"), await _server.ReadAsync());
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"r-8","op":"run","action":"pc_lock","params":[]}""");
        Assert.Equal(new PipePcResponse("r-8", false, "rejected"), await _server.ReadAsync());
        // An unusable id gets no answer (nothing to address it to); the next request is answered normally.
        await _server.SendRawAsync("""{"type":"pc_request","requestId":"bad id","op":"shell"}""");
        await _server.SendRawAsync("""{"type":"pc_request","op":"run","action":"pc_lock"}""");
        await _server.SendAsync(new PipePcRequest("r-9", "run", "pc_lock")); // repeat of a rejected id: first answer
        Assert.Equal(new PipePcResponse("r-9", false, "rejected"), await _server.ReadAsync());
        Assert.Equal(0, fake.Calls);
    }
}
