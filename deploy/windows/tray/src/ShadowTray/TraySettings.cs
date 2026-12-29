using System.Globalization;

namespace ShadowTray;

/// <summary>
/// Paths and addresses the tray works with. Each value comes from, in order:
/// a command-line argument, the process environment, the repo-root
/// <c>.env</c> (for Core/UI addresses only), a default.
/// </summary>
public sealed record TraySettings
{
    /// <summary>
    /// The development Core's port (T21.6, docs/13 §7.7): not the production Core's 8700, and the
    /// value the service's <c>agent.json</c> <c>dev.port</c> must name (the tray cannot read that file, §8.3).
    /// </summary>
    public const int DefaultDevCorePort = 8710;
    public const int DefaultUiPort = 8703;
    /// <summary>Setting of <see cref="DevCorePort"/> (environment, then <c>.env</c>).</summary>
    public const string DevCorePortKey = "SHADOW_DEV_CORE_PORT";
    /// <summary>Lowest <see cref="DevCorePort"/>; lower values fall back to <see cref="DefaultDevCorePort"/> with a warning.</summary>
    public const int MinDevCorePort = 1024;

    public required string? RepoRoot { get; init; }
    public required string? NodePath { get; init; }
    public required string LogDir { get; init; }
    /// <summary>Base URL of the development Core's HTTP endpoint, http://127.0.0.1:&lt;<see cref="DevCorePort"/>&gt;.</summary>
    public required Uri CoreBaseUrl { get; init; }
    /// <summary>
    /// The development Core's port on loopback (<c>SHADOW_DEV_CORE_PORT</c>, default
    /// <see cref="DefaultDevCorePort"/>). The tray starts the Core with it (<see cref="DevCoreEnvironment"/>);
    /// <c>CORE_HOST</c> / <c>CORE_PORT</c> in <c>.env</c> are not used for the development Core.
    /// </summary>
    public int DevCorePort { get; init; } = DefaultDevCorePort;

    /// <summary>
    /// The mirror target (docs/13 §7.5): where the mirror writer writes and, for its <c>data</c>
    /// root, the development Core's data folder (<see cref="DevCoreEnvironment"/>). One resolution
    /// for both, so the Core always reads the folder the mirror writes to (T21.2).
    /// </summary>
    public required MirrorTarget Mirror { get; init; }

    /// <summary>The Core's data folder variable, set by <see cref="DevCoreEnvironment"/>.</summary>
    public const string DataDirKey = "SHADOW_DATA_DIR";

    /// <summary>Start problem when the mirror's <c>data</c> root is off (<see cref="StartProblems"/>).</summary>
    public const string NoDevDataDirText =
        "Geliştirme Core'unun veri klasörü yok: ayna hedefi live ama SHADOW_VAULT_DIR kullanılamıyor (ayrıntı tepsi logunda, \"mirror target\" satırı).";

