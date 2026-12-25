using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ShadowTray;

/// <summary>What Windows keeps about one tray icon.</summary>
/// <param name="Shown">The user's choice: next to the clock, or behind the arrow; null when they never chose.</param>
public sealed record IconEntry(string Key, string Path, bool? Shown);

/// <summary>
/// Keeps the tray icon next to the clock after an update. Windows 11 remembers that choice per exe path, and every release
/// has its own folder, so a new one starts behind the arrow. Only a missing choice is filled in, with the one of the
/// newest other release that has one.
/// </summary>
public static partial class IconPlace
{
    /// <summary>Explorer writes this; it is not documented. Where it is missing or different, nothing happens.</summary>
    private const string Folder = @"Control Panel\NotifyIconSettings", Choice = "IsPromoted";
    /// <summary>
    /// Explorer adds the entry of a new icon a moment after it appears. Later than that, because adding the icon again
    /// takes a balloon from the start off the screen.
    /// </summary>
    private const int Tries = 6;
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);

    /// <summary>The entry to be shown next to the clock, or null.</summary>
    /// <param name="found">Whether this release has an entry yet.</param>
    public static string? ToShow(IReadOnlyCollection<IconEntry> icons, string version, out bool found)
    {
        ArgumentNullException.ThrowIfNull(icons);
        var releases = icons.Select(i => (Icon: i, Release: Release(i.Path))).Where(r => r.Release is not null).ToList();
        var own = releases.Find(r => r.Release == Parse(version)).Icon;
        found = own is not null;
        if (own is not { Shown: null }) return null;
        var last = releases.Where(r => r.Icon.Shown is not null).OrderByDescending(r => r.Release).FirstOrDefault().Icon;
        return last is { Shown: true } ? own.Key : null;
    }

    /// <summary>Called with the icon on screen, on the UI thread.</summary>
    /// <param name="showAgain">Takes the icon away and adds it again, so that Explorer reads the choice.</param>
    public static async Task KeepAsync(string version, Action showAgain, Action<string> log)
    {
        ArgumentNullException.ThrowIfNull(showAgain);
        ArgumentNullException.ThrowIfNull(log);
        // A build that is no release has no older ones to follow.
        if (Parse(version) is null) return;
        try
        {
            for (var i = 0; i < Tries; i++)
            {
                await Task.Delay(Wait);
                var key = ToShow(Read(), version, out var found);
                if (!found) continue;
                if (key is null) return;
                using (var entry = Registry.CurrentUser.OpenSubKey($@"{Folder}\{key}", writable: true))
                {
                    if (entry is null) return;
                    entry.SetValue(Choice, 1, RegistryValueKind.DWord);
                }
                showAgain();
                log("tray icon: next to the clock, as in the release before");
                return;
            }
        }
        catch (Exception e) when (e is System.Security.SecurityException or UnauthorizedAccessException or IOException)
        {
            log($"warning: tray icon: its place could not be kept: {e.Message}");
        }
    }

    private static List<IconEntry> Read()
    {
        var icons = new List<IconEntry>();
        using var all = Registry.CurrentUser.OpenSubKey(Folder);
        foreach (var name in all?.GetSubKeyNames() ?? [])
        {
            using var entry = all!.OpenSubKey(name);
            if (entry?.GetValue("ExecutablePath") is string path) icons.Add(new IconEntry(name, path, entry.GetValue(Choice) is int shown ? shown != 0 : null));
        }
        return icons;
    }

    private static Version? Release(string path) => ReleaseRe().Match(path) is { Success: true } m ? Parse(m.Groups[1].Value) : null;

    private static Version? Parse(string version) => Version.TryParse(version, out var v) ? v : null;

    [GeneratedRegex(@"\\ShadowAssistant\\releases\\([^\\]+)\\ShadowTray\.exe\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ReleaseRe();
}
