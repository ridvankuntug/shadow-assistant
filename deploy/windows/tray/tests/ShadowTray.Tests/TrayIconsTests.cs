using System.Drawing;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>
/// The V1 tray icons (T66.1): drawn for the small-icon sizes Windows uses
/// (100–200 % scaling), every colour/game-mode/dot variant, with the hexagon
/// sides pixel-snapped so 16 px stays bold and legible.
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
    public void Outer_edge_is_bold_and_clear_of_the_solid_core(int size)
    {
        using var icons = new TrayIcons(size);
        foreach (var colour in Enum.GetValues<TrayColour>())
        foreach (var gameMode in new[] { false, true })
        {
            using var bmp = icons[colour, gameMode].ToBitmap();
            // Middle row, left half: outline, clear gap, then core up to the centre.
            var runs = Runs(Enumerable.Range(0, size / 2).Select(x => (int)bmp.GetPixel(x, size / 2).A));
            var opaque = runs.Where(r => r.Alpha == 255).ToList();
            Assert.Equal(2, opaque.Count);
            Assert.True(opaque[0].Length >= 2, $"outer edge {opaque[0].Length} px at {size} px");
            var gap = opaque[1].Start - (opaque[0].Start + opaque[0].Length);
            Assert.True(gap >= 1, $"gap {gap} px at {size} px");
            Assert.All(Enumerable.Range(opaque[0].Start + opaque[0].Length, gap), x => Assert.Equal(0, (int)bmp.GetPixel(x, size / 2).A));
            // The core is solid through to the centre (no ring inside it).
            Assert.Equal(size / 2, opaque[1].Start + opaque[1].Length);
        }
    }

    [Theory]
    [MemberData(nameof(Sizes))]
    public void Game_mode_icon_shows_two_separate_dark_bars_on_the_core(int size)
    {
        using var icons = new TrayIcons(size);
        foreach (var colour in Enum.GetValues<TrayColour>())
        {
            using var plain = icons[colour].ToBitmap();
            using var paused = icons[colour, gameMode: true].ToBitmap();
            bool Dark(Color p) => p.A == 255 && Math.Max(p.R, Math.Max(p.G, p.B)) < 80;
            Assert.DoesNotContain(Pixels(plain), Dark);
            // Middle row: exactly two dark runs, with core colour between them.
            var row = Enumerable.Range(0, size).Select(x => paused.GetPixel(x, size / 2)).ToList();
            var darkRuns = Runs(row.Select(p => Dark(p) ? 1 : 0)).Where(r => r.Alpha == 1).ToList();
            Assert.Equal(2, darkRuns.Count);
            Assert.All(darkRuns, r => Assert.True(r.Length >= 2, $"bar {r.Length} px at {size} px"));
            Assert.Equal(plain.GetPixel(size / 2, size / 2), paused.GetPixel(size / 2, size / 2));
            Assert.Equal(255, paused.GetPixel(size / 2, size / 2).A);
            // The bars sit on the core: no bar pixel (corners included) lies
            // over the transparent gap, where it would vanish on a dark taskbar.
            // Bar pixels are at least 220 alpha (the bar brush). ToBitmap
            // returns colours scaled by alpha, so the state colour's
            // anti-aliased edge pixels look dark too: compare at full alpha.
            Assert.All(Pixels(paused).Where(p => p.A >= 128 && Math.Max(p.R, Math.Max(p.G, p.B)) * 255 / p.A < 80),
                p => Assert.True(p.A >= 245, $"bar pixel alpha {p.A} at {size} px"));
        }
    }

    /// <summary>Runs of equal values: (start index, length, value).</summary>
    private static List<(int Start, int Length, int Alpha)> Runs(IEnumerable<int> values)
    {
        var runs = new List<(int Start, int Length, int Alpha)>();
        var i = 0;
        foreach (var v in values)
        {
            if (runs.Count > 0 && runs[^1].Alpha == v)
                runs[^1] = (runs[^1].Start, runs[^1].Length + 1, v);
            else
                runs.Add((i, 1, v));
            i++;
        }
        return runs;
    }

    private static IEnumerable<Color> Pixels(Bitmap bmp)
    {
        for (var y = 0; y < bmp.Height; y++)
        for (var x = 0; x < bmp.Width; x++)
            yield return bmp.GetPixel(x, y);
    }
}
