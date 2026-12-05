using Shadow.Pipe;

namespace ShadowTray;

/// <summary>Where the tray writes the mirror (docs/13 §7.5).</summary>
public enum MirrorTargetKind
{
    /// <summary><c>%LOCALAPPDATA%\ShadowAssistant\mirror-rehearsal\</c>: outside the vault and OneDrive (default until T23.2).</summary>
    Rehearsal,

    /// <summary>The PC vault: <c>&lt;vault&gt;\.shadow-assistant\</c> and <c>&lt;vault&gt;\&lt;companion&gt;\Assistant\daily\</c>.</summary>
    Live,
}

/// <summary>
/// The tray's mirror target (docs/13 §7.2, §7.4, §7.5): one folder per root, or none when the
/// root is off. A root that is off is answered so the service skips it (never an empty listing).
/// </summary>
/// <param name="StateDir">Tray-owned folder for the mirror manifests (outside the target, see <see cref="MirrorManifest"/>).</param>
/// <param name="Notes">Why a root is off or the setting was not taken; logged at start.</param>
public sealed record MirrorTarget(
    MirrorTargetKind Kind,
    string? DataDir,
    string? DailyDir,
    string StateDir,
    IReadOnlyList<string> Notes)
{
    /// <summary>
    /// The setting key. docs/13 §7.5 calls the setting <c>mirror.target</c>; it is read like the
    /// tray's other settings (<see cref="TraySettings"/>: process environment, then the
    /// <c>.env</c> file) under this name, as a dotted key is not a usable environment variable.
    /// </summary>
    public const string SettingKey = "SHADOW_MIRROR_TARGET";

    public const string VaultKey = "SHADOW_VAULT_DIR";
    public const string CompanionKey = "SHADOW_ASSISTANT_DIR";

    /// <summary>
    /// The folder the link walk starts at (<see cref="MirrorPathRules.CheckNoLinks"/>): every
    /// existing component from here down to a file must be a plain folder. Live: the vault;
    /// rehearsal: the tray's base folder. Null: the root folder itself.
    /// </summary>
    public string? LinkCheckFrom { get; init; }

    /// <summary>
    /// Per root, a folder that must already exist before the mirror creates anything (live: the
    /// vault for <c>data</c>, the companion folder for <c>daily</c>). The writer creates a missing
    /// root folder below it, but never the anchor: a vault that has gone away (an unsynced drive)
    /// or a mistyped <c>SHADOW_ASSISTANT_DIR</c> must not grow a new tree. Null: none (rehearsal).
    /// </summary>
    public string? DataAnchor { get; init; }

    /// <inheritdoc cref="DataAnchor"/>
    public string? DailyAnchor { get; init; }

    /// <summary>The anchor of <paramref name="root"/> (see <see cref="DataAnchor"/>).</summary>
    public string? AnchorFor(MirrorRoot root) => root == MirrorRoot.Daily ? DailyAnchor : DataAnchor;

    /// <summary>The target folder of <paramref name="root"/>, or null when that root is off.</summary>
    public string? RootDir(MirrorRoot root) => root switch
    {
        MirrorRoot.Data => DataDir,
        MirrorRoot.Daily => DailyDir,
        _ => null,
    };

    /// <summary>One line for the tray log at every start (docs/13 §7.5).</summary>
    public string Describe()
    {
        var kind = Kind == MirrorTargetKind.Live ? "live" : "rehearsal";
        var text = $"mirror target: {kind} (data -> {DataDir ?? "off"}, daily -> {DailyDir ?? "off"})";
        return Notes.Count == 0 ? text : $"{text}; {string.Join("; ", Notes)}";
    }

    /// <summary>
    /// Resolves the target from the tray's settings (process environment first, then the
    /// <c>.env</c> the tray already uses, as in <see cref="TraySettings.Resolve"/>).
    /// </summary>
    /// <param name="getEnv">Environment lookup.</param>
    /// <param name="envFile">The tray's <c>.env</c> (<see cref="TraySettings.EnvFile"/>); null: none.</param>
    public static MirrorTarget FromSettings(Func<string, string?> getEnv, string? envFile)
    {
        ArgumentNullException.ThrowIfNull(getEnv);
        var dotEnv = envFile is null ? new Dictionary<string, string>() : DotEnv.Load(envFile);
        string? Setting(string key)
        {
            var v = getEnv(key);
            if (string.IsNullOrWhiteSpace(v)) v = dotEnv.GetValueOrDefault(key);
            return string.IsNullOrWhiteSpace(v) ? null : v.Trim();
        }
        var localAppData = getEnv("LOCALAPPDATA");
        if (string.IsNullOrWhiteSpace(localAppData)) localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return Resolve(Setting, Path.Combine(localAppData, "ShadowAssistant"));
    }

    /// <summary>
    /// Resolves the target. <paramref name="baseDir"/> is the tray's own folder
    /// (<c>%LOCALAPPDATA%\ShadowAssistant</c> in production; a temp folder in tests).
    /// An unknown <c>mirror.target</c> value falls back to rehearsal (the safe side), noted.
    /// </summary>
    public static MirrorTarget Resolve(Func<string, string?> setting, string baseDir)
    {
        ArgumentNullException.ThrowIfNull(setting);
        ArgumentException.ThrowIfNullOrEmpty(baseDir);
        baseDir = Path.GetFullPath(baseDir);
        var stateDir = Path.Combine(baseDir, "mirror-state");
        var notes = new List<string>();

        var value = setting(SettingKey)?.Trim();
        var live = false;
        if (string.IsNullOrEmpty(value) || value.Equals("rehearsal", StringComparison.OrdinalIgnoreCase))
        {
            live = false;
        }
        else if (value.Equals("live", StringComparison.OrdinalIgnoreCase))
        {
            live = true;
        }
        else
        {
            // Never log the raw value beyond a short, printable excerpt: it is a hand-edited setting.
            notes.Add($"warning: {SettingKey} value \"{Excerpt(value)}\" is neither rehearsal nor live; using rehearsal");
        }

        if (!live)
        {
            var rehearsal = Path.Combine(baseDir, "mirror-rehearsal");
            return new MirrorTarget(MirrorTargetKind.Rehearsal, Path.Combine(rehearsal, "data"), Path.Combine(rehearsal, "daily"), stateDir, notes)
            {
                LinkCheckFrom = baseDir,
            };
        }

        var vault = setting(VaultKey);
        if (vault is null || !Path.IsPathFullyQualified(vault) || vault.StartsWith(@"\\", StringComparison.Ordinal))
        {
            notes.Add(vault is null
                ? $"warning: {VaultKey} is not set; both mirror roots are off"
                : $"warning: {VaultKey} is not a local absolute path; both mirror roots are off");
            return new MirrorTarget(MirrorTargetKind.Live, null, null, stateDir, notes);
        }
        vault = Path.TrimEndingDirectorySeparator(Path.GetFullPath(vault));
        if (!Directory.Exists(vault))
        {
            // Never create the vault: a wrong path (an unsynced drive, a typo) must not grow a new tree.
            notes.Add($"warning: {VaultKey} folder does not exist; both mirror roots are off");
            return new MirrorTarget(MirrorTargetKind.Live, null, null, stateDir, notes);
        }

        var data = Path.Combine(vault, ".shadow-assistant");
        string? daily = null;
        string? companionDir = null;
        var companion = setting(CompanionKey);
        if (companion is null)
        {
            notes.Add($"{CompanionKey} is not set; the daily root is off");
        }
        else if (CompanionDir(vault, companion) is { } dir)
        {
            companionDir = dir;
            daily = Path.Combine(dir, "Assistant", "daily");
        }
        else
        {
            notes.Add($"warning: {CompanionKey} is not a relative folder inside the vault; the daily root is off");
        }
        return new MirrorTarget(MirrorTargetKind.Live, data, daily, stateDir, notes) 
        {
            LinkCheckFrom = vault,
            DataAnchor = vault,
            DailyAnchor = companionDir,
        };
    }

    /// <summary>
    /// <paramref name="companion"/> (relative to the vault, either slash) as a full path strictly
    /// inside <paramref name="vault"/>; null for an absolute path, a drive, <c>..</c>, a stream or
    /// an otherwise unusable segment (same segment rules as mirror paths).
    /// </summary>
    public static string? CompanionDir(string vault, string companion)
    {
        // Only a trailing separator is dropped: a leading one (rooted, UNC) stays and is refused.
        var rel = companion.Trim().Replace('\\', '/').TrimEnd('/');
        if (!MirrorPathRules.IsValidRelative(rel, allowDev: true)) return null;
        var full = Path.GetFullPath(Path.Combine(vault, rel.Replace('/', Path.DirectorySeparatorChar)));
        return MirrorPathRules.IsStrictlyInside(vault, full) ? full : null;
    }

    private static string Excerpt(string value)
    {
        var clean = new string(value.Where(c => !char.IsControl(c)).Take(32).ToArray());
        return value.Length > 32 ? clean + "…" : clean;
    }
}
