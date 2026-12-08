using System.Collections.Concurrent;
using System.Text.Json;
using System.Threading.Channels;
using Sprawl.Api.Auth;
using Sprawl.Api.Data;
using Sprawl.Contracts;
using Sprawl.Domain;

namespace Sprawl.Api.Endpoints;

/// <summary>
/// Live presenting. The owner's browser posts each moment (step, view, laser) while presenting; share-link viewers hold one
/// server-sent-events stream each and follow. One-way and in memory: an audience only reads, so nothing needs merging, and a
/// restart simply ends the session. A presenter who stops posting for 30 seconds is treated as gone.
/// </summary>
public sealed class LiveHub(TimeProvider clock)
{
    public static readonly TimeSpan Stale = TimeSpan.FromSeconds(30);
    private const int MaxViewersPerCanvas = 500;

    private sealed class Session
    {
        public LiveState? State;
        public DateTimeOffset Beat;
        public readonly List<Channel<LiveState>> Viewers = [];
    }

    private readonly ConcurrentDictionary<string, Session> sessions = new(StringComparer.Ordinal);

    /// <summary>Broadcast a moment; returns how many viewers are connected.</summary>
    public int Publish(string canvasId, LiveState state)
    {
        var session = sessions.GetOrAdd(canvasId, _ => new Session());
        lock (session)
        {
            session.State = state.Live ? state : null;
            session.Beat = clock.GetUtcNow();
            foreach (var viewer in session.Viewers) viewer.Writer.TryWrite(state);
            return session.Viewers.Count;
        }
    }

    /// <summary>The current moment, if a presenter is live and recently heard from.</summary>
    public LiveState? Current(string canvasId)
    {
        if (!sessions.TryGetValue(canvasId, out var session)) return null;
        lock (session) return session.State is not null && clock.GetUtcNow() - session.Beat < Stale ? session.State : null;
    }

    public Subscription Subscribe(string canvasId)
    {
        var session = sessions.GetOrAdd(canvasId, _ => new Session());
        // A slow viewer only ever needs the latest moments: older ones are dropped, never queued without bound.
        var channel = Channel.CreateBounded<LiveState>(new BoundedChannelOptions(16) { FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true });
        lock (session)
        {
            if (session.Viewers.Count >= MaxViewersPerCanvas) throw new SprawlException(ErrorCodes.LimitExceeded, "Too many people are following this presentation.", 429);
            session.Viewers.Add(channel);
        }
        return new Subscription(channel.Reader, () => { lock (session) session.Viewers.Remove(channel); });
    }

    public sealed class Subscription(ChannelReader<LiveState> reader, Action leave) : IDisposable
    {
        public ChannelReader<LiveState> Reader { get; } = reader;
        public void Dispose() => leave();
    }
}

public static class Live
{
    private static readonly TimeSpan Heartbeat = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan Recheck = TimeSpan.FromSeconds(60);

    public static void MapLive(this IEndpointRouteBuilder app)
    {
        var owner = app.MapGroup("/api/v1/canvases/{id}/live").RequireAuthorization(SprawlClaims.OwnerPolicy);
        owner.MapPost("", async (string id, LiveState state, LiveHub hub, CanvasStore store, CancellationToken ct) =>
        {
            await store.Current(id, ct); // 404 for a canvas that is not there
            return TypedResults.Ok(new LiveAck(hub.Publish(id, Validate(state))));
        });
        owner.MapDelete("", (string id, LiveHub hub) =>
        {
            hub.Publish(id, new LiveState(Live: false));
            return Results.NoContent();
        });

        app.MapGet("/api/v1/shared/{token}/live", Follow).AllowAnonymous().RequireRateLimiting(Shares.RateLimit);
    }

