using System.Globalization;

namespace ShadowTray;

/// <summary>A global hotkey (T41): what <c>RegisterHotKey</c> needs, and its text for the menu.</summary>
/// <param name="Modifiers">MOD_ALT 1, MOD_CONTROL 2, MOD_SHIFT 4, MOD_WIN 8.</param>
/// <param name="VirtualKey">The key's virtual-key code.</param>
/// <param name="Text">e.g. "Alt+Shift+Space".</param>
public sealed record Hotkey(uint Modifiers, uint VirtualKey, string Text)
{
    public const string Default = "Alt+Shift+Space";
    /// <summary>Esc alone: held only while the user talks (<see cref="MiniTalk"/>), never a setting.</summary>
    public static readonly Hotkey Escape = new(0, 0x1B, "Esc");
    private const uint Alt = 1, Ctrl = 2, Shift = 4, Win = 8;
    private const uint VkPause = 0x13, VkF1 = 0x70;

    private static readonly (uint Flag, string Name, string[] Names)[] ModifierNames =
    [
        (Ctrl, "Ctrl", ["ctrl", "control"]), (Alt, "Alt", ["alt"]), (Shift, "Shift", ["shift"]), (Win, "Win", ["win", "windows"]),
    ];

    private static readonly Dictionary<string, (uint Key, string Name)> NamedKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Space"] = (0x20, "Space"), ["Pause"] = (VkPause, "Pause"), ["PageUp"] = (0x21, "PageUp"), ["PageDown"] = (0x22, "PageDown"),
        ["End"] = (0x23, "End"), ["Home"] = (0x24, "Home"), ["Left"] = (0x25, "Left"), ["Up"] = (0x26, "Up"), ["Right"] = (0x27, "Right"),
        ["Down"] = (0x28, "Down"), ["Insert"] = (0x2D, "Insert"), ["Delete"] = (0x2E, "Delete"),
    };

    /// <summary>
    /// The hotkey of a setting value: unset = <see cref="Default"/>, <c>off</c> = none. A value that is not usable gives
    /// none too, with <paramref name="problem"/> saying why: never silently another key.
    /// </summary>
    public static Hotkey? FromSetting(string? value, out string? problem)
    {
        problem = null;
        var text = string.IsNullOrWhiteSpace(value) ? Default : value.Trim();
        return text.Equals("off", StringComparison.OrdinalIgnoreCase) ? null : Parse(text, out problem);
    }

    /// <summary>Modifiers and one key, joined by "+", in any case and order of the modifiers.</summary>
    public static Hotkey? Parse(string text, out string? problem)
    {
        ArgumentNullException.ThrowIfNull(text);
        problem = null;
        var parts = text.Split('+', StringSplitOptions.TrimEntries);
        uint modifiers = 0;
        foreach (var part in parts[..^1])
        {
            var flag = ModifierNames.FirstOrDefault(m => m.Names.Contains(part, StringComparer.OrdinalIgnoreCase)).Flag;
            if (flag == 0 || (modifiers & flag) != 0)
            {
                problem = "not modifiers (Ctrl, Alt, Shift, Win; each once) and one key, joined by +";
                return null;
            }
            modifiers |= flag;
        }
        if (KeyOf(parts[^1]) is not { } key)
        {
            problem = "unknown key (a letter A-Z, a digit, F1-F24, Space, Pause, Insert, Delete, Home, End, PageUp, PageDown or an arrow)";
            return null;
        }
        // Without a real modifier the key would be gone for typing; Shift alone still types.
        if (modifiers is 0 or Shift && key.Key != VkPause && key.Key < VkF1)
        {
            problem = "this key needs Ctrl, Alt or Win";
            return null;
        }
        if (key.Key == VkPause && (modifiers & Ctrl) != 0)
        {
            problem = "Ctrl+Pause is another key (Break) for Windows";
            return null;
        }
        var names = ModifierNames.Where(m => (modifiers & m.Flag) != 0).Select(m => m.Name).Append(key.Name);
        return new Hotkey(modifiers, key.Key, string.Join('+', names));
    }

    private static (uint Key, string Name)? KeyOf(string name)
    {
        if (name.Length == 1 && char.IsAsciiLetterOrDigit(name[0]))
        {
            var c = char.ToUpperInvariant(name[0]);
            return (c, c.ToString());
        }
        if (name.Length is 2 or 3 && name[0] is 'F' or 'f' && name[1] != '0'
            && int.TryParse(name.AsSpan(1), NumberStyles.None, CultureInfo.InvariantCulture, out var n) && n is >= 1 and <= 24)
            return (VkF1 + (uint)n - 1, "F" + n.ToString(CultureInfo.InvariantCulture));
        return NamedKeys.TryGetValue(name, out var named) ? named : null;
    }
}
