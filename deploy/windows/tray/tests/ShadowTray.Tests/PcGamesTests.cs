using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>A fixed game list and Battle.net path; counts enumerations; can throw.</summary>
internal sealed class FakeGames : IGameCatalog
{
    private int _calls;
    public int Calls => Volatile.Read(ref _calls);
    public List<PcGameEntry> Entries { get; set; } = [];
    public string? Exe { get; set; } = @"X:\Fake\Battle.net\Battle.net.exe";
    public Exception? Throw { get; set; }
    public Action? OnCall { get; set; }

    public IReadOnlyList<PcGameEntry> Enumerate()
    {
        Interlocked.Increment(ref _calls);
        OnCall?.Invoke();
        if (Throw is not null) throw Throw;
        return Entries.ToList();
    }

    public string? BattleNetExe() => Exe;
}

/// <summary>Never starts anything: records the commands and answers <see cref="Result"/>.</summary>
internal sealed class FakeGameLauncher : IGameLauncher
{
    public ConcurrentQueue<(string Target, string? Arguments)> Launched { get; } = new();
    public bool Result { get; set; } = true;

    public bool Launch(string target, string? arguments)
    {
        Launched.Enqueue((target, arguments));
        return Result;
    }
}

/// <summary>T33 (docs/11 D5 "Games"): discovery, the target and launch rules, and <c>games</c> / <c>pc_play_game</c> in the executor.</summary>
public sealed class PcGamesTests : IDisposable
{
    private static readonly PcGameEntry Valheim = new("steam", "892970", "Valheim");
    private static readonly PcGameEntry Retail = new("battlenet", "WoW", "World of Warcraft Retail");
    private static readonly PcGameEntry Forever = new("battlenet", "WoWF", "World of Warcraft Forever");

