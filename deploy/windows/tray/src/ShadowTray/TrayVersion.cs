using System.Reflection;
using System.Text.RegularExpressions;

namespace ShadowTray;

/// <summary>
/// The tray's release version (docs/13 §6.1), set at build time from the repo-root VERSION
/// (ShadowTray.csproj: <c>InformationalVersion</c>), and the M3 base comparison of two versions.
/// </summary>
public static partial class TrayVersion
{
    /// <summary>What a build without a usable VERSION reports (the Core's DEV_CORE_VERSION, the service's AgentVersion.Dev).</summary>
    public const string Dev = "0.0.0-dev";

    public static string Current { get; } = FromAssembly(typeof(TrayVersion).Assembly);

    internal static string FromAssembly(Assembly assembly)
    {
        var v = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion?.Trim();
        return v is not null && VersionRe().IsMatch(v) ? v : Dev;
    }

    /// <summary><c>X.Y</c> of a release version (<c>X.Y</c> or <c>X.Y.Z</c>); null when it is not one (e.g. <see cref="Dev"/>).</summary>
    public static string? Base(string? version)
    {
        var m = BaseRe().Match(version?.Trim() ?? "");
        if (!m.Success) return null;
        // Numeric, like the Core's versionBase: "0.02" and "0.2" are the same base.
        return ulong.TryParse(m.Groups[1].Value, out var x) && ulong.TryParse(m.Groups[2].Value, out var y) ? $"{x}.{y}" : null;
    }

    /// <summary>
    /// The M3 check (docs/13 §6.1, the Core's <c>versionBaseDiffers</c>): true only when both
    /// versions parse and their <c>X.Y</c> differ. A missing or unparseable side gives no warning.
    /// </summary>
    public static bool BaseDiffers(string? a, string? b) => Base(a) is { } x && Base(b) is { } y && x != y;

    [GeneratedRegex(@"^\d+\.\d+(\.\d+)?\z")]
    private static partial Regex VersionRe();

    [GeneratedRegex(@"^(\d+)\.(\d+)(?:\.\d+)?\z")]
    private static partial Regex BaseRe();
}