    /// <summary>
    /// Variables set for the development Core process on top of the tray's environment (they win
    /// over <c>.env</c>, which the Core loads without overriding): role dev (T21.1), loopback only,
    /// <see cref="DevCorePort"/>, the port the service connects to (<c>agent.json</c> <c>dev.port</c>),
    /// and <c>SHADOW_DATA_DIR</c> = the mirror's <c>data</c> root (T21.2, docs/13 §7.5): rehearsal
    /// <c>%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\data</c> before T23.2, live after. A
    /// <c>SHADOW_DATA_DIR</c> in <c>.env</c> (it may name the production Core's live folder) is never
    /// used for the development Core. The folder is not created here: the mirror writer owns it, and
    /// the Core reads a missing folder as empty and creates its own <c>dev\</c> below it. When the
    /// data root is off (live without a usable vault) the variable is absent and
    /// <see cref="StartProblems"/> keeps the Core from starting.
    /// </summary>
    public IReadOnlyDictionary<string, string> DevCoreEnvironment
    {
        get
        {
            var env = new Dictionary<string, string>
            {
                ["SHADOW_ROLE"] = "dev",
                ["CORE_HOST"] = "127.0.0.1",
                ["CORE_PORT"] = DevCorePort.ToString(CultureInfo.InvariantCulture),
            };
            if (Mirror.DataDir is { } dataDir) env[DataDirKey] = dataDir;
            return env;
        }
    }
    public required int UiPort { get; init; }
    /// <summary>
    /// The Pi's UI (<c>SHADOW_PI_UI_URL</c>, e.g. <c>https://pi.example:8443/</c>) that "Arayüzü aç"
    /// and the count items open (docs/13 §3.3, §3.4). The tray knows the Pi only for this; null
    /// when unset or not a usable <c>https://</c> address (<see cref="PiUiProblem"/> says why).
    /// </summary>
    public Uri? PiUiUrl { get; init; }
    /// <summary>Why <see cref="PiUiUrl"/> is null (shown as a hint in the menu); null when it is set.</summary>
    public string? PiUiProblem { get; init; }
    /// <summary>The global key of "Shadow'a konuş" (<c>SHADOW_TALK_HOTKEY</c>, T41); null = off or not usable (then a warning says why).</summary>
    public Hotkey? TalkHotkey { get; init; }
    /// <summary>Setting of <see cref="TalkHotkey"/> (environment, then <c>.env</c>).</summary>
    public const string TalkHotkeyKey = "SHADOW_TALK_HOTKEY";
    /// <summary>
    /// Whether this PC may listen for "Hey Shadow" at all (<c>SHADOW_WAKE_WORD</c>, T42): unset or <c>on</c> = the menu
    /// switch decides, <c>off</c> or a value that is not usable = never.
    /// </summary>
    public bool WakeWord { get; init; } = true;
    /// <summary>Setting of <see cref="WakeWord"/> (environment, then <c>.env</c>).</summary>
    public const string WakeWordKey = "SHADOW_WAKE_WORD";
    /// <summary>
    /// The vault that is kept up to date with its remote (<see cref="VaultPull"/>, T102): the mirror's live vault; null when
    /// the mirror has none, or <c>SHADOW_VAULT_PULL</c> is <c>off</c> or a value that is not usable.
    /// </summary>
    public string? VaultPullDir { get; init; }
    /// <summary>Setting of <see cref="VaultPullDir"/> (environment, then <c>.env</c>).</summary>
    public const string VaultPullKey = "SHADOW_VAULT_PULL";
    /// <summary>
    /// Where the vault pull keeps its backups when it may solve problems itself, with Claude Code on this PC (T103); null when
    /// <c>SHADOW_VAULT_CLAUDE</c> is <c>off</c> or a value that is not usable.
    /// </summary>
    public string? VaultClaudeDir { get; init; }
    /// <summary>Setting of <see cref="VaultClaudeDir"/> (environment, then <c>.env</c>).</summary>
    public const string VaultClaudeKey = "SHADOW_VAULT_CLAUDE";
    /// <summary>The menu switch and the personal head (<see cref="WakeStore"/>).</summary>
    public required string WakeFile { get; init; }
    /// <summary>The volumes of the programs that are turned down now (<see cref="OtherSounds"/>).</summary>
    public required string LoweredSoundsFile { get; init; }
    /// <summary>The "Hey Shadow" model as the Core sent it (<see cref="WakeModelStore"/>).</summary>
    public required string WakeModelDir { get; init; }
    /// <summary>The browser profile of the mini window (T41.2, <see cref="MiniForm"/>); it holds the device key typed there.</summary>
    public required string MiniProfileDir { get; init; }
    /// <summary>Things that keep the Core from starting (shown in the menu and log).</summary>
    public required IReadOnlyList<string> Problems { get; init; }
    /// <summary>Logged only; the Core still starts (e.g. an unknown command-line argument, which is ignored).</summary>
    public IReadOnlyList<string> Warnings { get; init; } = [];

    public string? CoreEntry => RepoRoot is null ? null : Path.Combine(RepoRoot, "core", "dist", "index.js");
    public string? UiDist => RepoRoot is null ? null : Path.Combine(RepoRoot, "ui", "dist");
    public string? DeployDir => RepoRoot is null ? null : Path.Combine(RepoRoot, "deploy");
    public string? EnvFile { get; init; }

