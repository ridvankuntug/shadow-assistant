using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ShadowTray;

/// <summary>One installed game (docs/11 D5 "Games"; vault plan T33).</summary>
/// <param name="Launcher"><c>steam</c> or <c>battlenet</c>.</param>
/// <param name="Id">Steam: the app id (digits); Battle.net: the launch code of <see cref="PcGameRules.BattleNetGames"/>.</param>
/// <param name="Name">Steam: the manifest's name; Battle.net: the table's.</param>
public sealed record PcGameEntry(string Launcher, string Id, string Name);

/// <summary>Finds the installed games. An interface so tests never read the real PC. May throw (the caller answers <c>failed</c>).</summary>
public interface IGameCatalog
{
    /// <summary>The installed games now (already checked by <see cref="PcGameRules"/>).</summary>
    IReadOnlyList<PcGameEntry> Enumerate();

    /// <summary>The full path of <c>Battle.net.exe</c> as found now; null when Battle.net is not installed.</summary>
    string? BattleNetExe();
}

/// <summary>Starts a game's launch command on the user's desktop. An interface so tests never start anything.</summary>
public interface IGameLauncher
{
    /// <summary>Starts <paramref name="target"/> (an exe or a <c>steam://</c> URL) with <paramref name="arguments"/>; false when it could not be started.</summary>
    bool Launch(string target, string? arguments);
}

/// <summary>
/// The tray's rules for games (docs/11 D1 "re-validates every run", D5 "Games"): what counts as an
/// installed game, the inventory sent to the Core, the target format and the launch commands.
/// </summary>
/// <remarks>
/// <para>
/// Nothing about the PC is fixed here: the Steam folder comes from the registry
/// (<c>HKCU\Software\Valve\Steam\SteamPath</c>), its libraries from <c>steamapps\libraryfolders.vdf</c>,
/// the games from each library's <c>appmanifest_&lt;appid&gt;.acf</c>; Battle.net's install list from
/// its own <c>product.db</c> under <c>%ProgramData%</c>, Battle.net.exe from that list or its
/// uninstall entry (<see cref="LocalGameCatalog"/>). Only the Battle.net product codes and names are
/// fixed (general knowledge, the same table as the Core's <c>BATTLENET_GAMES</c>).
/// </para>
/// <para>
/// Inventory to the Core: <c>{"games":[{launcher, id, name}]}</c>, never a path. Target from the
/// Core: <c>steam:&lt;appid&gt;</c> or <c>battlenet:&lt;code&gt;</c>, checked here against this
/// table and the current list. Launch: Steam <c>steam://rungameid/&lt;appid&gt;</c>; Battle.net
/// <c>Battle.net.exe --exec="launch &lt;code&gt;"</c>, the code from the table (never from the request).
/// </para>
/// </remarks>
public static partial class PcGameRules
{
    public const int MaxGames = 1000;
    public const int MaxNameChars = 128;
    public const int MaxLibraries = 64;
    public const int MaxManifestsPerLibrary = 2000;
    public const long MaxVdfBytes = 1024 * 1024;
    public const long MaxManifestBytes = 256 * 1024;
    public const long MaxProductDbBytes = 16 * 1024 * 1024;

    /// <summary>One Battle.net game: its launch code, its name, and the product codes (with their version folder) that mean it is installed.</summary>
    /// <param name="Products">
    /// Battle.net product code → the version folder inside the install folder that must exist and hold an exe
    /// (null: the install folder itself is enough).
    /// </param>
    public sealed record BattleNetGame(string Code, string Name, IReadOnlyDictionary<string, string?> Products);

