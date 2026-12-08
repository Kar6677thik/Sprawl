using System.Text.Json;

namespace Sprawl.Contracts;

/// <param name="OnDuplicate">What to do with a new card whose normalized title already exists in the same region.</param>
public sealed record BatchRequest(
    IReadOnlyList<Intent> Intents,
    string? RequestId = null,
    string? Kind = null,
    bool SkipPinned = false,
    bool CreateMissingRegions = true,
    string OnDuplicate = DuplicatePolicies.Skip);

public sealed record SkippedItem(string Reason, string? Ref = null, string? Id = null, string? ExistingId = null);

public sealed record BatchResult(
    string CanvasId,
    long Version,
    bool Changed,
    string Summary,
    IReadOnlyDictionary<string, string> Refs,
    IReadOnlyList<SkippedItem> Skipped,
    IReadOnlyList<string> Warnings,
    bool Replayed = false);

public sealed record CreateCanvasRequest(
    string Title,
    string? Description = null,
    IReadOnlyList<string>? Tags = null,
    string? Collection = null,
    IReadOnlyList<Intent>? Intents = null,
    string? RequestId = null,
    string OnDuplicate = DuplicatePolicies.Skip);

public sealed record RevertRequest(long ToVersion);

public sealed record CardsQuery(IReadOnlyList<string> Ids);

public sealed record CanvasSummary(
    string Id,
    string Title,
    string Description,
    IReadOnlyList<string> Tags,
    string? Collection,
    bool Pinned,
    bool Archived,
    long Version,
    int CardCount,
    int RegionCount,
    int OpenQuestions,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? DeletedAt = null);

public sealed record LayoutWarning(string Code, string FirstId, string SecondId);

public sealed record CanvasDocument(
    CanvasMeta Meta,
    long Version,
    DateTimeOffset UpdatedAt,
    IReadOnlyList<Region> Regions,
    IReadOnlyList<Card> Cards,
    IReadOnlyList<Connection> Connections,
    IReadOnlyList<LayoutWarning> LayoutWarnings,
    IReadOnlyList<Sketch>? Sketches = null,
    IReadOnlyList<Walkthrough>? Walkthroughs = null);

public sealed record HistoryEntry(
    long Version,
    string Kind,
    string Actor,
    string? Client,
    string Summary,
    long? RevertsTo,
    long? Undoes,
    int OpCount,
    DateTimeOffset CreatedAt);

public sealed record OpRecord(string Type, string EntityId, JsonElement? Before, JsonElement? After);

public sealed record BatchDetail(HistoryEntry Batch, IReadOnlyList<OpRecord> Ops);

public sealed record CardDetail(Card Card, string CanvasId, string? RegionTitle, IReadOnlyList<Connection> Connections);

public sealed record CardSearchHit(string CanvasId, string CanvasTitle, string CardId, string? RegionId, string? RegionTitle, string Kind, string Title, string Snippet);

public sealed record CanvasSearchHit(string CanvasId, string Title, string Snippet);

public sealed record SearchResult(IReadOnlyList<CanvasSearchHit> Canvases, IReadOnlyList<CardSearchHit> Cards);

/// <summary>One SSE <c>batch</c> event: the committed version and its resolved operations (after-images only).</summary>
public sealed record CanvasEvent(
    string CanvasId,
    long Version,
    string Kind,
    string Actor,
    string? Client,
    string Summary,
    IReadOnlyList<OpRecord> Ops,
    DateTimeOffset CreatedAt);

