using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

namespace ShadowTray;

/// <summary>
/// Coloured "R1 reactor" icons (nested hexagons) drawn at start-up (no icon
/// files in the repo); each colour also with a dark pause mark on a solid
/// centre plate for game mode (whisper-svc paused), and each of those also
/// with a notification dot (unread notifications; docs/08 "Tray").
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

    // R1 "reactor" mark, designed on a 32-unit view box (centre 16,16) and
    // scaled to the icon size: three hexagon outlines (outer edge, thin middle
    // line, inner core) and a small filled hexagon in the centre, all in the
    // state colour, pointy end up. Radii and stroke widths are view-box units.
    private const float ViewBox = 32f;
    private const float OuterRadius = 13.6f, OuterStroke = 2.2f;
    private const float MiddleRadius = 9.6f, MiddleStroke = 0.75f, MiddleOpacity = 0.75f;
    private const float InnerRadius = 5.6f, InnerStroke = 1.9f;
    private const float CoreRadius = 1.7f;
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

    /// <summary>Stroke width in whole pixels, at least one (at 16 px the middle line would otherwise be ~0.4 px and blur away).</summary>
    internal static int StrokePx(float viewBoxWidth, float scale) => Math.Max(1, (int)Math.Round(viewBoxWidth * scale));

    /// <summary>
    /// Snaps a hexagon's half-width (centre to its vertical sides) so that a
    /// stroke of <paramref name="strokePx"/> whole pixels covers whole pixel
    /// columns: odd widths centre on a pixel (x.5), even widths on a pixel edge.
    /// The icon centre is size/2, a pixel edge for the even sizes Windows uses.
    /// Without this a 1 px side straddles two columns and smears into a 2 px
    /// half-tone, which at 16 px merges the three rings into one blur.
    /// </summary>
    internal static float SnapHalfWidth(float halfWidth, int strokePx)
    {
        var offset = strokePx % 2 == 1 ? 0.5f : 0f;
        return MathF.Round(halfWidth - offset, MidpointRounding.AwayFromZero) + offset;
    }

    /// <summary>
    /// Radii (centre to vertex, pixels) of the outer, middle and inner rings
    /// for an icon scaled by <paramref name="k"/>: the design radii, with the
    /// vertical sides pixel-snapped and pushed apart so at least one clear
    /// pixel column stays between neighbouring rings.
    /// </summary>
    internal static (float Outer, float Middle, float Inner) RingRadii(float k, int outerPx, int middlePx, int innerPx)
    {
        var inner = SnapHalfWidth(InnerRadius * Sin60 * k, innerPx);
        var middle = Math.Max(SnapHalfWidth(MiddleRadius * Sin60 * k, middlePx), inner + (innerPx + middlePx) / 2f + 1);
        var outer = Math.Max(SnapHalfWidth(OuterRadius * Sin60 * k, outerPx), middle + (middlePx + outerPx) / 2f + 1);
        return (outer / Sin60, middle / Sin60, inner / Sin60);
    }

    private static void StrokeHexagon(Graphics g, Color colour, float c, float r, int widthPx)
    {
        using var pen = new Pen(colour, widthPx) { LineJoin = LineJoin.Round };
        g.DrawPolygon(pen, Hexagon(c, c, r));
    }

    // Kept under its old name so the constructor stays unchanged; it now draws
    // the R1 reactor rather than a filled circle.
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
            int outerPx = StrokePx(OuterStroke, k), middlePx = StrokePx(MiddleStroke, k), innerPx = StrokePx(InnerStroke, k);
            var (outerR, middleR, innerR) = RingRadii(k, outerPx, middlePx, innerPx);
            StrokeHexagon(g, fill, c, outerR, outerPx);
            using var brush = new SolidBrush(fill);
            if (pauseMark)
            {
                // Game mode: the inner core gives way to a solid plate in the
                // state colour (out to the middle ring) with the two dark
                // "paused" bars on it, as on the old filled circle. Dark bars
                // straight on the hollow reactor would vanish on a dark
                // taskbar; the plate keeps them visible on any taskbar and
                // makes the paused icon clearly different from the normal one.
                g.FillPolygon(brush, Hexagon(c, c, middleR + middlePx / 2f / Sin60));
                using var bars = new SolidBrush(Color.FromArgb(220, 20, 20, 20));
                // Whole-pixel bars, centred on the (pixel-edge) centre: the gap
                // and height are even so both bars start on a pixel edge
                // (16 px: 2 px bars, 2 px gap, 6 px tall).
                var w = Math.Max(2, (int)Math.Round(size * 0.1f));
                var gap = 2 * Math.Max(1, (int)Math.Round(size * 0.05f));
                var h = 2 * (int)Math.Round(size * 0.2f);
                var top = c - h / 2f;
                g.FillRectangle(bars, c - gap / 2f - w, top, w, h);
                g.FillRectangle(bars, c + gap / 2f, top, w, h);
            }
            else
            {
                StrokeHexagon(g, Color.FromArgb((int)Math.Round(255 * MiddleOpacity), fill), c, middleR, middlePx);
                StrokeHexagon(g, fill, c, innerR, innerPx);
                // At least ~2x2 px so the centre light does not vanish at 16 px.
                g.FillPolygon(brush, Hexagon(c, c, Math.Max(CoreRadius * k, 1.25f)));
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
