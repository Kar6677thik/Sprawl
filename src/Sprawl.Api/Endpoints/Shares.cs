using Microsoft.Extensions.Options;
using Sprawl.Api.Auth;
using Sprawl.Api.Configuration;
using Sprawl.Api.Data;
using Sprawl.Api.Previews;
using Sprawl.Contracts;
using Sprawl.Domain;

namespace Sprawl.Api.Endpoints;

/// <summary>
/// Read-only share links. The owner makes, lists and revokes them; anyone holding a link's token can read that canvas (or that
/// one region) and nothing else: no history, no other canvases, no writes, no live events. Readers are rate-limited per address,
/// and every shared response asks search engines not to index it.
/// </summary>
public static class Shares
{
    public const string RateLimit = "share";
    public const string NoIndex = "noindex, nofollow, noarchive";

    public static void MapShares(this IEndpointRouteBuilder app)
    {
        var owner = app.MapGroup("/api/v1/canvases/{id}/shares").RequireAuthorization(SprawlClaims.OwnerPolicy);
        owner.MapPost("", async (string id, CreateShareRequest request, ShareStore shares, IOptions<ApiOptions> options, CancellationToken ct) =>
        {
            var (share, token) = await shares.Create(id, request, ct);
            return TypedResults.Created($"/api/v1/canvases/{id}/shares/{share.Id}", new CreatedShare(share, Link(options.Value, token)));
        });
        owner.MapGet("", (string id, ShareStore shares, CancellationToken ct) => shares.List(id, ct));
        owner.MapDelete("/{shareId}", async (string id, string shareId, ShareStore shares, CancellationToken ct) =>
        {
            await shares.Revoke(id, shareId, ct);
            return Results.NoContent();
        });

        var shared = app.MapGroup("/api/v1/shared/{token}").AllowAnonymous().RequireRateLimiting(RateLimit);
        shared.MapGet("", async (string token, ShareStore shares, HttpContext context, CancellationToken ct) =>
        {
            var (document, _) = await shares.Open(token, ct) ?? throw Closed();
            // Viewers poll for changes; an unchanged canvas costs a 304.
            var etag = $"\"s{document.Version}\"";
            context.Response.Headers.ETag = etag;
            if (context.Request.Headers.IfNoneMatch.ToString() == etag) return Results.StatusCode(StatusCodes.Status304NotModified);
            return TypedResults.Ok(document);
        });
        // A viewer reached a walkthrough step: the owner's funnel. The only write a share link can make, and it says nothing about who.
        shared.MapPost("/reached", async (string token, ReachedRequest request, ShareStore shares, CancellationToken ct) =>
        {
            await shares.Reached(token, request, ct);
            return Results.NoContent();
        });
        // The link's preview image for chat apps and social cards. A revoked link stops serving it at once, but apps that already
        // unfurled it keep their own copy: that is theirs to expire.
        shared.MapGet("/preview.png", async (string token, ShareStore shares, HttpContext context, CancellationToken ct) =>
        {
            var (document, shareId) = await shares.Open(token, ct) ?? throw Closed();
            var etag = $"\"p{document.Version}\"";
            context.Response.Headers.ETag = etag;
            // private: a shared cache (or Cloudflare's browser TTL) must not stretch it past a revocation. Asking again is cheap (see Rendered).
            context.Response.Headers.CacheControl = "private, no-cache";
            if (context.Request.Headers.IfNoneMatch.ToString() == etag) return Results.StatusCode(StatusCodes.Status304NotModified);
            return Results.File(Rendered(shareId, document), "image/png");
        });
        shared.MapGet("/widgets/{cardId}", async (string token, string cardId, string? theme, ShareStore shares, HttpContext context, CancellationToken ct) =>
        {
            var (document, _) = await shares.Open(token, ct) ?? throw Closed();
            var card = document.Cards.FirstOrDefault(c => c.Id == cardId && c.Kind == CardKinds.Widget) ?? throw SprawlException.NotFound("No such widget in this share.");
            return Widgets.Serve(context, card, theme);
        });
    }

    // Drawing a preview costs real CPU, and anyone with the link may ask for it repeatedly: each (link, canvas version) is drawn
    // once and kept. Concurrent first requests share one drawing. Small and bounded (a preview is ~50-100 KB): when full, start over.
    private const int PreviewsKept = 64;
    private static readonly Dictionary<(string Share, long Version), Lazy<byte[]>> Previews = [];
    private static readonly Lock PreviewsGate = new();

    private static byte[] Rendered(string shareId, CanvasDocument document)
    {
        var key = (shareId, document.Version);
        Lazy<byte[]>? drawing;
        lock (PreviewsGate)
        {
            if (!Previews.TryGetValue(key, out drawing))
            {
                // Starting over never hurts a drawing in progress: whoever holds it still gets its result.
                if (Previews.Count >= PreviewsKept) Previews.Clear();
                Previews[key] = drawing = new Lazy<byte[]>(() => SharePreview.Render(document));
            }
        }
        try { return drawing.Value; }
        catch
        {
            // A failed drawing is not kept, and only that one goes: a newer attempt under the same key stays.
            lock (PreviewsGate) if (Previews.TryGetValue(key, out var kept) && ReferenceEquals(kept, drawing)) Previews.Remove(key);
            throw;
        }
    }

