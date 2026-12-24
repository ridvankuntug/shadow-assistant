using ShadowTray;

namespace ShadowTray.Tests;

public sealed class HotkeyTests
{
    [Theory]
    [InlineData("Alt+Shift+Space", 5u, 0x20u, "Alt+Shift+Space")]
    [InlineData(" shift + ALT + space ", 5u, 0x20u, "Alt+Shift+Space")]
    [InlineData("control+windows+k", 10u, 0x4Bu, "Ctrl+Win+K")]
    [InlineData("Ctrl+7", 2u, 0x37u, "Ctrl+7")]
    [InlineData("Alt+Home", 1u, 0x24u, "Alt+Home")]
    [InlineData("F1", 0u, 0x70u, "F1")]
    [InlineData("shift+f23", 4u, 0x86u, "Shift+F23")]
    [InlineData("Pause", 0u, 0x13u, "Pause")]
    public void Parses_modifiers_and_one_key(string text, uint modifiers, uint key, string shown)
    {
        Assert.Equal(new Hotkey(modifiers, key, shown), Hotkey.Parse(text, out var problem));
        Assert.Null(problem);
    }

    [Theory]
    [InlineData("Space")]
    [InlineData("A")]
    [InlineData("Shift+A")]
    [InlineData("Home")]
    [InlineData("Alt")]
    [InlineData("Alt+")]
    [InlineData("+")]
    [InlineData("Alt+Alt+X")]
    [InlineData("Alt+X+Y")]
    [InlineData("Alt+F0")]
    [InlineData("Alt+F01")]
    [InlineData("F24")] // the signal key itself
    [InlineData("Alt+F24")]
    [InlineData("Alt+ş")]
    [InlineData("Hyper+X")]
    [InlineData("Ctrl+Pause")]
    public void Anything_else_is_refused_with_a_reason(string text)
    {
        Assert.Null(Hotkey.Parse(text, out var problem));
        Assert.NotNull(problem);
    }

    [Fact]
    public void Unset_is_the_default_and_off_is_none()
    {
        Assert.Equal(Hotkey.Default, Hotkey.FromSetting(null, out var p1)?.Text);
        Assert.Null(p1);
        Assert.Null(Hotkey.FromSetting("OFF", out var p2));
        Assert.Null(p2);
        Assert.Null(Hotkey.FromSetting("Space", out var p3));
        Assert.NotNull(p3);
    }
}