/// <summary>A card named in an analysis: enough to show and jump to it.</summary>
/// <param name="WebUrl">Where the card opens in the Sprawl web app; set by the MCP server only when it knows the app's address.</param>
public sealed record CardRef(string Id, string Title, string Kind, string? RegionId, string? RegionTitle, [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? WebUrl = null);

/// <param name="SharedTerms">The words (and <c>#tags</c>) the two cards have in common, most telling first.</param>
public sealed record RelatedCard(CardRef Card, double Score, IReadOnlyList<string> SharedTerms);

/// <summary>A card on another canvas, reached by a <c>[[Canvas/Card]]</c> link.</summary>
public sealed record ExternalCardRef(string CanvasId, string CanvasTitle, CardRef Card);

/// <summary>A card's place in the canvas's web of meaning, derived from text and connections.</summary>
/// <param name="CrossLinks">Cards on other canvases this card links to.</param>
/// <param name="CrossBacklinks">Cards on other canvases that link to this card.</param>
public sealed record CardContext(
    string CanvasId,
    long Version,
    CardRef Card,
    IReadOnlyList<string> Tags,
    IReadOnlyList<CardRef> Links,
    IReadOnlyList<string> UnresolvedLinks,
    IReadOnlyList<CardRef> Backlinks,
    IReadOnlyList<CardRef> Mentions,
    IReadOnlyList<RelatedCard> Related,
    IReadOnlyList<ExternalCardRef> CrossLinks,
    IReadOnlyList<ExternalCardRef> CrossBacklinks);

/// <summary>Where a <c>[[link]]</c> written on one canvas leads.</summary>
public sealed record LinkTarget(string CanvasId, string CanvasTitle, string CardId, string CardTitle);

/// <summary>Two regions that talk about the same things but have no connection or link between them.</summary>
public sealed record RegionGap(string FirstId, string FirstTitle, string SecondId, string SecondTitle, double Similarity, IReadOnlyList<string> SharedTerms);

/// <summary>A <c>[[target]]</c> that names no card yet, and the cards that use it.</summary>
public sealed record DanglingLink(string Target, IReadOnlyList<CardRef> From);

public sealed record TagCount(string Tag, int Count);

public sealed record Hub(CardRef Card, int Degree);

public sealed record EdgeRef(string ConnectionId, string FromId, string FromTitle, string ToId, string ToTitle, string? Label);

public sealed record CanvasInsights(
    string CanvasId,
    long Version,
    int Cards,
    int Regions,
    int Connections,
    int TextLinks,
    IReadOnlyList<RegionGap> Gaps,
    IReadOnlyList<CardRef> Orphans,
    IReadOnlyList<DanglingLink> DanglingLinks,
    IReadOnlyList<CardRef> OpenQuestions,
    IReadOnlyList<EdgeRef> Contradictions,
    IReadOnlyList<Hub> Hubs,
    IReadOnlyList<TagCount> Tags,
    IReadOnlyList<DiagramIssue> DiagramIssues);

/// <summary>
/// A diagram arrow a reader cannot follow: <c>unlabelled</c> (no label says what flows) or <c>vague</c> (a label such as
/// "uses" or "calls" that names no request, event or data). Every arrow on an architecture diagram should say what it carries.
/// </summary>
public sealed record DiagramIssue(string Code, string RegionId, string RegionTitle, EdgeRef Connection);

public static class ReviewGrades
{
    /// <summary>Still open and still pressing: back tomorrow.</summary>
    public const string Again = "again";
    public const string Hard = "hard";
    public const string Good = "good";
    /// <summary>Settled in your head, if not yet on the canvas: wait much longer.</summary>
    public const string Easy = "easy";
    public static readonly string[] All = [Again, Hard, Good, Easy];
}

/// <summary>Where one open question is in its review schedule. Review state lives outside the op log: it is not canvas content.</summary>
public sealed record ReviewState(int Reps, double Ease, double IntervalDays, DateTimeOffset DueAt, DateTimeOffset? LastReviewedAt);

/// <param name="CanvasUrl">Where the question's canvas opens in the web app (the card's own address is <c>Card.WebUrl</c>); MCP only, when configured.</param>
public sealed record DueQuestion(string CanvasId, string CanvasTitle, CardRef Card, string Body, ReviewState Review, [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? CanvasUrl = null);

/// <param name="Upcoming">The next questions to come due (soonest first), so an empty queue still shows what is next.</param>
public sealed record ReviewQueue(int DueCount, IReadOnlyList<DueQuestion> Due, IReadOnlyList<DueQuestion> Upcoming);

public sealed record ReviewRequest(string Grade);

public sealed record ReviewResult(string CardId, ReviewState Review);

/// <summary>A region ready to show anywhere: its drawing (SVG), its Mermaid source and its walkthroughs.</summary>
/// <param name="Url">Where the region opens in the Sprawl web app; set by the MCP server only when it knows the app's address.</param>
public sealed record RegionView(string CanvasId, string CanvasTitle, long Version, string RegionId, string Title, string? Layout, string Svg, string Mermaid, IReadOnlyList<Walkthrough> Walkthroughs,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? Url = null);

/// <summary>A read-only share link to a canvas, or to one region of it. Its token is never stored or returned again after creation.</summary>
/// <param name="Reach">How far this link's viewers got through each walkthrough it shows (counts only); empty until someone plays one.</param>
public sealed record ShareLink(string Id, string CanvasId, string? RegionId, string? RegionTitle, string? Label, DateTimeOffset CreatedAt, DateTimeOffset? ExpiresAt,
    IReadOnlyList<WalkthroughReach>? Reach = null);

/// <summary>How many of a link's viewers reached each written step of one walkthrough (index = step).</summary>
public sealed record WalkthroughReach(string WalkthroughId, IReadOnlyList<int> Steps);

/// <summary>A share viewer reached this written step (0-based) of a walkthrough the link shows.</summary>
public sealed record ReachedRequest(string WalkthroughId, int Step);

/// <param name="Region">A region id or title to share only that region (with its groups); omit for the whole canvas.</param>
/// <param name="ExpiresInDays">1, 7 or 30; omit for a link that works until revoked.</param>
public sealed record CreateShareRequest(string? Region = null, int? ExpiresInDays = null, string? Label = null);

/// <summary>A new link: <c>Url</c> carries the token and is shown this once.</summary>
public sealed record CreatedShare(ShareLink Share, string Url);

/// <summary>
/// A live presentation's moment, broadcast by the owner to everyone holding a share link: which walkthrough step is showing,
/// the part of the canvas in view and the laser pointer (canvas coordinates). <paramref name="Live"/> false ends it.
/// </summary>
public sealed record LiveState(string? Walkthrough = null, int? Step = null, LiveView? View = null, LivePoint? Pointer = null, bool Live = true, string? Presenter = null);

public sealed record LiveView(double X, double Y, double W, double H);

public sealed record LivePoint(double X, double Y);

/// <summary>How many share-link viewers are following.</summary>
public sealed record LiveAck(int Viewers);