    /// <summary>
    /// The Battle.net games (vault plan T33): WoW Retail, Classic and Forever are separate games in one
    /// install, told apart by their product code and version folder; Overwatch. Codes from community
    /// sources; <c>WoWF</c> checked live, the others to be checked (docs/11 "Not verified").
    /// </summary>
    public static readonly IReadOnlyList<BattleNetGame> BattleNetGames =
    [
        new("WoW", "World of Warcraft Retail", new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase) { ["wow"] = "_retail_" }),
        new("WoWC", "World of Warcraft Classic", new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            ["wow_classic_era"] = "_classic_era_",
            ["wow_classic"] = "_classic_",
        }),
        new("WoWF", "World of Warcraft Forever", new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase) { ["wowf"] = "_forever_" }),
        new("Pro", "Overwatch", new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase) { ["pro"] = null }),
    ];

    /// <summary>The <c>uid</c> / product code of Battle.net itself in <c>product.db</c>.</summary>
    public const string BattleNetProduct = "battle.net";

    public const string BattleNetExeName = "Battle.net.exe";

    // \z, not $: $ also matches before a final newline.
    [GeneratedRegex(@"^[1-9][0-9]{0,9}\z")]
    private static partial Regex SteamAppIdRe();

    [GeneratedRegex(@"^appmanifest_([1-9][0-9]{0,9})\.acf\z", RegexOptions.IgnoreCase)]
    private static partial Regex ManifestNameRe();

    private static readonly string[] SteamToolSubstrings = ["redistributable", "steamworks common"];

    /// <summary>Name starts of Steam's Linux tools (never Windows games; a game that only contains "proton" stays).</summary>
    private static readonly string[] SteamToolPrefixes = ["steam linux runtime", "proton "];

    /// <summary>Steamworks Common Redistributables.</summary>
    private static readonly HashSet<string> SteamToolIds = new(StringComparer.Ordinal) { "228980" };

    public static bool IsSteamAppId(string? id) => id is not null && SteamAppIdRe().IsMatch(id);

    /// <summary>Steam entries that are tools, not games (redistributables, runtimes, Proton).</summary>
    public static bool IsSteamTool(string appId, string name)
    {
        if (SteamToolIds.Contains(appId)) return true;
        var folded = PcAppRules.Fold(name);
        return SteamToolSubstrings.Any(s => folded.Contains(s, StringComparison.Ordinal))
               || SteamToolPrefixes.Any(p => folded.StartsWith(p, StringComparison.Ordinal) || folded == p.Trim());
    }

    public static BattleNetGame? BattleNetGameByCode(string code) => BattleNetGames.FirstOrDefault(g => string.Equals(g.Code, code, StringComparison.Ordinal));

    /// <summary>A display name without control characters, single spaces, at most <see cref="MaxNameChars"/>; null when unusable.</summary>
    public static string? CleanName(string? name)
    {
        if (name is null) return null;
        var sb = new StringBuilder(name.Length);
        foreach (var c in name)
        {
            var cat = char.GetUnicodeCategory(c);
            sb.Append(cat is UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator ? ' ' : c);
        }
        var clean = Regex.Replace(sb.ToString(), @"\s+", " ").Trim();
        return clean.Length is 0 or > MaxNameChars ? null : clean;
    }

    /// <summary><c>steam:&lt;appid&gt;</c> / <c>battlenet:&lt;code of the table&gt;</c>; false for anything else.</summary>
    public static bool TryParseTarget(string? target, out string launcher, out string id)
    {
        launcher = id = "";
        if (target is null) return false;
        var colon = target.IndexOf(':');
        if (colon <= 0) return false;
        var l = target[..colon];
        var rest = target[(colon + 1)..];
        if (l == "steam" && IsSteamAppId(rest))
        {
            (launcher, id) = (l, rest);
            return true;
        }
        if (l == "battlenet" && BattleNetGameByCode(rest) is not null)
        {
            (launcher, id) = (l, rest);
            return true;
        }
        return false;
    }

    /// <summary>
    /// The launch command of an installed game: Steam's URL, or Battle.net.exe with <c>--exec="launch &lt;code&gt;"</c>
    /// (the code from the table). Null when it cannot be built (an id that is not one, no Battle.net.exe).
    /// </summary>
    public static (string Target, string? Arguments)? LaunchCommand(PcGameEntry game, string? battleNetExe)
    {
        switch (game.Launcher)
        {
            case "steam" when IsSteamAppId(game.Id):
                return ("steam://rungameid/" + game.Id, null);
            case "battlenet":
                var known = BattleNetGameByCode(game.Id);
                if (known is null || battleNetExe is null) return null;
                return (battleNetExe, $"--exec=\"launch {known.Code}\"");
            default:
                return null;
        }
    }

    /// <summary>The inventory as it goes to the Core: <c>{"games":[{launcher, id, name}]}</c>, at most <see cref="MaxGames"/>.</summary>
    public static JsonElement InventoryJson(IReadOnlyList<PcGameEntry> games)
    {
        var list = games.Take(MaxGames).Select(g => new Dictionary<string, string> { ["launcher"] = g.Launcher, ["id"] = g.Id, ["name"] = g.Name });
        return JsonSerializer.SerializeToElement(new Dictionary<string, object> { ["games"] = list.ToList() });
    }

    // ------------------------------------------------------------------ paths

    /// <summary>
    /// A local, fully qualified folder or file path (forward slashes allowed), normalized; null for a
    /// relative, UNC / device path or one that cannot be a path. Discovered paths are only ever read
    /// (Steam libraries) or started through the shell (Battle.net.exe), never sent to the Core.
    /// </summary>
    public static string? LocalPath(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var p = raw.Trim().Replace('/', '\\');
        if (p.StartsWith(@"\\", StringComparison.Ordinal) || !Path.IsPathFullyQualified(p)) return null;
        try
        {
            return Path.GetFullPath(p);
        }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return null;
        }
    }

    // ------------------------------------------------------------------ Steam: KeyValues (vdf / acf)

    /// <summary>
    /// Parses Valve's text KeyValues (<c>libraryfolders.vdf</c>, <c>appmanifest_*.acf</c>): quoted or bare
    /// tokens, <c>{ }</c> blocks, <c>//</c> comments, <c>\\</c> <c>\"</c> <c>\n</c> <c>\t</c> escapes. Values are
    /// strings or nested dictionaries (keys case-insensitive, the first of a duplicate kept). Null when malformed.
    /// </summary>
    public static Dictionary<string, object>? ParseKeyValues(string text)
    {
        // IsString: a quoted or bare word (false: a brace).
        var tokens = new List<(string Text, bool IsString)>();
        var i = 0;
        while (i < text.Length)
        {
            var c = text[i];
            if (char.IsWhiteSpace(c))
            {
                i++;
                continue;
            }
            if (c == '/' && i + 1 < text.Length && text[i + 1] == '/')
            {
                while (i < text.Length && text[i] != '\n') i++;
                continue;
            }
            if (c is '{' or '}')
            {
                tokens.Add((c.ToString(), false));
                i++;
                continue;
            }
            if (c == '"')
            {
                var sb = new StringBuilder();
                i++;
                var closed = false;
                while (i < text.Length)
                {
                    var d = text[i++];
                    if (d == '"')
                    {
                        closed = true;
                        break;
                    }
                    if (d == '\\' && i < text.Length)
                    {
                        var e = text[i++];
                        sb.Append(e switch { 'n' => '\n', 't' => '\t', _ => e });
                        continue;
                    }
                    sb.Append(d);
                }
                if (!closed) return null;
                tokens.Add((sb.ToString(), true));
                continue;
            }
            var start = i;
            while (i < text.Length && !char.IsWhiteSpace(text[i]) && text[i] is not ('{' or '}' or '"')) i++;
            tokens.Add((text[start..i], true));
        }
        var pos = 0;
        var root = ParseBlock(tokens, ref pos, depth: 0, topLevel: true);
        return root is not null && pos == tokens.Count ? root : null;
    }

    private static Dictionary<string, object>? ParseBlock(List<(string Text, bool IsString)> tokens, ref int pos, int depth, bool topLevel)
    {
        if (depth > 32) return null;
        var block = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
        while (pos < tokens.Count)
        {
            var (key, keyIsString) = tokens[pos];
            if (!keyIsString)
            {
                if (key == "}" && !topLevel)
                {
                    pos++;
                    return block;
                }
                return null;
            }
            pos++;
            if (pos >= tokens.Count) return null;
            var (value, valueIsString) = tokens[pos];
            object item;
            if (!valueIsString && value == "{")
            {
                pos++;
                var inner = ParseBlock(tokens, ref pos, depth + 1, topLevel: false);
                if (inner is null) return null;
                item = inner;
            }
            else if (valueIsString)
            {
                pos++;
                item = value;
            }
            else
            {
                return null;
            }
            block.TryAdd(key, item);
        }
        return topLevel ? block : null;
    }

    /// <summary>
    /// The library folders of <c>libraryfolders.vdf</c>: <c>"libraryfolders" { "0" { "path" "…" } … }</c>, or the
    /// older <c>"LibraryFolders" { "1" "…" }</c>. Local paths only (<see cref="LocalPath"/>).
    /// </summary>
    public static IReadOnlyList<string> LibraryPaths(string vdfText)
    {
        var root = ParseKeyValues(vdfText);
        if (root is null || !root.TryGetValue("libraryfolders", out var lf) || lf is not Dictionary<string, object> folders) return [];
        var paths = new List<string>();
        foreach (var (key, value) in folders)
        {
            string? raw = value switch
            {
                Dictionary<string, object> d when d.TryGetValue("path", out var p) && p is string s => s,
                string s when key.All(char.IsAsciiDigit) => s,
                _ => null,
            };
            var path = LocalPath(raw);
            if (path is not null) paths.Add(path);
        }
        return paths;
    }

    /// <summary>
    /// An app manifest's game (<c>"AppState" { "appid" … "name" … "StateFlags" … }</c>): the app id must be a Steam id
    /// and equal <paramref name="fileAppId"/>; a <c>StateFlags</c> without the "fully installed" bit (4) is not installed;
    /// tools are dropped. Null when it is not an installed game.
    /// </summary>
    public static PcGameEntry? ParseAppManifest(string acfText, string fileAppId)
    {
        var root = ParseKeyValues(acfText);
        if (root is null || !root.TryGetValue("AppState", out var st) || st is not Dictionary<string, object> state) return null;
        if (!state.TryGetValue("appid", out var idObj) || idObj is not string id || !IsSteamAppId(id) || id != fileAppId) return null;
        if (!state.TryGetValue("name", out var nameObj) || CleanName(nameObj as string) is not { } name) return null;
        if (state.TryGetValue("StateFlags", out var flagsObj))
        {
            if (flagsObj is not string f || !long.TryParse(f, NumberStyles.None, CultureInfo.InvariantCulture, out var flags) || (flags & 4) == 0) return null;
        }
        return IsSteamTool(id, name) ? null : new PcGameEntry("steam", id, name);
    }

    /// <summary>The app id in a manifest file name (<c>appmanifest_&lt;id&gt;.acf</c>), or null.</summary>
    public static string? ManifestAppId(string fileName)
    {
        var m = ManifestNameRe().Match(fileName);
        return m.Success ? m.Groups[1].Value : null;
    }

    // ------------------------------------------------------------------ Battle.net: product.db

    /// <summary>One install in Battle.net's <c>product.db</c>.</summary>
    public sealed record BattleNetInstall(string Uid, string ProductCode, string InstallPath);

    /// <summary>
    /// The installs in Battle.net's <c>product.db</c> (a protobuf message, schema not published; the fields
    /// used are the ones community tools read): <c>Database.product_installs = 1</c> → <c>ProductInstall {uid = 1,
    /// product_code = 2, settings = 3 → UserSettings {install_path = 1}}</c>. Everything else is skipped. A malformed
    /// file gives the installs read before the fault (each one is a bounded slice of its own); an install without a
    /// product code or path is left out.
    /// </summary>
    public static IReadOnlyList<BattleNetInstall> ParseProductDb(byte[] data)
    {
        var installs = new List<BattleNetInstall>();
        foreach (var (field, start, length) in LengthFields(data, 0, data.Length))
        {
            if (field != 1) continue;
            string? uid = null, product = null, path = null;
            foreach (var (f, s, l) in LengthFields(data, start, start + length))
            {
                switch (f)
                {
                    case 1: uid = Utf8(data, s, l); break;
                    case 2: product = Utf8(data, s, l); break;
                    case 3:
                        foreach (var (sf, ss, sl) in LengthFields(data, s, s + l))
                            if (sf == 1) path ??= Utf8(data, ss, sl);
                        break;
                }
            }
            if (!string.IsNullOrEmpty(product) && !string.IsNullOrEmpty(path)) installs.Add(new BattleNetInstall(uid ?? "", product, path));
        }
        return installs;
    }

    private static string? Utf8(byte[] data, int start, int length)
    {
        try
        {
            return new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(data, start, length);
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    /// <summary>The length-delimited fields (wire type 2) of one protobuf message in <c>[start, end)</c>; stops at the first fault.</summary>
    private static List<(int Field, int Start, int Length)> LengthFields(byte[] data, int start, int end)
    {
        var fields = new List<(int, int, int)>();
        var pos = start;
        while (pos < end)
        {
            if (!ReadVarint(data, ref pos, end, out var tag)) break;
            var field = (int)(tag >> 3);
            var wire = (int)(tag & 7);
            if (field <= 0) break;
            switch (wire)
            {
                case 0:
                    if (!ReadVarint(data, ref pos, end, out _)) return fields;
                    break;
                case 1:
                    pos += 8;
                    break;
                case 2:
                    if (!ReadVarint(data, ref pos, end, out var len) || len > (ulong)(end - pos)) return fields;
                    fields.Add((field, pos, (int)len));
                    pos += (int)len;
                    break;
                case 5:
                    pos += 4;
                    break;
                default:
                    // Groups (3/4) are not used by this file; anything else is a fault.
                    return fields;
            }
        }
        return fields;
    }

    private static bool ReadVarint(byte[] data, ref int pos, int end, out ulong value)
    {
        value = 0;
        for (var shift = 0; shift < 64; shift += 7)
        {
            if (pos >= end) return false;
            var b = data[pos++];
            value |= (ulong)(b & 0x7f) << shift;
            if ((b & 0x80) == 0) return true;
        }
        return false;
    }
}

/// <summary>
/// The installed games of this PC (<see cref="PcGameRules"/>): Steam from its registry path and libraries,
/// Battle.net from its <c>product.db</c>. Every source is read anew on each call (the executor caches the list);
/// a source that is missing or unreadable adds no games (logged, never the path).
/// </summary>
public sealed class LocalGameCatalog : IGameCatalog
{
    private readonly Func<string?> _steamPath;
    private readonly Func<string?> _productDb;
    private readonly Func<string?> _battleNetUninstallDir;
    private readonly Action<string> _log;

    /// <param name="steamPath">The Steam folder (registry); null = no Steam.</param>
    /// <param name="productDb">The full path of Battle.net's <c>product.db</c>; null = none.</param>
    /// <param name="battleNetUninstallDir">Battle.net's install folder from its uninstall entry (used when <c>product.db</c> has none).</param>
    public LocalGameCatalog(Func<string?> steamPath, Func<string?> productDb, Func<string?> battleNetUninstallDir, Action<string> log)
    {
        _steamPath = steamPath ?? throw new ArgumentNullException(nameof(steamPath));
        _productDb = productDb ?? throw new ArgumentNullException(nameof(productDb));
        _battleNetUninstallDir = battleNetUninstallDir ?? throw new ArgumentNullException(nameof(battleNetUninstallDir));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    /// <summary>The real sources: the registry and <c>%ProgramData%</c> (nothing here is specific to one PC).</summary>
    public static LocalGameCatalog FromSystem(Action<string> log) => new(
        () => RegistryString(Registry.CurrentUser, @"Software\Valve\Steam", "SteamPath")
              ?? RegistryString(Registry.LocalMachine, @"SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath")
              ?? RegistryString(Registry.LocalMachine, @"SOFTWARE\Valve\Steam", "InstallPath"),
        () => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Battle.net", "Agent", "product.db"),
        () => RegistryString(Registry.LocalMachine, @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Battle.net", "InstallLocation")
              ?? RegistryString(Registry.LocalMachine, @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Battle.net", "InstallLocation"),
        log);

    private static string? RegistryString(RegistryKey hive, string subKey, string name)
    {
        try
        {
            using var key = hive.OpenSubKey(subKey);
            return key?.GetValue(name) as string;
        }
        catch (Exception e) when (e is System.Security.SecurityException or UnauthorizedAccessException or IOException)
        {
            return null;
        }
    }

    public IReadOnlyList<PcGameEntry> Enumerate()
    {
        var games = new List<PcGameEntry>();
        games.AddRange(SteamGames());
        // product.db read once per list (it can be large).
        var installs = Installs();
        if (BattleNetExe(installs) is not null) games.AddRange(BattleNetGames(installs));
        return games.Take(PcGameRules.MaxGames).ToList();
    }

    public string? BattleNetExe() => BattleNetExe(Installs());

    private string? BattleNetExe(IReadOnlyList<PcGameRules.BattleNetInstall> installs)
    {
        var fromDb = installs.FirstOrDefault(i =>
            string.Equals(i.Uid, PcGameRules.BattleNetProduct, StringComparison.OrdinalIgnoreCase)
            || string.Equals(i.ProductCode, PcGameRules.BattleNetProduct, StringComparison.OrdinalIgnoreCase));
        foreach (var dir in new[] { fromDb?.InstallPath, _battleNetUninstallDir() })
        {
            var folder = PcGameRules.LocalPath(dir);
            if (folder is null) continue;
            var exe = Path.Combine(folder, PcGameRules.BattleNetExeName);
            if (File.Exists(exe)) return exe;
        }
        return null;
    }

    private IReadOnlyList<PcGameRules.BattleNetInstall> Installs()
    {
        var path = PcGameRules.LocalPath(_productDb());
        if (path is null || !File.Exists(path)) return [];
        try
        {
            // Battle.net keeps the file open; read it shared.
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (fs.Length > PcGameRules.MaxProductDbBytes) return [];
            var data = new byte[fs.Length];
            fs.ReadExactly(data);
            return PcGameRules.ParseProductDb(data);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _log("warning: pc games: Battle.net's product list could not be read (" + e.GetType().Name + ")");
            return [];
        }
    }

    /// <summary>The table's games whose product is in <paramref name="installs"/> with its folder (and version folder with an exe) present.</summary>
    internal static IEnumerable<PcGameEntry> BattleNetGames(IReadOnlyList<PcGameRules.BattleNetInstall> installs)
    {
        foreach (var game in PcGameRules.BattleNetGames)
        {
            var installed = installs.Any(i =>
            {
                if (!game.Products.TryGetValue(i.ProductCode, out var version)) return false;
                var root = PcGameRules.LocalPath(i.InstallPath);
                if (root is null || !Directory.Exists(root)) return false;
                if (version is null) return true;
                // A version folder without its exe is a leftover (a removed or half-installed version): not installed.
                return HasExe(Path.Combine(root, version));
            });
            if (installed) yield return new PcGameEntry("battlenet", game.Code, game.Name);
        }
    }

    private static bool HasExe(string dir)
    {
        try
        {
            return Directory.Exists(dir) && Directory.EnumerateFiles(dir, "*.exe").Any();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private IEnumerable<PcGameEntry> SteamGames()
    {
        var steam = PcGameRules.LocalPath(_steamPath());
        if (steam is null || !Directory.Exists(steam)) return [];
        var libraries = new List<string> { steam };
        var vdf = Path.Combine(steam, "steamapps", "libraryfolders.vdf");
        var text = ReadSmall(vdf, PcGameRules.MaxVdfBytes);
        if (text is not null) libraries.AddRange(PcGameRules.LibraryPaths(text));
        var games = new List<PcGameEntry>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var lib in libraries.Distinct(StringComparer.OrdinalIgnoreCase).Take(PcGameRules.MaxLibraries))
        {
            var apps = Path.Combine(lib, "steamapps");
            if (!Directory.Exists(apps)) continue;
            IEnumerable<string> files;
            try
            {
                files = Directory.EnumerateFiles(apps, "appmanifest_*.acf").Take(PcGameRules.MaxManifestsPerLibrary).ToList();
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                _log("warning: pc games: a Steam library could not be listed (" + e.GetType().Name + ")");
                continue;
            }
            foreach (var file in files)
            {
                var id = PcGameRules.ManifestAppId(Path.GetFileName(file));
                if (id is null || seen.Contains(id)) continue;
                var acf = ReadSmall(file, PcGameRules.MaxManifestBytes);
                if (acf is null || PcGameRules.ParseAppManifest(acf, id) is not { } game) continue;
                seen.Add(id);
                games.Add(game);
            }
        }
        return games;
    }

    private string? ReadSmall(string path, long max)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length > max) return null;
            return File.ReadAllText(path, Encoding.UTF8);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _log("warning: pc games: a Steam file could not be read (" + e.GetType().Name + ")");
            return null;
        }
    }
}