    /// <summary>
    /// oEmbed (https://oembed.com) for share links, so tools that understand it (Notion, Slack, WordPress, Ghost) can show a
    /// card for a pasted link. Where embedding is allowed (Api:ShareEmbedOrigins) it is a rich embed of the chrome-free page;
    /// otherwise a link with its preview image.
    /// </summary>
    public static void MapOEmbed(this IEndpointRouteBuilder app)
    {
        app.MapGet("/api/v1/shared/oembed", async (string? url, int? maxwidth, int? maxheight, ShareStore shares, IOptions<ApiOptions> options, CancellationToken ct) =>
        {
            var token = TokenFrom(url) ?? throw SprawlException.NotFound("Not a share link.");
            var (document, _) = await shares.Open(token, ct) ?? throw Closed();
            var text = PreviewText.For(document);
            var origin = Origin(options.Value);
            // Never larger than the consumer's maximums (oEmbed's rule); the floors apply only to our own defaults.
            var width = maxwidth is > 0 ? Math.Min(maxwidth.Value, 1600) : 960;
            var height = maxheight is > 0 ? Math.Min(maxheight.Value, width * 9 / 16) : width * 9 / 16;
            var common = new Dictionary<string, object>
            {
                ["version"] = "1.0", ["title"] = text.Title, ["provider_name"] = "Sprawl", ["provider_url"] = origin,
                ["thumbnail_url"] = $"{origin}/api/v1/shared/{token}/preview.png", ["thumbnail_width"] = SharePreview.Width, ["thumbnail_height"] = SharePreview.Height,
                ["cache_age"] = 300,
            };
            if (options.Value.ShareEmbedOrigins.Length == 0) return Results.Json(new Dictionary<string, object>(common) { ["type"] = "link" });
            var src = E($"{Link(options.Value, token)}?embed=1");
            var title = E(text.Title);
            return Results.Json(new Dictionary<string, object>(common)
            {
                ["type"] = "rich", ["width"] = width, ["height"] = height,
                ["html"] = $"<iframe src=\"{src}\" width=\"{width}\" height=\"{height}\" title=\"{title}\" style=\"border:0;border-radius:8px\" loading=\"lazy\" referrerpolicy=\"no-referrer\" allowfullscreen></iframe>",
            });
        }).AllowAnonymous().RequireRateLimiting(RateLimit);
    }

    /// <summary>
    /// The SPA shell for <c>/s/{token}</c> with the link's own title, description and preview image in its head, so a pasted link
    /// unfurls as itself. Anything that does not open gets the plain shell, which then says the link is closed.
    /// </summary>
    public static async Task<string> SharePage(string shell, string token, ShareStore shares, ApiOptions options, CancellationToken ct)
    {
        if (await shares.Open(token, ct) is not { } opened) return shell;
        var text = PreviewText.For(opened.Document);
        var origin = Origin(options);
        var image = $"{origin}/api/v1/shared/{token}/preview.png";
        var link = Link(options, token);
        var head = string.Join("\n    ",
            $"<meta name=\"description\" content=\"{E(text.Description)}\" />",
            "<meta name=\"robots\" content=\"noindex, nofollow\" />",
            "<meta property=\"og:type\" content=\"website\" />",
            "<meta property=\"og:site_name\" content=\"Sprawl\" />",
            $"<meta property=\"og:title\" content=\"{E(text.Title)}\" />",
            $"<meta property=\"og:description\" content=\"{E(text.Description)}\" />",
            $"<meta property=\"og:url\" content=\"{E(link)}\" />",
            $"<meta property=\"og:image\" content=\"{E(image)}\" />",
            $"<meta property=\"og:image:width\" content=\"{SharePreview.Width}\" />",
            $"<meta property=\"og:image:height\" content=\"{SharePreview.Height}\" />",
            $"<meta property=\"og:image:alt\" content=\"{E($"A map of {text.Title}")}\" />",
            "<meta name=\"twitter:card\" content=\"summary_large_image\" />",
            $"<link rel=\"alternate\" type=\"application/json+oembed\" href=\"{E($"{origin}/api/v1/shared/oembed?url={Uri.EscapeDataString(link)}")}\" title=\"{E(text.Title)}\" />");
        var titled = shell.Replace("<title>Sprawl</title>", $"<title>{E(text.Title)} · Sprawl</title>", StringComparison.Ordinal);
        var at = titled.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        return at < 0 ? titled : titled[..at] + "  " + head + "\n  " + titled[at..];
    }

    /// <summary>Escaped for an HTML attribute or text: only the five characters that matter, so other scripts stay readable.</summary>
    private static string E(string value) => value.Replace("&", "&amp;", StringComparison.Ordinal).Replace("<", "&lt;", StringComparison.Ordinal)
        .Replace(">", "&gt;", StringComparison.Ordinal).Replace("\"", "&quot;", StringComparison.Ordinal).Replace("'", "&#39;", StringComparison.Ordinal);

    /// <summary>The token in a share link (<c>…/s/{token}</c>, with or without a query), or null.</summary>
    public static string? TokenFrom(string? url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return null;
        var segments = uri.AbsolutePath.Trim('/').Split('/');
        return segments is ["s", var token] && token.Length > 0 ? token : null;
    }

    private static string Origin(ApiOptions options) => (string.IsNullOrWhiteSpace(options.ShareOrigin) ? options.PublicOrigin : options.ShareOrigin).TrimEnd('/');

    /// <summary>The address a token opens: on the share origin when one is configured (the public host), else on the app's own.</summary>
    public static string Link(ApiOptions options, string token) =>
        $"{(string.IsNullOrWhiteSpace(options.ShareOrigin) ? options.PublicOrigin : options.ShareOrigin).TrimEnd('/')}/s/{token}";

    private static SprawlException Closed() => SprawlException.NotFound("This link doesn't open anything: it may have been revoked or have expired.");
}
