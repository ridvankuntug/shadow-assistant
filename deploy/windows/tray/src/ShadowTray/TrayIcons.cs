using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

namespace ShadowTray;

/// <summary>
/// Coloured "V1" icons (bold hexagon outline around a solid hexagon core)
/// drawn at start-up (no icon files in the repo); each colour also with a dark
/// pause mark on an enlarged core for game mode (speech services paused), and each
/// of those also with a notification dot (unread notifications; docs/08 "Tray").
/// </summary>
public sealed class TrayIcons : IDisposable
{
    private readonly Dictionary<(TrayColour, bool, bool), Icon> _icons = new();

    public TrayIcons(int size)
    {
        foreach (var gameMode in new[] { false, true })
        foreach (var dot in new[] { false, true })
        {
            _icons[(TrayColour.Green, gameMode, dot)] = Circle(size, Color.FromArgb(46, 194, 96), gameMode, dot);
            _icons[(TrayColour.Yellow, gameMode, dot)] = Circle(size, Color.FromArgb(245, 190, 30), gameMode, dot);
            _icons[(TrayColour.Red, gameMode, dot)] = Circle(size, Color.FromArgb(220, 50, 50), gameMode, dot);
            _icons[(TrayColour.Blue, gameMode, dot)] = Circle(size, Color.FromArgb(50, 130, 220), gameMode, dot);
            _icons[(TrayColour.Grey, gameMode, dot)] = Circle(size, Color.FromArgb(140, 140, 140), gameMode, dot);
        }
    }

    public Icon this[TrayColour colour, bool gameMode = false, bool notificationDot = false] => _icons[(colour, gameMode, notificationDot)];

    // V1 mark, designed on a 32-unit view box (centre 16,16) and scaled to the
    // icon size: a bold hexagon outline and a solid hexagon core, both fully
    // opaque in the state colour, pointy end up. Radii and stroke widths are
    // view-box units (radius = centre to vertex).
    private const float ViewBox = 32f;
    private const float OuterRadius = 13.4f, OuterStroke = 3.0f;
    private const float CoreRadius = 6.4f;
    private static readonly float Sin60 = (float)Math.Sin(Math.PI / 3);

    /// <summary>Vertices of a hexagon with a vertex at the top: angle a = 0, 60, …, 300 degrees, point (cx + r·sin a, cy − r·cos a).</summary>
    internal static PointF[] Hexagon(float cx, float cy, float r)
    {
        var points = new PointF[6];
        for (var i = 0; i < 6; i++)
        {
            var a = i * Math.PI / 3;
            points[i] = new PointF(cx + r * (float)Math.Sin(a), cy - r * (float)Math.Cos(a));
        }
        return points;
    }

    /// <summary>Outer stroke width in whole pixels, at least two so the edge stays bold at 16 px (3.0 units × 0.5 = 1.5 px).</summary>
    internal static int StrokePx(float viewBoxWidth, float scale) => Math.Max(2, (int)Math.Round(viewBoxWidth * scale, MidpointRounding.AwayFromZero));

    /// <summary>
    /// Snaps a hexagon's half-width (centre to its vertical sides) so that a
    /// stroke of <paramref name="strokePx"/> whole pixels covers whole pixel
    /// columns: odd widths centre on a pixel (x.5), even widths on a pixel edge.
    /// The icon centre is size/2, a pixel edge for the even sizes Windows uses.
    /// Without this a side straddles two columns and smears into half-tones.
    /// </summary>
    internal static float SnapHalfWidth(float halfWidth, int strokePx)
    {
        var offset = strokePx % 2 == 1 ? 0.5f : 0f;
        return MathF.Round(halfWidth - offset, MidpointRounding.AwayFromZero) + offset;
    }