    /// <param name="args">
    /// Command line: --repo-root, --node-path, --log-dir (each followed by a
    /// value). Anything else is ignored with a warning; a missing value is a problem.
    /// </param>
    /// <param name="getEnv">Environment lookup (Environment.GetEnvironmentVariable in production).</param>
    /// <param name="exeDir">Folder of the running exe, start of the repo-root search.</param>
    public static TraySettings Resolve(IReadOnlyList<string> args, Func<string, string?> getEnv, string exeDir)
    {
        var parsed = ParseArgs(args);
        var problems = new List<string>(parsed.Errors);

        string? repoRoot = FirstNonEmpty(parsed.Get("--repo-root"), getEnv("SHADOW_REPO_ROOT"));
        if (repoRoot is not null)
        {
            repoRoot = Path.GetFullPath(repoRoot);
            if (!LooksLikeRepoRoot(repoRoot))
            {
                problems.Add($"Repo kökü geçersiz (core\\ ve services.yaml yok): {repoRoot}");
            }
        }
        else
        {
            repoRoot = FindRepoRoot(exeDir);
            if (repoRoot is null) problems.Add("Repo kökü bulunamadı: --repo-root verin veya SHADOW_REPO_ROOT ayarlayın.");
        }

        var nodePath = FirstNonEmpty(parsed.Get("--node-path"), getEnv("SHADOW_NODE_PATH"))
                       ?? FindOnPath("node.exe", getEnv("PATH"));
        if (nodePath is null) problems.Add("node.exe bulunamadı: Node.js 22+ kurun veya --node-path / SHADOW_NODE_PATH verin.");
        // node.exe and core\dist\index.js themselves are checked before every
        // start (StartProblems), so building the Core later needs no tray restart.

        var localAppData = FirstNonEmpty(getEnv("LOCALAPPDATA")) ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var logDir = FirstNonEmpty(parsed.Get("--log-dir"), getEnv("SHADOW_CORE_LOG_DIR"))
                     ?? Path.Combine(localAppData, "ShadowAssistant", "logs");
        logDir = Path.GetFullPath(logDir);

        // Same lookup as the Core (config.ts): SHADOW_ENV_FILE, else <repo>\.env;
        // the real environment wins over the file.
        var envFile = FirstNonEmpty(getEnv("SHADOW_ENV_FILE")) ?? (repoRoot is null ? null : Path.Combine(repoRoot, ".env"));
        var dotEnv = envFile is null ? new Dictionary<string, string>() : DotEnv.Load(envFile);
        string? Setting(string key) => FirstNonEmpty(getEnv(key), dotEnv.GetValueOrDefault(key));

        // The development Core's port (T21.6): its own setting, never CORE_PORT, which .env may still
        // set for the Core this PC ran before T16.1 (production port).
        var devPortValue = Setting(DevCorePortKey);
        // 1024-65535: the range the development UI accepts for the address the tray passes it
        // (UiServer.DevUiUrl, ui/src/ui/coreAddress.ts), so the Core and its UI use the same port.
        var devPort = ParsePort(devPortValue, -1) is var p and >= MinDevCorePort ? p : DefaultDevCorePort;
        var warnings = new List<string>(parsed.Warnings);
        if (devPortValue is not null && devPort != ParsePort(devPortValue, -1))
            warnings.Add($"{DevCorePortKey} is not a port {MinDevCorePort}-65535; the development Core uses {DefaultDevCorePort}");
        var uiPort = ParsePort(Setting("SHADOW_UI_PORT"), DefaultUiPort);
        var piUi = ParsePiUiUrl(Setting(PiUiUrlKey), out var piUiProblem);
        var talkHotkey = Hotkey.FromSetting(Setting(TalkHotkeyKey), out var hotkeyProblem);
        if (hotkeyProblem is not null) warnings.Add($"{TalkHotkeyKey}: {hotkeyProblem}; no talk hotkey");
        var wakeWord = Setting(WakeWordKey)?.ToLowerInvariant();
        if (wakeWord is not (null or "on" or "off")) warnings.Add($"{WakeWordKey} is not on or off; not listening for the wake word");
        var vaultPull = Setting(VaultPullKey)?.ToLowerInvariant();
        if (vaultPull is not (null or "on" or "off")) warnings.Add($"{VaultPullKey} is not on or off; the vault is not pulled");
        var vaultClaude = Setting(VaultClaudeKey)?.ToLowerInvariant();
        if (vaultClaude is not (null or "on" or "off")) warnings.Add($"{VaultClaudeKey} is not on or off; vault problems are only told");
        // The mirror target reads its settings the same way (environment, then .env; docs/13 §7.5).
        var mirror = MirrorTarget.Resolve(Setting, Path.Combine(localAppData, "ShadowAssistant"));

        return new TraySettings
        {
            RepoRoot = repoRoot,
            NodePath = nodePath,
            LogDir = logDir,
            CoreBaseUrl = new UriBuilder("http", "127.0.0.1", devPort).Uri,
            DevCorePort = devPort,
            UiPort = uiPort,
            PiUiUrl = piUi,
            PiUiProblem = piUiProblem,
            TalkHotkey = talkHotkey,
            WakeWord = wakeWord is null or "on",
            // The live vault, already checked to be there.
            VaultPullDir = vaultPull is null or "on" && mirror.Kind == MirrorTargetKind.Live ? mirror.DataAnchor : null,
            VaultClaudeDir = vaultClaude is null or "on" ? Path.Combine(localAppData, "ShadowAssistant", "vault-claude") : null,
            WakeFile = Path.Combine(localAppData, "ShadowAssistant", "wake.json"),
            LoweredSoundsFile = Path.Combine(localAppData, "ShadowAssistant", "lowered-sounds.json"),
            WakeModelDir = Path.Combine(localAppData, "ShadowAssistant", "wakeword"),
            MiniProfileDir = Path.Combine(localAppData, "ShadowAssistant", "webview"),
            Problems = problems,
            Warnings = warnings,
            EnvFile = envFile,
            Mirror = mirror,
        };
    }

