using System.Drawing;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>
/// The R1 reactor tray icons (T66.1): drawn for the small-icon sizes Windows
/// uses (100–200 % scaling), every colour/game-mode/dot variant, with the
/// hexagon sides pixel-snapped so 16 px stays legible.
/// </summary>
public class TrayIconsTests
{
    public static TheoryData<int> Sizes => new() { 16, 20, 24, 32 };

    [Theory]
    [MemberData(nameof(Sizes))]
    public void Every_variant_is_drawn_at_the_requested_size(int size)
    {
        using var icons = new TrayIcons(size);
        foreach (var colour in Enum.GetValues<TrayColour>())
        foreach (var gameMode in new[] { false, true })
        foreach (var dot in new[] { false, true })
        {
            using var bmp = icons[colour, gameMode, dot].ToBitmap();
            Assert.Equal(size, bmp.Width);
            Assert.Equal(size, bmp.Height);
            Assert.Contains(Pixels(bmp), p => p.A > 0);
        }
    }

    [Theory]
    [MemberData(nameof(Sizes))]
    public void Outer_ring_sides_are_crisp_and_symmetric(int size)
    {
        using var icons = new TrayIcons(size);
        using var bmp = icons[TrayColour.Green].ToBitmap();
        var row = size / 2;
        var left = Enumerable.Range(0, size).First(x => bmp.GetPixel(x, row).A > 0);
        var right = Enumerable.Range(0, size).Last(x => bmp.GetPixel(x, row).A > 0);
        // A side straddling two pixel columns would show up as two half-alpha columns.
        Assert.Equal(255, bmp.GetPixel(left, row).A);
        Assert.Equal(255, bmp.GetPixel(right, row).A);
        Assert.Equal(size - 1 - left, right);
    }

    [Theory]
    [MemberData(nameof(Sizes))]
    public void Game_mode_icon_differs_from_the_normal_one(int size)
    {
        using var icons = new TrayIcons(size);
        foreach (var colour in Enum.GetValues<TrayColour>())
        {
            using var plain = icons[colour].ToBitmap();
            using var paused = icons[colour, gameMode: true].ToBitmap();
            // Left pause bar sits just left of the centre, on a solid plate.
            var x = size / 2 - 2;
            Assert.NotEqual(plain.GetPixel(x, size / 2), paused.GetPixel(x, size / 2));
            Assert.Equal(255, paused.GetPixel(size / 2, size / 2).A);
        }
    }

    private static IEnumerable<Color> Pixels(Bitmap bmp)
    {
        for (var y = 0; y < bmp.Height; y++)
        for (var x = 0; x < bmp.Width; x++)
            yield return bmp.GetPixel(x, y);
    }
}
