using System.Globalization;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Sprawl.Contracts;
using Sprawl.Domain;
using static Sprawl.Domain.OrthogonalRouter;
using Point = Sprawl.Domain.OrthogonalRouter.Point;
using Rect = Sprawl.Domain.OrthogonalRouter.Rect;
using static Sprawl.Domain.Tests.Sandbox;

namespace Sprawl.Domain.Tests;

public sealed partial class RouterTests
{
    private static Dictionary<string, Rect> Shapes(params (string Id, Rect Rect)[] shapes) => shapes.ToDictionary(s => s.Id, s => s.Rect, StringComparer.Ordinal);

    /// <summary>Samples each run: any sample strictly inside the rectangle is a crossing.</summary>
    private static bool Crosses(IReadOnlyList<Point> points, Rect r)
    {
        for (var i = 0; i + 1 < points.Count; i++)
            for (var t = 0.02; t < 1; t += 0.02)
            {
                double x = points[i].X + (points[i + 1].X - points[i].X) * t, y = points[i].Y + (points[i + 1].Y - points[i].Y) * t;
                if (x > r.X && x < r.X + r.W && y > r.Y && y < r.Y + r.H) return true;
            }
        return false;
    }

    private static bool Orthogonal(IReadOnlyList<Point> points) => points.Zip(points.Skip(1)).All(s => s.First.X == s.Second.X || s.First.Y == s.Second.Y);

    [Fact]
    public void Gives_up_on_shapes_scattered_so_widely_the_grid_would_be_enormous()
    {
        var shapes = Enumerable.Range(0, 300).ToDictionary(i => $"s{i}", i => new Rect(24 + 241 * i, 48 + 181 * i, 120, 56), StringComparer.Ordinal);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        Assert.Empty(RouteAll(shapes, [new("e", "s0", "s299")]));
        Assert.True(clock.ElapsedMilliseconds < 1000);
    }

    [Fact]
    public void Runs_straight_between_aligned_shapes()
    {
        var route = RouteAll(Shapes(("a", new(0, 0, 100, 40)), ("b", new(300, 0, 100, 40))), [new("e", "a", "b")])["e"];
        Assert.Equal([new Point(100, 20), new Point(300, 20)], route.Points);
        Assert.Equal((Side.Right, Side.Left), (route.SourceSide, route.TargetSide));
    }

    [Fact]
    public void Goes_around_a_shape_in_the_way_with_right_angles_only()
    {
        var blocker = new Rect(160, -40, 80, 120);
        var route = RouteAll(Shapes(("a", new(0, 0, 100, 40)), ("b", new(300, 0, 100, 40)), ("x", blocker)), [new("e", "a", "b")])["e"];
        Assert.True(Orthogonal(route.Points));
        Assert.False(Crosses(route.Points, blocker));
    }

    [Fact]
    public void Follows_the_diagrams_flow_when_it_is_free_to()
    {
        var route = RouteAll(Shapes(("a", new(0, 0, 100, 40)), ("b", new(0, 200, 100, 40))), [new("e", "a", "b")], new(Flow: Flow.Down))["e"];
        Assert.Equal((Side.Bottom, Side.Top), (route.SourceSide, route.TargetSide));
    }

    private static readonly Dictionary<string, Rect> FanOut = Shapes(("s", new(0, 0, 120, 40)), ("t1", new(300, 200, 120, 40)), ("t2", new(300, 320, 120, 40)));
    private static readonly Request[] FanOutRequests = [new("1", "s", "t1"), new("2", "s", "t2")];

    [Fact]
    public void Spreads_edges_that_would_share_a_lane()
    {
        // One source fanning out to two targets below and to the right: both want the same vertical run.
        var routes = RouteAll(FanOut, FanOutRequests, new(Flow: Flow.Down));
        var a = routes["1"].Points[1..^1];
        var b = routes["2"].Points[1..^1];
        var shared = a.Zip(a.Skip(1)).Where(run => b.Zip(b.Skip(1)).Contains(run));
        Assert.Empty(shared);
        foreach (var route in routes.Values)
            foreach (var shape in FanOut.Values) Assert.False(Crosses(route.Points[1..^1], shape));
    }

    [Fact]
    public void Edges_leaving_one_side_get_their_own_ports_unless_the_shape_is_pointy()
    {
        // One source fanning out to targets above and below on its right: both leave its right side.
        var shapes = Shapes(("s", new(0, 0, 100, 40)), ("up", new(200, -100, 100, 40)), ("down", new(200, 100, 100, 40)));
        Request[] requests = [new("1", "s", "down"), new("2", "s", "up")];
        var spread = RouteAll(shapes, requests, new(Flow: Flow.Right));
        Assert.Equal((Side.Right, Side.Right), (spread["1"].SourceSide, spread["2"].SourceSide));
        Assert.Equal((new Point(100, 26.5), new Point(100, 13.5)), (spread["1"].Points[0], spread["2"].Points[0])); // ordered by where they head
        Assert.All(spread.Values, r => Assert.Equal(r.Points[0].Y, r.Points[1].Y)); // and still leave square to the side

        var pointy = RouteAll(shapes, requests, new(Flow: Flow.Right, Pointy: new HashSet<string> { "s" }));
        Assert.All(pointy.Values, r => Assert.Equal(new Point(100, 20), r.Points[0]));
    }