    /// <summary>Setting of <see cref="PiUiUrl"/> (environment, then <c>.env</c>, like the other addresses).</summary>
    public const string PiUiUrlKey = "SHADOW_PI_UI_URL";

    public const string PiUiUnsetText = "SHADOW_PI_UI_URL ayarlı değil (Pi arayüzünün https:// adresi)";
    public const string PiUiInvalidText = "SHADOW_PI_UI_URL geçersiz (yalnız https://<pi-adresi>:<port>/ kabul edilir)";

    /// <summary>
    /// The Pi UI address when <paramref name="value"/> is an absolute <c>https://</c> URL with a host
    /// and without user info or fragment (the tray sets the fragment itself); null otherwise, with
    /// <paramref name="problem"/> saying why. Only https: the UI needs a secure context on the LAN
    /// (docs/13 §4), and the tray must never open another scheme from a setting.
    /// </summary>
    public static Uri? ParsePiUiUrl(string? value, out string? problem)
    {
        var v = value?.Trim();
        if (string.IsNullOrEmpty(v))
        {
            problem = PiUiUnsetText;
            return null;
        }
        if (!Uri.TryCreate(v, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps || string.IsNullOrEmpty(uri.Host)
            || !string.IsNullOrEmpty(uri.UserInfo) || !string.IsNullOrEmpty(uri.Fragment))
        {
            problem = PiUiInvalidText;
            return null;
        }
        problem = null;
        return uri;
    }

    /// <summary>Everything that keeps the Core from starting right now.</summary>
    public IReadOnlyList<string> StartProblems()
    {
        var list = new List<string>(Problems);
        if (NodePath is not null && !File.Exists(NodePath)) list.Add($"node.exe yok: {NodePath}");
        if (CoreEntry is not null && !File.Exists(CoreEntry))
            list.Add("Core derlenmemiş: core\\dist\\index.js yok (core\\ içinde npm ci, npm run build).");
        if (Mirror.DataDir is null) list.Add(NoDevDataDirText);
        return list;
    }

    /// <summary>The repo root holds core\ and services.yaml.</summary>
    public static bool LooksLikeRepoRoot(string dir) =>
        Directory.Exists(Path.Combine(dir, "core")) && File.Exists(Path.Combine(dir, "services.yaml"));

    /// <summary>Walks up from <paramref name="start"/> (inclusive) to the first folder that looks like the repo root.</summary>
    public static string? FindRepoRoot(string start)
    {
        for (var dir = new DirectoryInfo(Path.GetFullPath(start)); dir is not null; dir = dir.Parent)
        {
            if (LooksLikeRepoRoot(dir.FullName)) return dir.FullName;
        }
        return null;
    }

    public static string? FindOnPath(string fileName, string? pathVariable)
    {
        if (string.IsNullOrEmpty(pathVariable)) return null;
        foreach (var part in pathVariable.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                var candidate = Path.Combine(part.Trim('"'), fileName);
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            catch (ArgumentException)
            {
                // Malformed PATH entry.
            }
        }
        return null;
    }

    /// <summary>Port 1-65535 or the default (the Core refuses invalid values; the tray just falls back).</summary>
    public static int ParsePort(string? value, int fallback) =>
        int.TryParse(value?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var p) && p is > 0 and <= 65535 ? p : fallback;

    private static string? FirstNonEmpty(params string?[] values) =>
        values.FirstOrDefault(v => !string.IsNullOrWhiteSpace(v))?.Trim();

    private sealed record ParsedArgs(Dictionary<string, string> Values, List<string> Errors, List<string> Warnings)
    {
        public string? Get(string name) => Values.GetValueOrDefault(name);
    }

    private static ParsedArgs ParseArgs(IReadOnlyList<string> args)
    {
        var known = new[] { "--repo-root", "--node-path", "--log-dir" };
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var errors = new List<string>();
        var warnings = new List<string>();
        for (var i = 0; i < args.Count; i++)
        {
            var a = args[i];
            var name = known.FirstOrDefault(k => string.Equals(k, a, StringComparison.OrdinalIgnoreCase));
            if (name is null)
            {
                // Ignored, not fatal: a typo or a newer task's argument must not keep the Core down.
                warnings.Add($"unknown command-line argument ignored: {a}");
                continue;
            }
            if (i + 1 >= args.Count)
            {
                errors.Add($"{name} için değer eksik.");
                continue;
            }
            values[name] = args[++i];
        }
        return new ParsedArgs(values, errors, warnings);
    }
}
