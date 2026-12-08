using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using Sprawl.Contracts;
using Sprawl.Domain;

namespace Sprawl.Api.Data;

/// <summary>
/// Read-only share links. A link's token is 32 random bytes (base64url) shown once at creation; only its SHA-256 is stored, so the
/// database never holds anything that opens a canvas. A link may be scoped to one region, may expire, and may be revoked.
/// </summary>
public sealed class ShareStore(Database database, CanvasStore canvases, TimeProvider clock)
{
    public const int TokenLength = 43;
    private static readonly int[] AllowedDays = [1, 7, 30];

    public async Task<(ShareLink Share, string Token)> Create(string canvasId, CreateShareRequest request, CancellationToken cancellationToken)
    {
        var (_, state) = await canvases.Current(canvasId, cancellationToken);
        Region? region = null;
        if (!string.IsNullOrWhiteSpace(request.Region))
        {
            var wanted = request.Region.Trim();
            region = state.Regions.GetValueOrDefault(wanted);
            if (region is null)
            {
                // A title must name one region: two groups called "Overview" would otherwise share whichever came first.
                var matches = state.Regions.Values.Where(r => Text.SameTitle(r.Title, wanted)).ToList();
                var top = matches.Where(r => r.ParentId is null).ToList();
                region = top.Count == 1 ? top[0] : matches.Count == 1 ? matches[0]
                    : matches.Count == 0 ? throw SprawlException.NotFound($"No region '{wanted}' on this canvas.")
                    : throw SprawlException.Invalid($"Several regions are called '{wanted}'; choose one by id: {string.Join(", ", matches.Select(r => r.Id).Order(StringComparer.Ordinal))}.");
            }
        }
        if (request.ExpiresInDays is { } days && !AllowedDays.Contains(days))
            throw SprawlException.Invalid("A link expires after 1, 7 or 30 days, or never (leave expiresInDays out).");
        var label = string.IsNullOrWhiteSpace(request.Label) ? null : Text.Title(request.Label, Limits.ShareLabel, "label");

        var token = Base64Url(RandomNumberGenerator.GetBytes(32));
        var now = clock.GetUtcNow();
        var share = new ShareLink("sh_" + Base64Url(RandomNumberGenerator.GetBytes(6)).ToLowerInvariant().Replace('-', 'x').Replace('_', 'y'),
            canvasId, region?.Id, region?.Title, label, now, request.ExpiresInDays is { } d ? now.AddDays(d) : null);

        await using var connection = await database.OpenAsync(cancellationToken);
        await using var transaction = connection.BeginTransaction(deferred: false);
        // The same "still works" test as List: expired links neither show nor count.
        await using (var count = connection.Command(transaction,
            "SELECT count(*) FROM shares WHERE canvas_id = $c AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $now)", ("$c", canvasId), ("$now", Sql.Iso(now))))
            if ((long)(await count.ExecuteScalarAsync(cancellationToken))! >= Limits.SharesPerCanvas)
                throw SprawlException.Limit($"A canvas has at most {Limits.SharesPerCanvas} active links; revoke some first.");
        await connection.Exec(transaction,
            "INSERT INTO shares (id, canvas_id, region_id, label, token_sha256, created_at, expires_at) VALUES ($id, $c, $r, $l, $h, $at, $exp)", cancellationToken,
            ("$id", share.Id), ("$c", canvasId), ("$r", share.RegionId), ("$l", label), ("$h", Hash(token)), ("$at", Sql.Iso(now)),
            ("$exp", share.ExpiresAt is { } e ? Sql.Iso(e) : null));
        await transaction.CommitAsync(cancellationToken);
        return (share, token);
    }