    /// <summary>
    /// A share-link viewer's stream: the current moment (if any), then each new one, filtered to what the link shows. A region
    /// link never learns of walkthroughs outside it, nor where the presenter looks or points beyond its edges.
    /// </summary>
    private static async Task Follow(string token, ShareStore shares, LiveHub hub, HttpContext context, CancellationToken ct)
    {
        var opened = await shares.OpenAt(token, ct) ?? throw SprawlException.NotFound("This link doesn't open anything: it may have been revoked or have expired.");
        var scope = Scope.Of(opened.Document, opened.OriginX, opened.OriginY);
        var scopeVersion = opened.Document.Version;
        var canvasId = opened.Document.Meta.Id;
        context.Response.Headers.ContentType = "text/event-stream";
        context.Response.Headers.CacheControl = "no-cache, no-transform";
        context.Response.Headers["X-Accel-Buffering"] = "no";
        // The region may have moved (or the walkthroughs changed) since the scope was taken: never judge a position by a stale
        // origin. A version read is one small query; reopening happens only when something changed. False: the link has closed.
        async Task<bool> Fresh()
        {
            var version = await shares.VersionOf(canvasId, ct);
            if (version == scopeVersion) return true;
            var again = version is null ? null : await shares.OpenAt(token, ct);
            if (again is null) return false;
            scope = Scope.Of(again.Value.Document, again.Value.OriginX, again.Value.OriginY);
            scopeVersion = again.Value.Document.Version;
            return true;
        }
        using var subscription = hub.Subscribe(canvasId);
        var current = hub.Current(canvasId);
        if (current is { Live: true } && !await Fresh()) { await Send(context, new LiveState(Live: false), ct); return; }
        var lastSent = current is not null ? scope.Filter(current) : new LiveState(Live: false);
        await Send(context, lastSent, ct);
        var checkedAt = DateTimeOffset.UtcNow;
        while (!ct.IsCancellationRequested)
        {
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
            wait.CancelAfter(Heartbeat);
            LiveState? next = null;
            try { next = await subscription.Reader.ReadAsync(wait.Token); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
            catch (OperationCanceledException) { return; }
            // The link must still open, however busy the presenter keeps the stream: checked once a minute, events or not.
            if (DateTimeOffset.UtcNow - checkedAt > Recheck)
            {
                checkedAt = DateTimeOffset.UtcNow;
                var again = await shares.OpenAt(token, ct);
                if (again is null) { await Send(context, new LiveState(Live: false), ct); return; }
                scope = Scope.Of(again.Value.Document, again.Value.OriginX, again.Value.OriginY);
                scopeVersion = again.Value.Document.Version;
            }
            if (next is null)
            {
                // Quiet: keep the connection open and notice a presenter who has gone.
                if (lastSent.Live && hub.Current(canvasId) is null) { lastSent = new LiveState(Live: false); await Send(context, lastSent, ct); }
                else await context.Response.WriteAsync(": ping\n\n", ct);
                await context.Response.Body.FlushAsync(ct);
                continue;
            }
            if (next.Live && !await Fresh()) { await Send(context, new LiveState(Live: false), ct); return; }
            lastSent = next.Live ? scope.Filter(next) : new LiveState(Live: false);
            await Send(context, lastSent, ct);
        }
    }

    private static async Task Send(HttpContext context, LiveState state, CancellationToken ct)
    {
        await context.Response.WriteAsync($"data: {JsonSerializer.Serialize(state, SprawlJson.Options)}\n\n", ct);
        await context.Response.Body.FlushAsync(ct);
    }

    private static LiveState Validate(LiveState state)
    {
        static bool Finite(double v) => double.IsFinite(v) && Math.Abs(v) < 1e7;
        var view = state.View is { } v && Finite(v.X) && Finite(v.Y) && Finite(v.W) && Finite(v.H) && v.W > 0 && v.H > 0 ? v : null;
        var pointer = state.Pointer is { } p && Finite(p.X) && Finite(p.Y) ? p : null;
        var walkthrough = state.Walkthrough is { Length: > 0 and <= 32 } w && w.StartsWith(EntityIds.WalkthroughPrefix, StringComparison.Ordinal) ? w : null;
        var step = walkthrough is not null && state.Step is >= 0 and < 200 ? state.Step : null;
        var presenter = state.Presenter is { Length: > 0 } name ? name.Trim()[..Math.Min(name.Trim().Length, 40)] : null;
        return new LiveState(walkthrough, step, view, pointer, state.Live, presenter);
    }

    /// <summary>What one link may learn of a live moment: its own walkthroughs, and positions within its own content.</summary>
    /// <remarks>
    /// The presenter speaks in canvas coordinates; a region link's document starts at that region, so each position is shifted by
    /// the region's place on the canvas (<paramref name="OriginX"/>, <paramref name="OriginY"/>) before it is judged or sent.
    /// </remarks>
    private sealed record Scope(HashSet<string> Walkthroughs, LiveView Bounds, double OriginX, double OriginY)
    {
        public static Scope Of(CanvasDocument document, double originX, double originY)
        {
            var rects = document.Regions.Where(r => r.ParentId is null).Select(r => (r.X, r.Y, r.W, r.H))
                .Concat(document.Cards.Where(c => c.RegionId is null).Select(c => (c.X, c.Y, c.W, c.H))).ToList();
            var bounds = rects.Count == 0 ? new LiveView(0, 0, 1, 1) : new LiveView(rects.Min(r => r.X), rects.Min(r => r.Y),
                rects.Max(r => r.X + r.W) - rects.Min(r => r.X), rects.Max(r => r.Y + r.H) - rects.Min(r => r.Y));
            return new Scope([.. (document.Walkthroughs ?? []).Select(w => w.Id)], bounds, originX, originY);
        }

        public LiveState Filter(LiveState state)
        {
            var visible = state.Walkthrough is not null && Walkthroughs.Contains(state.Walkthrough);
            var view = state.View is { } v ? v with { X = v.X - OriginX, Y = v.Y - OriginY } : null;
            var pointer = state.Pointer is { } p ? new LivePoint(p.X - OriginX, p.Y - OriginY) : null;
            return state with
            {
                Walkthrough = visible ? state.Walkthrough : null,
                Step = visible ? state.Step : null,
                View = view is { } w && Near(w.X + w.W / 2, w.Y + w.H / 2) ? w : null,
                Pointer = pointer is { } q && Near(q.X, q.Y, 0) ? q : null,
            };
        }

        private bool Near(double x, double y, double slack = 0.5)
        {
            var (mx, my) = (Bounds.W * slack, Bounds.H * slack);
            return x >= Bounds.X - mx && x <= Bounds.X + Bounds.W + mx && y >= Bounds.Y - my && y <= Bounds.Y + Bounds.H + my;
        }
    }
}
