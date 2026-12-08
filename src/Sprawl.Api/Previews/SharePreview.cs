using SkiaSharp;
using Sprawl.Contracts;

namespace Sprawl.Api.Previews;

/// <summary>What a share link says about itself before it is opened: its title, one line, and the tour it leads with.</summary>
public sealed record PreviewText(string Title, string Description, Walkthrough? Featured)
{
    public static PreviewText For(CanvasDocument document)
    {
        var featured = Pick(document.Walkthroughs ?? []);
        // A region link shows that region's name; the canvas name is context.
        var top = document.Regions.Where(r => r.ParentId is null).ToList();
        var title = top.Count == 1 && top[0].Title != document.Meta.Title ? $"{top[0].Title} · {document.Meta.Title}" : document.Meta.Title;
        var description = featured?.Summary is { Length: > 0 } summary ? summary
            : document.Meta.Description is { Length: > 0 } about ? about
            : $"{Count(document.Cards.Count, "card")} in {Count(document.Regions.Count(r => r.ParentId is null), "region")}" +
              (featured is not null ? $", with a {featured.Steps.Count}-step walkthrough" : "") + ".";
        return new(title, description, featured);
    }

    /// <summary>The tour a viewer is offered first: most chapters, then most steps, then id (the web app's Intro uses the same order).</summary>
    public static Walkthrough? Pick(IReadOnlyList<Walkthrough> walkthroughs) =>
        walkthroughs.OrderByDescending(w => w.Chapters?.Count ?? 0).ThenByDescending(w => w.Steps.Count).ThenBy(w => w.Id, StringComparer.Ordinal).FirstOrDefault();

    private static string Count(int n, string noun) => $"{n} {noun}{(n == 1 ? "" : "s")}";
}

/// <summary>
/// The share link's preview image (og:image), 1200 × 630: its title and line over a miniature of the canvas, the featured
/// tour's first step lit. Drawn directly rather than rasterised from the SVG export, so it needs no browser and no fontconfig.
/// </summary>
public static class SharePreview
{
    public const int Width = 1200;
    public const int Height = 630;
    private const float Pad = 64;

    private static readonly Lazy<SKTypeface> Regular = new(() => Load("Inter-Regular.ttf"));
    private static readonly Lazy<SKTypeface> SemiBold = new(() => Load("Inter-SemiBold.ttf"));

    private static readonly SKColor Background = new(0x14, 0x14, 0x15);
    private static readonly SKColor Panel = new(0x1d, 0x1d, 0x1f);
    private static readonly SKColor Line = new(0x34, 0x34, 0x37);
    private static readonly SKColor Card = new(0x29, 0x29, 0x2c);
    private static readonly SKColor Text = new(0xf2, 0xf2, 0xf3);
    private static readonly SKColor Muted = new(0xa1, 0xa1, 0xa8);
    private static readonly SKColor Accent = new(0x4c, 0x8d, 0xf6);

    public static byte[] Render(CanvasDocument document)
    {
        var text = PreviewText.For(document);
        using var surface = SKSurface.Create(new SKImageInfo(Width, Height, SKColorType.Rgba8888, SKAlphaType.Premul));
        var canvas = surface.Canvas;
        canvas.Clear(Background);

        using var titleFont = new SKFont(SemiBold.Value, 54) { Subpixel = true, Edging = SKFontEdging.Antialias };
        using var bodyFont = new SKFont(Regular.Value, 26) { Subpixel = true, Edging = SKFontEdging.Antialias };
        using var smallFont = new SKFont(SemiBold.Value, 20) { Subpixel = true, Edging = SKFontEdging.Antialias };
        using var ink = new SKPaint { IsAntialias = true, Color = Text };
        using var muted = new SKPaint { IsAntialias = true, Color = Muted };

        var y = Pad + 50f;
        foreach (var line in Wrap(text.Title, titleFont, Width - 2 * Pad, 2))
        {
            canvas.DrawText(line, Pad, y, SKTextAlign.Left, titleFont, ink);
            y += 64;
        }
        y += 2;
        foreach (var line in Wrap(text.Description, bodyFont, Width - 2 * Pad, 2))
        {
            canvas.DrawText(line, Pad, y, SKTextAlign.Left, bodyFont, muted);
            y += 36;
        }

        var footer = Height - Pad + 14;
        DrawMap(canvas, document, text.Featured, new SKRect(Pad, y + 20, Width - Pad, footer - 44));

        canvas.DrawText("Sprawl", Pad, footer, SKTextAlign.Left, smallFont, ink);
        canvas.DrawText("· read-only canvas", Pad + smallFont.MeasureText("Sprawl ") , footer, SKTextAlign.Left, smallFont, muted);
        if (text.Featured is { } tour)
        {
            var label = Fit($"▶  {tour.Title} · {tour.Steps.Count} steps", smallFont, 520);
            using var accent = new SKPaint { IsAntialias = true, Color = Accent };
            canvas.DrawText(label, Width - Pad, footer, SKTextAlign.Right, smallFont, accent);
        }

        using var image = surface.Snapshot();
        using var data = image.Encode(SKEncodedImageFormat.Png, 100);
        return data.ToArray();
    }

