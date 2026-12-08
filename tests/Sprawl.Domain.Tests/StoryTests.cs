using Sprawl.Contracts;
using Sprawl.Domain;
using static Sprawl.Domain.Tests.Sandbox;

namespace Sprawl.Domain.Tests;

/// <summary>Walkthroughs as stories: typed steps, reveals, presenter notes, gotos, chapters and a summary.</summary>
public sealed class StoryTests
{
    private const string Flow = "flowchart LR\n  web[Browser] --> api[API]\n  api --> db[(Database)]\n  api --> cache[(Cache)]";

    [Fact]
    public void Typed_steps_resolve_reveals_and_gotos_and_chapters_open_the_tour()
    {
        var canvas = new Sandbox();
        var drawn = canvas.Run(Mcp, new AddDiagramIntent("Reads", Flow, "d"),
            new AddWalkthroughIntent("d", "Cache miss", [new WalkthroughStep("The API asks the database.", ["d:api", "d:db"], Kind: "Message")], Ref: "miss"));
        var miss = drawn.Refs["miss"];

        canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Grand tour",
        [
            new WalkthroughStep("Meet the parts.", ["Browser", "API"], Kind: "intro", Camera: "OVERVIEW"),
            new WalkthroughStep("A request arrives.", ["Browser", "API"], Kind: "message", Notes: "Pause here for questions."),
            new WalkthroughStep("A cache appears.", ["Cache"], Reveal: ["Cache"]),
            new WalkthroughStep("On a miss…", Goto: "cache miss"),
            new WalkthroughStep("That is the read path.", Kind: "conclusion"),
        ], Summary: "  How a read travels from the browser to the database.  ", Chapters: [new("The miss", 3), new("Arrivals", 1)]));

        var tour = canvas.State.Walkthroughs.Values.Single(w => w.Title == "Grand tour");
        Assert.Equal("How a read travels from the browser to the database.", tour.Summary);
        // Sorted by step, and the steps before the first chapter become an introduction.
        Assert.Equal([new WalkthroughChapter("Introduction", 0), new("Arrivals", 1), new("The miss", 3)], tour.Chapters);
        Assert.Equal(StepKinds.Intro, tour.Steps[0].Kind);
        Assert.Equal(StepCameras.Overview, tour.Steps[0].Camera);
        Assert.Equal("Pause here for questions.", tour.Steps[1].Notes);
        Assert.Equal([canvas.Card("Cache").Id], tour.Steps[2].Reveal);
        Assert.Equal(StepKinds.Goto, tour.Steps[3].Kind);
        Assert.Equal(miss, tour.Steps[3].Goto);

        var outline = OutlineRenderer.Render(canvas.State, 1, new OutlineOptions(OutlineDepths.Full));
        Assert.Contains("chapters: 1 Introduction | 2 Arrivals | 4 The miss): How a read travels", outline);
        Assert.Contains("(goto) On a miss… goto " + miss, outline);
    }

    [Fact]
    public void Bad_kinds_cameras_gotos_and_chapters_fail_the_batch()
    {
        var canvas = new Sandbox();
        canvas.Run(Mcp, new AddDiagramIntent("Reads", Flow, "d"));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x", Kind: "teleport")])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x", Camera: "spin")])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x", Kind: "goto")])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x", Goto: "Nowhere")])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x", Reveal: ["Kafka"])])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x")], Chapters: [new("Late", 4)])));
        Assert.Throws<SprawlException>(() => canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Bad", [new("x"), new("y")], Chapters: [new("A", 1), new("B", 1)])));
        Assert.Empty(canvas.State.Walkthroughs);
    }

    [Fact]
    public void A_share_never_carries_presenter_notes_and_drops_tours_that_reveal_hidden_items()
    {
        var canvas = new Sandbox();
        canvas.Run(Mcp, new AddDiagramIntent("Reads", Flow, "d"), new AddRegionIntent("Private", "p"), new AddCardIntent("idea", "Secret plan", Region: "p"));
        var secret = canvas.Card("Secret plan").Id;
        canvas.Run(Mcp,
            new AddWalkthroughIntent("Reads", "Open", [new WalkthroughStep("Hello.", ["API"], Notes: "Owner only")]),
            new AddWalkthroughIntent("Reads", "Leaky", [new WalkthroughStep("Hello.", ["API"], Reveal: [secret])]));

        var shared = ShareView.Filter(canvas.State, canvas.Region("Reads").Id);
        var open = Assert.Single(shared.Walkthroughs.Values);
        Assert.Equal("Open", open.Title);
        Assert.Null(open.Steps[0].Notes);
        Assert.Equal("Owner only", canvas.State.Walkthroughs.Values.Single(w => w.Title == "Open").Steps[0].Notes);
    }

    [Fact]
    public void A_share_keeps_gotos_only_to_walkthroughs_it_also_shares()
    {
        var canvas = new Sandbox();
        canvas.Run(Mcp, new AddDiagramIntent("Reads", Flow, "d"), new AddRegionIntent("Private", "p"), new AddCardIntent("idea", "Secret plan", Region: "p"));
        canvas.Run(Mcp,
            new AddWalkthroughIntent("Private", "Hidden", [new WalkthroughStep("Shh.", ["Secret plan"])]),
            new AddWalkthroughIntent("Reads", "Inner", [new WalkthroughStep("Inside.", ["API"])]));
        canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "Tour",
            [new WalkthroughStep("See inside.", Goto: "Inner"), new WalkthroughStep("And the secret.", Goto: "Hidden")]));

        var tour = ShareView.Filter(canvas.State, canvas.Region("Reads").Id).Walkthroughs.Values.Single(w => w.Title == "Tour");
        Assert.Equal(canvas.State.Walkthroughs.Values.Single(w => w.Title == "Inner").Id, tour.Steps[0].Goto);
        Assert.Null(tour.Steps[1].Goto);
        Assert.Equal("And the secret.", tour.Steps[1].Text);
    }

    [Fact]
    public void Insights_flag_diagram_arrows_that_do_not_say_what_they_carry()
    {
        var canvas = new Sandbox();
        canvas.Run(Mcp, new AddDiagramIntent("Reads", "flowchart LR\n  web[Browser] -->|GET /orders| api[API]\n  api -->|uses| db[(Database)]\n  api --> cache[(Cache)]", "d"));
        canvas.Run(Mcp, new AddDiagramIntent("Loop", "flowchart LR\n  a[Load] --> b[Latency]", "l"));
        canvas.Run(Mcp, new AddCardIntent(CardKinds.Note, "Plain", "Notes"), new AddCardIntent(CardKinds.Note, "Other", "Notes"));
        canvas.Run(Mcp, new ConnectIntent(canvas.Card("Plain").Id, canvas.Card("Other").Id));

        var issues = new Insights(canvas.State).Analyze(canvas.State.Meta!.Id, 1).DiagramIssues;

        // Both diagrams are flows; plain cards outside diagrams are not judged.
        Assert.Equal([("vague", "API", "Database"), ("unlabelled", "API", "Cache"), ("unlabelled", "Load", "Latency")],
            issues.Select(i => (i.Code, i.Connection.FromTitle, i.Connection.ToTitle)));
        Assert.All(issues.Take(2), i => Assert.Equal("Reads", i.RegionTitle));
    }

    [Fact]
    public void A_walkthrough_exports_as_a_self_playing_svg_and_a_sequence_diagram()
    {
        var canvas = new Sandbox();
        canvas.Run(Mcp, new AddDiagramIntent("Reads", "flowchart LR\n  web((Browser)) -->|GET /orders| api[API]\n  api -.->|lookup| cache[(Cache)]\n  api --> db[(Database)]", "d"));
        canvas.Run(Mcp, new AddWalkthroughIntent("Reads", "A read",
        [
            new WalkthroughStep("The **browser** asks the API.", ["Browser", "API"], Kind: "message"),
            new WalkthroughStep("Cache first <script>", ["API", "Cache"], Kind: "alternate"),
            new WalkthroughStep("Else the database.", ["API", "Database"], Kind: "alternate"),
            new WalkthroughStep("That is all."),
        ], Summary: "How a read finds its data."));
        var state = canvas.State;
        var tour = state.Walkthroughs.Values.Single();

        var svg = WalkthroughExport.AnimatedSvg(state, tour);
        var doc = System.Xml.Linq.XDocument.Parse(svg); // well-formed, untrusted text escaped
        Assert.Equal("A read", doc.Root!.Elements().First(e => e.Name.LocalName == "title").Value);
        Assert.Contains("1. The browser asks the API. 2. Cache first <script>", doc.Root.Elements().First(e => e.Name.LocalName == "desc").Value);
        Assert.Contains("@keyframes c3", svg);
        Assert.Contains($"[data-id=\"{canvas.Card("Browser").Id}\"]", svg);
        Assert.Contains("prefers-reduced-motion", svg);
        Assert.DoesNotContain("<script", svg);

        var sequence = WalkthroughExport.Sequence(state, tour);
        Assert.Equal(string.Join("\n",
            "sequenceDiagram",
            "    title A read",
            "    participant P1 as Browser",
            "    participant P2 as API",
            "    participant P3 as Cache",
            "    participant P4 as Database",
            "    Note over P1,P2: The browser asks the API.",
            "    P1->>P2: GET /orders",
            "    alt Cache first <script>",
            "    P2-->>P3: lookup",
            "    else Else the database.",
            "    P2->>P4: ",
            "    end",
            "    Note over P1: That is all.",
            ""), sequence);
    }
}