    /// <summary>The canvas's links that still work (not revoked, not expired), newest first.</summary>
    public async Task<List<ShareLink>> List(string canvasId, CancellationToken cancellationToken)
    {
        await canvases.Row(canvasId, cancellationToken);
        await using var connection = await database.OpenAsync(cancellationToken);
        await using var command = connection.Command(null,
            "SELECT s.id, s.canvas_id, s.region_id, (SELECT title FROM regions WHERE id = s.region_id), s.label, s.created_at, s.expires_at " +
            "FROM shares s WHERE s.canvas_id = $c AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > $now) ORDER BY s.created_at DESC",
            ("$c", canvasId), ("$now", Sql.Iso(clock.GetUtcNow())));
        var links = new List<ShareLink>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            links.Add(new(reader.GetString(0), reader.GetString(1), reader.NullableString(2), reader.NullableString(3), reader.NullableString(4), reader.Time(5), reader.NullableTime(6)));
        await reader.CloseAsync();
        if (links.Count == 0) return links;

        // Each link's funnel, as long as the walkthrough is now: steps nobody reached count zero.
        var (_, state) = await canvases.Current(canvasId, cancellationToken);
        var counts = new Dictionary<string, Dictionary<string, int[]>>(StringComparer.Ordinal);
        await using var reach = connection.Command(null,
            "SELECT r.share_id, r.walkthrough_id, r.step, r.viewers, r.revision FROM share_reach r JOIN shares s ON s.id = r.share_id WHERE s.canvas_id = $c", ("$c", canvasId));
        await using (var rows = await reach.ExecuteReaderAsync(cancellationToken))
            while (await rows.ReadAsync(cancellationToken))
            {
                if (!state.Walkthroughs.TryGetValue(rows.GetString(1), out var walkthrough) || rows.GetString(4) != Revision(walkthrough)) continue;
                var step = rows.GetInt32(2);
                if (step >= walkthrough.Steps.Count) continue;
                var byWalkthrough = counts.TryGetValue(rows.GetString(0), out var found) ? found : counts[rows.GetString(0)] = new(StringComparer.Ordinal);
                var steps = byWalkthrough.TryGetValue(walkthrough.Id, out var list) ? list : byWalkthrough[walkthrough.Id] = new int[walkthrough.Steps.Count];
                steps[step] = rows.GetInt32(3);
            }
        return [.. links.Select(link => counts.TryGetValue(link.Id, out var byWalkthrough)
            ? link with { Reach = [.. byWalkthrough.OrderBy(w => w.Key, StringComparer.Ordinal).Select(w => new WalkthroughReach(w.Key, w.Value))] }
            : link)];
    }