    [Fact]
    public void Routing_is_deterministic_whatever_order_the_shapes_come_in()
    {
        var reversed = FanOut.Reverse().ToDictionary(s => s.Key, s => s.Value, StringComparer.Ordinal);
        var first = RouteAll(FanOut, FanOutRequests, new(Flow: Flow.Down));
        var again = RouteAll(reversed, FanOutRequests, new(Flow: Flow.Down));
        foreach (var id in new[] { "1", "2" })
        {
            Assert.Equal(first[id].Points, again[id].Points);
            Assert.Equal(first[id].Label, again[id].Label);
        }
    }

    [Fact]
    public void Polylines_merge_straight_runs_and_repeated_points()
    {
        Assert.Equal([new Point(0, 0), new Point(10, 0), new Point(10, 5)],
            Simplify([new(0, 0), new(0, 0), new(5, 0), new(10, 0), new(10, 5)]));
    }

    [Fact]
    public void Overlapping_inner_runs_are_nudged_apart_around_their_line()
    {
        (string, Route) Make(string id) => (id, new Route([new(0, 0), new(0, 10), new(50, 10), new(50, 20)], Side.Bottom, Side.Top));
        var routes = new[] { Make("a"), Make("b") };
        Nudge(routes, 8);
        Assert.Equal(6, routes[0].Item2.Points[1].Y);
        Assert.Equal(14, routes[1].Item2.Points[1].Y);
    }

    [Fact]
    public void The_label_sits_on_the_longest_inner_run_and_corners_are_rounded()
    {
        Assert.Equal(new Point(50, 10), LabelPoint([new(0, 0), new(0, 10), new(100, 10), new(100, 20)]));
        Assert.Equal("M 0 0 L 0 30 Q 0 40 10 40 L 40 40", RoundedPath([new(0, 0), new(0, 40), new(40, 40)]));
    }

    [Fact]
    public void A_drawn_diagram_routes_an_edge_around_the_shape_its_straight_line_would_cross()
    {
        var canvas = new Sandbox();
        var result = canvas.Run(Mcp, new AddDiagramIntent("Pipeline", """
            flowchart TD
              a[Ingest] --> b[Transform] --> c[Store]
              a -->|skip| c
            """, "d"));
        var region = canvas.Region("Pipeline");
        var bCard = canvas.State.Cards[result.Refs["d:b"]];
        var blocker = new Rect(bCard.X, bCard.Y, bCard.W, bCard.H);
        var aCard = canvas.State.Cards[result.Refs["d:a"]];
        var cCard = canvas.State.Cards[result.Refs["d:c"]];
        var (simple, _, _) = SvgRenderer.Route(new("a", aCard.X, aCard.Y, aCard.W, aCard.H), new("c", cCard.X, cCard.Y, cCard.W, cCard.H));
        Assert.True(Crosses(Corners(simple), blocker)); // the layout stacks them: a straight line would run through b

        var svg = SvgRenderer.Render(canvas.State, region);
        XNamespace ns = "http://www.w3.org/2000/svg";
        var skip = XDocument.Parse(svg).Descendants(ns + "g")
            .Single(g => g.Attribute("data-from")?.Value == aCard.Id && g.Attribute("data-to")?.Value == cCard.Id);
        var path = skip.Element(ns + "path")!.Attribute("d")!.Value;
        Assert.Contains("Q", path); // rounded corners: the routed path
        Assert.False(Crosses(Corners(path), blocker));
        Assert.Equal(svg, SvgRenderer.Render(canvas.State, region)); // the same drawing every time
    }

    /// <summary>The corners an orthogonal path passes through, read from its numbers (H and V take one, the rest pairs).</summary>
    private static List<Point> Corners(string path)
    {
        var points = new List<Point>();
        var (x, y) = (0.0, 0.0);
        foreach (Match m in Command().Matches(path))
        {
            var n = Number().Matches(m.Groups[2].Value).Select(v => double.Parse(v.Value, CultureInfo.InvariantCulture)).ToList();
            switch (m.Groups[1].Value)
            {
                case "H": x = n[0]; points.Add(new(x, y)); break;
                case "V": y = n[0]; points.Add(new(x, y)); break;
                default:
                    for (var i = 0; i + 1 < n.Count; i += 2) { (x, y) = (n[i], n[i + 1]); points.Add(new(x, y)); }
                    break;
            }
        }
        return points;
    }

    [GeneratedRegex(@"([MLHVQ])([^MLHVQ]*)")]
    private static partial Regex Command();

    [GeneratedRegex(@"-?\d+(\.\d+)?")]
    private static partial Regex Number();
}
