using Microsoft.Extensions.DependencyInjection;
using System.Net;
using System.Net.Http.Json;
using Sprawl.Contracts;

namespace Sprawl.Api.Tests;

/// <summary>Read-only share links: made by the owner only, scoped, revocable, expiring, and the public port reads nothing else.</summary>
public sealed class ShareTests : IDisposable
{
    private const int SharePort = 9082;
    private readonly SprawlFactory factory = new();

    public ShareTests()
    {
        factory.Settings["Api:SharePort"] = SharePort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        factory.Settings["Api:ShareOrigin"] = "https://share.example.test";
        factory.Settings["Api:ShareRequestsPerMinute"] = "40";
    }

    public void Dispose() => factory.Dispose();

    private HttpClient Public()
    {
        var client = factory.CreateClient(new() { BaseAddress = new Uri("http://localhost"), HandleCookies = false, AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add(TestConnectionFilter.PortHeader, SharePort.ToString(System.Globalization.CultureInfo.InvariantCulture));
        return client;
    }

    private async Task<(HttpClient Owner, string CanvasId, Dictionary<string, string> Refs)> Seed()
    {
        var owner = await factory.Owner();
        var response = await owner.PostAsJsonAsync("/api/v1/canvases", new CreateCanvasRequest("Shared map", "What we share.", ["private-tag"], "Private collection",
        [
            new AddRegionIntent("Public part", "p"),
            new AddRegionIntent("Private part", "x"),
            new AddCardIntent(CardKinds.Idea, "Visible idea", "p", "a"),
            new AddCardIntent(CardKinds.Widget, "Visible widget", "p", "w", "<p>hi</p>"),
            new AddCardIntent(CardKinds.Idea, "Secret idea", "x", "s"),
            new AddCardIntent(CardKinds.Widget, "Secret widget", "x", "sw", "<p>secret</p>"),
            new ConnectIntent("a", "s"),
        ]), Api.Json);
        var created = await response.Read<BatchResult>();
        return (owner, created.CanvasId, created.Refs.ToDictionary());
    }

    private static async Task<CreatedShare> Share(HttpClient owner, string canvasId, object request) =>
        await (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", request, Api.Json)).Read<CreatedShare>();

    private static string Token(CreatedShare share) => share.Url[(share.Url.IndexOf("/s/", StringComparison.Ordinal) + 3)..];

    [Fact]
    public async Task A_whole_canvas_link_reads_the_canvas_without_signing_in_and_nothing_private_about_it()
    {
        var (owner, canvasId, _) = await Seed();
        var share = await Share(owner, canvasId, new { label = "For Asha" });
        Assert.StartsWith("https://share.example.test/s/", share.Url);
        Assert.Equal(43, Token(share).Length);
        Assert.Null(share.Share.ExpiresAt);

        var reader = Public();
        var response = await reader.GetAsync($"/api/v1/shared/{Token(share)}");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("noindex, nofollow, noarchive", response.Headers.GetValues("X-Robots-Tag").Single());
        var document = await response.Read<CanvasDocument>();
        Assert.Equal("Shared map", document.Meta.Title);
        Assert.Empty(document.Meta.Tags);
        Assert.Null(document.Meta.Collection);
        Assert.Equal(4, document.Cards.Count);

        // Polling an unchanged canvas costs a 304.
        var again = new HttpRequestMessage(HttpMethod.Get, $"/api/v1/shared/{Token(share)}");
        again.Headers.TryAddWithoutValidation("If-None-Match", response.Headers.ETag!.Tag);
        Assert.Equal(HttpStatusCode.NotModified, (await reader.SendAsync(again)).StatusCode);

        var listed = await (await owner.GetAsync($"/api/v1/canvases/{canvasId}/shares")).Read<List<ShareLink>>();
        Assert.Equal("For Asha", Assert.Single(listed).Label);
    }

    [Fact]
    public async Task A_region_link_shows_only_that_region_and_its_widgets()
    {
        var (owner, canvasId, refs) = await Seed();
        var share = await Share(owner, canvasId, new { region = "Public part", expiresInDays = 7 });
        Assert.Equal("Public part", share.Share.RegionTitle);
        var reader = Public();
        var document = await (await reader.GetAsync($"/api/v1/shared/{Token(share)}")).Read<CanvasDocument>();
        Assert.Equal(["Public part"], document.Regions.Select(r => r.Title));
        Assert.Equal(["Visible idea", "Visible widget"], document.Cards.Select(c => c.Title).Order());
        Assert.Empty(document.Connections); // the connection to the private region goes too

        var widget = await reader.GetAsync($"/api/v1/shared/{Token(share)}/widgets/{refs["w"]}?theme=dark");
        Assert.Equal(HttpStatusCode.OK, widget.StatusCode);
        Assert.Contains("connect-src 'none'", widget.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{Token(share)}/widgets/{refs["sw"]}")).StatusCode);
    }

    [Fact]
    public async Task Viewers_follow_a_live_presentation_but_a_region_link_learns_nothing_outside_its_region()
    {
        var (owner, canvasId, _) = await Seed();
        var batch = await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches", new BatchRequest(
        [
            new AddWalkthroughIntent("Public part", "Open tour", [new WalkthroughStep("Here.", ["Visible idea"])], Ref: "open"),
            new AddWalkthroughIntent("Private part", "Secret tour", [new WalkthroughStep("Hidden.", ["Secret idea"])], Ref: "secret"),
        ]), Api.Json);
        var refs = (await batch.Read<BatchResult>()).Refs;
        var share = await Share(owner, canvasId, new { region = "Public part" });
        var region = (await (await owner.GetAsync($"/api/v1/canvases/{canvasId}")).Read<CanvasDocument>()).Regions.Single(r => r.Title == "Public part");

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var stream = await Public().GetAsync($"/api/v1/shared/{Token(share)}/live", HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal("text/event-stream", stream.Content.Headers.ContentType?.MediaType);
        using var reader = new StreamReader(await stream.Content.ReadAsStreamAsync(timeout.Token));
        async Task<LiveState> Next()
        {
            for (;;)
            {
                var line = await reader.ReadLineAsync(timeout.Token) ?? throw new InvalidOperationException("The stream ended.");
                if (line.StartsWith("data: ", StringComparison.Ordinal)) return System.Text.Json.JsonSerializer.Deserialize<LiveState>(line[6..], Api.Json)!;
            }
        }
        Assert.False((await Next()).Live); // nobody is presenting yet

        var inside = new LivePoint(region.X + 10, region.Y + 10);
        var ack = await (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live",
            new LiveState(refs["secret"], 0, new LiveView(region.X, region.Y, region.W, region.H), new LivePoint(-90000, -90000)), Api.Json)).Read<LiveAck>();
        Assert.Equal(1, ack.Viewers);
        var hidden = await Next();
        Assert.True(hidden.Live);
        Assert.Null(hidden.Walkthrough); // the private tour is not named
        Assert.Null(hidden.Pointer);     // nor where the presenter points far outside the region
        Assert.Equal(new LiveView(0, 0, region.W, region.H), hidden.View); // the view, moved into the link's own frame

        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live", new LiveState(Pointer: new LivePoint(region.X - 40, region.Y + 10)), Api.Json);
        Assert.Null((await Next()).Pointer); // just left of the region is still outside it

        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live", new LiveState(refs["open"], 0, null, inside), Api.Json);
        var shown = await Next();
        Assert.Equal(refs["open"], shown.Walkthrough);
        Assert.Equal(0, shown.Step);
        Assert.Equal(new LivePoint(10, 10), shown.Pointer);

        // The owner drags the region away mid-talk: its old spot is now outside, its new one inside.
        (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches",
            new BatchRequest([new SetLayoutIntent([new LayoutItem(region.Id, region.X + 5000, region.Y)])]), Api.Json)).EnsureSuccessStatusCode();
        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live", new LiveState(Pointer: inside), Api.Json);
        Assert.Null((await Next()).Pointer);
        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live", new LiveState(Pointer: new LivePoint(region.X + 5010, region.Y + 10)), Api.Json);
        Assert.Equal(new LivePoint(10, 10), (await Next()).Pointer);

        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync($"/api/v1/canvases/{canvasId}/live")).StatusCode);
        Assert.False((await Next()).Live);
        Assert.Equal(HttpStatusCode.Forbidden, (await factory.Device().PostAsJsonAsync($"/api/v1/canvases/{canvasId}/live", new LiveState(), Api.Json)).StatusCode);
    }

    [Fact]
    public async Task Links_stop_working_when_revoked_or_expired_and_bad_requests_are_refused()
    {
        var (owner, canvasId, _) = await Seed();
        var reader = Public();
        var revoked = await Share(owner, canvasId, new { });
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync($"/api/v1/canvases/{canvasId}/shares/{revoked.Share.Id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{Token(revoked)}")).StatusCode);

        var week = await Share(owner, canvasId, new { expiresInDays = 7 });
        Assert.Equal(HttpStatusCode.OK, (await reader.GetAsync($"/api/v1/shared/{Token(week)}")).StatusCode);
        factory.Clock.Advance(TimeSpan.FromDays(8));
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{Token(week)}")).StatusCode);
        owner = await factory.Owner(); // the jump also ended the owner's session (7 days at most)

        Assert.Equal(HttpStatusCode.BadRequest, (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { expiresInDays = 3 }, Api.Json)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { region = "No such region" }, Api.Json)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync("/api/v1/shared/not-a-token")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{new string('a', 43)}")).StatusCode);

        // A link to a canvas in the trash opens nothing.
        var live = await Share(owner, canvasId, new { });
        var version = (await (await owner.GetAsync($"/api/v1/canvases/{canvasId}")).Read<CanvasDocument>()).Version;
        var trash = new HttpRequestMessage(HttpMethod.Delete, $"/api/v1/canvases/{canvasId}");
        trash.Headers.TryAddWithoutValidation("If-Match", $"\"{version}\"");
        Assert.True((await owner.SendAsync(trash)).IsSuccessStatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{Token(live)}")).StatusCode);
    }

    [Fact]
    public async Task Only_the_owner_makes_links_and_the_public_port_reads_nothing_but_shares()
    {
        var (owner, canvasId, _) = await Seed();
        var device = factory.Device();
        Assert.Equal(HttpStatusCode.Forbidden, (await device.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { }, Api.Json)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await device.GetAsync($"/api/v1/canvases/{canvasId}/shares")).StatusCode);

        var share = await Share(owner, canvasId, new { });
        var reader = Public();
        reader.DefaultRequestHeaders.Authorization = new("Bearer", SprawlFactory.DeviceToken); // even with a valid device token
        foreach (var path in new[] { "/api/v1/canvases", $"/api/v1/canvases/{canvasId}", $"/api/v1/canvases/{canvasId}/shares", "/api/v1/session", "/health/ready", "/" })
            Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.PostAsJsonAsync($"/api/v1/shared/{Token(share)}", new { }, Api.Json)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await reader.GetAsync($"/api/v1/shared/{Token(share)}")).StatusCode);
    }

    [Fact]
    public async Task A_walkthrough_that_names_anything_outside_the_share_stays_private()
    {
        var (owner, canvasId, refs) = await Seed();
        var steps = new object[]
        {
            new { type = "addWalkthrough", region = "Public part", title = "Safe tour", steps = new[] { new { text = "The idea.", highlight = new[] { refs["a"] } } } },
            new { type = "addWalkthrough", region = "Public part", title = "Leaky tour", steps = new object[]
                { new { text = "Look over there.", highlight = new[] { refs["a"] }, marks = new[] { new { target = refs["s"], state = "hot", note = "secret note" } } } } },
        };
        Assert.True((await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches", new { intents = steps }, Api.Json)).IsSuccessStatusCode);
        var share = await Share(owner, canvasId, new { region = "Public part" });
        var response = await Public().GetAsync($"/api/v1/shared/{Token(share)}");
        var text = await response.Content.ReadAsStringAsync();
        Assert.Contains("Safe tour", text);
        Assert.DoesNotContain("Leaky tour", text);
        Assert.DoesNotContain(refs["s"], text);
        Assert.DoesNotContain("secret note", text);
        Assert.DoesNotContain("Secret idea", text);
    }

    [Fact]
    public async Task An_ambiguous_region_title_is_refused_and_expired_links_free_their_place()
    {
        var (owner, canvasId, _) = await Seed();
        var groups = new object[]
        {
            new { type = "addRegion", title = "Overview", parent = "Public part" },
            new { type = "addRegion", title = "Overview", parent = "Private part" },
        };
        Assert.True((await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches", new { intents = groups }, Api.Json)).IsSuccessStatusCode);
        var ambiguous = await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { region = "Overview" }, Api.Json);
        Assert.Equal(HttpStatusCode.BadRequest, ambiguous.StatusCode);
        Assert.Contains("Several regions", await ambiguous.Content.ReadAsStringAsync());

        for (var i = 0; i < 50; i++) await Share(owner, canvasId, new { expiresInDays = 1 });
        Assert.Equal(HttpStatusCode.UnprocessableEntity, (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { }, Api.Json)).StatusCode); // 50 working links
        factory.Clock.Advance(TimeSpan.FromDays(2));
        owner = await factory.Owner();
        Assert.Empty(await (await owner.GetAsync($"/api/v1/canvases/{canvasId}/shares")).Read<List<ShareLink>>());
        Assert.Equal(HttpStatusCode.Created, (await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/shares", new { }, Api.Json)).StatusCode);
    }

    [Fact]
    public async Task Readers_are_rate_limited_per_address()
    {
        var (owner, canvasId, _) = await Seed();
        var share = await Share(owner, canvasId, new { });
        var reader = Public();
        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 45; i++) statuses.Add((await reader.GetAsync($"/api/v1/shared/{Token(share)}")).StatusCode);
        Assert.Equal(40, statuses.Count(s => s == HttpStatusCode.OK));
        Assert.Equal(HttpStatusCode.TooManyRequests, statuses[^1]);
    }

    [Fact]
    public async Task Viewers_reaching_steps_add_up_to_a_funnel_for_the_owner_and_nothing_else()
    {
        var (owner, canvasId, _) = await Seed();
        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches", new BatchRequest(
            [new AddWalkthroughIntent("Public part", "Tour", [new WalkthroughStep("One", ["Visible idea"]), new WalkthroughStep("Two"), new WalkthroughStep("Three")])]), Api.Json);
        var share = await Share(owner, canvasId, new { region = "Public part" });
        var reader = Public();
        var tour = (await (await reader.GetAsync($"/api/v1/shared/{Token(share)}")).Read<CanvasDocument>()).Walkthroughs!.Single();

        async Task<HttpStatusCode> Reach(int step, string? walkthrough = null, string origin = "https://share.example.test")
        {
            var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/shared/{Token(share)}/reached") { Content = JsonContent.Create(new ReachedRequest(walkthrough ?? tour.Id, step), options: Api.Json) };
            request.Headers.Add("X-Sprawl-Request", "1");
            request.Headers.Add("Origin", origin);
            return (await reader.SendAsync(request)).StatusCode;
        }
        Assert.Equal(HttpStatusCode.NoContent, await Reach(0));
        Assert.Equal(HttpStatusCode.NoContent, await Reach(0));
        Assert.Equal(HttpStatusCode.NoContent, await Reach(1));
        Assert.Equal(HttpStatusCode.NotFound, await Reach(3));
        Assert.Equal(HttpStatusCode.NotFound, await Reach(0, "wt_00000000"));
        Assert.Equal(HttpStatusCode.Forbidden, await Reach(0, origin: "https://elsewhere.example"));

        var listed = await (await owner.GetAsync($"/api/v1/canvases/{canvasId}/shares")).Read<List<ShareLink>>();
        var reach = Assert.Single(Assert.Single(listed).Reach!);
        Assert.Equal(tour.Id, reach.WalkthroughId);
        Assert.Equal([2, 1, 0], reach.Steps);

        // A rewritten tour starts a fresh funnel.
        await owner.PostAsJsonAsync($"/api/v1/canvases/{canvasId}/batches", new BatchRequest(
            [new AddWalkthroughIntent("Public part", "Tour", [new WalkthroughStep("New one"), new WalkthroughStep("New two")], Replace: true)]), Api.Json);
        var after = await (await owner.GetAsync($"/api/v1/canvases/{canvasId}/shares")).Read<List<ShareLink>>();
        Assert.Empty(Assert.Single(after).Reach ?? []);

        // Still the only write the share port takes.
        Assert.Equal(HttpStatusCode.NotFound, (await reader.PostAsync($"/api/v1/shared/{Token(share)}", null)).StatusCode);
    }

    [Fact]
    public async Task A_link_unfurls_as_itself_with_a_preview_image_and_oembed_until_it_is_revoked()
    {
        var (owner, canvasId, refs) = await Seed();
        var share = await Share(owner, canvasId, new { region = "Public part" });
        var token = Token(share);
        var reader = Public();

        var image = await reader.GetAsync($"/api/v1/shared/{token}/preview.png");
        Assert.Equal(HttpStatusCode.OK, image.StatusCode);
        Assert.Equal("image/png", image.Content.Headers.ContentType!.MediaType);
        Assert.True(image.Headers.CacheControl is { Private: true, NoCache: true }); // no shared cache may outlive a revocation
        var png = await image.Content.ReadAsByteArrayAsync();
        Assert.Equal([0x89, (byte)'P', (byte)'N', (byte)'G'], png[..4]);
        Assert.Equal(1200, System.Buffers.Binary.BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(16)));
        Assert.Equal(630, System.Buffers.Binary.BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(20)));

        // Embedding is off by default: oEmbed offers a link card, and the share page refuses to be framed.
        var oembed = await reader.GetFromJsonAsync<Dictionary<string, System.Text.Json.JsonElement>>($"/api/v1/shared/oembed?url={Uri.EscapeDataString(share.Url)}");
        Assert.Equal("link", oembed!["type"].GetString());
        Assert.Equal("Public part · Shared map", oembed["title"].GetString());
        Assert.EndsWith($"/api/v1/shared/{token}/preview.png", oembed["thumbnail_url"].GetString());

        var shell = "<html><head><title>Sprawl</title></head><body></body></html>";
        using (var scope = factory.Services.CreateScope())
        {
            var shares = scope.ServiceProvider.GetRequiredService<Sprawl.Api.Data.ShareStore>();
            var options = scope.ServiceProvider.GetRequiredService<Microsoft.Extensions.Options.IOptions<Sprawl.Api.Configuration.ApiOptions>>().Value;
            var page = await Sprawl.Api.Endpoints.Shares.SharePage(shell, token, shares, options, default);
            Assert.Contains("<title>Public part · Shared map · Sprawl</title>", page);
            Assert.Contains($"<meta property=\"og:image\" content=\"https://share.example.test/api/v1/shared/{token}/preview.png\" />", page);
            Assert.Contains("application/json+oembed", page);
            Assert.DoesNotContain("Private part", page);
            Assert.Equal(shell, await Sprawl.Api.Endpoints.Shares.SharePage(shell, new string('x', 43), shares, options, default));

            await owner.DeleteAsync($"/api/v1/canvases/{canvasId}/shares/{share.Share.Id}");
            Assert.Equal(shell, await Sprawl.Api.Endpoints.Shares.SharePage(shell, token, shares, options, default));
        }
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/{token}/preview.png")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await reader.GetAsync($"/api/v1/shared/oembed?url={Uri.EscapeDataString(share.Url)}")).StatusCode);
    }
}