    /// <summary>A walkthrough's steps as a short fingerprint: counts belong to one telling of the story, not to its id. Always taken from the owner's copy: a share's copy may have lost gotos.</summary>
    private static string Revision(Walkthrough walkthrough) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(System.Text.Json.JsonSerializer.Serialize(walkthrough.Steps.Select(s => new { s.Text, s.Highlight, s.Kind, s.Goto }))))).ToLowerInvariant()[..16];

    /// <summary>
    /// Count one viewer reaching a written step of a walkthrough the link shows. Anything else (a closed link, a walkthrough
    /// outside its scope, a step that does not exist) is refused alike.
    /// </summary>
    public async Task Reached(string token, ReachedRequest request, CancellationToken cancellationToken)
    {
        var (state, _, shareId, regionId) = await Load(token, cancellationToken) ?? throw SprawlException.NotFound("This link doesn't open anything.");
        // Only a walkthrough the link shows may be counted, but its fingerprint is the owner's copy (gotos and all), as List reads it.
        if (!ShareView.Filter(state, regionId).Walkthroughs.ContainsKey(request.WalkthroughId)
            || !state.Walkthroughs.TryGetValue(request.WalkthroughId, out var walkthrough)
            || request.Step < 0 || request.Step >= walkthrough.Steps.Count) throw SprawlException.NotFound("No such step on this link.");
        await using var connection = await database.OpenAsync(cancellationToken);
        await using var command = connection.Command(null,
            "INSERT INTO share_reach (share_id, walkthrough_id, revision, step, viewers) VALUES ($s, $w, $r, $n, 1) " +
            "ON CONFLICT (share_id, walkthrough_id, revision, step) DO UPDATE SET viewers = min(viewers + 1, 1000000000)",
            ("$s", shareId), ("$w", walkthrough.Id), ("$r", Revision(walkthrough)), ("$n", request.Step));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task Revoke(string canvasId, string shareId, CancellationToken cancellationToken)
    {
        await using var connection = await database.OpenAsync(cancellationToken);
        await using var command = connection.Command(null, "UPDATE shares SET revoked_at = $now WHERE id = $id AND canvas_id = $c AND revoked_at IS NULL",
            ("$now", Sql.Iso(clock.GetUtcNow())), ("$id", shareId), ("$c", canvasId));
        if (await command.ExecuteNonQueryAsync(cancellationToken) == 0) throw SprawlException.NotFound("No such active link on this canvas.");
    }

    /// <summary>
    /// The canvas a token opens, filtered to its scope, or null when the token is malformed, unknown, revoked or expired, the canvas
    /// is in the trash, or the shared region is gone: all of them look the same from outside.
    /// </summary>
    public async Task<(CanvasDocument Document, string ShareId)?> Open(string token, CancellationToken cancellationToken) =>
        await OpenAt(token, cancellationToken) is { } opened ? (opened.Document, opened.ShareId) : null;

    /// <summary>
    /// <see cref="Open"/>, with where the shared document's origin sits on the canvas: a region link moves its region to (0,0), so
    /// anything placed in canvas coordinates (a presenter's view or pointer) must be shifted by this before it means anything there.
    /// </summary>
    public async Task<(CanvasDocument Document, string ShareId, double OriginX, double OriginY)?> OpenAt(string token, CancellationToken cancellationToken)
    {
        if (await Load(token, cancellationToken) is not { } loaded) return null;
        var (state, row, shareId, regionId) = loaded;
        var (x, y) = (0.0, 0.0);
        if (regionId is not null)
        {
            // A group's position is relative to its parent region.
            var region = state.Regions[regionId];
            (x, y) = (region.X, region.Y);
            if (region.ParentId is { } parentId && state.Regions.TryGetValue(parentId, out var parent)) (x, y) = (x + parent.X, y + parent.Y);
        }
        return (CanvasStore.ToDocument(ShareView.Filter(state, regionId), row.Version, row.UpdatedAt) with { LayoutWarnings = [] }, shareId, x, y);
    }

    /// <summary>The canvas's version now, or null when it is gone or in the trash: cheap enough to ask on every live event.</summary>
    public async Task<long?> VersionOf(string canvasId, CancellationToken cancellationToken)
    {
        try { var row = await canvases.Row(canvasId, cancellationToken); return row.DeletedAt is null ? row.Version : null; }
        catch (SprawlException error) when (error.Status == 404) { return null; }
    }

    /// <summary>The whole canvas behind a working token (unfiltered: callers must filter before anything leaves).</summary>
    private async Task<(CanvasState State, CanvasRow Row, string ShareId, string? RegionId)?> Load(string token, CancellationToken cancellationToken)
    {
        if (token.Length != TokenLength || !token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_')) return null;
        string shareId, canvasId;
        string? regionId;
        await using (var connection = await database.OpenAsync(cancellationToken))
        await using (var command = connection.Command(null,
            "SELECT s.id, s.canvas_id, s.region_id FROM shares s JOIN canvases v ON v.id = s.canvas_id AND v.deleted_at IS NULL " +
            "WHERE s.token_sha256 = $h AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > $now)",
            ("$h", Hash(token)), ("$now", Sql.Iso(clock.GetUtcNow()))))
        await using (var reader = await command.ExecuteReaderAsync(cancellationToken))
        {
            if (!await reader.ReadAsync(cancellationToken)) return null;
            (shareId, canvasId, regionId) = (reader.GetString(0), reader.GetString(1), reader.NullableString(2));
        }
        CanvasRow row;
        CanvasState state;
        try { (row, state) = await canvases.Current(canvasId, cancellationToken); }
        catch (SprawlException error) when (error.Status == 404) { return null; }
        if (regionId is not null && !state.Regions.ContainsKey(regionId)) return null;
        return (state, row, shareId, regionId);
    }

    private static string Hash(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.ASCII.GetBytes(token)));

    private static string Base64Url(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