    /// <summary>Top-level regions as panels with their cards inside, connections as hairlines, fitted into the box.</summary>
    private static void DrawMap(SKCanvas canvas, CanvasDocument document, Walkthrough? featured, SKRect box)
    {
        // Room above the panels for their titles: scaled down, a region's own header band is too short to hold readable text.
        box = new SKRect(box.Left, box.Top + 26, box.Right, box.Bottom);
        if (box.Height < 60) return;
        var regions = document.Regions.ToDictionary(r => r.Id, StringComparer.Ordinal);
        SKRect Absolute(int x, int y, int w, int h, string? parentId)
        {
            float ax = x, ay = y;
            for (var id = parentId; id is not null && regions.TryGetValue(id, out var parent); id = parent.ParentId) { ax += parent.X; ay += parent.Y; }
            return SKRect.Create(ax, ay, w, h);
        }
        var panels = document.Regions.Where(r => r.ParentId is null).Select(r => (r, Rect: Absolute(r.X, r.Y, r.W, r.H, null))).ToList();
        var cards = document.Cards.ToDictionary(c => c.Id, c => Absolute(c.X, c.Y, c.W, c.H, c.RegionId), StringComparer.Ordinal);
        if (panels.Count == 0 && cards.Count == 0) return;
        var bounds = panels.Select(p => p.Rect).Concat(document.Cards.Where(c => c.RegionId is null).Select(c => cards[c.Id]))
            .Aggregate((a, b) => SKRect.Union(a, b));
        var scale = Math.Min(box.Width / bounds.Width, box.Height / bounds.Height);
        var dx = box.Left + (box.Width - bounds.Width * scale) / 2 - bounds.Left * scale;
        var dy = box.Top + (box.Height - bounds.Height * scale) / 2 - bounds.Top * scale;
        SKRect Map(SKRect r) => SKRect.Create(r.Left * scale + dx, r.Top * scale + dy, r.Width * scale, r.Height * scale);

        var lit = new HashSet<string>(featured?.Steps.FirstOrDefault()?.Highlight ?? [], StringComparer.Ordinal);
        using var fill = new SKPaint { IsAntialias = true, Style = SKPaintStyle.Fill };
        using var stroke = new SKPaint { IsAntialias = true, Style = SKPaintStyle.Stroke, StrokeWidth = 1.5f };
        using var titleFont = new SKFont(SemiBold.Value, 17) { Subpixel = true };
        using var titleInk = new SKPaint { IsAntialias = true, Color = Muted };

        foreach (var (region, rect) in panels)
        {
            var r = Map(rect);
            fill.Color = Panel;
            canvas.DrawRoundRect(r, 10, 10, fill);
            stroke.Color = Line;
            canvas.DrawRoundRect(r, 10, 10, stroke);
            if (r.Width > 60)
                canvas.DrawText(Fit(region.Title, titleFont, r.Width - 8), r.Left + 4, r.Top - 9, SKTextAlign.Left, titleFont, titleInk);
        }
        stroke.StrokeWidth = Math.Clamp(scale * 2.2f, 1f, 2f);
        foreach (var connection in document.Connections)
        {
            if (!cards.TryGetValue(connection.SourceId, out var a) || !cards.TryGetValue(connection.TargetId, out var b)) continue;
            var on = lit.Contains(connection.Id) || (lit.Contains(connection.SourceId) && lit.Contains(connection.TargetId));
            stroke.Color = on ? Accent : Line.WithAlpha(230);
            var (ma, mb) = (Map(a), Map(b));
            canvas.DrawLine(ma.MidX, ma.MidY, mb.MidX, mb.MidY, stroke);
        }
        stroke.StrokeWidth = 1.5f;
        foreach (var card in document.Cards)
        {
            var r = Map(cards[card.Id]);
            var on = lit.Contains(card.Id);
            var radius = card.Shape is "circle" or "ellipse" or "terminal" ? Math.Min(r.Width, r.Height) / 2 : Math.Min(6, r.Height / 3);
            fill.Color = on ? Accent.WithAlpha(60) : Card;
            canvas.DrawRoundRect(r, radius, radius, fill);
            stroke.Color = on ? Accent : Line;
            canvas.DrawRoundRect(r, radius, radius, stroke);
        }
    }

    private static IEnumerable<string> Wrap(string text, SKFont font, float width, int maxLines)
    {
        var words = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var lines = new List<string>();
        var current = "";
        for (var i = 0; i < words.Length; i++)
        {
            var next = current.Length == 0 ? words[i] : $"{current} {words[i]}";
            if (font.MeasureText(next) <= width) { current = next; continue; }
            if (current.Length > 0) lines.Add(Fit(current, font, width));
            current = words[i];
            if (lines.Count == maxLines - 1)
            {
                lines.Add(Fit(string.Join(' ', words[i..]), font, width));
                return lines;
            }
        }
        if (current.Length > 0) lines.Add(Fit(current, font, width));
        return lines;
    }

    /// <summary>The text, cut with an ellipsis where it would overflow.</summary>
    private static string Fit(string text, SKFont font, float width)
    {
        if (font.MeasureText(text) <= width) return text;
        var cut = text.Length;
        while (cut > 1 && font.MeasureText(text[..cut].TrimEnd() + "…") > width) cut--;
        return text[..cut].TrimEnd() + "…";
    }

    private static SKTypeface Load(string file)
    {
        var assembly = typeof(SharePreview).Assembly;
        var name = assembly.GetManifestResourceNames().Single(n => n.EndsWith(file, StringComparison.Ordinal));
        using var stream = assembly.GetManifestResourceStream(name)!;
        using var buffer = new MemoryStream();
        stream.CopyTo(buffer);
        // Copied into Skia's own memory: the typeface outlives the resource stream.
        using var data = SKData.CreateCopy(buffer.ToArray());
        return SKTypeface.FromData(data) ?? throw new InvalidOperationException($"Could not load the embedded font {file}.");
    }
}