    /// <summary>
    /// Geometry in pixels for an icon scaled by <paramref name="k"/>:
    /// the outer outline's radius (centre to vertex) and the half-widths of the
    /// solid core and of the slightly larger game-mode core. Every vertical
    /// side lies on a pixel edge, and at least one clear pixel column stays
    /// between the outline and the core.
    /// </summary>
    internal static (float OuterRadius, int CoreHalfWidth, int GameCoreHalfWidth) Geometry(float k, int outerPx)
    {
        var outer = SnapHalfWidth(OuterRadius * Sin60 * k, outerPx);
        // Widest core that still leaves one clear column inside the outline
        // (outer - outerPx/2 is a whole number: see SnapHalfWidth).
        var maxCore = Math.Max(1, (int)(outer - outerPx / 2f) - 1);
        var core = Math.Clamp((int)MathF.Round(CoreRadius * Sin60 * k, MidpointRounding.AwayFromZero), 1, maxCore);
        // Game mode: up to two columns wider each side, so the dark pause bars
        // keep a visible rim of state colour around them on a dark taskbar.
        return (outer / Sin60, core, Math.Min(core + 2, maxCore));
    }

    private static void StrokeHexagon(Graphics g, Color colour, float c, float r, int widthPx)
    {
        using var pen = new Pen(colour, widthPx) { LineJoin = LineJoin.Round };
        g.DrawPolygon(pen, Hexagon(c, c, r));
    }

    // Kept under its old name so the constructor stays unchanged; it now draws
    // the V1 hexagon rather than a filled circle.
    private static Icon Circle(int size, Color fill, bool pauseMark, bool dot)
    {
        using var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            // Pixel edges on integer coordinates (as in the SVG source), which
            // is what SnapHalfWidth assumes.
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);
            var k = size / ViewBox;
            var c = size / 2f;
            var outerPx = StrokePx(OuterStroke, k);
            var (outerR, coreHalf, gameCoreHalf) = Geometry(k, outerPx);
            StrokeHexagon(g, fill, c, outerR, outerPx);
            using var brush = new SolidBrush(fill);
            var coreR = (pauseMark ? gameCoreHalf : coreHalf) / Sin60;
            g.FillPolygon(brush, Hexagon(c, c, coreR));
            if (pauseMark)
            {
                // Game mode: two dark "paused" bars on the (slightly larger)
                // solid core. The core keeps them visible on a dark taskbar.
                using var bars = new SolidBrush(Color.FromArgb(220, 20, 20, 20));
                // Whole-pixel bars, centred on the (pixel-edge) centre: the gap
                // is even so both bars start on a pixel edge (16 px: 2 px bars,
                // 2 px gap). Their half-height is the core's half-height at
                // the bars' outer columns (slanted top/bottom edges), rounded
                // to the nearest pixel: at 16 px that lets the outer corners
                // overshoot the edge by ~0.1 px, inside its anti-aliased edge
                // pixel, and keeps the bars 6 px tall instead of 4 (rounding
                // down). 20/24/32 px round down anyway.
                var w = Math.Max(2, (int)Math.Round(size * 0.1f));
                var gap = 2 * Math.Max(1, (int)Math.Round(size * 0.05f));
                var reach = gap / 2f + w;
                var halfH = Math.Max(1, (int)MathF.Round(coreR - reach / MathF.Sqrt(3), MidpointRounding.AwayFromZero));
                g.FillRectangle(bars, c - reach, c - halfH, w, 2 * halfH);
                g.FillRectangle(bars, c + gap / 2f, c - halfH, w, 2 * halfH);
            }
            if (dot)
            {
                // Top-right corner, white with a dark ring so it shows on every
                // colour and over the pause mark's corner.
                var d = Math.Max(5f, size * 0.42f);
                var dotRect = new RectangleF(size - d - 0.5f, 0.5f, d, d);
                using var dotFill = new SolidBrush(Color.White);
                g.FillEllipse(dotFill, dotRect);
                using var ring = new Pen(Color.FromArgb(230, 20, 20, 20), Math.Max(1f, size / 16f));
                g.DrawEllipse(ring, dotRect);
            }
        }
        var handle = bmp.GetHicon();
        try
        {
            // FromHandle does not own the handle; the clone does.
            using var borrowed = Icon.FromHandle(handle);
            return (Icon)borrowed.Clone();
        }
        finally
        {
            Native.DestroyIcon(handle);
        }
    }

    public void Dispose()
    {
        foreach (var icon in _icons.Values) icon.Dispose();
        _icons.Clear();
    }
}
