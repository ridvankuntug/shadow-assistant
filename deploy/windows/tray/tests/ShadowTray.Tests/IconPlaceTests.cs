using Xunit;

namespace ShadowTray.Tests;

public sealed class IconPlaceTests
{
    private static IconEntry Icon(string version, bool? shown) =>
        new("key " + version, $@"{{6D809377-6AF0-444B-8957-A3773F02200E}}\ShadowAssistant\releases\{version}\ShadowTray.exe", shown);

    private static string? ToShow(params IconEntry[] icons) => IconPlace.ToShow(icons, "0.2.10", out _);

    [Fact]
    public void A_new_release_follows_the_newest_other_one_with_a_choice()
    {
        Assert.Equal("key 0.2.10", ToShow(Icon("0.2.9", true), Icon("0.2.10", null)));
        // 0.2.9 never got a choice: the one before counts. By number, not by text.
        Assert.Equal("key 0.2.10", ToShow(Icon("0.2.1", false), Icon("0.2.8", true), Icon("0.2.9", null), Icon("0.2.10", null)));
        Assert.Null(ToShow(Icon("0.2.8", true), Icon("0.2.9", false), Icon("0.2.10", null)));
        Assert.Null(ToShow(Icon("0.2.9", null), Icon("0.2.10", null)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void The_users_own_choice_stays(bool shown) => Assert.Null(ToShow(Icon("0.2.9", true), Icon("0.2.10", shown)));

    [Fact]
    public void Other_programs_and_a_tray_outside_the_releases_do_not_count()
    {
        Assert.Null(ToShow(new IconEntry("a", @"C:\src\publish\ShadowTray.exe", true), new IconEntry("b", @"C:\x\releases\0.2.9\Other.exe", true), Icon("0.2.10", null)));
    }

    [Fact]
    public void It_says_whether_Explorer_has_the_new_icon_yet()
    {
        Assert.Null(IconPlace.ToShow([Icon("0.2.9", true)], "0.2.10", out var found));
        Assert.False(found);
        IconPlace.ToShow([Icon("0.2.10", true)], "0.2.10", out found);
        Assert.True(found);
    }
}