    private readonly string _root = Path.Combine(Path.GetTempPath(), "shadow-pc-games-" + Guid.NewGuid().ToString("N"));
    private readonly ConcurrentQueue<string> _log = new();

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
    }

    // ------------------------------------------------------------------ rules

    [Theory]
    [InlineData("steam:892970", "steam", "892970")]
    [InlineData("battlenet:WoW", "battlenet", "WoW")]
    [InlineData("battlenet:WoWC", "battlenet", "WoWC")]
    [InlineData("battlenet:WoWF", "battlenet", "WoWF")]
    [InlineData("battlenet:Pro", "battlenet", "Pro")]
    public void Targets_name_a_steam_id_or_a_known_code(string target, string launcher, string id)
    {
        Assert.True(PcGameRules.TryParseTarget(target, out var l, out var i));
        Assert.Equal((launcher, id), (l, i));
    }

    [Theory]
    [InlineData("steam:0892970")]
    [InlineData("steam:12345678901")]
    [InlineData("steam:1 & calc")]
    [InlineData("steam:1\n")]
    [InlineData("steam:")]
    [InlineData("battlenet:wow")]
    [InlineData("battlenet:D3")]
    [InlineData("battlenet:WoW\" --other")]
    [InlineData("epic:Fortnite")]
    [InlineData("892970")]
    [InlineData(":892970")]
    [InlineData("STEAM:1")]
    public void Anything_else_is_not_a_target(string target) =>
        Assert.False(PcGameRules.TryParseTarget(target, out _, out _));

    [Fact]
    public void Launch_commands_come_from_the_entry_and_the_code_table()
    {
        Assert.Equal(("steam://rungameid/892970", (string?)null), PcGameRules.LaunchCommand(Valheim, null));
        const string exe = @"X:\Fake\Battle.net\Battle.net.exe";
        Assert.Equal((exe, (string?)"--exec=\"launch WoW\""), PcGameRules.LaunchCommand(Retail, exe));
        Assert.Equal((exe, (string?)"--exec=\"launch WoWF\""), PcGameRules.LaunchCommand(Forever, exe));
        Assert.Equal((exe, (string?)"--exec=\"launch Pro\""), PcGameRules.LaunchCommand(new PcGameEntry("battlenet", "Pro", "Overwatch"), exe));
        Assert.Null(PcGameRules.LaunchCommand(Retail, null));
        Assert.Null(PcGameRules.LaunchCommand(new PcGameEntry("battlenet", "WoW\" & calc", "x"), exe));
        Assert.Null(PcGameRules.LaunchCommand(new PcGameEntry("steam", "1;calc", "x"), null));
        Assert.Null(PcGameRules.LaunchCommand(new PcGameEntry("epic", "x", "x"), null));
    }

    [Fact]
    public void The_inventory_has_launcher_id_and_name_only()
    {
        var json = PcGameRules.InventoryJson([Valheim, Retail]);
        Assert.Equal("""{"games":[{"launcher":"steam","id":"892970","name":"Valheim"},{"launcher":"battlenet","id":"WoW","name":"World of Warcraft Retail"}]}""", json.GetRawText());
    }

    [Theory]
    [InlineData("228980", "Steamworks Common Redistributables", true)]
    [InlineData("1", "Steam Linux Runtime 3.0 (sniper)", true)]
    [InlineData("1", "Proton Experimental", true)]
    [InlineData("892970", "Valheim", false)]
    [InlineData("2", "Protonaut Arena", false)]
    public void Steam_tools_are_not_games(string id, string name, bool tool) => Assert.Equal(tool, PcGameRules.IsSteamTool(id, name));

    [Theory]
    [InlineData(@"X:\Games\Steam", true)]
    [InlineData("x:/games/steam", true)]
    [InlineData(@"\\server\share\Steam", false)]
    [InlineData(@"\\?\X:\Steam", false)]
    [InlineData(@"Games\Steam", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Only_local_fully_qualified_paths_are_used(string? raw, bool ok) => Assert.Equal(ok, PcGameRules.LocalPath(raw) is not null);

    // ------------------------------------------------------------------ KeyValues

    [Fact]
    public void Library_folders_new_and_old_format_with_escapes_and_comments()
    {
        const string modern = """
            // written by Steam
            "libraryfolders"
            {
                "0"
                {
                    "path"      "X:\\Fake\\Steam"
                    "label"     ""
                    "apps"      { "228980" "1" }
                }
                "1"
                {
                    "path"      "Y:\\Fake Library"
                }
                "2" { "path" "\\\\server\\share" }
            }
            """;
        Assert.Equal([@"X:\Fake\Steam", @"Y:\Fake Library"], PcGameRules.LibraryPaths(modern));
        const string old = """
            "LibraryFolders"
            {
                "TimeNextStatsReport"  "1"
                "1"  "Y:\\Old Library"
            }
            """;
        Assert.Equal([@"Y:\Old Library"], PcGameRules.LibraryPaths(old));
        Assert.Empty(PcGameRules.LibraryPaths("\"libraryfolders\" { \"0\" { \"path\" \"X:\\\\unterminated"));
        Assert.Empty(PcGameRules.LibraryPaths("\"libraryfolders\" { "));
        Assert.Empty(PcGameRules.LibraryPaths("}"));
        Assert.Empty(PcGameRules.LibraryPaths(""));
    }

    [Fact]
    public void Deep_nesting_is_refused() =>
        Assert.Null(PcGameRules.ParseKeyValues(string.Concat(Enumerable.Repeat("\"a\" { ", 40)) + string.Concat(Enumerable.Repeat("} ", 40))));

    [Theory]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"Valheim\" \"StateFlags\" \"4\" }", "892970", "Valheim")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"  Valheim\\t \" \"StateFlags\" \"6\" }", "892970", "Valheim")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"Valheim\" }", "892970", "Valheim")]
    [InlineData("\"appstate\" { \"APPID\" \"892970\" \"Name\" \"Valheim\" \"stateflags\" \"1028\" }", "892970", "Valheim")]
    public void A_manifest_of_an_installed_game(string acf, string fileId, string name) =>
        Assert.Equal(new PcGameEntry("steam", fileId, name), PcGameRules.ParseAppManifest(acf, fileId));

    [Theory]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"Valheim\" \"StateFlags\" \"2\" }", "892970")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"Valheim\" \"StateFlags\" \"x\" }", "892970")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"Valheim\" }", "1")]
    [InlineData("\"AppState\" { \"appid\" \"89a\" \"name\" \"Valheim\" }", "89a")]
    [InlineData("\"AppState\" { \"appid\" \"228980\" \"name\" \"Steamworks Common Redistributables\" }", "228980")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" \"name\" \"\" }", "892970")]
    [InlineData("\"AppState\" { \"appid\" \"892970\" }", "892970")]
    [InlineData("\"Other\" { \"appid\" \"892970\" \"name\" \"Valheim\" }", "892970")]
    [InlineData("not a manifest", "892970")]
    public void Not_an_installed_game(string acf, string fileId) => Assert.Null(PcGameRules.ParseAppManifest(acf, fileId));

    // ------------------------------------------------------------------ product.db

    private static byte[] Varint(ulong v)
    {
        var bytes = new List<byte>();
        do
        {
            var b = (byte)(v & 0x7f);
            v >>= 7;
            bytes.Add(v == 0 ? b : (byte)(b | 0x80));
        } while (v != 0);
        return [.. bytes];
    }

    private static byte[] Field(int field, byte[] payload) => [.. Varint((ulong)(field << 3 | 2)), .. Varint((ulong)payload.Length), .. payload];
    private static byte[] Field(int field, string text) => Field(field, Encoding.UTF8.GetBytes(text));
    private static byte[] VarintField(int field, ulong v) => [.. Varint((ulong)(field << 3)), .. Varint(v)];

    private static byte[] Install(string uid, string product, string path) =>
        Field(1, [.. Field(1, uid), .. Field(2, product), .. VarintField(9, 1), .. Field(3, [.. Field(1, path), .. Field(2, "EU")]), .. Field(4, [.. VarintField(1, 1)])]);

    [Fact]
    public void Product_db_installs_are_read_and_other_fields_skipped()
    {
        byte[] db = [.. Install("battle.net", "bna", "X:/Fake/Battle.net"), .. Install("wow", "wow", "Y:/Fake/World of Warcraft"), .. Field(2, "other"), .. VarintField(7, 300)];
        Assert.Equal(
            [new PcGameRules.BattleNetInstall("battle.net", "bna", "X:/Fake/Battle.net"), new PcGameRules.BattleNetInstall("wow", "wow", "Y:/Fake/World of Warcraft")],
            PcGameRules.ParseProductDb(db));
    }

    [Fact]
    public void A_malformed_product_db_gives_what_was_read_before_the_fault()
    {
        var good = Install("wowf", "wowf", "Y:/Fake/World of Warcraft");
        // A length that runs past the end, a group wire type, a truncated varint.
        Assert.Single(PcGameRules.ParseProductDb([.. good, 0x0a, 0xff, 0x01, 0x00]));
        Assert.Single(PcGameRules.ParseProductDb([.. good, 0x0b]));
        Assert.Single(PcGameRules.ParseProductDb([.. good, 0x0a, 0x80]));
        Assert.Empty(PcGameRules.ParseProductDb([]));
        Assert.Empty(PcGameRules.ParseProductDb([0xff, 0xff, 0xff]));
        // An install without a path is left out.
        Assert.Empty(PcGameRules.ParseProductDb(Field(1, [.. Field(1, "wow"), .. Field(2, "wow")])));
    }

    // ------------------------------------------------------------------ LocalGameCatalog on a fake folder tree

    private string Dir(params string[] parts)
    {
        var p = Path.Combine([_root, .. parts]);
        Directory.CreateDirectory(p);
        return p;
    }

    private string Touch(string path, string text = "")
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
        return path;
    }

    private static string Acf(string id, string name, int flags = 4) => $"\"AppState\"\n{{\n\t\"appid\"\t\t\"{id}\"\n\t\"name\"\t\t\"{name}\"\n\t\"StateFlags\"\t\t\"{flags}\"\n}}\n";

    private static string Vdf(params string[] paths) =>
        "\"libraryfolders\"\n{\n" + string.Concat(paths.Select((p, i) => $"\t\"{i}\"\n\t{{\n\t\t\"path\"\t\t\"{p.Replace(@"\", @"\\")}\"\n\t}}\n")) + "}\n";

    [Fact]
    public void Steam_games_from_every_library_without_tools_unfinished_installs_or_duplicates()
    {
        var steam = Dir("Steam");
        var lib = Dir("Library Two");
        Touch(Path.Combine(steam, "steamapps", "libraryfolders.vdf"), Vdf(steam, lib, Path.Combine(_root, "missing")));
        Touch(Path.Combine(steam, "steamapps", "appmanifest_892970.acf"), Acf("892970", "Valheim"));
        Touch(Path.Combine(steam, "steamapps", "appmanifest_228980.acf"), Acf("228980", "Steamworks Common Redistributables"));
        Touch(Path.Combine(lib, "steamapps", "appmanifest_1086940.acf"), Acf("1086940", "Baldur's Gate 3"));
        Touch(Path.Combine(lib, "steamapps", "appmanifest_242760.acf"), Acf("242760", "The Forest", flags: 1026));
        Touch(Path.Combine(lib, "steamapps", "appmanifest_892970.acf"), Acf("892970", "Valheim copy"));
        Touch(Path.Combine(lib, "steamapps", "appmanifest_5.acf"), Acf("6", "Mismatched id"));
        Touch(Path.Combine(lib, "steamapps", "appmanifest_x.acf"), Acf("7", "Bad file name"));
        var catalog = new LocalGameCatalog(() => steam.Replace('\\', '/'), () => null, () => null, _log.Enqueue);
        Assert.Equal(
            ["steam:1086940:Baldur's Gate 3", "steam:892970:Valheim"],
            catalog.Enumerate().Select(g => $"{g.Launcher}:{g.Id}:{g.Name}").Order(StringComparer.Ordinal));
        Assert.Null(catalog.BattleNetExe());
    }

    [Fact]
    public void No_Steam_and_no_Battle_net_is_an_empty_list()
    {
        var catalog = new LocalGameCatalog(() => null, () => Path.Combine(_root, "none.db"), () => null, _log.Enqueue);
        Assert.Empty(catalog.Enumerate());
        Assert.Empty(new LocalGameCatalog(() => @"\\server\Steam", () => @"\\server\product.db", () => @"\\server\bnet", _log.Enqueue).Enumerate());
    }

    [Fact]
    public void Battle_net_games_from_its_product_list_with_their_version_folder_and_exe()
    {
        var bnet = Dir("Battle.net");
        var exe = Touch(Path.Combine(bnet, "Battle.net.exe"));
        var wow = Dir("World of Warcraft");
        Touch(Path.Combine(wow, "_retail_", "Wow.exe"));
        Touch(Path.Combine(wow, "_forever_", "Wow.exe"));
        // A leftover Classic folder without an exe: not installed, even if the list named it.
        Dir("World of Warcraft", "_classic_era_");
        var ow = Dir("Overwatch");
        var db = Path.Combine(_root, "product.db");
        File.WriteAllBytes(db, [
            .. Install("battle.net", "bna", bnet.Replace('\\', '/')),
            .. Install("wow", "wow", wow.Replace('\\', '/')),
            .. Install("wowf", "wowf", wow.Replace('\\', '/')),
            .. Install("wow_classic_era", "wow_classic_era", wow.Replace('\\', '/')),
            .. Install("prometheus", "pro", ow.Replace('\\', '/')),
            .. Install("d3", "d3", Dir("Diablo III").Replace('\\', '/')),
        ]);
        var catalog = new LocalGameCatalog(() => null, () => db, () => null, _log.Enqueue);
        Assert.Equal(exe, catalog.BattleNetExe());
        Assert.Equal(
            ["battlenet:WoW:World of Warcraft Retail", "battlenet:WoWF:World of Warcraft Forever", "battlenet:Pro:Overwatch"],
            catalog.Enumerate().Select(g => $"{g.Launcher}:{g.Id}:{g.Name}"));

        // Without Battle.net.exe nothing of it can start: no Battle.net games.
        File.Delete(exe);
        Assert.Null(catalog.BattleNetExe());
        Assert.Empty(catalog.Enumerate());
        // Its uninstall entry is the second place to look.
        var other = Dir("Other Battle.net");
        var otherExe = Touch(Path.Combine(other, "Battle.net.exe"));
        Assert.Equal(otherExe, new LocalGameCatalog(() => null, () => db, () => other, _log.Enqueue).BattleNetExe());
    }

    [Fact]
    public void A_game_folder_that_is_gone_is_not_installed()
    {
        var bnet = Dir("Battle.net");
        Touch(Path.Combine(bnet, "Battle.net.exe"));
        var db = Path.Combine(_root, "product.db");
        File.WriteAllBytes(db, [.. Install("battle.net", "bna", bnet), .. Install("prometheus", "pro", Path.Combine(_root, "gone"))]);
        Assert.Empty(new LocalGameCatalog(() => null, () => db, () => null, _log.Enqueue).Enumerate());
    }

    // ------------------------------------------------------------------ the executor

    private readonly FakeLock _lock = new();
    private readonly ManualTime _time = new();
    private readonly FakeGames _games = new() { Entries = [Valheim, Retail] };
    private readonly FakeGameLauncher _launcher = new();
    private bool _locked;

    private PcRequestExecutor Executor(bool withLauncher = true, bool openWhileLocked = true) =>
        new(_lock, () => _locked, _log.Enqueue, _time, games: _games, gameLauncher: withLauncher ? _launcher : null, openWhileLocked: openWhileLocked);

    private static PipePcRequest Play(string target, string id = "r-1") => new(id, "run", "pc_play_game", target);

    [Fact]
    public async Task Games_lists_the_installed_games_fresh_each_time()
    {
        var ex = Executor();
        var answer = await ex.ExecuteAsync(new PipePcRequest("r-1", "games"));
        Assert.True(answer.Ok);
        Assert.Equal("done", answer.Code);
        Assert.Equal(PcGameRules.InventoryJson([Valheim, Retail]).GetRawText(), answer.Data!.Value.GetRawText());
        await ex.ExecuteAsync(new PipePcRequest("r-2", "games"));
        Assert.Equal(2, _games.Calls);
        Assert.DoesNotContain(_log, l => l.Contains("Valheim", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Without_a_catalog_or_launcher_games_are_unsupported()
    {
        var none = new PcRequestExecutor(_lock, () => false, _log.Enqueue, _time);
        Assert.Equal("unsupported", (await none.ExecuteAsync(new PipePcRequest("r-1", "games"))).Code);
        Assert.Equal("unsupported", (await none.ExecuteAsync(Play("steam:892970", "r-2"))).Code);
        Assert.Equal("unsupported", (await Executor(withLauncher: false).ExecuteAsync(Play("steam:892970", "r-3"))).Code);
        Assert.Empty(_launcher.Launched);
    }

    [Fact]
    public async Task Steam_starts_rungameid_and_Battle_net_its_exe_with_the_launch_code()
    {
        var ex = Executor();
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await ex.ExecuteAsync(Play("steam:892970")));
        Assert.Equal(new PipePcResponse("r-2", true, "done"), await ex.ExecuteAsync(Play(" battlenet:WoW ", "r-2")));
        Assert.Equal(
            [("steam://rungameid/892970", (string?)null), (@"X:\Fake\Battle.net\Battle.net.exe", (string?)"--exec=\"launch WoW\"")],
            _launcher.Launched.ToArray());
        Assert.Equal(2, _games.Calls);
    }

    [Fact]
    public async Task A_game_not_in_a_fresh_list_is_not_found_even_when_the_cached_list_had_it()
    {
        var ex = Executor();
        Assert.Equal(new PipePcResponse("r-1", false, "not_found"), await ex.ExecuteAsync(Play("battlenet:WoWC")));
        Assert.Equal(1, _games.Calls);
        // Listed, then removed: not started.
        await ex.ExecuteAsync(new PipePcRequest("r-0", "games"));
        _games.Entries.Remove(Valheim);
        Assert.Equal(new PipePcResponse("r-3", false, "not_found"), await ex.ExecuteAsync(Play("steam:892970", "r-3")));
        Assert.Empty(_launcher.Launched);
        _games.Entries.Add(new PcGameEntry("steam", "1086940", "Baldur's Gate 3"));
        Assert.Equal(new PipePcResponse("r-2", true, "done"), await ex.ExecuteAsync(Play("steam:1086940", "r-2")));
        Assert.Single(_launcher.Launched);
    }

    [Theory]
    [InlineData("steam:1 & calc")]
    [InlineData("battlenet:D3")]
    [InlineData("battlenet:wow")]
    [InlineData("C:\\Windows\\System32\\cmd.exe")]
    [InlineData("steam://rungameid/892970")]
    public async Task A_target_that_is_not_a_game_target_is_rejected(string target)
    {
        Assert.Equal(new PipePcResponse("r-1", false, "rejected"), await Executor().ExecuteAsync(Play(target)));
        Assert.Empty(_launcher.Launched);
        Assert.Equal(0, _games.Calls);
    }

    [Fact]
    public async Task Started_while_locked_like_apps_T33()
    {
        _locked = true;
        Assert.Equal(new PipePcResponse("r-1", true, "done"), await Executor().ExecuteAsync(Play("steam:892970")));
        Assert.Equal([("steam://rungameid/892970", (string?)null)], _launcher.Launched.ToArray());
    }

    [Fact]
    public async Task A_launch_that_failed_while_locked_is_answered_locked()
    {
        _locked = true;
        _launcher.Result = false;
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), await Executor().ExecuteAsync(Play("steam:892970")));
        Assert.Single(_launcher.Launched);
    }

    [Fact]
    public async Task Refused_while_locked_and_nothing_started_with_the_policy_off()
    {
        _locked = true;
        Assert.Equal(new PipePcResponse("r-1", false, "locked"), await Executor(openWhileLocked: false).ExecuteAsync(Play("steam:892970")));
        Assert.Empty(_launcher.Launched);
        Assert.Equal(0, _games.Calls);
    }

    [Fact]
    public async Task No_Battle_net_exe_or_a_launch_that_fails_is_failed()
    {
        _games.Exe = null;
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Play("battlenet:WoW")));
        Assert.Empty(_launcher.Launched);
        _games.Exe = @"X:\Fake\Battle.net\Battle.net.exe";
        _launcher.Result = false;
        Assert.Equal(new PipePcResponse("r-2", false, "failed"), await Executor().ExecuteAsync(Play("battlenet:WoW", "r-2")));
        _games.Throw = new IOException("x");
        Assert.Equal(new PipePcResponse("r-3", false, "failed"), await Executor().ExecuteAsync(Play("steam:892970", "r-3")));
    }

    [Fact]
    public async Task A_slow_list_runs_nothing()
    {
        _games.OnCall = () => _time.Advance(PcRequestExecutor.AppRunBudget + TimeSpan.FromSeconds(1));
        Assert.Equal(new PipePcResponse("r-1", false, "failed"), await Executor().ExecuteAsync(Play("steam:892970")));
        Assert.Empty(_launcher.Launched);
    }
}
