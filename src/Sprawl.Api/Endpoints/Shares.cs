using Microsoft.Extensions.Options;
using Sprawl.Api.Auth;
using Sprawl.Api.Configuration;
using Sprawl.Api.Data;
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
        shared.MapGet("/widgets/{cardId}", async (string token, string cardId, string? theme, ShareStore shares, HttpContext context, CancellationToken ct) =>
        {
            var (document, _) = await shares.Open(token, ct) ?? throw Closed();
            var card = document.Cards.FirstOrDefault(c => c.Id == cardId && c.Kind == CardKinds.Widget) ?? throw SprawlException.NotFound("No such widget in this share.");
            return Widgets.Serve(context, card, theme);
        });
    }

    /// <summary>The address a token opens: on the share origin when one is configured (the public host), else on the app's own.</summary>
    public static string Link(ApiOptions options, string token) =>
        $"{(string.IsNullOrWhiteSpace(options.ShareOrigin) ? options.PublicOrigin : options.ShareOrigin).TrimEnd('/')}/s/{token}";

    private static SprawlException Closed() => SprawlException.NotFound("This link doesn't open anything: it may have been revoked or have expired.");
}
